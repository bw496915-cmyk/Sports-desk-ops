/**
 * Workerd end-to-end + parity contract for the edge-native SportsDesk MCP server.
 *
 * Boots `wrangler dev` against `workers/desk-mcp/wrangler.jsonc` and compares
 * every tool result to the in-process Bun CLI (`cli/sportsdesk_mcp_cli.ts`).
 * Both sides run the same handler; a mismatch means the Worker runtime or the
 * Bun compat shim changed behavior.
 */

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import workerEntry from "../src/index.ts";
import {
  startStandaloneMcpServer,
  type StandaloneMcpServerHandle,
} from "../../../cli/sportsdesk_mcp_cli.ts";
import {
  NSH_MESSAGE_TYPE,
  packNshBinaryFrame,
} from "../../../lib/nsh_frame_codec.ts";
import {
  OriginDomainWireId,
  WriterLaneWireId,
} from "../../../lib/domain-enums.ts";
import { SPORTSDESK_MCP_TOOL_NAMES } from "../../../lib/sportsdesk_mcp_server.ts";

setDefaultTimeout(90_000);

const WORKER_DIR = resolve(import.meta.dir, "..");
const REPO_ROOT = resolve(import.meta.dir, "../../..");
const WRANGLER = resolve(REPO_ROOT, "node_modules", ".bin", "wrangler");
const CONFIG = resolve(WORKER_DIR, "wrangler.jsonc");
const TOKEN = "desk-mcp-workerd-parity-token";

// `node_modules/.bin/wrangler` links to `bin/wrangler`, which exists even when
// the wrangler npm package is absent. Probe `--version` to detect a real CLI.
const wranglerAvailable =
  existsSync(WRANGLER) &&
  Bun.spawnSync({
    cmd: [WRANGLER, "--version"],
    cwd: WORKER_DIR,
    env: workerEnv(),
    stdout: "ignore",
    stderr: "ignore",
  }).exitCode === 0;

interface ConnectedClient {
  readonly client: Client;
  close(): Promise<void>;
}

interface ToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

function buildFrame(): Uint8Array {
  return packNshBinaryFrame({
    messageType: NSH_MESSAGE_TYPE.TICKER_MATCH,
    channelId: 7,
    slaDivide10Ms: 25,
    rowIndex: 99,
    betGroupId: 55_555n,
    stakeUsdc: 300,
    bookOdds: 1.95,
    polyAvgPrice: 0.51,
    liabilityDelta: -150,
    timestampMs: 1_762_992_200_000,
    originDomainWireId: OriginDomainWireId.POLYMARKET_CTF,
    writerLaneWireId: WriterLaneWireId.CSLEVEL2,
    flags: 0x0002,
    slippageBps: 22,
  });
}

/** One canonical call per tool; inputs mirror the existing MCP server tests. */
function toolCalls(): readonly ToolCall[] {
  return [
    { name: "get_channel_provenance", arguments: { channelCode: "GSLIVE" } },
    { name: "get_bridge_channel_catalog", arguments: {} },
    {
      name: "check_sor_slippage",
      arguments: { league: "NBA", slippageBps: 95 },
    },
    {
      name: "decode_nsh_frame",
      arguments: { payload: Buffer.from(buildFrame()).toString("hex") },
    },
    { name: "get_trading_desk_kpis_and_sport_tree", arguments: {} },
    { name: "get_live_line_trading_board", arguments: {} },
    { name: "get_active_bet_blotter", arguments: {} },
    { name: "get_liability_and_polymarket_liquidity", arguments: {} },
    { name: "resolve_ppm_feed_endpoint", arguments: { staging: true } },
    {
      name: "inspect_f402_server_timestamp",
      arguments: { timestamp: "2026-01-15 12:00:00", vip: "1" },
    },
    {
      name: "get_r2_manifest_contract",
      arguments: { streamId: "gslive-tally" },
    },
  ];
}

function workerEnv(): Record<string, string | undefined> {
  // `bun run` exports a NODE shim, npm_* bookkeeping, and a PATH entry for that
  // shim. Wrangler resolves `node` from PATH and never serves while it is set.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === "NODE" || key.startsWith("npm_")) delete env[key];
  }
  delete env.BUN_OPTIONS;
  if (env.PATH !== undefined) {
    env.PATH = env.PATH.split(":")
      .filter((dir) => !dir.includes("bun-node-"))
      .join(":");
  }
  env.CI = "1";
  env.WRANGLER_SEND_METRICS = "false";
  env.NO_COLOR = "1";
  return env;
}

function freePort(): number {
  const probe = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const port = probe.port;
  void probe.stop(true);
  if (port === undefined)
    throw new Error("failed to reserve an ephemeral port");
  return port;
}

async function waitForHealth(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no attempt";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) {
        await response.text();
        return;
      }
      lastError = `HTTP ${String(response.status)}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await Bun.sleep(100);
  }
  throw new Error(`worker not ready at ${url}: ${lastError}`);
}

async function connect(url: string, token: string): Promise<ConnectedClient> {
  const client = new Client({ name: "desk-mcp-parity", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
    },
  };
}

describe("desk-mcp worker (in-process fetch & bundle)", () => {
  test("GET /health returns 200 with stateless authRequired status", async () => {
    const res = await workerEntry.fetch(
      new Request("https://desk-mcp.example/health"),
      { SPORTSDESK_ADMIN_TOKEN: TOKEN },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({
      status: "ok",
      mode: "stateless",
      authRequired: true,
    });
  });

  test("GET /does-not-exist returns 404", async () => {
    const res = await workerEntry.fetch(
      new Request("https://desk-mcp.example/does-not-exist"),
      { SPORTSDESK_ADMIN_TOKEN: TOKEN },
    );
    expect(res.status).toBe(404);
  });

  test("POST /mcp without Authorization returns 401 when token is set", async () => {
    const res = await workerEntry.fetch(
      new Request("https://desk-mcp.example/mcp", { method: "POST" }),
      { SPORTSDESK_ADMIN_TOKEN: TOKEN },
    );
    expect(res.status).toBe(401);
  });

  test("parity cases cover every registered tool exactly once", () => {
    expect(
      toolCalls()
        .map((call) => call.name)
        .sort(),
    ).toEqual([...SPORTSDESK_MCP_TOOL_NAMES].sort());
  });

  test("the built Worker starts and verifies bearers without a native Bun global", async () => {
    const build = Bun.spawnSync({
      cmd: [process.execPath, "build.ts"],
      cwd: WORKER_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(build.exitCode).toBe(0);
    // Convert the production bundle to CommonJS for a fresh VM realm. Importing
    // the entry directly under bun:test always bypasses the workerd shim.
    const bundle = await Bun.build({
      entrypoints: [resolve(WORKER_DIR, "dist/worker.js")],
      format: "cjs",
      target: "node",
    });
    const module = { exports: {} as { default: typeof workerEntry } };
    runInNewContext(await bundle.outputs[0]!.text(), {
      module,
      require,
      TextDecoder,
      TextEncoder,
      URL,
      Request,
      Response,
      Headers,
    });
    const worker = module.exports.default;
    const get = (token: string) =>
      worker.fetch(
        new Request("https://desk-mcp.example/mcp", {
          headers: { authorization: `Bearer ${token}` },
        }),
        { SPORTSDESK_ADMIN_TOKEN: TOKEN },
      );
    expect((await get("wrong-token")).status).toBe(401);
    // Only authenticated requests reach the stateless method check.
    expect((await get(TOKEN)).status).toBe(405);
  });
});

describe.skipIf(!wranglerAvailable)("desk-mcp worker (workerd)", () => {
  let worker: Bun.Subprocess<"ignore", "ignore", "pipe"> | undefined;
  let workerLog = "";
  let workerUrl = "";
  let bunHandle: StandaloneMcpServerHandle | undefined;
  let bunUrl = "";
  let workerClient: ConnectedClient | undefined;
  let bunClient: ConnectedClient | undefined;

  beforeAll(async () => {
    const build = Bun.spawnSync({
      cmd: [process.execPath, "build.ts"],
      cwd: WORKER_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (build.exitCode !== 0) {
      const stderr = new TextDecoder().decode(build.stderr);
      throw new Error(`desk-mcp prebundle failed:\n${stderr.slice(-2_000)}`);
    }

    const port = freePort();
    workerUrl = `http://127.0.0.1:${String(port)}`;

    worker = Bun.spawn({
      cmd: [
        WRANGLER,
        "dev",
        "--local",
        "--config",
        CONFIG,
        "--ip",
        "127.0.0.1",
        "--port",
        String(port),
        "--var",
        `SPORTSDESK_ADMIN_TOKEN:${TOKEN}`,
      ],
      cwd: WORKER_DIR,
      env: workerEnv(),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });

    const reader = worker.stderr.getReader();
    void (async () => {
      const decoder = new TextDecoder();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        workerLog += decoder.decode(chunk.value, { stream: true });
      }
    })();

    try {
      await waitForHealth(workerUrl, 60_000);
    } catch (error) {
      const tail = workerLog.slice(-2_000);
      throw new Error(`${String(error)}\n--- wrangler ---\n${tail}`, {
        cause: error,
      });
    }

    bunHandle = startStandaloneMcpServer({
      port: 0,
      hostname: "127.0.0.1",
      stateless: true,
      enableJsonResponse: false,
      requireAuth: true,
      maxSessions: 32,
      resolveAuthToken: () => TOKEN,
    });
    bunUrl = new URL("/mcp", bunHandle.url).toString();

    workerClient = await connect(`${workerUrl}/mcp`, TOKEN);
    bunClient = await connect(bunUrl, TOKEN);
  });

  afterAll(async () => {
    await workerClient?.close();
    await bunClient?.close();
    await bunHandle?.stop();
    if (worker !== undefined) {
      worker.kill("SIGTERM");
      await worker.exited;
    }
  });

  test("health is unauthenticated and reports stateless bearer mode", async () => {
    const response = await fetch(`${workerUrl}/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "ok",
      service: "sportsdesk-ops-mcp",
      version: "1.0.0",
      mode: "stateless",
      authRequired: true,
      activeSessions: 0,
    });
  });

  test("POST /mcp without a bearer fails closed", async () => {
    const response = await fetch(`${workerUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "unauth-probe", version: "1.0.0" },
        },
      }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
    const body = (await response.json()) as {
      error?: { message?: string };
    };
    expect(body.error?.message).toContain("Authorization");

    const wrongToken = await fetch(`${workerUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer wrong-token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "wrong-token-probe", version: "1.0.0" },
        },
      }),
    });
    expect(wrongToken.status).toBe(401);
    const wrongBody = (await wrongToken.json()) as {
      error?: { message?: string };
    };
    expect(wrongBody.error?.message).toContain("Invalid bearer token");
  });

  test("tools/list matches the Bun CLI exactly", async () => {
    const workerTools = await workerClient!.client.listTools();
    const bunTools = await bunClient!.client.listTools();
    expect(workerTools.tools.map((tool) => tool.name).sort()).toEqual(
      [...SPORTSDESK_MCP_TOOL_NAMES].sort(),
    );
    expect(workerTools).toEqual(bunTools);
    for (const tool of workerTools.tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }
  });

  test("every tool result matches the Bun CLI", async () => {
    for (const call of toolCalls()) {
      const workerResult = await workerClient!.client.callTool(call);
      const bunResult = await bunClient!.client.callTool(call);

      expect(workerResult.isError ?? false).toBe(bunResult.isError ?? false);
      expect(workerResult.structuredContent).toEqual(
        bunResult.structuredContent,
      );

      const workerText = (workerResult.content as Array<{ text?: string }>)[0]
        ?.text;
      const bunText = (bunResult.content as Array<{ text?: string }>)[0]?.text;
      expect(workerText).toEqual(bunText);
    }
  });

  test("unknown paths return 404 JSON", async () => {
    const response = await fetch(`${workerUrl}/nope`);
    expect(response.status).toBe(404);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.error).toBe("Not Found");
  });
});
