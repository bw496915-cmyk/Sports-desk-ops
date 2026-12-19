#!/usr/bin/env bun
/**
 * @file scripts/mcp_gslive_ajax_server.ts
 * @description Read-only MCP server registering `probe_getBetLog` and
 * `probe_getBetLogEntries` over `lib/gslive_ajax_probe.ts`, guarded by an explicit
 * effect-tier policy layer (`read_only` only; write actions are refused fail-closed).
 *
 * Kept separate from `lib/sportsdesk_mcp_server.ts` so `workers/desk-mcp` stays pure
 * (zero filesystem, keychain, or upstream network access) and preserves its 8-tool parity gate.
 *
 * Transports (`MCP_TRANSPORT`):
 *   - `stdio` (default): `bun run scripts/mcp_gslive_ajax_server.ts`
 *     (`bun --watch` restarts the process and drops the pipe; reconnect required.)
 *   - `http`: `MCP_TRANSPORT=http MCP_PORT=8788 bun --hot scripts/mcp_gslive_ajax_server.ts`
 *     (serves `/mcp` Streamable HTTP, `/events` SSE with 15s `: ping` heartbeat, and `/healthz`
 *     with `idleTimeout: 255`; `--hot` reloads routes without dropping open HTTP listeners.)
 *
 * Classification honesty: a classified HTTP 403 permission denial (`NOT_PERMITTED`) is
 * returned intact via `structuredContent` + `content` (`ok: false`, `status: "NOT_PERMITTED"`,
 * `httpStatus: 403`, `envelope`) rather than being swallowed or collapsed into `SESSION_EXPIRED`.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  API_VERSION_UNSUPPORTED,
  DEFAULT_GSLIVE_PARTNER_ID,
  GSLIVE_AJAX_API_VERSION,
  GsliveAjaxSessionError,
  NOT_PERMITTED,
  getWarmSession,
  invalidateWarmSessionIfExpired,
  probeGetBetLog,
  probeGetBetLogEntries,
  type AjaxBodyEncoding,
  type AjaxProbeResult,
  type AjaxProbeStatus,
  type AjaxReadOnlyAction,
  type GetWarmSessionOptions,
  type ProbeActionOptions,
} from "../lib/gslive_ajax_probe.ts";
import {
  SSE_RETRY_MS,
  formatSseEntry,
  replaySince,
  sseEvent,
} from "../lib/gslive_sse.ts";

export { GSLIVE_AJAX_API_VERSION, replaySince, sseEvent };

let lastProbeStatus: AjaxProbeStatus | null = null;

/** Reset cached last probe status (for test isolation). */
export function resetLastProbeStatusForTests(): void {
  lastProbeStatus = null;
}

export const MCP_SERVER_VERSION = "1.1.0" as const;

/** Comfortably under Bun's 255s `idleTimeout` and common proxy read timeouts. */
export const DEFAULT_SSE_HEARTBEAT_MS = 15_000 as const;

/** Maximum accepted `POST /mcp` request body size (1 MiB), enforced while streaming. */
export const DEFAULT_MAX_BODY_BYTES = 1_048_576 as const;

export type EffectTier = "read_only" | "write";

export interface AjaxToolPolicy {
  readonly toolName: string;
  readonly action: AjaxReadOnlyAction;
  readonly effectTier: EffectTier;
  readonly allowWrite: boolean;
}

export class EffectTierPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EffectTierPolicyError";
  }
}

export const GSLIVE_AJAX_TOOL_POLICIES = {
  probe_getBetLog: {
    toolName: "probe_getBetLog",
    action: "getBetLog",
    effectTier: "read_only",
    allowWrite: false,
  },
  probe_getBetLogEntries: {
    toolName: "probe_getBetLogEntries",
    action: "getBetLogEntries",
    effectTier: "read_only",
    allowWrite: false,
  },
} as const satisfies Readonly<Record<string, AjaxToolPolicy>>;

/** Effect-tier gate: only `read_only` tools with `allowWrite: false` may run. */
export function assertEffectTierPermitted(policy: {
  readonly toolName: string;
  readonly effectTier: EffectTier;
  readonly allowWrite: boolean;
}): void {
  if (policy.effectTier !== "read_only" || policy.allowWrite) {
    throw new EffectTierPolicyError(
      `Tool ${policy.toolName} refused by effect-tier policy (tier=${policy.effectTier}, allowWrite=${String(policy.allowWrite)})`,
    );
  }
}

export const PROBE_GET_BET_LOG_INPUT = {
  betId: z
    .string()
    .min(1)
    .optional()
    .describe('Bet ID to probe (default "0" — empty control check)'),
  partnerId: z
    .string()
    .min(1)
    .optional()
    .describe('Partner ID (default "118")'),
  encoding: z
    .enum(["form", "json"])
    .optional()
    .describe('Request encoding: "form" (default) or "json"'),
};

export const PROBE_GET_BET_LOG_ENTRIES_INPUT = {
  betIds: z
    .array(z.string())
    .optional()
    .describe("Bet IDs array to probe (default [] — read-only empty check)"),
  encoding: z
    .enum(["form", "json"])
    .optional()
    .describe('Request encoding: "form" (default) or "json"'),
};

export const PROBE_OUTPUT_SCHEMA = {
  action: z.string(),
  encoding: z.enum(["form", "json"]),
  url: z.string(),
  httpStatus: z.number().int().nullable(),
  contentType: z.string().nullable(),
  bytes: z.number().int(),
  cfMitigated: z.string().nullable(),
  status: z.enum([
    "OK",
    NOT_PERMITTED,
    API_VERSION_UNSUPPORTED,
    "SESSION_EXPIRED",
    "CHALLENGE",
    "FORBIDDEN",
    "THROTTLED",
    "SERVER_ERROR",
    "INVALID_JSON",
    "API_ERROR",
    "UNREACHABLE",
  ]),
  ok: z.boolean(),
  envelope: z
    .object({
      e: z.unknown(),
      r: z.unknown(),
      d: z.string().nullable(),
    })
    .nullable(),
  error: z.string().nullable(),
  latencyMs: z.number(),
  checkedAt: z.string(),
  effectTier: z.literal("read_only"),
  mcpServerVersion: z.string(),
  ajaxApiVersion: z.number().int(),
};

export interface GsliveAjaxMcpOptions {
  readonly probeOptions?: GetWarmSessionOptions;
  readonly getBetLog?: (
    betId: string,
    options: ProbeActionOptions & { readonly partnerId?: string },
  ) => Promise<AjaxProbeResult>;
  readonly getBetLogEntries?: (
    betIds: readonly string[],
    options: ProbeActionOptions,
  ) => Promise<AjaxProbeResult>;
}

const DEFAULT_STDERR_LOGGER = (line: string): void => {
  console.error(line);
};

function toProbeToolResult(
  policy: AjaxToolPolicy,
  result: AjaxProbeResult,
): CallToolResult {
  const payload = {
    action: result.action,
    encoding: result.encoding,
    url: result.url,
    httpStatus: result.httpStatus,
    contentType: result.contentType,
    bytes: result.bytes,
    cfMitigated: result.cfMitigated,
    status: result.status,
    ok: result.ok,
    envelope: result.envelope,
    error: result.error,
    latencyMs: result.latencyMs,
    checkedAt: result.checkedAt,
    effectTier: policy.effectTier,
    mcpServerVersion: MCP_SERVER_VERSION,
    ajaxApiVersion: GSLIVE_AJAX_API_VERSION,
  };
  return {
    isError: false,
    structuredContent: payload,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

function toErrorResult(error: unknown): CallToolResult {
  if (
    error instanceof GsliveAjaxSessionError ||
    error instanceof EffectTierPolicyError
  ) {
    return {
      isError: true,
      content: [{ type: "text", text: error.message }],
    };
  }
  throw error;
}

async function resolveProbeOptions(
  options: GsliveAjaxMcpOptions,
  encoding: AjaxBodyEncoding | undefined,
): Promise<ProbeActionOptions> {
  const base: GetWarmSessionOptions = {
    logProbe: DEFAULT_STDERR_LOGGER,
    ...options.probeOptions,
    ...(encoding === undefined ? {} : { encoding }),
  };
  if (base.session !== undefined) return base;
  const session = await getWarmSession(base);
  return { ...base, session };
}

export async function runProbeGetBetLogTool(
  input: {
    readonly betId?: string | undefined;
    readonly partnerId?: string | undefined;
    readonly encoding?: AjaxBodyEncoding | undefined;
  },
  options: GsliveAjaxMcpOptions = {},
): Promise<CallToolResult> {
  const policy = GSLIVE_AJAX_TOOL_POLICIES.probe_getBetLog;
  try {
    assertEffectTierPermitted(policy);
    const probeOpts = await resolveProbeOptions(options, input.encoding);
    const run = options.getBetLog ?? probeGetBetLog;
    const result = await run(input.betId ?? "0", {
      ...probeOpts,
      partnerId: input.partnerId ?? DEFAULT_GSLIVE_PARTNER_ID,
    });
    lastProbeStatus = result.status;
    invalidateWarmSessionIfExpired(result.status);
    return toProbeToolResult(policy, result);
  } catch (error) {
    return toErrorResult(error);
  }
}

export async function runProbeGetBetLogEntriesTool(
  input: {
    readonly betIds?: readonly string[] | undefined;
    readonly encoding?: AjaxBodyEncoding | undefined;
  },
  options: GsliveAjaxMcpOptions = {},
): Promise<CallToolResult> {
  const policy = GSLIVE_AJAX_TOOL_POLICIES.probe_getBetLogEntries;
  try {
    assertEffectTierPermitted(policy);
    const probeOpts = await resolveProbeOptions(options, input.encoding);
    const run = options.getBetLogEntries ?? probeGetBetLogEntries;
    const result = await run(input.betIds ?? [], probeOpts);
    lastProbeStatus = result.status;
    invalidateWarmSessionIfExpired(result.status);
    return toProbeToolResult(policy, result);
  } catch (error) {
    return toErrorResult(error);
  }
}

export function createGsliveAjaxMcpServer(
  options: GsliveAjaxMcpOptions = {},
): McpServer {
  const server = new McpServer({
    name: "gslive-ajax-probe",
    version: MCP_SERVER_VERSION,
    title: "GSLive ajax.php read-only probe",
  });

  const readOnlyAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  } as const;

  server.registerTool(
    "probe_getBetLog",
    {
      title: "Probe getBetLog (read-only)",
      description:
        "Run a read-only POST /manager-tools/ajax.php action=getBetLog probe. Parses JSON envelopes even when labeled text/html and surfaces classification (OK, NOT_PERMITTED, SESSION_EXPIRED, CHALLENGE, etc.) without swallowing errors.",
      inputSchema: PROBE_GET_BET_LOG_INPUT,
      outputSchema: PROBE_OUTPUT_SCHEMA,
      annotations: {
        title: "Probe getBetLog",
        ...readOnlyAnnotations,
      },
    },
    (input) => runProbeGetBetLogTool(input, options),
  );

  server.registerTool(
    "probe_getBetLogEntries",
    {
      title: "Probe getBetLogEntries (read-only)",
      description:
        "Run a read-only POST /manager-tools/ajax.php action=getBetLogEntries probe. HTTP 403 permission denials surface intact as status=NOT_PERMITTED (distinct from SESSION_EXPIRED).",
      inputSchema: PROBE_GET_BET_LOG_ENTRIES_INPUT,
      outputSchema: PROBE_OUTPUT_SCHEMA,
      annotations: {
        title: "Probe getBetLogEntries",
        ...readOnlyAnnotations,
      },
    },
    (input) => runProbeGetBetLogEntriesTool(input, options),
  );

  return server;
}

/** Reject disallowed or empty browser `Origin` headers (DNS-rebinding guard); non-browser clients omit `Origin`. */
export function originAllowed(
  req: Request,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) return true;
  if (origin === "") return false;
  return allowedOrigins.has(origin);
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "localhost";
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyBearerToken(req: Request, expectedToken: string): boolean {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const presented = auth.slice(7).trim();
  if (presented === "") return false;
  return timingSafeEqual(sha256Digest(presented), sha256Digest(expectedToken));
}

function authorizeRequest(
  req: Request,
  requireAuth: boolean,
  resolveAuthToken: () => string,
): Response | null {
  if (!requireAuth) return null;
  const expected = resolveAuthToken();
  if (expected === "" || !verifyBearerToken(req, expected)) {
    return Response.json({ error: { code: "UNAUTHORIZED" } }, { status: 401 });
  }
  return null;
}

async function readRequestBodyCapped(
  req: Request,
  maxBytes: number,
): Promise<
  { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false }
> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      if (req.body !== null) {
        await req.body.cancel().catch(() => {});
      }
      return { ok: false };
    }
  }
  if (req.body === null) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

/** Attach a periodic `: ping\n\n` heartbeat comment to keep SSE streams alive. */
export function attachHeartbeat(
  controller: ReadableStreamDefaultController<Uint8Array>,
  intervalMs: number = DEFAULT_SSE_HEARTBEAT_MS,
): () => void {
  const enc = new TextEncoder();
  const ping = enc.encode(": ping\n\n");
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
  const timer = setInterval(() => {
    if (stopped) return;
    try {
      controller.enqueue(ping);
    } catch {
      stop();
    }
  }, intervalMs);
  return stop;
}

/**
 * Create a persistent SSE response emitting `retry: 3000`, any replayed events since
 * `Last-Event-ID`, a fresh `ready` frame with a `Bun.randomUUIDv7()` ID, and `: ping` heartbeats.
 */
export function createGsliveAjaxSseResponse(
  req: Request,
  heartbeatMs: number = DEFAULT_SSE_HEARTBEAT_MS,
): Response {
  const lastId = req.headers.get("last-event-id");
  const enc = new TextEncoder();
  let cleanup = (): void => {};
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      if (req.signal.aborted) {
        try {
          controller.close();
        } catch {
          // ignore: already closed
          // already closed
        }
        return;
      }
      controller.enqueue(enc.encode(`retry: ${SSE_RETRY_MS}\n\n`));
      for (const entry of replaySince(lastId)) {
        controller.enqueue(enc.encode(formatSseEntry(entry)));
      }
      const { frame } = sseEvent("ready", {
        ok: lastProbeStatus !== API_VERSION_UNSUPPORTED,
        mcpServerVersion: MCP_SERVER_VERSION,
        ajaxApiVersion: GSLIVE_AJAX_API_VERSION,
      });
      const bytes = new Uint8Array(await frame.arrayBuffer());
      if (req.signal.aborted) {
        try {
          controller.close();
        } catch {
          // ignore: already closed
          // already closed
        }
        return;
      }
      controller.enqueue(bytes);
      const stopHeartbeat = attachHeartbeat(controller, heartbeatMs);
      const onAbort = (): void => {
        stopHeartbeat();
        try {
          controller.close();
        } catch {
          // ignore: already closed
          // already closed
        }
      };
      req.signal.addEventListener("abort", onAbort, { once: true });
      cleanup = () => {
        req.signal.removeEventListener("abort", onAbort);
        stopHeartbeat();
      };
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

export interface GsliveAjaxHttpOptions extends GsliveAjaxMcpOptions {
  readonly port?: number;
  readonly hostname?: string;
  readonly heartbeatMs?: number;
  readonly development?: boolean;
  readonly maxBodyBytes?: number;
  readonly requireAuth?: boolean;
  readonly resolveAuthToken?: () => string;
}

function finalizeOnStreamEnd(
  response: Response,
  onDone: () => Promise<void>,
): Response {
  const body = response.body;
  if (body === null) return response;
  const reader = body.getReader();
  let finalized = false;
  const finalize = async (): Promise<void> => {
    if (finalized) return;
    finalized = true;
    await onDone();
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          controller.close();
          await finalize();
          return;
        }
        controller.enqueue(chunk.value);
      } catch (error) {
        await finalize();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        await finalize();
      }
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export async function handleGsliveAjaxMcpHttp(
  req: Request,
  options: GsliveAjaxHttpOptions = {},
): Promise<Response> {
  let effectiveReq = req;
  if (req.method === "POST") {
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const capped = await readRequestBodyCapped(req, maxBodyBytes);
    if (!capped.ok) {
      return Response.json(
        { error: { code: "PAYLOAD_TOO_LARGE" } },
        { status: 413 },
      );
    }
    const headers = new Headers(req.headers);
    headers.set("content-length", String(capped.bytes.byteLength));
    headers.delete("transfer-encoding");
    effectiveReq = new Request(req.url, {
      method: req.method,
      headers,
      body: capped.bytes,
      signal: req.signal,
    });
  }
  const mcpServer = createGsliveAjaxMcpServer(options);
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: false,
    keepAliveMs: options.heartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS,
  });
  await mcpServer.connect(transport);
  let closed = false;
  const closeServer = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await mcpServer.close();
  };
  try {
    const response = await transport.handleRequest(effectiveReq);
    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();
    if (response.body !== null && contentType.includes("text/event-stream")) {
      return finalizeOnStreamEnd(response, closeServer);
    }
    await closeServer();
    return response;
  } catch (error) {
    await closeServer();
    throw error;
  }
}

/** Build the `/healthz` JSON response echoing both version constants and degraded version state. */
export function healthzResponse(): Response {
  const versionMismatch = lastProbeStatus === API_VERSION_UNSUPPORTED;
  return Response.json({
    ok: !versionMismatch,
    mcpServerVersion: MCP_SERVER_VERSION,
    ajaxApiVersion: GSLIVE_AJAX_API_VERSION,
    ...(versionMismatch ? { degraded: "ajax_api_version" } : {}),
  });
}

function buildAllowedOrigins(port: number): ReadonlySet<string> {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

function defaultResolveAuthToken(): string {
  return Bun.env.SPORTSDESK_ADMIN_TOKEN?.trim() ?? "";
}

function parsePortEnv(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim() ?? "";
  return trimmed === "" ? fallback : Number(trimmed);
}

function buildServerConfig(
  options: GsliveAjaxHttpOptions,
  getAllowedOrigins: () => ReadonlySet<string>,
  requireAuth: boolean,
  resolveAuthToken: () => string,
) {
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
  return {
    routes: {
      "/mcp": (req: Request) => {
        const denied = authorizeRequest(req, requireAuth, resolveAuthToken);
        if (denied !== null) return denied;
        return originAllowed(req, getAllowedOrigins())
          ? handleGsliveAjaxMcpHttp(req, options)
          : Response.json(
              { error: { code: "FORBIDDEN_ORIGIN" } },
              { status: 403 },
            );
      },
      "/events": (req: Request) => {
        const denied = authorizeRequest(req, requireAuth, resolveAuthToken);
        if (denied !== null) return denied;
        return originAllowed(req, getAllowedOrigins())
          ? createGsliveAjaxSseResponse(req, heartbeatMs)
          : Response.json(
              { error: { code: "FORBIDDEN_ORIGIN" } },
              { status: 403 },
            );
      },
      "/healthz": (req: Request) => {
        const denied = authorizeRequest(req, requireAuth, resolveAuthToken);
        if (denied !== null) return denied;
        return healthzResponse();
      },
    },
    error(_err: Error) {
      return Response.json({ error: { code: "INTERNAL" } }, { status: 500 });
    },
  };
}

/** Start the loopback Streamable HTTP + SSE server using `Bun.serve`. */
export function startGsliveAjaxHttpServer(options: GsliveAjaxHttpOptions = {}) {
  const port = options.port ?? parsePortEnv(Bun.env.MCP_PORT, 8788);
  const rawHost = Bun.env.MCP_HOST?.trim() ?? "";
  const hostname = options.hostname ?? (rawHost !== "" ? rawHost : "127.0.0.1");
  const development = options.development ?? Bun.env.NODE_ENV === "development";
  const resolveAuthToken = options.resolveAuthToken ?? defaultResolveAuthToken;
  const requireAuth = options.requireAuth ?? !isLoopbackHost(hostname);
  if (requireAuth && resolveAuthToken() === "") {
    throw new Error(
      `Refusing to bind gslive ajax MCP server to host "${hostname}" without SPORTSDESK_ADMIN_TOKEN configured.`,
    );
  }
  let allowedOrigins = buildAllowedOrigins(port);
  const config = buildServerConfig(
    options,
    () => allowedOrigins,
    requireAuth,
    resolveAuthToken,
  );
  const server = Bun.serve({
    port,
    hostname,
    development,
    idleTimeout: 255, // Bun caps this at 255s; keeps SSE streams alive up to 4m15s.
    ...config,
  });
  allowedOrigins = buildAllowedOrigins(server.port ?? port);
  return server;
}

const HOT_SERVER_KEY = Symbol.for("sportsdesk.gsliveAjaxMcp.httpServer");

if (import.meta.main) {
  const mode = Bun.env.MCP_TRANSPORT ?? "stdio";
  if (mode === "http") {
    const g = globalThis as Record<
      symbol,
      ReturnType<typeof startGsliveAjaxHttpServer> | undefined
    >;
    const existing = g[HOT_SERVER_KEY];
    if (existing !== undefined) {
      const existingHost = existing.hostname ?? "127.0.0.1";
      const requireAuth = !isLoopbackHost(existingHost);
      if (requireAuth && defaultResolveAuthToken() === "") {
        throw new Error(
          `Refusing to reload gslive ajax MCP server on host "${existingHost}" without SPORTSDESK_ADMIN_TOKEN configured.`,
        );
      }
      const origins = buildAllowedOrigins(
        existing.port ?? parsePortEnv(Bun.env.MCP_PORT, 8788),
      );
      existing.reload(
        buildServerConfig(
          {},
          () => origins,
          requireAuth,
          defaultResolveAuthToken,
        ),
      );
      console.log(
        `gslive ajax mcp reloaded on http://${existing.hostname}:${existing.port}/mcp`,
      );
    } else {
      const httpServer = startGsliveAjaxHttpServer();
      g[HOT_SERVER_KEY] = httpServer;
      console.log(
        `gslive ajax mcp on http://${httpServer.hostname}:${httpServer.port}/mcp`,
      );
    }
  } else {
    await createGsliveAjaxMcpServer().connect(new StdioServerTransport());
  }
}
