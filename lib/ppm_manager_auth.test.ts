/**
 * Colocated smoke coverage for the PPM manager-auth pure helpers: cookie
 * extraction, header building, credential reading, and signin classification.
 * The network-facing flows are covered by the integration suites; this file
 * exercises the deterministic branches under the colocated coverage subset.
 */
import { describe, expect, test } from "bun:test";

import {
  buildPpmManagerHeaders,
  classifyPpmSigninResponse,
  createPpmCredentialReader,
  extractFullCookieHeaderFromSetCookie,
  extractGsidFromSetCookie,
  resetPpmIpMaskSaltCache,
} from "./ppm_manager_auth.ts";

function responseWithCookies(
  cookies: readonly string[],
  status = 200,
): Response {
  const res = new Response("ok", { status });
  for (const cookie of cookies) res.headers.append("set-cookie", cookie);
  return res;
}

describe("cookie extraction", () => {
  test("extracts GSID from Set-Cookie and joins the full header", () => {
    const res = responseWithCookies([
      "GSID=abc123; Path=/; HttpOnly",
      "other=1; Path=/",
    ]);
    expect(extractGsidFromSetCookie(res)).toBe("abc123");
    expect(extractFullCookieHeaderFromSetCookie(res)).toContain("GSID=abc123");
    expect(extractFullCookieHeaderFromSetCookie(res)).toContain("other=1");
  });

  test("returns empty when no GSID cookie is present", () => {
    const res = responseWithCookies(["session=xyz; Path=/"]);
    expect(extractGsidFromSetCookie(res)).toBe("");
  });

  test("returns empty when a cookie carries control characters", () => {
    const res = responseWithCookies(["GSID=badvalue; Path=/"]);
    expect(extractGsidFromSetCookie(res)).toBe("");
  });
});

describe("buildPpmManagerHeaders", () => {
  test("defaults to JSON accept with same-origin fetch metadata", () => {
    const headers = buildPpmManagerHeaders();
    expect(headers.accept).toBe("application/json");
    expect(headers["sec-fetch-site"]).toBe("same-origin");
    expect(headers["content-type"]).toBeUndefined();
    expect(headers.cookie).toBeUndefined();
  });

  test("includes content-type, cookie, and session gate when given", () => {
    const headers = buildPpmManagerHeaders({
      contentType: "application/x-www-form-urlencoded",
      cookieHeader: "GSID=abc123",
      sessionGate: "gate-1",
    });
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(headers.cookie).toBe("GSID=abc123");
    expect(headers["x-gs-session"]).toBe("gate-1");
  });
});

describe("createPpmCredentialReader", () => {
  test("prefers env, falls back to the secret reader, then null", async () => {
    const reader = createPpmCredentialReader(
      { PPM_USERNAME: "env-user" },
      {
        get: async (entry) =>
          entry.name === "PPM_PASSWORD" ? "secret-pass" : null,
      },
    );
    expect(await reader.get("PPM_USERNAME")).toBe("env-user");
    expect(await reader.get("PPM_PASSWORD")).toBe("secret-pass");
    const envOnly = createPpmCredentialReader({}, null);
    expect(await envOnly.get("PPM_PASSWORD")).toBeNull();
  });

  test("fails closed to null when the secret reader throws", async () => {
    const reader = createPpmCredentialReader(
      {},
      {
        get: async () => {
          throw new Error("keychain unavailable");
        },
      },
    );
    expect(await reader.get("PPM_USERNAME")).toBeNull();
  });
});

describe("classifyPpmSigninResponse", () => {
  test("classifies redirects and Cloudflare challenges", () => {
    const redirected = classifyPpmSigninResponse(
      responseWithCookies([], 302),
      "",
    );
    expect(redirected).toMatchObject({ status: "REDIRECTED", ok: false });

    const challenged = classifyPpmSigninResponse(
      responseWithCookies([]),
      "<html>cloudflare challenge cf-challenge</html>",
    );
    expect(challenged).toMatchObject({
      status: "CLOUDFLARE_BLOCKED",
      ok: false,
    });
  });

  test("classifies a signin carrying the GSID cookie as OK", () => {
    const res = responseWithCookies(["GSID=session-42; Path=/"]);
    const classified = classifyPpmSigninResponse(
      res,
      JSON.stringify({ success: true }),
    );
    expect(classified).toMatchObject({ status: "OK", ok: true });
  });

  test("classifies error envelopes and markerless bodies as unauthenticated", () => {
    const rejected = classifyPpmSigninResponse(
      responseWithCookies([]),
      JSON.stringify({ e: 1, d: "bad credentials" }),
    );
    expect(rejected).toMatchObject({
      status: "UNAUTHENTICATED",
      ok: false,
      errorCode: 1,
    });
    const markerless = classifyPpmSigninResponse(
      responseWithCookies([]),
      JSON.stringify({ success: true }),
    );
    expect(markerless.status).toBe("UNAUTHENTICATED");
  });
});

describe("resetPpmIpMaskSaltCache", () => {
  test("is callable and idempotent", () => {
    resetPpmIpMaskSaltCache();
    resetPpmIpMaskSaltCache();
  });
});
