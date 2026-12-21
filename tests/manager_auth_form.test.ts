import { describe, expect, test } from "bun:test";
import {
  GANCHROW_SESSION_SECRET,
  GSID_SECRET,
  GSLIVE_COOKIE_HEADER_SECRET,
} from "../lib/manager_session.ts";
import {
  PPM_COOKIE_HEADER_SECRET,
  PPM_GATE_SECRET,
  PPM_PASSWORD_SECRET,
  PPM_SESSION_SECRET,
  PPM_USERNAME_SECRET,
  type PpmSecretReader,
  type PpmSecretWriter,
} from "../lib/ppm_manager_auth.ts";
import { createManagerAuthFormServer } from "../scripts/manager_auth_form.ts";

function makeMemoryVault(): {
  readonly store: Map<string, string>;
  readonly reader: PpmSecretReader;
  readonly writer: PpmSecretWriter;
} {
  const store = new Map<string, string>();
  return {
    store,
    reader: {
      async get({ name }) {
        return store.get(name) ?? null;
      },
    },
    writer: {
      async set({ name, value }) {
        store.set(name, value);
      },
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

describe("manager_auth_form", () => {
  test("refuses non-loopback bind hostnames fail-closed", () => {
    expect(() =>
      createManagerAuthFormServer({ port: 0, hostname: "0.0.0.0" }),
    ).toThrow("non-loopback");
  });

  test("enforces CSP nonce, HttpOnly SameSite=Strict CSRF cookie, Origin, Host, and body cap", async () => {
    const vault = makeMemoryVault();
    await using form = createManagerAuthFormServer({
      port: 0,
      secretReader: vault.reader,
      secretWriter: vault.writer,
    });
    const base = `http://127.0.0.1:${form.port}`;

    const pageRes = await fetch(`${base}/`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("cache-control")).toBe("no-store");
    expect(pageRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pageRes.headers.get("content-security-policy")).toContain(
      "script-src 'nonce-",
    );
    const setCookie = pageRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const html = await pageRes.text();
    const csrfMatch = /name="csrf-token" content="([^"]+)"/.exec(html);
    expect(csrfMatch).not.toBeNull();
    const csrf = csrfMatch![1]!;
    const cookiePair = setCookie.split(";")[0]!;

    // Wrong Origin -> 403
    const badOrigin = await fetch(`${base}/save`, {
      method: "POST",
      headers: {
        origin: "https://evil.com",
        cookie: cookiePair,
        "x-csrf-token": csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({ target: "plive_session", cookie: "abc" }),
    });
    expect(badOrigin.status).toBe(403);

    // Missing CSRF -> 403
    const badCsrf = await fetch(`${base}/save`, {
      method: "POST",
      headers: {
        origin: base,
        cookie: cookiePair,
        "x-csrf-token": "wrong",
        "content-type": "application/json",
      },
      body: JSON.stringify({ target: "plive_session", cookie: "abc" }),
    });
    expect(badCsrf.status).toBe(403);

    // Oversized body -> 413
    const huge = await fetch(`${base}/save`, {
      method: "POST",
      headers: {
        origin: base,
        cookie: cookiePair,
        "x-csrf-token": csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        target: "plive_session",
        cookie: "x".repeat(70_000),
      }),
    });
    expect(huge.status).toBe(413);
  });

  test("saves PPM credentials + verified login and PLive session without echoing secrets", async () => {
    const vault = makeMemoryVault();
    const mockFetch = wrapFetch(
      async () =>
        new Response(
          JSON.stringify({
            ganchrowSessionId: "gate-ppm-ok",
            sessionId: "sess-1",
            partner: "Buckeye 2",
          }),
          {
            status: 200,
            headers: {
              "content-type": "text/html; charset=UTF-8",
              "set-cookie": "GSID=gsid-ppm-ok; Path=/; HttpOnly",
            },
          },
        ),
    );
    await using form = createManagerAuthFormServer({
      port: 0,
      secretReader: vault.reader,
      secretWriter: vault.writer,
      fetchImpl: mockFetch,
    });
    const base = `http://127.0.0.1:${form.port}`;
    const pageRes = await fetch(`${base}/`);
    const cookiePair = (pageRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const csrf = /name="csrf-token" content="([^"]+)"/.exec(
      await pageRes.text(),
    )![1]!;

    const post = (body: unknown) =>
      fetch(`${base}/save`, {
        method: "POST",
        headers: {
          origin: base,
          cookie: cookiePair,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });

    // Reject CRLF and missing GSID=
    expect(
      (await post({ target: "plive_session", cookie: "a\r\nb" })).status,
    ).toBe(400);
    expect(
      (await post({ target: "plive_session", cookie: "foo=bar" })).status,
    ).toBe(400);

    // Save PPM credentials + verify login
    const ppmRes = await post({
      target: "ppm_credentials",
      username: "synthetic-user",
      password: "synthetic-password-secret",
      verifyLogin: true,
    });
    expect(ppmRes.status).toBe(200);
    const ppmText = await ppmRes.text();
    expect(ppmText).not.toContain("synthetic-user");
    expect(ppmText).not.toContain("synthetic-password-secret");
    expect(ppmText).not.toContain("gsid-ppm-ok");
    expect(ppmText).not.toContain("gate-ppm-ok");
    expect(JSON.parse(ppmText)).toMatchObject({
      ok: true,
      saved: ["PPM_USERNAME", "PPM_PASSWORD"],
      login: { ok: true, persisted: true, status: "OK", hasGate: true },
    });
    expect(vault.store.get(PPM_USERNAME_SECRET.name)).toBe("synthetic-user");
    expect(vault.store.get(PPM_PASSWORD_SECRET.name)).toBe(
      "synthetic-password-secret",
    );
    expect(vault.store.get(PPM_SESSION_SECRET.name)).toBe("gsid-ppm-ok");
    expect(vault.store.get(PPM_COOKIE_HEADER_SECRET.name)).toBe(
      "GSID=gsid-ppm-ok",
    );
    expect(vault.store.get(PPM_GATE_SECRET.name)).toBe("gate-ppm-ok");

    // Save PLive full cookie header + gate
    const pliveRes = await post({
      target: "plive_session",
      cookie: "GSID=plive-gsid-secret; _ga=GA1.2.99",
      gate: "plive-gate-secret",
    });
    expect(pliveRes.status).toBe(200);
    const pliveText = await pliveRes.text();
    expect(pliveText).not.toContain("plive-gsid-secret");
    expect(pliveText).not.toContain("plive-gate-secret");
    expect(JSON.parse(pliveText)).toMatchObject({
      ok: true,
      saved: [
        GSID_SECRET.name,
        GSLIVE_COOKIE_HEADER_SECRET.name,
        GANCHROW_SESSION_SECRET.name,
      ],
    });
    expect(vault.store.get(GSID_SECRET.name)).toBe("plive-gsid-secret");
    expect(vault.store.get(GANCHROW_SESSION_SECRET.name)).toBe(
      "plive-gate-secret",
    );
  });
});
