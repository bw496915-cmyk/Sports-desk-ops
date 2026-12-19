import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { resolve } from "node:path";

import {
  API_VERSION_UNSUPPORTED,
  NOT_PERMITTED,
  probeAction,
  resetWarmSessionCacheForTests,
} from "../lib/gslive_ajax_probe.ts";
import { SSE_RING_CAPACITY, resetSseRingForTests } from "../lib/gslive_sse.ts";
import {
  DEFAULT_MAX_BODY_BYTES,
  EffectTierPolicyError,
  GSLIVE_AJAX_API_VERSION,
  MCP_SERVER_VERSION,
  assertEffectTierPermitted,
  createGsliveAjaxMcpServer,
  handleGsliveAjaxMcpHttp,
  replaySince,
  resetLastProbeStatusForTests,
  sseEvent,
  startGsliveAjaxHttpServer,
  type GsliveAjaxMcpOptions,
} from "../scripts/mcp_gslive_ajax_server.ts";

async function waitForSseTokens(
  stream: ReadableStream<Uint8Array>,
  tokens: readonly string[],
  timeoutMs = 2_000,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let buf = "";
  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      const readPromise = reader.read();
      const timeoutPromise = new Promise<{ done: true; value: undefined }>(
        (resolve) =>
          setTimeout(
            () => resolve({ done: true, value: undefined }),
            remaining,
          ),
      );
      const { value, done } = await Promise.race([readPromise, timeoutPromise]);
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (tokens.every((token) => buf.includes(token))) {
        return buf;
      }
    }
    return buf;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function connectedClient(
  options: GsliveAjaxMcpOptions = {},
): Promise<Client> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await createGsliveAjaxMcpServer(options).connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

describe("gslive ajax read-only MCP server", () => {
  test("lists exactly probe_getBetLog and probe_getBetLogEntries as read-only tools", async () => {
    const client = await connectedClient();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "probe_getBetLog",
      "probe_getBetLogEntries",
    ]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      });
      const inputKeys = Object.keys(tool.inputSchema.properties ?? {});
      for (const forbidden of [
        "action",
        "cookie",
        "cookieHeader",
        "xGsSession",
        "ajaxUrl",
        "url",
      ]) {
        expect(inputKeys).not.toContain(forbidden);
      }
    }
    await client.close();
  });

  test("effect-tier policy refuses write or allowWrite tools fail-closed", () => {
    expect(() =>
      assertEffectTierPermitted({
        toolName: "cancelBet",
        effectTier: "write",
        allowWrite: false,
      }),
    ).toThrow(EffectTierPolicyError);
    expect(() =>
      assertEffectTierPermitted({
        toolName: "probe_getBetLog",
        effectTier: "read_only",
        allowWrite: true,
      }),
    ).toThrow(EffectTierPolicyError);
  });

  test("surfaces 200 OK and 403 NOT_PERMITTED verbatim without swallowing", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.text();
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
    const client = await connectedClient({
      probeOptions: {
        ajaxUrl: `http://127.0.0.1:${server.port}/manager-tools/ajax.php`,
        session: {
          source: "env",
          cookieHeader: "GSID=mcp-loopback-cookie",
          sessionGate: "mcp-loopback-gate",
        },
      },
    });
    try {
      const okCall = await client.callTool({
        name: "probe_getBetLog",
        arguments: { betId: "0", partnerId: "118", encoding: "form" },
      });
      expect(okCall.isError).toBe(false);
      expect(okCall.structuredContent).toMatchObject({
        action: "getBetLog",
        encoding: "form",
        httpStatus: 200,
        contentType: "text/html; charset=UTF-8",
        bytes: 21,
        status: "OK",
        ok: true,
        envelope: { e: 0, r: [], d: "" },
        error: null,
        effectTier: "read_only",
      });

      const deniedCall = await client.callTool({
        name: "probe_getBetLogEntries",
        arguments: { betIds: [], encoding: "json" },
      });
      expect(deniedCall.isError).toBe(false);
      expect(deniedCall.structuredContent).toMatchObject({
        action: "getBetLogEntries",
        encoding: "json",
        httpStatus: 403,
        contentType: "text/html; charset=UTF-8",
        bytes: 61,
        status: NOT_PERMITTED,
        ok: false,
        envelope: {
          e: 1,
          r: [],
          d: "Action getBetLogEntries is not permitted",
        },
        error: "Action getBetLogEntries is not permitted",
        effectTier: "read_only",
        mcpServerVersion: MCP_SERVER_VERSION,
        ajaxApiVersion: GSLIVE_AJAX_API_VERSION,
      });

      expect(client.getServerVersion()?.version).toBe(MCP_SERVER_VERSION);

      const wireText = JSON.stringify(deniedCall);
      expect(wireText).not.toContain("mcp-loopback-cookie");
      expect(wireText).not.toContain("mcp-loopback-gate");
    } finally {
      await client.close();
      await server.stop(true);
    }
  });

  test("returns isError=true when no manager session is configured", async () => {
    resetWarmSessionCacheForTests();
    const client = await connectedClient({
      probeOptions: {
        env: {},
        secretReader: {
          async get() {
            return null;
          },
        },
      },
    });
    const res = await client.callTool({
      name: "probe_getBetLog",
      arguments: {},
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("No GSLive manager session");
    await client.close();
  });

  test("HTTP mode enforces Origin validation, serves /healthz, /mcp, SSE replay and heartbeat", async () => {
    resetLastProbeStatusForTests();
    resetSseRingForTests();
    let mode: "normal" | "unsupported" = "normal";
    const upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.text();
        if (mode === "unsupported") {
          return new Response(
            '{"error":{"code":"UNSUPPORTED_API_VERSION","message":"upgrade to v3"}}',
            {
              status: 400,
              headers: { "content-type": "application/json" },
            },
          );
        }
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
    const httpServer = startGsliveAjaxHttpServer({
      port: 0,
      heartbeatMs: 80,
      development: false,
      probeOptions: {
        ajaxUrl: `http://127.0.0.1:${upstream.port}/manager-tools/ajax.php`,
        session: {
          source: "env",
          cookieHeader: "GSID=http-loopback-cookie",
          sessionGate: "http-loopback-gate",
        },
        logProbe: null,
      },
    });
    const base = `http://127.0.0.1:${httpServer.port}`;
    const abort = new AbortController();
    const client = new Client({ name: "http-test", version: "1.0.0" });
    try {
      const health = await fetch(new URL("/healthz", base));
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({
        ok: true,
        mcpServerVersion: MCP_SERVER_VERSION,
        ajaxApiVersion: GSLIVE_AJAX_API_VERSION,
      });

      // DNS-rebinding Origin guard on /mcp and /events
      const evilMcp = await fetch(new URL("/mcp", base), {
        method: "POST",
        headers: { origin: "https://evil.com" },
      });
      expect(evilMcp.status).toBe(403);
      expect(await evilMcp.json()).toEqual({
        error: { code: "FORBIDDEN_ORIGIN" },
      });
      const evilEvents = await fetch(new URL("/events", base), {
        headers: { origin: "https://evil.com" },
      });
      expect(evilEvents.status).toBe(403);
      const emptyOriginMcp = await fetch(new URL("/mcp", base), {
        method: "POST",
        headers: { origin: "" },
      });
      expect(emptyOriginMcp.status).toBe(403);
      expect(await emptyOriginMcp.json()).toEqual({
        error: { code: "FORBIDDEN_ORIGIN" },
      });
      const emptyOriginEvents = await fetch(new URL("/events", base), {
        headers: { origin: "" },
      });
      expect(emptyOriginEvents.status).toBe(403);

      // Verify Blob SSE frame helper + UUIDv7 IDs + ring replay
      const first = sseEvent("ready", { step: 1 });
      const second = sseEvent("probe", { step: 2 });
      expect(first.frame).toBeInstanceOf(Blob);
      expect(first.frame.type).toContain("text/event-stream");
      expect(await first.frame.text()).toBe(
        `id: ${first.id}\nevent: ready\ndata: {"step":1}\n\n`,
      );
      expect(replaySince(first.id).map((e) => e.id)).toEqual([second.id]);
      expect(replaySince("missing-id")).toEqual([]);
      expect(replaySince(null)).toEqual([]);

      // Verify Streamable HTTP /mcp initialize + NOT_PERMITTED round-trip (no Origin header)
      const transport = new StreamableHTTPClientTransport(
        new URL("/mcp", base),
      );
      await client.connect(transport);
      expect(client.getServerVersion()?.version).toBe(MCP_SERVER_VERSION);
      const res = await client.callTool({
        name: "probe_getBetLogEntries",
        arguments: { betIds: [], encoding: "form" },
      });
      expect(res.isError).toBe(false);
      expect(res.structuredContent).toMatchObject({
        status: NOT_PERMITTED,
        httpStatus: 403,
        mcpServerVersion: MCP_SERVER_VERSION,
        ajaxApiVersion: GSLIVE_AJAX_API_VERSION,
      });

      // Verify SSE retry:, Last-Event-ID replay, event: ready, and : ping via poll helper
      const sseRes = await fetch(new URL("/events", base), {
        headers: { "last-event-id": first.id, origin: base },
        signal: abort.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const received = await waitForSseTokens(
        sseRes.body!,
        ["retry: 3000", `id: ${second.id}`, "event: ready", ": ping"],
        2_000,
      );
      expect(received).toContain("retry: 3000\n\n");
      expect(received).toContain(
        `id: ${second.id}\nevent: probe\ndata: {"step":2}\n\n`,
      );
      expect(received.indexOf("retry: 3000")).toBeLessThan(
        received.indexOf(`id: ${second.id}`),
      );
      expect(received.indexOf(`id: ${second.id}`)).toBeLessThan(
        received.indexOf("event: ready"),
      );
      expect(received).toContain(": ping");

      // Verify API_VERSION_UNSUPPORTED flips /healthz degraded flag
      mode = "unsupported";
      const badVer = await client.callTool({
        name: "probe_getBetLog",
        arguments: { betId: "0", encoding: "json" },
      });
      expect(badVer.structuredContent).toMatchObject({
        status: API_VERSION_UNSUPPORTED,
        ok: false,
        httpStatus: 400,
      });
      const degradedHealth = await fetch(new URL("/healthz", base));
      expect(await degradedHealth.json()).toEqual({
        ok: false,
        mcpServerVersion: MCP_SERVER_VERSION,
        ajaxApiVersion: GSLIVE_AJAX_API_VERSION,
        degraded: "ajax_api_version",
      });
    } finally {
      abort.abort();
      await client.close();
      await httpServer.stop(true);
      await upstream.stop(true);
      resetLastProbeStatusForTests();
      resetSseRingForTests();
    }
  });

  test("SSE ring buffer evicts entries beyond capacity", () => {
    resetSseRingForTests();
    const first = sseEvent("e", { i: 0 });
    for (let i = 1; i <= SSE_RING_CAPACITY; i += 1) {
      sseEvent("e", { i });
    }
    expect(replaySince(first.id)).toEqual([]);
    resetSseRingForTests();
  });

  test("repo .mcp.json registers stdio and http gslive-ajax-probe plus linepros-bet-history", async () => {
    const cfg = (await Bun.file(".mcp.json").json()) as {
      mcpServers?: Record<
        string,
        {
          type?: string;
          url?: string;
          command?: string;
          args?: string[];
          cwd?: string;
          env?: Record<string, string>;
        }
      >;
    };
    expect(cfg.mcpServers?.["gslive-ajax-probe"]).toEqual({
      command: "bun",
      args: ["run", "scripts/mcp_gslive_ajax_server.ts"],
      cwd: resolve(import.meta.dir, ".."),
      env: { MCP_TRANSPORT: "stdio" },
    });
    expect(cfg.mcpServers?.["gslive-ajax-probe-http"]).toEqual({
      command: "bun",
      args: ["--hot", "scripts/mcp_gslive_ajax_server.ts"],
      cwd: resolve(import.meta.dir, ".."),
      env: { MCP_TRANSPORT: "http", MCP_PORT: "8788" },
    });
    expect(cfg.mcpServers?.["linepros-bet-history"]).toEqual({
      type: "http",
      url: "http://127.0.0.1:8790/mcp",
    });
  });

  test("rejects oversized POST /mcp bodies with 413 before full buffering", async () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(1_048_576);
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64).fill(0x61);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 100) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request("http://127.0.0.1:8788/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
    });
    const res = await handleGsliveAjaxMcpHttp(req, { maxBodyBytes: 128 });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: { code: "PAYLOAD_TOO_LARGE" },
    });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(10);

    const server = startGsliveAjaxHttpServer({ port: 0, maxBodyBytes: 128 });
    try {
      const httpRes = await fetch(
        new URL("/mcp", `http://127.0.0.1:${server.port}`),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "x".repeat(256),
        },
      );
      expect(httpRes.status).toBe(413);
      expect(await httpRes.json()).toEqual({
        error: { code: "PAYLOAD_TOO_LARGE" },
      });
    } finally {
      await server.stop(true);
    }
  });

  test("fails closed on non-loopback binds without SPORTSDESK_ADMIN_TOKEN and protects routes with Bearer auth", async () => {
    expect(() =>
      startGsliveAjaxHttpServer({
        hostname: "0.0.0.0",
        port: 0,
        resolveAuthToken: () => "",
      }),
    ).toThrow(/SPORTSDESK_ADMIN_TOKEN/);

    const token = "gslive-test-admin-token";
    const server = startGsliveAjaxHttpServer({
      hostname: "127.0.0.1",
      port: 0,
      requireAuth: true,
      resolveAuthToken: () => token,
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      for (const path of ["/healthz", "/events"]) {
        expect((await fetch(new URL(path, base))).status).toBe(401);
        expect(
          (
            await fetch(new URL(path, base), {
              headers: { authorization: "Bearer wrong-token" },
            })
          ).status,
        ).toBe(401);
      }
      expect(
        (await fetch(new URL("/mcp", base), { method: "POST" })).status,
      ).toBe(401);

      const healthOk = await fetch(new URL("/healthz", base), {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(healthOk.status).toBe(200);

      const abort = new AbortController();
      const eventsOk = await fetch(new URL("/events", base), {
        headers: { authorization: `Bearer ${token}` },
        signal: abort.signal,
      });
      expect(eventsOk.status).toBe(200);
      abort.abort();
      await eventsOk.body?.cancel().catch(() => {});
    } finally {
      await server.stop(true);
    }
  });

  test("hides raw err.message on HTTP 500 when development defaults to false", async () => {
    let startupChecked = false;
    const server = startGsliveAjaxHttpServer({
      hostname: "127.0.0.1",
      port: 0,
      requireAuth: true,
      resolveAuthToken: () => {
        if (!startupChecked) {
          startupChecked = true;
          return "tok";
        }
        throw new Error("TOP_SECRET_INTERNAL_STACK_LEAK");
      },
    });
    try {
      const res = await fetch(
        new URL("/healthz", `http://127.0.0.1:${server.port}`),
      );
      expect(res.status).toBe(500);
      const bodyText = await res.text();
      expect(bodyText).not.toContain("TOP_SECRET_INTERNAL_STACK_LEAK");
      expect(JSON.parse(bodyText)).toEqual({ error: { code: "INTERNAL" } });
    } finally {
      await server.stop(true);
    }
  });

  test("probeAction rejects disallowed ajaxUrl before sending cookies or x-gs-session", async () => {
    let fetchCalled = false;
    const spyFetch = (async () => {
      fetchCalled = true;
      return new Response('{"e":0,"r":[],"d":""}', { status: 200 });
    }) as unknown as typeof fetch;

    for (const badUrl of [
      "https://evil.example/manager-tools/ajax.php",
      "https://plive.sportswidgets.pro.evil.com/manager-tools/ajax.php",
      "http://plive.sportswidgets.pro/manager-tools/ajax.php",
      "https://plive.sportswidgets.pro/other.php",
      "https://user:pass@plive.sportswidgets.pro/manager-tools/ajax.php",
      "http://localhost@evil.example/manager-tools/ajax.php",
    ]) {
      await expect(
        probeAction(
          "getBetLog",
          { betId: "0" },
          {
            ajaxUrl: badUrl,
            session: {
              source: "env",
              cookieHeader: "GSID=never-exfil",
              sessionGate: "gate-never-exfil",
            },
            fetchImpl: spyFetch,
          },
        ),
      ).rejects.toThrow(/allowlist|credentials/);
    }
    expect(fetchCalled).toBe(false);
  });
});
