import { describe, expect, test } from "bun:test";

import {
  STATSCORE_KIND_API_CLIENT_DB_MISS,
  STATSCORE_KIND_API_JSON_404,
  STATSCORE_KIND_HTML_200_TRAP,
  STATSCORE_KIND_INACTIVE,
  STATSCORE_KIND_INVALID_CLIENT_ID,
  STATSCORE_KIND_OK_MOUNT,
  STATSCORE_KIND_PROXY_HTML_404,
  STATSCORE_KIND_UPSTREAM_TRANSIENT,
  createStatscoreGuardCursor,
  guardStatscoreBookedEventsResponse,
} from "../lib/statscore_booked_guard.ts";
import {
  fetchBookedEventWithGuard,
  type StatscoreBookedEventQuery,
  type StatscoreProxyHtml404Alert,
  type StatscoreShellContext,
  type StatscoreStructuredLogEntry,
} from "../lib/statscore_booked_client.ts";

const CFG: StatscoreShellContext = {
  statscoreActive: true,
  partnerId16: 118,
  statScoreIdV3U32: 42,
};
const QUERY: StatscoreBookedEventQuery = {
  baseUrl: "https://example.invalid/api/",
  clientId: 7,
  clientEventId: "evt-1",
  traceId: "trace-1",
};
const ACTIVE_JSON = JSON.stringify({
  statscoreActive: true,
  events: [{ id: 1 }],
});

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function collectLogs(): {
  logs: StatscoreStructuredLogEntry[];
  emitLog: (entry: StatscoreStructuredLogEntry) => void;
} {
  const logs: StatscoreStructuredLogEntry[] = [];
  return { logs, emitLog: (entry) => logs.push(entry) };
}

describe("fetchBookedEventWithGuard preflight", () => {
  test("inactive shell aborts before any fetch (0 network calls)", async () => {
    let calls = 0;
    const result = await fetchBookedEventWithGuard(
      { ...CFG, statscoreActive: false },
      QUERY,
      {
        fetchImpl: (async () => {
          calls += 1;
          return jsonResponse(ACTIVE_JSON);
        }) as unknown as typeof fetch,
        emitLog: () => {},
      },
    );
    expect(calls).toBe(0);
    expect(result.kind).toBe(STATSCORE_KIND_INACTIVE);
    expect(result.mountAllowed).toBe(false);
    expect(result.payload).toBeNull();
  });

  test("hideStatscore hides even when active", async () => {
    let calls = 0;
    const result = await fetchBookedEventWithGuard(
      { ...CFG, hideStatscore: true },
      QUERY,
      {
        fetchImpl: (async () => {
          calls += 1;
          return jsonResponse(ACTIVE_JSON);
        }) as unknown as typeof fetch,
        emitLog: () => {},
      },
    );
    expect(calls).toBe(0);
    expect(result.kind).toBe(STATSCORE_KIND_INACTIVE);
  });

  test("invalid client ids fail closed with a warn log and no fetch", async () => {
    for (const clientId of [0, -1, 1.5, Number.NaN]) {
      let calls = 0;
      const { logs, emitLog } = collectLogs();
      const result = await fetchBookedEventWithGuard(
        CFG,
        { ...QUERY, clientId },
        {
          fetchImpl: (async () => {
            calls += 1;
            return jsonResponse(ACTIVE_JSON);
          }) as unknown as typeof fetch,
          emitLog,
        },
      );
      expect(result.kind).toBe(STATSCORE_KIND_INVALID_CLIENT_ID);
      expect(calls).toBe(0);
      expect(logs).toHaveLength(1);
      expect(logs[0]?.event).toBe("statscore.invalid_client_id");
      expect(logs[0]?.level).toBe("warn");
    }
  });
});

describe("fetchBookedEventWithGuard outcomes", () => {
  test("200 active JSON mounts and parses the payload", async () => {
    const { logs, emitLog } = collectLogs();
    const result = await fetchBookedEventWithGuard<{
      events: { id: number }[];
    }>(CFG, QUERY, {
      fetchImpl: (async () =>
        jsonResponse(ACTIVE_JSON)) as unknown as typeof fetch,
      emitLog,
    });
    expect(result.kind).toBe(STATSCORE_KIND_OK_MOUNT);
    expect(result.mountAllowed).toBe(true);
    expect(result.payload?.events).toEqual([{ id: 1 }]);
    expect(logs).toHaveLength(0); // success silent at default sample rate 0
  });

  test("API db miss (internal_code 12) soft-falls-back with an info miss log", async () => {
    const { logs, emitLog } = collectLogs();
    const result = await fetchBookedEventWithGuard(CFG, QUERY, {
      fetchImpl: (async () =>
        jsonResponse(
          `{"internal_code":12,"message":"miss"}`,
          404,
        )) as unknown as typeof fetch,
      emitLog,
    });
    expect(result.kind).toBe(STATSCORE_KIND_API_CLIENT_DB_MISS);
    expect(result.softFallback).toBe(true);
    expect(result.internalCode).toBe(12);
    expect(logs[0]?.event).toBe("statscore.miss");
    expect(logs[0]?.level).toBe("info");
  });

  test("other API JSON 404 soft-falls-back with a warn log", async () => {
    const { logs, emitLog } = collectLogs();
    const result = await fetchBookedEventWithGuard(CFG, QUERY, {
      fetchImpl: (async () =>
        jsonResponse(`{"internal_code":7}`, 404)) as unknown as typeof fetch,
      emitLog,
    });
    expect(result.kind).toBe(STATSCORE_KIND_API_JSON_404);
    expect(result.softFallback).toBe(true);
    expect(logs[0]?.event).toBe("statscore.api_404");
  });

  test("HTML proxy 404 logs error and dispatches the alert hook exactly once", async () => {
    const { logs, emitLog } = collectLogs();
    const alerts: StatscoreProxyHtml404Alert[] = [];
    const result = await fetchBookedEventWithGuard(CFG, QUERY, {
      fetchImpl: (async () =>
        htmlResponse(
          "<html><body>404 Not Found</body></html>",
          404,
        )) as unknown as typeof fetch,
      emitLog,
      onProxyHtml404Alert: (alert) => {
        alerts.push(alert);
      },
    });
    expect(result.kind).toBe(STATSCORE_KIND_PROXY_HTML_404);
    expect(result.softFallback).toBe(false);
    expect(logs[0]?.event).toBe("statscore.proxy_html_404");
    expect(logs[0]?.level).toBe("error");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.alertCode).toBe("ALERT_STATSCORE_PROXY_HTML_404");
    expect(alerts[0]?.contentType).toContain("text/html");
    expect(alerts[0]?.sampleBytesRead).toBeGreaterThan(0);
  });

  test("HTML on 200 is a trap: blocked, no alert, no payload", async () => {
    const { logs, emitLog } = collectLogs();
    let alerted = false;
    const result = await fetchBookedEventWithGuard(CFG, QUERY, {
      fetchImpl: (async () =>
        htmlResponse(
          "<html><body>login page</body></html>",
          200,
        )) as unknown as typeof fetch,
      emitLog,
      onProxyHtml404Alert: () => {
        alerted = true;
      },
    });
    expect(result.kind).toBe(STATSCORE_KIND_HTML_200_TRAP);
    expect(result.mountAllowed).toBe(false);
    expect(alerted).toBe(false);
    expect(logs[0]?.event).toBe("statscore.html_200_trap");
  });

  test("invalid JSON on an active 200 fails closed as transient with an error log", async () => {
    const { logs, emitLog } = collectLogs();
    const result = await fetchBookedEventWithGuard(CFG, QUERY, {
      fetchImpl: (async () =>
        jsonResponse(
          `{"statscoreActive":true, broken}`,
        )) as unknown as typeof fetch,
      emitLog,
    });
    expect(result.kind).toBe(STATSCORE_KIND_UPSTREAM_TRANSIENT);
    expect(result.mountAllowed).toBe(false);
    expect(logs[0]?.event).toBe("statscore.invalid_json_200");
  });
});

describe("fetchBookedEventWithGuard retries and bounds", () => {
  test("500 then 200: retries once with a warn log, then mounts", async () => {
    const { logs, emitLog } = collectLogs();
    let calls = 0;
    const result = await fetchBookedEventWithGuard(CFG, QUERY, {
      fetchImpl: (async () => {
        calls += 1;
        return calls === 1
          ? jsonResponse(`{"error":"down"}`, 500)
          : jsonResponse(ACTIVE_JSON);
      }) as unknown as typeof fetch,
      emitLog,
    });
    expect(calls).toBe(2);
    expect(result.mountAllowed).toBe(true);
    expect(logs.map((l) => l.event)).toEqual(["statscore.transient_retry"]);
  });

  test("persistent 429 exhausts retries (3 attempts) as transient", async () => {
    const { logs, emitLog } = collectLogs();
    let calls = 0;
    const result = await fetchBookedEventWithGuard(CFG, QUERY, {
      fetchImpl: (async () => {
        calls += 1;
        return jsonResponse(`{"error":"slow down"}`, 429);
      }) as unknown as typeof fetch,
      emitLog,
    });
    expect(calls).toBe(3);
    expect(result.kind).toBe(STATSCORE_KIND_UPSTREAM_TRANSIENT);
    expect(logs.map((l) => l.event)).toEqual([
      "statscore.transient_retry",
      "statscore.transient_retry",
      "statscore.transient_exhausted",
    ]);
  });

  test("transport throw exhausts retries as 504 transient", async () => {
    const { logs, emitLog } = collectLogs();
    let calls = 0;
    const result = await fetchBookedEventWithGuard(CFG, QUERY, {
      fetchImpl: (async () => {
        calls += 1;
        throw new Error("network down");
      }) as unknown as typeof fetch,
      emitLog,
    });
    expect(calls).toBe(3);
    expect(result.kind).toBe(STATSCORE_KIND_UPSTREAM_TRANSIENT);
    expect(result.httpStatus).toBe(504);
    expect(logs[logs.length - 1]?.event).toBe("statscore.transient_exhausted");
  });

  test("mid-stream body error is treated as transport and retried", async () => {
    const { logs, emitLog } = collectLogs();
    let calls = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(ACTIVE_JSON.slice(0, 10)));
        controller.error(new Error("stream reset"));
      },
    });
    const result = await fetchBookedEventWithGuard(CFG, QUERY, {
      fetchImpl: (async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return jsonResponse(ACTIVE_JSON);
      }) as unknown as typeof fetch,
      emitLog,
    });
    expect(calls).toBe(2);
    expect(result.mountAllowed).toBe(true);
    expect(logs[0]?.event).toBe("statscore.transient_retry");
  });

  test("scratch truncation on an active 200 still parses the full payload via clone", async () => {
    const bigBody = JSON.stringify({
      statscoreActive: true,
      events: Array.from({ length: 50 }, (_, i) => ({
        id: i,
        pad: "x".repeat(40),
      })),
    });
    expect(bigBody.length).toBeGreaterThan(2048);
    const result = await fetchBookedEventWithGuard<{ events: unknown[] }>(
      CFG,
      QUERY,
      {
        fetchImpl: (async () =>
          jsonResponse(bigBody)) as unknown as typeof fetch,
        scratchBuffer: new Uint8Array(64),
        emitLog: () => {},
      },
    );
    expect(result.mountAllowed).toBe(true);
    expect(result.payload?.events).toHaveLength(50);
  });
});

describe("guardStatscoreBookedEventsResponse direct classification", () => {
  const classify = (
    status: number,
    body: string,
    contentType: string | null = null,
  ) =>
    guardStatscoreBookedEventsResponse(
      CFG,
      7,
      status,
      contentType,
      new TextEncoder().encode(body),
      createStatscoreGuardCursor(),
    );

  test("empty body falls back to content-type for HTML detection", () => {
    expect(classify(404, "", "text/html").kind).toBe(
      STATSCORE_KIND_PROXY_HTML_404,
    );
    expect(classify(404, "").kind).toBe(STATSCORE_KIND_API_JSON_404);
  });

  test("429 and 5xx are retryable transients regardless of body", () => {
    const limited = classify(429, ACTIVE_JSON);
    expect(limited.kind).toBe(STATSCORE_KIND_UPSTREAM_TRANSIENT);
    expect(limited.retryable).toBe(true);
    expect(classify(503, ACTIVE_JSON).retryable).toBe(true);
  });
});
