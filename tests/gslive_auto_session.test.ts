import { describe, expect, test } from "bun:test";

import {
  ensureGsid,
  fetchBetLog,
  GSLIVE_CLOUDFLARE_BLOCKED_PREFIX,
  mintGsid,
  resetGsliveAutoSessionCache,
  resetGsliveMintFailureStreakForTests,
  type GsliveCredentialReader,
} from "../lib/gslive_auto_session.ts";
import {
  bootstrapGanchrowSession,
  buildGsliveRequestHeaders,
} from "../scripts/fetch-bet-tally.ts";

const credentials: GsliveCredentialReader = {
  get: async (name) => (name === "GSLIVE_USERNAME" ? "user" : "pass"),
};

function fetchResponse(init: ResponseInit, body = ""): typeof fetch {
  return (async () => new Response(body, init)) as unknown as typeof fetch;
}

describe("mintGsid", () => {
  test("fails closed when credentials are absent", async () => {
    const reader: GsliveCredentialReader = { get: async () => null };
    await expect(
      mintGsid(fetchResponse({ status: 403 }), reader),
    ).rejects.toThrow(/not in Bun\.secrets/);
  });

  test("reports rejected credentials without persisting a session", async () => {
    await expect(
      mintGsid(
        fetchResponse(
          { status: 403 },
          JSON.stringify({ d: "Username or password are incorrect" }),
        ),
        credentials,
      ),
    ).rejects.toThrow(/rejected the keychain credentials/);
  });

  test("reports Cloudflare when sign-in returns an empty 200", async () => {
    await expect(
      mintGsid(
        fetchResponse({
          status: 200,
          headers: { "set-cookie": "GSID=bot-edge" },
        }),
        credentials,
      ),
    ).rejects.toThrow(new RegExp(GSLIVE_CLOUDFLARE_BLOCKED_PREFIX));
  });

  test("reports a signin response without a GSID", async () => {
    const fetchImpl = fetchResponse(
      { status: 200, headers: { "content-type": "application/json" } },
      JSON.stringify({ ok: true }),
    );
    await expect(mintGsid(fetchImpl, credentials)).rejects.toThrow(
      /no GSID in headers or JSON body/,
    );
  });

  test("skips checkSession bootstrap when credential JSON has ganchrowSessionId", async () => {
    let signinCalls = 0;
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("signin")) {
        signinCalls += 1;
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes("checkSession")) {
          throw new Error(
            "bootstrapGanchrowSession should not run on credential mint",
          );
        }
        return new Response(
          JSON.stringify({
            ganchrowSessionId: "gate-body-only",
            adminUserName: "op",
            partner: 118,
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "set-cookie": "GSID=cookie-from-header; Path=/",
            },
          },
        );
      }
      return new Response('{"r":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    await mintGsid(fetchImpl, credentials);
    expect(signinCalls).toBe(1);
  });

  test("accepts GSID from JSON when Set-Cookie is stripped", async () => {
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes("ajax.php")) {
        return new Response('{"r":[]}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          ganchrowSessionId: "gate-from-body",
          GSID: "gsid-from-body",
          adminUserName: "NOLAROSE",
          agentName: "agent",
          partner: 118,
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }) as unknown as typeof fetch;
    const prevMeta = Bun.env.GSLIVE_SESSION_META_FILE;
    const metaPath = `${import.meta.dir}/../scratch/gslive-mint-meta-test.json`;
    Bun.env.GSLIVE_SESSION_META_FILE = metaPath;
    try {
      const gsid = await mintGsid(fetchImpl, credentials);
      expect(gsid).toBe("gsid-from-body");
      const meta = await Bun.file(metaPath).json();
      expect(meta.adminUserName).toBe("NOLAROSE");
      expect(meta.partner).toBe(118);
    } finally {
      if (prevMeta === undefined) delete Bun.env.GSLIVE_SESSION_META_FILE;
      else Bun.env.GSLIVE_SESSION_META_FILE = prevMeta;
      try {
        await Bun.write(metaPath, "");
      } catch {
        /* ignore */
      }
    }
  });
});

describe("ensureGsid", () => {
  test("escalates after three consecutive mint failures", async () => {
    resetGsliveMintFailureStreakForTests();
    resetGsliveAutoSessionCache();
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? init.body : "";
      if (url.includes("signin")) {
        if (body.includes("checkSession")) {
          return new Response("", { status: 403 });
        }
        return new Response(
          JSON.stringify({ d: "Username or password are incorrect" }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("ajax.php")) {
        return new Response("", { status: 403 });
      }
      return new Response("", { status: 403 });
    }) as unknown as typeof fetch;
    for (let i = 0; i < 2; i++) {
      await expect(ensureGsid(fetchImpl)).rejects.toThrow(
        /rejected the keychain credentials|not in Bun\.secrets/,
      );
    }
    await expect(ensureGsid(fetchImpl)).rejects.toThrow(/GSLive_MINT_LOOP/);
    resetGsliveMintFailureStreakForTests();
    resetGsliveAutoSessionCache();
  });
});

describe("browser request headers", () => {
  const SEC_CH_UA =
    '"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"';

  test("builder matches the captured Chrome 156 same-origin XHR shape", () => {
    const headers = buildGsliveRequestHeaders({
      accept: "application/json",
      contentType: "application/json",
    });
    expect(headers).toMatchObject({
      accept: "application/json",
      "accept-language": "en-US,en;q=0.9",
      "content-type": "application/json",
      origin: "https://plive.sportswidgets.pro",
      referer: "https://plive.sportswidgets.pro/manager-tools/",
      "sec-ch-ua": SEC_CH_UA,
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"macOS"',
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
      priority: "u=1, i",
    });
    expect(headers["user-agent"]).toContain("Chrome/156.0.0.0");
    expect(headers.cookie).toBeUndefined();
    expect(headers["x-gs-session"]).toBeUndefined();
    expect(
      buildGsliveRequestHeaders({ cookie: "GSID=x", sessionGate: "gate" }),
    ).toMatchObject({ cookie: "GSID=x", "x-gs-session": "gate" });
  });

  test("mintGsid signin and probe carry Origin, client hints, and Sec-Fetch headers", async () => {
    const calls: Array<{ url: string; headers: Headers; body: string }> = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
      });
      if (url.includes("ajax.php")) {
        return new Response('{"r":[]}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          GSID: "gsid-from-mint",
          ganchrowSessionId: "gate-from-mint",
          adminUserName: "op",
          agentName: "agent",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    await mintGsid(fetchImpl, credentials);
    const signin = calls.find((call) => call.url.includes("signin"));
    const probeCall = calls.find((call) => call.url.includes("ajax.php"));
    expect(signin).toBeDefined();
    expect(probeCall).toBeDefined();
    for (const call of [signin!, probeCall!]) {
      expect(call.headers.get("origin")).toBe(
        "https://plive.sportswidgets.pro",
      );
      expect(call.headers.get("referer")).toBe(
        "https://plive.sportswidgets.pro/manager-tools/",
      );
      expect(call.headers.get("sec-fetch-site")).toBe("same-origin");
      expect(call.headers.get("sec-fetch-mode")).toBe("cors");
      expect(call.headers.get("sec-fetch-dest")).toBe("empty");
      expect(call.headers.get("sec-ch-ua")).toBe(SEC_CH_UA);
      expect(call.headers.get("user-agent")).toContain("Chrome/156.0.0.0");
    }
    expect(signin!.headers.get("cookie")).toBeNull();
    expect(signin!.headers.get("accept")).toBe("application/json");
    expect(signin!.headers.get("content-type")).toBe("application/json");
    expect(probeCall!.headers.get("cookie")).toBe("GSID=gsid-from-mint");
    expect(probeCall!.headers.get("x-gs-session")).toBe("gate-from-mint");
    expect(probeCall!.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(probeCall!.body).toContain("action=getBetLog");
  });

  test("bootstrapGanchrowSession and fetchBetLog use the same browser headers", async () => {
    const calls: Array<{ url: string; headers: Headers; body: string }> = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
      });
      if (url.includes("signin")) {
        return new Response(
          JSON.stringify({
            ganchrowSessionId: "gate-b",
            adminUserName: "op",
            agentName: "agent",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response('{"r":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const gate = await bootstrapGanchrowSession({
      cookieHeader: "GSID=abc",
      fetchImpl,
    });
    expect(gate).toBe("gate-b");
    const signin = calls.find((call) => call.url.includes("signin"))!;
    expect(signin.headers.get("cookie")).toBe("GSID=abc");
    expect(signin.headers.get("origin")).toBe(
      "https://plive.sportswidgets.pro",
    );
    expect(signin.headers.get("sec-fetch-site")).toBe("same-origin");
    expect(signin.headers.get("sec-ch-ua")).toBe(SEC_CH_UA);
    expect(signin.body).toContain("checkSession");

    await fetchBetLog("0", "gsid-x", fetchImpl, "gate-x");
    const ajax = calls.find((call) => call.url.includes("ajax.php"))!;
    expect(ajax.headers.get("cookie")).toBe("GSID=gsid-x");
    expect(ajax.headers.get("x-gs-session")).toBe("gate-x");
    expect(ajax.headers.get("origin")).toBe("https://plive.sportswidgets.pro");
    expect(ajax.headers.get("sec-ch-ua")).toBe(SEC_CH_UA);
    expect(ajax.body).toContain("action=getBetLog");
  });
});
