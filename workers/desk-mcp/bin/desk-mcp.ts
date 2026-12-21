#!/usr/bin/env bun
/**
 * Manage the edge-native SportsDesk MCP Worker.
 *
 * Usage: desk-mcp <build|dev|test|check|deploy> [args...]
 *
 * `build` prebundles with Bun (Wrangler's esbuild cannot load the repo TOML
 * slab config); `dev` and `deploy` always build first so the served bundle is
 * never stale.
 *
 * Long-running children run in the foreground with signal forwarding. `bun run`
 * injects a `node` shim on PATH; wrangler resolves it and never serves, so the
 * child environment is stripped (see `childEnv`).
 */

import { resolve } from "node:path";
import { spawnSyncBounded } from "../../../lib/spawn_sync_bounded.ts";

const WORKER_DIR = resolve(import.meta.dir, "..");
const REPO_ROOT = resolve(WORKER_DIR, "../..");
const WRANGLER = resolve(REPO_ROOT, "bin", "wrangler");
const BUN = process.execPath;

const HELP = `desk-mcp — manage the edge-native SportsDesk MCP Worker

Usage:
  bunx desk-mcp <command> [args...]        run the linked local bin
  bun run desk-mcp:<command> [args...]     run the repo script

Commands:
  build    prebundle src/index.ts into dist/worker.js
  dev      build, then run wrangler dev (local workerd)
  test     run the workerd boot + CLI parity tests
  check    typecheck the worker project
  deploy   build, then run wrangler deploy
  help     show this message

Extra args are passed to the underlying command.`;

function childEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  // `bun run <script>` injects BUN_OPTIONS=--bun, a NODE shim, npm_*
  // bookkeeping, and prepends that shim to PATH. Wrangler resolves `node` from
  // PATH and stalls before serving, so children get a plain-shell environment.
  for (const key of Object.keys(env)) {
    if (key === "NODE" || key.startsWith("npm_")) delete env[key];
  }
  delete env.BUN_OPTIONS;
  if (env.PATH !== undefined) {
    env.PATH = env.PATH.split(":")
      .filter((dir) => !dir.includes("bun-node-"))
      .join(":");
  }
  return env;
}

function runOnce(cmd: readonly string[]): number {
  const result = spawnSyncBounded({
    cmd: [...cmd],
    cwd: WORKER_DIR,
    env: childEnv(),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return result.exitCode ?? 1;
}

function must(cmd: readonly string[]): void {
  const code = runOnce(cmd);
  if (code !== 0) process.exit(code);
}

function replace(cmd: readonly string[]): never {
  process.chdir(WORKER_DIR);
  const execve = process.execve;
  if (execve === undefined) {
    console.error(
      "desk-mcp: process.execve is unavailable in this Bun runtime",
    );
    process.exit(1);
  }
  try {
    execve(cmd[0]!, [...cmd], childEnv());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`desk-mcp: failed to exec ${cmd[0] ?? "?"}: ${message}`);
  }
  process.exit(1);
}

async function runForeground(cmd: readonly string[]): Promise<never> {
  const child = Bun.spawn({
    cmd: [...cmd],
    cwd: WORKER_DIR,
    env: childEnv(),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const forward = (signal: "SIGINT" | "SIGTERM"): void => {
    try {
      child.kill(signal);
    } catch {
      // ignore: child already exited
      // child already exited
    }
  };
  process.on("SIGINT", () => forward("SIGINT"));
  process.on("SIGTERM", () => forward("SIGTERM"));
  const code = await child.exited;
  process.exit(code);
}

const [command = "help", ...args] = Bun.argv.slice(2);

switch (command) {
  case "build":
    must([BUN, "build.ts", ...args]);
    break;
  case "dev":
    must([BUN, "build.ts"]);
    await runForeground([WRANGLER, "dev", ...args]);
    break;
  case "deploy":
    must([BUN, "build.ts"]);
    await runForeground([WRANGLER, "deploy", ...args]);
    break;
  case "test":
    await runForeground([BUN, "test", "tests/", ...args]);
    break;
  case "check":
    replace([BUN, "check", "--no-script", "-p", "tsconfig.json", ...args]);
    break;
  case "help":
  case "--help":
  case "-h":
    console.log(HELP);
    break;
  default:
    console.error(`desk-mcp: unknown command "${command}"`);
    console.error(HELP);
    process.exit(2);
}
