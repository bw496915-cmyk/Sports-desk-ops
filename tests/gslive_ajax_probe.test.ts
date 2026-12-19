import { describe, expect, test } from "bun:test";

import {
  API_VERSION_UNSUPPORTED,
  GsliveAjaxSessionError,
  NEGATIVE_SESSION_TTL_MS,
  NOT_PERMITTED,
  SESSION_TTL_MS,
  classify,
  envelopeFingerprint,
  getWarmSession,
  invalidateWarmSessionIfExpired,
  loadManagerSession,
  probeAction,
  probeGetBetLog,
  probeGetBetLogEntries,
  resetWarmSessionCacheForTests,
} from "../lib/gslive_ajax_probe.ts";
import { GSLIVE_AJAX_API_VERSION } from "../scripts/mcp_gslive_ajax_server.ts";
import {
  GANCHROW_SESSION_SECRET,
  GSID_SECRET,
  type SecretReader,
} from "../lib/manager_session.ts";

function fakeSecrets(
  entries: Readonly<Record<string, string | null>>,
): SecretReader {
  return {
    async get({ service, name }) {
      return entries[`${service}:${name}`] ?? null;
    },
  };
}

describe("classify()", () => {
  test("parses text/html JSON envelopes instead of treating them as login HTML", () => {
    const ok = classify({
      httpStatus: 200,
      contentType: "text/html; charset=UTF-8",
      body: '{"r":[],"e":0,"d":""}',
    });
    expect(ok.status).toBe("OK");
    expect(ok.ok).toBe(true);
    expect(ok.envelope).toEqual({ e: 0, r: [], d: "" });
    expect(ok.error).toBeNull();
  });

  test("locks 403 permission denial to NOT_PERMITTED, distinct from SESSION_EXPIRED and CHALLENGE", () => {
    const denied = classify({
      httpStatus: 403,
      contentType: "text/html; charset=UTF-8",
      body: '{"e":1,"r":[],"d":"Action getBetLogEntries is not permitted"}',
    });
    expect(denied.status).toBe(NOT_PERMITTED);
    expect(denied.ok).toBe(false);
    expect(denied.envelope).toEqual({
      e: 1,
      r: [],
      d: "Action getBetLogEntries is not permitted",
    });
    expect(denied.error).toBe("Action getBetLogEntries is not permitted");

    const challenge = classify({
      httpStatus: 403,
      contentType: "text/html; charset=UTF-8",
      cfMitigated: "challenge",
      body: "<html>challenge</html>",
    });
    expect(challenge.status).toBe("CHALLENGE");

    const generic403 = classify({
      httpStatus: 403,
      contentType: "text/html",
      body: "",
    });
    expect(generic403.status).toBe("FORBIDDEN");

    const expired401 = classify({
      httpStatus: 401,
      contentType: "text/html",
      body: "",
    });
    expect(expired401.status).toBe("SESSION_EXPIRED");

    const redirect = classify({
      httpStatus: 302,
      contentType: "text/html",
      body: "",
    });
    expect(redirect.status).toBe("SESSION_EXPIRED");

    const htmlLogin = classify({
      httpStatus: 200,
      contentType: "text/html; charset=UTF-8",
      body: "<html><title>Login</title></html>",
    });
    expect(htmlLogin.status).toBe("SESSION_EXPIRED");
  });

  test("handles 200 API error envelopes, 429, 5xx, and invalid JSON", () => {
    expect(
      classify({
        httpStatus: 200,
        contentType: "text/html; charset=UTF-8",
        body: '{"e":1,"r":[],"d":"Action foo is not permitted"}',
      }).status,
    ).toBe(NOT_PERMITTED);
    expect(
      classify({
        httpStatus: 200,
        contentType: "text/html; charset=UTF-8",
        body: '{"e":401,"r":[],"d":"expired"}',
      }).status,
    ).toBe("SESSION_EXPIRED");
    expect(
      classify({
        httpStatus: 200,
        contentType: "text/html; charset=UTF-8",
        body: '{"e":9,"r":[],"d":"bad params"}',
      }).status,
    ).toBe("API_ERROR");
    expect(
      classify({
        httpStatus: 429,
        contentType: "text/plain",
        body: "slow down",
      }).status,
    ).toBe("THROTTLED");
    expect(
      classify({
        httpStatus: 502,
        contentType: "text/html",
        body: "bad gateway",
      }).status,
    ).toBe("SERVER_ERROR");
    expect(
      classify({
        httpStatus: 200,
        contentType: "application/json",
        body: "{not-json",
      }).status,
    ).toBe("INVALID_JSON");
  });
});

describe("loadManagerSession()", () => {
  test("reads from Bun.secrets reader first and never invokes security CLI", async () => {
    const reader = fakeSecrets({
      [`${GSID_SECRET.service}:${GSID_SECRET.name}`]: "secret-gsid-value",
      [`${GANCHROW_SESSION_SECRET.service}:${GANCHROW_SESSION_SECRET.name}`]:
        "secret-gate-value",
    });
    const session = await loadManagerSession({ env: {}, secretReader: reader });
    expect(session.source).toBe("keychain");
    if (session.source === "none") throw new Error("expected active session");
    expect(session.cookieHeader).toBe("GSID=secret-gsid-value");
    expect(session.sessionGate).toBe("secret-gate-value");
  });

  test("falls back to Bun.env when Bun.secrets is unavailable or empty", async () => {
    const empty = await loadManagerSession({
      env: {
        GSLIVE_SESSION_ID: "env-gsid",
        GS_SESSION: "env-gate",
      },
      secretReader: null,
    });
    expect(empty.source).toBe("env");
    if (empty.source === "none") throw new Error("expected active session");
    expect(empty.cookieHeader).toBe("GSID=env-gsid");
    expect(empty.sessionGate).toBe("env-gate");

    const none = await loadManagerSession({
      env: {},
      secretReader: fakeSecrets({}),
    });
    expect(none).toEqual({ source: "none", cookieHeader: "" });
  });
});

describe("probeAction() over loopback Bun.serve", () => {
  test("sends URL/Headers/URLSearchParams and JSON bodies, parses text/html JSON, and never leaks secrets", async () => {
    const seen: Array<{
      method: string;
      contentType: string | null;
      hasCookie: boolean;
      hasGate: boolean;
      body: string;
    }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.text();
        seen.push({
          method: req.method,
          contentType: req.headers.get("content-type"),
          hasCookie: req.headers.get("cookie") === "GSID=loopback-cookie",
          hasGate: req.headers.get("x-gs-session") === "loopback-gate",
          body,
        });
        if (body.includes("getBetLogEntries")) {
          return new Response(
            '{"e":1,"r":[],"d":"Action getBetLogEntries is not permitted"}',
            {
              status: 403,
              headers: { "content-type": "text/html; charset=UTF-8" },
            },
          );
        }
        return new Response('{"r":[],"e":0,"d":""}', {
          status: 200,
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      },
    });
    try {
      const ajaxUrl = `http://127.0.0.1:${server.port}/manager-tools/ajax.php`;
      const session = {
        source: "env" as const,
        cookieHeader: "GSID=loopback-cookie",
        sessionGate: "loopback-gate",
      };

      const logRes = await probeGetBetLog("0", {
        ajaxUrl,
        session,
        encoding: "form",
      });
      expect(logRes.status).toBe("OK");
      expect(logRes.ok).toBe(true);
      expect(logRes.httpStatus).toBe(200);
      expect(logRes.bytes).toBe(21);
      expect(logRes.contentType).toBe("text/html; charset=UTF-8");
      expect(logRes.envelope).toEqual({ e: 0, r: [], d: "" });

      const entriesForm = await probeGetBetLogEntries([], {
        ajaxUrl,
        session,
        encoding: "form",
      });
      expect(entriesForm.status).toBe(NOT_PERMITTED);
      expect(entriesForm.ok).toBe(false);
      expect(entriesForm.httpStatus).toBe(403);
      expect(entriesForm.bytes).toBe(61);

      const entriesJson = await probeGetBetLogEntries(["123"], {
        ajaxUrl,
        session,
        encoding: "json",
      });
      expect(entriesJson.status).toBe(NOT_PERMITTED);
      expect(entriesJson.httpStatus).toBe(403);

      expect(seen).toEqual([
        {
          method: "POST",
          contentType: "application/x-www-form-urlencoded",
          hasCookie: true,
          hasGate: true,
          body: "action=getBetLog&betId=0&partnerId=118",
        },
        {
          method: "POST",
          contentType: "application/x-www-form-urlencoded",
          hasCookie: true,
          hasGate: true,
          body: "action=getBetLogEntries&betIds=%5B%5D",
        },
        {
          method: "POST",
          contentType: "application/json",
          hasCookie: true,
          hasGate: true,
          body: '{"action":"getBetLogEntries","betIds":["123"]}',
        },
      ]);

      const serialized = JSON.stringify(entriesJson);
      const inspected = Bun.inspect(entriesJson);
      expect(serialized).not.toContain("loopback-cookie");
      expect(serialized).not.toContain("loopback-gate");
      expect(inspected).not.toContain("loopback-cookie");
      expect(inspected).not.toContain("loopback-gate");
      expect(inspected).toContain(NOT_PERMITTED);
    } finally {
      await server.stop(true);
    }
  });

  test("fails closed when no session is configured", async () => {
    await expect(
      probeAction(
        "getBetLog",
        { betId: "0" },
        { env: {}, secretReader: fakeSecrets({}) },
      ),
    ).rejects.toBeInstanceOf(GsliveAjaxSessionError);
  });

  test("emits performance.now timing and Bun.hash envelope fingerprint without secrets", async () => {
    const logs: string[] = [];
    const body =
      '{"e":1,"r":[],"d":"Action getBetLogEntries is not permitted"}';
    const expectedFp = envelopeFingerprint({
      e: 1,
      r: [],
      d: "Action getBetLogEntries is not permitted",
    });
    const res = await probeAction(
      "getBetLogEntries",
      { betIds: [] },
      {
        session: {
          source: "env",
          cookieHeader: "GSID=top-secret-cookie",
          sessionGate: "top-secret-gate",
        },
        fetchImpl: (async () =>
          new Response(body, {
            status: 403,
            headers: { "content-type": "text/html; charset=UTF-8" },
          })) as unknown as typeof fetch,
        logProbe: (line) => logs.push(line),
      },
    );
    expect(res.status).toBe(NOT_PERMITTED);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("action=getBetLogEntries");
    expect(logs[0]).toContain(`status=${NOT_PERMITTED}`);
    expect(logs[0]).toContain(`fp=${expectedFp}`);
    expect(logs[0]).toMatch(/ms=\d+\.\d/);
    expect(logs[0]).not.toContain("top-secret-cookie");
    expect(logs[0]).not.toContain("top-secret-gate");
  });
});

describe("getWarmSession()", () => {
  test("caches session across calls within TTL, survives NOT_PERMITTED, and re-probes after TTL", async () => {
    resetWarmSessionCacheForTests();
    let secretReads = 0;
    let probeCalls = 0;
    const reader: SecretReader = {
      async get({ service, name }) {
        secretReads += 1;
        if (
          `${service}:${name}` === `${GSID_SECRET.service}:${GSID_SECRET.name}`
        ) {
          return "warm-gsid";
        }
        return null;
      },
    };
    const fakeFetch = (async () => {
      probeCalls += 1;
      return new Response('{"r":[],"e":0,"d":""}', {
        status: 200,
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    }) as unknown as typeof fetch;

    expect(SESSION_TTL_MS).toBe(60_000);

    const first = await getWarmSession({
      env: {},
      secretReader: reader,
      fetchImpl: fakeFetch,
      ttlMs: 40,
    });
    const readsAfterFirst = secretReads;
    expect(probeCalls).toBe(1);
    expect(readsAfterFirst).toBeGreaterThan(0);

    const second = await getWarmSession({
      env: {},
      secretReader: reader,
      fetchImpl: fakeFetch,
      ttlMs: 40,
    });
    expect(second).toBe(first);
    expect(secretReads).toBe(readsAfterFirst);
    expect(probeCalls).toBe(1);

    // NOT_PERMITTED on an action must NOT invalidate the warm session.
    invalidateWarmSessionIfExpired(NOT_PERMITTED);
    const third = await getWarmSession({
      env: {},
      secretReader: reader,
      fetchImpl: fakeFetch,
      ttlMs: 40,
    });
    expect(third).toBe(first);
    expect(secretReads).toBe(readsAfterFirst);
    expect(probeCalls).toBe(1);

    // Advancing past TTL triggers re-read + re-probe.
    await Bun.sleep(50);
    await getWarmSession({
      env: {},
      secretReader: reader,
      fetchImpl: fakeFetch,
      ttlMs: 40,
    });
    expect(secretReads).toBeGreaterThan(readsAfterFirst);
    expect(probeCalls).toBe(2);

    // SESSION_EXPIRED invalidates the cache immediately.
    invalidateWarmSessionIfExpired("SESSION_EXPIRED");
    await getWarmSession({
      env: {},
      secretReader: reader,
      fetchImpl: fakeFetch,
      ttlMs: 60_000,
    });
    expect(probeCalls).toBe(3);

    resetWarmSessionCacheForTests();
  });

  test("collapses 10 concurrent getWarmSession calls into one keychain read and one probe", async () => {
    resetWarmSessionCacheForTests();
    let secretLookups = 0;
    let probeCalls = 0;
    const reader: SecretReader = {
      async get({ service, name }) {
        secretLookups += 1;
        await Bun.sleep(10);
        if (
          `${service}:${name}` === `${GSID_SECRET.service}:${GSID_SECRET.name}`
        ) {
          return "deduped-gsid";
        }
        return null;
      },
    };
    const fakeFetch = (async () => {
      probeCalls += 1;
      await Bun.sleep(10);
      return new Response('{"r":[],"e":0,"d":""}', {
        status: 200,
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    }) as unknown as typeof fetch;

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        getWarmSession({
          env: {},
          secretReader: reader,
          fetchImpl: fakeFetch,
          ttlMs: 60_000,
        }),
      ),
    );
    expect(probeCalls).toBe(1);
    // One resolution pass queries cookie header + GSID + gate once (3 lookups), never 30.
    expect(secretLookups).toBeLessThanOrEqual(4);
    for (const s of results) {
      expect(s).toBe(results[0]!);
    }

    resetWarmSessionCacheForTests();
  });

  test("caches SESSION_EXPIRED under a short negative TTL", async () => {
    resetWarmSessionCacheForTests();
    let probeCalls = 0;
    const fakeFetch = (async () => {
      probeCalls += 1;
      return new Response("", { status: 401 });
    }) as unknown as typeof fetch;

    expect(NEGATIVE_SESSION_TTL_MS).toBe(5_000);
    const session = {
      source: "env" as const,
      cookieHeader: "GSID=expired",
      sessionGate: "",
    };
    await getWarmSession({
      session,
      fetchImpl: fakeFetch,
      ttlMs: 60_000,
      negativeTtlMs: 40,
      jitterMs: 0,
    });
    await getWarmSession({
      session,
      fetchImpl: fakeFetch,
      ttlMs: 60_000,
      negativeTtlMs: 40,
      jitterMs: 0,
    });
    expect(probeCalls).toBe(1);

    await Bun.sleep(55);
    await getWarmSession({
      session,
      fetchImpl: fakeFetch,
      ttlMs: 60_000,
      negativeTtlMs: 40,
      jitterMs: 0,
    });
    expect(probeCalls).toBe(2);

    resetWarmSessionCacheForTests();
  });
});

test("classifies HTTP 400 UNSUPPORTED_API_VERSION separately from API_ERROR", () => {
  const nested = classify({
    httpStatus: 400,
    contentType: "application/json",
    body: '{"error":{"code":"UNSUPPORTED_API_VERSION","message":"v2 deprecated"}}',
  });
  expect(nested.status).toBe(API_VERSION_UNSUPPORTED);
  expect(nested.ok).toBe(false);
  expect(nested.error).toBe("v2 deprecated");

  const envShape = classify({
    httpStatus: 400,
    contentType: "text/html; charset=UTF-8",
    body: '{"e":2,"r":[],"d":"UNSUPPORTED_API_VERSION: upgrade to v3"}',
  });
  expect(envShape.status).toBe(API_VERSION_UNSUPPORTED);
  expect(envShape.ok).toBe(false);

  const generic400 = classify({
    httpStatus: 400,
    contentType: "application/json",
    body: '{"error":{"code":"BAD_PARAM","message":"missing betId"}}',
  });
  expect(generic400.status).toBe("API_ERROR");
});

test("ajax api version matches docs meta shape", async () => {
  const doc = await Bun.file("docs/gs-manager-contracts.md").text();
  expect(doc).toContain(`"apiVersion": ${GSLIVE_AJAX_API_VERSION}`);
});
