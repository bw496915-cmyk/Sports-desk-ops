import { describe, expect, test } from "bun:test";
import {
  PPM_COOKIE_HEADER_SECRET,
  PPM_GATE_SECRET,
  PPM_IP_MASK_SALT_SECRET,
  PPM_MANAGER_AJAX_URL,
  PPM_MANAGER_ORIGIN,
  PPM_MANAGER_SIGNIN_URL,
  PPM_SESSION_SECRET,
  buildPpmManagerHeaders,
  checkPpmManagerSession,
  classifyPpmSigninResponse,
  ensurePpmManagerSession,
  extractFullCookieHeaderFromSetCookie,
  extractGsidFromSetCookie,
  fetchPpmBetReport,
  loginPpmManager,
  resetPpmIpMaskSaltCache,
  resolvePpmIpMaskSalt,
  resolvePpmManagerSession,
  type PpmSecretReader,
  type PpmSecretWriter,
} from "../lib/ppm_manager_auth.ts";

function fakeReader(
  entries: Readonly<Record<string, string>>,
): PpmSecretReader {
  return {
    async get({ name }) {
      return entries[name] ?? null;
    },
  };
}

function wrapFetch(
  impl: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
): typeof fetch {
  return Object.assign(impl, { preconnect: () => {} }) as typeof fetch;
}

function fakeWriter(): {
  readonly writer: PpmSecretWriter;
  readonly saved: Map<string, string>;
} {
  const saved = new Map<string, string>();
  return {
    saved,
    writer: {
      async set({ name, value }) {
        saved.set(name, value);
      },
    },
  };
}

describe("ppm_manager_auth", () => {
  test("never falls back to plive GSLIVE_* sessions and redacts session inspection", async () => {
    const empty = await resolvePpmManagerSession(
      { GSLIVE_SESSION_ID: "plive-only", GS_SESSION: "plive-gate" },
      fakeReader({
        GSLIVE_SESSION_ID: "plive-keychain",
        GSLIVE_GANCHROW_SESSION: "plive-kc-gate",
      }),
    );
    expect(empty).toEqual({ source: "none" });

    let disposedRef:
      | Exclude<
          Awaited<ReturnType<typeof resolvePpmManagerSession>>,
          { source: "none" }
        >
      | undefined;
    {
      const active = await resolvePpmManagerSession(
        { PPM_SESSION_ID: "secret-gsid-value" },
        fakeReader({ [PPM_GATE_SECRET.name]: "secret-gate-value" }),
      );
      if (active.source === "none") throw new Error("expected active session");
      using scoped = active;
      disposedRef = scoped;
      expect(scoped.source).toBe("env");
      expect(scoped.hasGate).toBe(true);
      expect(scoped.disposed).toBe(false);
      expect(scoped.readCookieHeader()).toBe("GSID=secret-gsid-value");
      expect(scoped.readSessionGate()).toBe("secret-gate-value");
      expect(Object.keys(scoped)).not.toContain("cookieHeader");
      expect(Object.keys(scoped)).not.toContain("sessionGate");
      expect(Object.getOwnPropertyNames(scoped)).not.toContain("cookieHeader");
      expect(Object.getOwnPropertyNames(scoped)).not.toContain("sessionGate");
      expect(JSON.stringify(scoped)).not.toContain("secret-gsid-value");
      expect(JSON.stringify(scoped)).not.toContain("secret-gate-value");
      expect(Bun.inspect(scoped)).not.toContain("secret-gsid-value");
      expect(Bun.inspect(scoped)).toContain("redacted");
      expect(JSON.parse(JSON.stringify(scoped))).toMatchObject({
        hasCookie: true,
        hasGate: true,
        disposed: false,
      });
    }
    expect(disposedRef.disposed).toBe(true);
    expect(disposedRef.hasGate).toBe(false);
    expect(disposedRef.readCookieHeader()).toBe("");
    expect(disposedRef.readSessionGate()).toBe("");
    expect(JSON.parse(JSON.stringify(disposedRef))).toMatchObject({
      disposed: true,
      hasCookie: false,
      hasGate: false,
    });
    await expect(checkPpmManagerSession(disposedRef)).rejects.toThrow(
      "disposed",
    );
    await expect(
      fetchPpmBetReport(disposedRef, { partnerUserId: "P1" }),
    ).rejects.toThrow("disposed");
  });

  test("prefers PPM_COOKIE_HEADER env and keychain before PPM_SESSION_ID", async () => {
    const fromEnv = await resolvePpmManagerSession(
      {
        PPM_COOKIE_HEADER: "GSID=from-header; _ga=GA1.2.3",
        PPM_SESSION_ID: "ignored",
        PPM_GANCHROW_SESSION: "env-gate",
      },
      fakeReader({}),
    );
    if (fromEnv.source === "none") throw new Error("expected active session");
    expect(fromEnv.source).toBe("env-cookie");
    expect(fromEnv.readCookieHeader()).toContain("GSID=from-header");
    expect(fromEnv.readCookieHeader()).toContain("_ga=GA1.2.3");
    expect(fromEnv.readSessionGate()).toBe("env-gate");
    fromEnv.dispose();

    const fromKeychain = await resolvePpmManagerSession(
      {},
      fakeReader({
        [PPM_COOKIE_HEADER_SECRET.name]: "GSID=kc-header; foo=bar",
        [PPM_GATE_SECRET.name]: "kc-gate",
      }),
    );
    if (fromKeychain.source === "none")
      throw new Error("expected active session");
    expect(fromKeychain.source).toBe("keychain");
    expect(fromKeychain.readCookieHeader()).toContain("GSID=kc-header");
    expect(fromKeychain.readSessionGate()).toBe("kc-gate");
    fromKeychain.dispose();
  });

  test("buildPpmManagerHeaders targets ppm.sportswidgets.pro strictly", () => {
    const headers = buildPpmManagerHeaders({
      contentType: "application/json",
      cookieHeader: "GSID=abc",
      sessionGate: "gate123",
    });
    expect(headers.origin).toBe(PPM_MANAGER_ORIGIN);
    expect(headers.referer).toBe(`${PPM_MANAGER_ORIGIN}/manager-tools/`);
    expect(headers.cookie).toBe("GSID=abc");
    expect(headers["x-gs-session"]).toBe("gate123");
  });

  test("classifies live text/html-labeled 403 unauthenticated envelope and Cloudflare block", () => {
    const unauth = new Response('{"e":1,"r":[],"d":"Could not log in"}', {
      status: 403,
      headers: { "content-type": "text/html; charset=UTF-8" },
    });
    expect(
      classifyPpmSigninResponse(
        unauth,
        '{"e":1,"r":[],"d":"Could not log in"}',
      ),
    ).toEqual({
      status: "UNAUTHENTICATED",
      ok: false,
      httpStatus: 403,
      sessionGate: "",
      gsid: "",
      errorCode: 1,
      message: "Could not log in",
    });

    const cf = new Response("<html>cf-challenge</html>", { status: 403 });
    expect(
      classifyPpmSigninResponse(cf, "<html>cf-challenge</html>").status,
    ).toBe("CLOUDFLARE_BLOCKED");

    const redir = new Response(null, { status: 302 });
    expect(classifyPpmSigninResponse(redir, "").status).toBe("REDIRECTED");
  });

  test("loginPpmManager verifies via checkSession before persisting secrets", async () => {
    const calls: Array<{ url: string; body: string; gate: string | null }> = [];
    const mockFetch = wrapFetch(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        body: String(init?.body ?? ""),
        gate: headers.get("x-gs-session"),
      });
      if (calls.length === 1) {
        return new Response(
          JSON.stringify({
            ganchrowSessionId: "gate-minted",
            sessionId: "sess-1",
            partner: "Buckeye 2",
          }),
          {
            status: 200,
            headers: {
              "content-type": "text/html; charset=UTF-8",
              "set-cookie": "GSID=gsid-minted; Path=/; HttpOnly",
            },
          },
        );
      }
      return new Response(
        JSON.stringify({
          ganchrowSessionId: "gate-verified",
          sessionId: "sess-1",
          partner: "Buckeye 2",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const store = fakeWriter();
    const res = await loginPpmManager({
      fetchImpl: mockFetch,
      credentials: {
        async get(name) {
          return name === "PPM_USERNAME" ? "demo-user" : "demo-pass";
        },
      },
      secretWriter: store.writer,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(PPM_MANAGER_SIGNIN_URL);
    expect(calls[1]?.body).toBe('{"checkSession":true}');
    expect(calls[1]?.gate).toBe("gate-minted");
    expect(res.persisted).toBe(true);
    expect(res.session.readSessionGate()).toBe("gate-verified");
    expect(res.session.disposed).toBe(false);
    res.session.dispose();
    expect(store.saved.get(PPM_SESSION_SECRET.name)).toBe("gsid-minted");
    expect(store.saved.get(PPM_COOKIE_HEADER_SECRET.name)).toBe(
      "GSID=gsid-minted",
    );
    expect(store.saved.get(PPM_GATE_SECRET.name)).toBe("gate-verified");
  });

  test("loginPpmManager refuses to persist when checkSession fails", async () => {
    let call = 0;
    const mockFetch = wrapFetch(async () => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({ ganchrowSessionId: "gate-1", sessionId: "s1" }),
          {
            status: 200,
            headers: { "set-cookie": "GSID=gsid-bad; Path=/" },
          },
        );
      }
      return new Response('{"e":1,"r":[],"d":"Could not log in"}', {
        status: 403,
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    });

    const store = fakeWriter();
    await expect(
      loginPpmManager({
        fetchImpl: mockFetch,
        credentials: {
          async get(name) {
            return name === "PPM_USERNAME" ? "u" : "p";
          },
        },
        secretWriter: store.writer,
      }),
    ).rejects.toThrow("failed checkSession");
    expect(store.saved.size).toBe(0);
  });

  test("ensurePpmManagerSession reuses healthy session without logging in", async () => {
    let loginCalled = false;
    const mockFetch = wrapFetch(async (_url, init) => {
      const body = String(init?.body ?? "");
      if (body.includes("username")) loginCalled = true;
      return new Response(
        JSON.stringify({ ganchrowSessionId: "gate-ok", sessionId: "s1" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const session = await ensurePpmManagerSession({
      environment: {
        PPM_SESSION_ID: "existing-gsid",
        PPM_GANCHROW_SESSION: "gate-ok",
      },
      secretReader: fakeReader({}),
      fetchImpl: mockFetch,
    });
    expect(loginCalled).toBe(false);
    expect(session.readCookieHeader()).toBe("GSID=existing-gsid");
    expect((await checkPpmManagerSession(session, mockFetch)).ok).toBe(true);
    session.dispose();
  });

  test("fetchPpmBetReport posts getBetReport to ppm ajax.php and parses text/html JSON", async () => {
    const session = await resolvePpmManagerSession(
      { PPM_SESSION_ID: "gsid-x", PPM_GANCHROW_SESSION: "gate-x" },
      fakeReader({}),
    );
    if (session.source === "none") throw new Error("expected active session");
    using active = session;

    const captured: { url: string; body: string; gate: string | null } = {
      url: "",
      body: "",
      gate: null,
    };
    const mockFetch = wrapFetch(async (input, init) => {
      captured.url = String(input);
      captured.body = String(init?.body ?? "");
      captured.gate = new Headers(init?.headers).get("x-gs-session");
      return new Response(
        JSON.stringify({ e: 0, r: { bets: [{ betId: 1 }] }, d: "" }),
        {
          status: 200,
          headers: { "content-type": "text/html; charset=UTF-8" },
        },
      );
    });

    const report = await fetchPpmBetReport(
      active,
      { partnerUserId: "P1", partnerIds: [118] },
      mockFetch,
    );
    expect(captured.url).toBe(PPM_MANAGER_AJAX_URL);
    expect(captured.gate).toBe("gate-x");
    expect(JSON.parse(captured.body)).toEqual({
      action: "getBetReport",
      partnerUserId: "P1",
      partnerIds: [118],
    });
    expect(report.ok).toBe(true);
    expect(report.bets).toEqual([{ betId: 1 }]);
  });

  test("invalid PPM_SESSION_ID without GSID falls through cleanly instead of returning empty cookie", async () => {
    const fallenThrough = await resolvePpmManagerSession(
      { PPM_SESSION_ID: "foo=bar" },
      fakeReader({
        [PPM_SESSION_SECRET.name]: "kc-valid-gsid",
        [PPM_GATE_SECRET.name]: "kc-gate",
      }),
    );
    if (fallenThrough.source === "none")
      throw new Error("expected keychain fallback");
    using active = fallenThrough;
    expect(active.source).toBe("keychain");
    expect(active.readCookieHeader()).toBe("GSID=kc-valid-gsid");
    expect(active.toJSON().hasCookie).toBe(true);

    const none = await resolvePpmManagerSession(
      { PPM_SESSION_ID: "foo=bar" },
      fakeReader({ [PPM_SESSION_SECRET.name]: "baz=qux" }),
    );
    expect(none).toEqual({ source: "none" });
  });

  test("rejects CR/LF/control chars and %0d%0a/%3B, matches GSID case-insensitively with consistent decoding", async () => {
    expect(
      await resolvePpmManagerSession(
        { PPM_COOKIE_HEADER: "GSID=abc\r\nX-Injected: 1" },
        fakeReader({}),
      ),
    ).toEqual({ source: "none" });
    expect(
      await resolvePpmManagerSession(
        { PPM_COOKIE_HEADER: "GSID=abc%0d%0aX-Injected:1" },
        fakeReader({}),
      ),
    ).toEqual({ source: "none" });
    expect(
      await resolvePpmManagerSession(
        { PPM_COOKIE_HEADER: "GSID=abc%3Bevil=1" },
        fakeReader({}),
      ),
    ).toEqual({ source: "none" });
    expect(
      await resolvePpmManagerSession(
        { PPM_SESSION_ID: "abc\nX-Injected: 1" },
        fakeReader({}),
      ),
    ).toEqual({ source: "none" });

    const lower = await resolvePpmManagerSession(
      { PPM_COOKIE_HEADER: "gsid=lower-val; GSID=upper-val; foo=bar" },
      fakeReader({}),
    );
    if (lower.source === "none") throw new Error("expected active session");
    using lowerActive = lower;
    expect(lowerActive.readCookieHeader()).toBe("GSID=upper-val; foo=bar");

    const lowerOnly = await resolvePpmManagerSession(
      { PPM_COOKIE_HEADER: "gsid=only-lower; foo=bar" },
      fakeReader({}),
    );
    if (lowerOnly.source === "none") throw new Error("expected active session");
    using lowerOnlyActive = lowerOnly;
    expect(lowerOnlyActive.readCookieHeader()).toBe("gsid=only-lower; foo=bar");

    const encodedRes = new Response("", {
      headers: { "set-cookie": "gsid=abc%2F123; Path=/" },
    });
    expect(extractGsidFromSetCookie(encodedRes)).toBe("abc/123");
    expect(extractFullCookieHeaderFromSetCookie(encodedRes)).toBe(
      "gsid=abc/123",
    );

    const crlfRes = new Response("");
    crlfRes.headers.append("set-cookie", "GSID=abc; Path=/");
    crlfRes.headers.append("set-cookie", "evil=1%0d%0aX:2; Path=/");
    expect(extractFullCookieHeaderFromSetCookie(crlfRes)).toBe("");

    const fakeCrlfRes = {
      headers: {
        getSetCookie: () => ["GSID=abc\r\nX-Evil: 1; Path=/"],
        get: () => null,
      },
    } as unknown as Response;
    expect(extractGsidFromSetCookie(fakeCrlfRes)).toBe("");
    expect(extractFullCookieHeaderFromSetCookie(fakeCrlfRes)).toBe("");
  });

  test("classifyPpmSigninResponse never exposes gsid and sanitizes/caps upstream messages", () => {
    const redir = new Response(null, {
      status: 302,
      headers: { "set-cookie": "GSID=secret-redir-gsid; Path=/" },
    });
    expect(classifyPpmSigninResponse(redir, "").gsid).toBe("");

    const nonJson = new Response("<html>ok</html>", {
      status: 200,
      headers: { "set-cookie": "GSID=secret-html-gsid; Path=/" },
    });
    expect(classifyPpmSigninResponse(nonJson, "<html>ok</html>").gsid).toBe("");

    const okWithGsid = new Response(
      JSON.stringify({ gsid: "secret-body-gsid", sessionId: "s1" }),
      {
        status: 200,
        headers: { "set-cookie": "GSID=secret-ok-gsid; Path=/" },
      },
    );
    const okClass = classifyPpmSigninResponse(
      okWithGsid,
      JSON.stringify({ gsid: "secret-body-gsid", sessionId: "s1" }),
    );
    expect(okClass.status).toBe("OK");
    expect(okClass.gsid).toBe("");

    const noisyBody = JSON.stringify({
      e: 1,
      r: [],
      d: `bad\r\n\u001b[31mmsg ${"x".repeat(400)}`,
    });
    const noisy = new Response(noisyBody, { status: 403 });
    const noisyClass = classifyPpmSigninResponse(noisy, noisyBody);
    expect(noisyClass.message).toBeDefined();
    expect(noisyClass.message!.length).toBeLessThanOrEqual(200);
    expect(noisyClass.message).not.toContain("\r");
    expect(noisyClass.message).not.toContain("\n");
    expect(noisyClass.message).not.toContain("\u001b");
  });

  test("loginPpmManager and ensurePpmManagerSession propagate checkSession throws cleanly without persisting", async () => {
    let call = 0;
    const throwingFetch = wrapFetch(async () => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({ ganchrowSessionId: "g1", sessionId: "s1" }),
          {
            status: 200,
            headers: { "set-cookie": "GSID=gsid-temp; Path=/" },
          },
        );
      }
      throw new Error("checkSession boom");
    });

    const store = fakeWriter();
    await expect(
      loginPpmManager({
        fetchImpl: throwingFetch,
        credentials: {
          async get(name) {
            return name === "PPM_USERNAME" ? "u" : "p";
          },
        },
        secretWriter: store.writer,
      }),
    ).rejects.toThrow("checkSession boom");
    expect(store.saved.size).toBe(0);

    await expect(
      ensurePpmManagerSession({
        environment: { PPM_SESSION_ID: "existing-gsid" },
        secretReader: fakeReader({}),
        fetchImpl: wrapFetch(async () => {
          throw new Error("ensure boom");
        }),
      }),
    ).rejects.toThrow("ensure boom");

    // secretWriter throw path disposes verified session cleanly and propagates.
    let persistCall = 0;
    const failingWriter: PpmSecretWriter = {
      async set() {
        throw new Error("keychain write failed");
      },
    };
    await expect(
      loginPpmManager({
        fetchImpl: wrapFetch(async () => {
          persistCall += 1;
          return new Response(
            JSON.stringify({ ganchrowSessionId: "g1", sessionId: "s1" }),
            {
              status: 200,
              ...(persistCall === 1
                ? { headers: { "set-cookie": "GSID=gsid-w; Path=/" } }
                : {}),
            },
          );
        }),
        credentials: {
          async get(name) {
            return name === "PPM_USERNAME" ? "u" : "p";
          },
        },
        secretWriter: failingWriter,
      }),
    ).rejects.toThrow("keychain write failed");
  });

  test("CLI rejects set-cookie without GSID and invalid set-credentials --stdin-json before keychain writes", () => {
    const badCookie = Bun.spawnSync(
      ["bun", "scripts/ppm_manager_auth.ts", "set-cookie"],
      {
        stdin: Buffer.from("foo=bar; other=baz"),
        stderr: "pipe",
        stdout: "pipe",
      },
    );
    expect(badCookie.exitCode).toBe(1);
    expect(new TextDecoder().decode(badCookie.stderr)).toContain("GSID");

    const badJson = Bun.spawnSync(
      ["bun", "scripts/ppm_manager_auth.ts", "set-credentials", "--stdin-json"],
      { stdin: Buffer.from("not-json-secret"), stderr: "pipe", stdout: "pipe" },
    );
    expect(badJson.exitCode).toBe(1);
    const badJsonErr = new TextDecoder().decode(badJson.stderr);
    expect(badJsonErr).toContain("Invalid JSON");
    expect(badJsonErr).not.toContain("not-json-secret");
  });

  test("resolvePpmIpMaskSalt supports env, keychain reuse, lazy creation, and ephemeral fallback", async () => {
    const validHex = "ab".repeat(32);
    const fromEnv = await resolvePpmIpMaskSalt({
      environment: { PPM_IP_MASK_SALT: validHex },
      reader: fakeReader({}),
      createIfMissing: false,
    });
    expect(fromEnv.source).toBe("env");
    expect(fromEnv.key.toString("hex")).toBe(validHex);

    const saved = new Map<string, string>();
    const reader: PpmSecretReader = {
      async get({ name }) {
        return saved.get(name) ?? null;
      },
    };
    const writer: PpmSecretWriter = {
      async set({ name, value }) {
        saved.set(name, value);
      },
    };
    const created = await resolvePpmIpMaskSalt({
      environment: { PPM_IP_MASK_SALT: "too-short" },
      reader,
      writer,
      createIfMissing: true,
    });
    expect(created.source).toBe("created");
    expect(created.key.byteLength).toBe(32);
    expect(saved.get(PPM_IP_MASK_SALT_SECRET.name)).toBe(
      created.key.toString("hex"),
    );

    const reused = await resolvePpmIpMaskSalt({
      environment: {},
      reader,
      writer,
      createIfMissing: true,
    });
    expect(reused.source).toBe("keychain");
    expect(reused.key.equals(created.key)).toBe(true);

    const fallback = await resolvePpmIpMaskSalt({
      environment: {},
      reader: {
        async get() {
          throw new Error("locked");
        },
      },
      writer: {
        async set() {
          throw new Error("writer must not be called when locked");
        },
      },
      createIfMissing: true,
    });
    expect(fallback.source).toBe("ephemeral");
    expect(fallback.key.byteLength).toBe(32);

    // Cache hit avoids repeated keychain reads; xxHash64 fingerprint is stable and non-reversible.
    resetPpmIpMaskSaltCache();
    let getCalls = 0;
    const countingReader: PpmSecretReader = {
      async get({ name }) {
        getCalls += 1;
        return saved.get(name) ?? null;
      },
    };
    const c1 = await resolvePpmIpMaskSalt({
      environment: {},
      reader: countingReader,
      writer,
      useCache: true,
    });
    const c2 = await resolvePpmIpMaskSalt({
      environment: {},
      reader: countingReader,
      writer,
      useCache: true,
    });
    expect(getCalls).toBe(1);
    expect(c1.key.equals(c2.key)).toBe(true);
    const fp1 = Bun.hash.xxHash64(c1.key).toString(16);
    const fp2 = Bun.hash.xxHash64(c2.key).toString(16);
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(c1.key.toString("hex"));
    resetPpmIpMaskSaltCache();
  });
});
