import { expect, test } from "bun:test";

const PORT = 18789;
const ENABLED = Bun.env.GSLIVE_HOT_RELOAD_TEST === "1";

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // listener still starting or reloading
    }
    await Bun.sleep(100);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test.skipIf(!ENABLED)(
  "bun --hot keeps listener and SSE across edit",
  async () => {
    const proc = Bun.spawn(
      ["bun", "--hot", "scripts/mcp_gslive_ajax_server.ts"],
      {
        env: { ...Bun.env, MCP_TRANSPORT: "http", MCP_PORT: String(PORT) },
        stdout: "ignore",
        stderr: "pipe",
      },
    );

    const probePath = "lib/gslive_ajax_probe.ts";
    const original = await Bun.file(probePath).text();
    const base = `http://127.0.0.1:${PORT}`;
    const sseAbort = new AbortController();

    try {
      await waitFor(async () => (await fetch(`${base}/healthz`)).ok);
      const before = (await (await fetch(`${base}/healthz`)).json()) as {
        ok: boolean;
        mcpServerVersion: string;
      };
      expect(before.ok).toBe(true);

      const sseRes = await fetch(`${base}/events`, { signal: sseAbort.signal });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);

      // Touch an imported module so --hot re-evaluates and reloads routes in-place.
      await Bun.write(probePath, `${original}\n// hot-reload marker\n`);
      await Bun.sleep(400);
      await waitFor(async () => (await fetch(`${base}/healthz`)).ok);

      const after = (await (await fetch(`${base}/healthz`)).json()) as {
        ok: boolean;
        mcpServerVersion: string;
      };
      expect(after.ok).toBe(true);
      expect(after.mcpServerVersion).toBe(before.mcpServerVersion);
      expect(proc.exitCode).toBeNull();
    } finally {
      sseAbort.abort();
      await Bun.write(probePath, original);
      proc.kill("SIGTERM");
      await proc.exited;
    }
  },
);
