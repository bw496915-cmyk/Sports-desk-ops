/**
 * @file tests/dev_dashboard_companion_proxy.test.ts
 * @description Focused regression suite for the :4022 dev dashboard's read-only companion
 * :4020 graph proxy: /api/graph/summary exists and preserves its query string,
 * /api/graph/stream survives the 1.5s JSON probe timeout, and mutating verbs are never
 * forwarded. Uses an ephemeral mock companion; no live :4020 daemon is required.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import {
  type DashboardServerHandle,
  startDashboardServer,
} from "../scripts/dev_dashboard.ts";

interface CompanionHit {
  readonly method: string;
  readonly path: string;
  readonly search: string;
}

let companion: Server<undefined>;
let handle: DashboardServerHandle;
const hits: CompanionHit[] = [];

function dashboardUrl(path: string): URL {
  return new URL(path, handle.url);
}

beforeAll(() => {
  companion = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      hits.push({
        method: req.method,
        path: url.pathname,
        search: url.search,
      });
      if (url.pathname === "/api/graph/summary") {
        return Response.json({
          success: true,
          path: url.pathname,
          probe: url.searchParams.get("probe"),
        });
      }
      if (url.pathname === "/api/graph/stream") {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let closed = false;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder();
            controller.enqueue(
              encoder.encode('event: summary\ndata: {"chunk":1}\n\n'),
            );
            timer = setTimeout(() => {
              if (!closed) {
                controller.enqueue(
                  encoder.encode('event: ping\ndata: {"chunk":2}\n\n'),
                );
                controller.close();
              }
            }, 1_800);
          },
          cancel() {
            closed = true;
            if (timer !== undefined) clearTimeout(timer);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
          },
        });
      }
      return Response.json({ error: "Not Found" }, { status: 404 });
    },
  });

  const companionPort = companion.port;
  if (companionPort === undefined) {
    throw new Error("mock companion server did not bind a port");
  }
  const previousOrigin = Bun.env.SPORTSDESK_API_ORIGIN;
  Bun.env.SPORTSDESK_API_ORIGIN = `http://127.0.0.1:${companionPort}`;
  try {
    handle = startDashboardServer({
      port: 0,
      hostname: "127.0.0.1",
      watchFiles: false,
      development: false,
    });
  } finally {
    if (previousOrigin === undefined) delete Bun.env.SPORTSDESK_API_ORIGIN;
    else Bun.env.SPORTSDESK_API_ORIGIN = previousOrigin;
  }
});

afterAll(() => {
  handle?.stop(true);
  companion?.stop(true);
});

describe("dev dashboard companion graph proxy", () => {
  test("GET /api/graph/summary proxies to :4020 with the query string intact", async () => {
    const res = await fetch(dashboardUrl("/api/graph/summary?probe=1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = (await res.json()) as {
      readonly success?: boolean;
      readonly path?: string;
      readonly probe?: string | null;
    };
    expect(body.success).toBe(true);
    expect(body.path).toBe("/api/graph/summary");
    expect(body.probe).toBe("1");
    expect(
      hits.some(
        (hit) => hit.path === "/api/graph/summary" && hit.search === "?probe=1",
      ),
    ).toBe(true);
  });

  test("GET /api/graph/stream keeps its SSE connection open beyond the 1.5s JSON timeout", async () => {
    const res = await fetch(dashboardUrl("/api/graph/stream"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();

    const decoder = new TextDecoder();
    let collected = "";
    const startedAt = Date.now();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeGreaterThanOrEqual(1_700);
    expect(collected).toContain('"chunk":1');
    expect(collected).toContain('"chunk":2');
  }, 15_000);

  test("mutating requests to graph routes are never forwarded to :4020", async () => {
    const before = hits.length;
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await fetch(dashboardUrl("/api/graph/summary"), {
        method,
        headers: { "Content-Type": "application/json" },
        body: method === "DELETE" ? undefined : JSON.stringify({ probe: 1 }),
      });
      expect(res.status).toBe(503);
      const body = (await res.json()) as {
        readonly daemon4020Online?: boolean;
      };
      expect(body.daemon4020Online).toBe(false);
    }
    const after = hits.slice(before);
    expect(
      after.some((hit) => hit.method !== "GET" && hit.method !== "HEAD"),
    ).toBe(false);
    expect(after.length).toBe(0);
  });

  test("reports an honest 503 when the companion is offline", async () => {
    const probe = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 204 }),
    });
    const closedPort = probe.port;
    probe.stop(true);
    if (closedPort === undefined) {
      throw new Error("could not reserve a closed port");
    }

    const previousOrigin = Bun.env.SPORTSDESK_API_ORIGIN;
    Bun.env.SPORTSDESK_API_ORIGIN = `http://127.0.0.1:${closedPort}`;
    let offlineHandle: DashboardServerHandle | undefined;
    try {
      offlineHandle = startDashboardServer({
        port: 0,
        hostname: "127.0.0.1",
        watchFiles: false,
        development: false,
      });
      const res = await fetch(new URL("/api/graph/summary", offlineHandle.url));
      expect(res.status).toBe(503);
      const body = (await res.json()) as {
        readonly daemon4020Online?: boolean;
        readonly error?: string;
      };
      expect(body.daemon4020Online).toBe(false);
      expect(body.error).toContain("/api/graph/summary");
    } finally {
      offlineHandle?.stop(true);
      if (previousOrigin === undefined) delete Bun.env.SPORTSDESK_API_ORIGIN;
      else Bun.env.SPORTSDESK_API_ORIGIN = previousOrigin;
    }
  });
});
