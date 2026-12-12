#!/usr/bin/env bun
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, readFile, lstat, unlink, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createCollectorAccess } from "../lib/collector_access.ts";
import { createCollectorOwnerVerifier } from "../lib/collector_owner.ts";
import { isRecord } from "../lib/shared_primitives.ts";
import { updateGsliveCollectorPassword } from "../lib/gslive_collector_password.ts";
import { updateF402CollectorPassword } from "../lib/f402_collector_password.ts";

const state = join(homedir(), ".local/state/sportsdesk");
const directory = join(state, "collector-access");
async function readLastReceipt(path: string) {
  try {
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid?.()) return null;
      const length = Math.min(8192, info.size);
      const buffer = new Uint8Array(length);
      const result = await file.read(buffer, 0, length, info.size - length);
      const last = new TextDecoder("utf-8", { fatal: true })
        .decode(buffer.subarray(0, result.bytesRead))
        .trim()
        .split("\n")
        .at(-1);
      const value: unknown = JSON.parse(last ?? "");
      return isRecord(value) ? value : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

function recent(time: unknown) {
  if (
    typeof time !== "number" ||
    !Number.isFinite(time) ||
    time > Date.now() ||
    Date.now() - time > 720000
  )
    return null;
  return new Date(time).toISOString();
}
export async function readCollectorStatus(
  gslivePath: string,
  f402Path: string,
) {
  const [g, f] = await Promise.all([
    readLastReceipt(gslivePath),
    readLastReceipt(f402Path),
  ]);
  const gAt =
    g?.schemaVersion === 1 && typeof g.checkedAt === "string"
      ? recent(Date.parse(g.checkedAt))
      : null;
  const fAt =
    f?.kind === "f402-session-refresh" ? recent(f.observedAtMs) : null;
  return {
    gslive: {
      state:
        gAt &&
        (g?.status === "active" ||
          g?.status === "login_required" ||
          g?.status === "unavailable")
          ? g.status
          : "unknown",
      checkedAt: gAt,
      feeds:
        gAt && (g?.feeds === "failed" || g?.feeds === "verified")
          ? g.feeds
          : "pending",
    },
    f402: {
      state: !fAt
        ? "unknown"
        : f?.ok === true && (f.reason === "fresh" || f.attempted === true)
          ? "active"
          : "unavailable",
      checkedAt: fAt,
    },
  };
}

export async function readCollectorAssets() {
  const read = (name: string) =>
    readFile(join(import.meta.dir, "collector_access", name), "utf8");
  return {
    "/": await read("index.html"),
    "/app.js": await read("app.js"),
    "/style.css": await read("style.css"),
  };
}
async function serveAccess() {
  const mode = Bun.argv[2];
  if (mode !== "production" && mode !== "staging") throw new Error("ERR_MODE");
  const staging = mode === "staging";
  const configPath = join(directory, mode + ".json");
  for (const path of [directory, configPath]) {
    const info = await lstat(path);
    if (
      info.isSymbolicLink() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      (path === directory ? !info.isDirectory() : !info.isFile())
    )
      throw new Error("ERR_PERMISSIONS");
  }
  const config: unknown = JSON.parse(await readFile(configPath, "utf8"));
  if (
    !isRecord(config) ||
    typeof config.hostname !== "string" ||
    typeof config.issuer !== "string" ||
    typeof config.audience !== "string" ||
    typeof config.owner !== "string" ||
    typeof config.f402Journal !== "string" ||
    !config.f402Journal.endsWith("/scratch/f402-session-refresh.jsonl") ||
    !config.f402Journal.startsWith(homedir() + "/") ||
    config.staging !== staging ||
    !/^([a-z0-9-]+\.)+[a-z]+$/.test(config.hostname)
  )
    throw new Error("ERR_CONFIG");
  const journal = config.f402Journal;
  const handler = createCollectorAccess({
    hostname: config.hostname,
    staging,
    assets: await readCollectorAssets(),
    verify: createCollectorOwnerVerifier({
      issuer: config.issuer,
      owner: config.owner,
      audience: config.audience,
    }),
    status: () =>
      readCollectorStatus(join(state, "gslive-session-health.json"), journal),
    async update(collector, password) {
      if (staging) return "unsupported";
      if (collector === "f402") return updateF402CollectorPassword(password);
      const outcome = await updateGsliveCollectorPassword(password);
      const uid = process.getuid?.();
      if (outcome === "saved" && uid != null) {
        // Wake only the dedicated session checker. Its normal timer remains the fallback.
        execFile(
          "/bin/launchctl",
          ["kickstart", `gui/${uid}/com.sportsdesk.gslive-session-refresh`],
          { timeout: 5000 },
          () => {},
        );
      }
      return outcome;
    },
  });
  const unix = join(directory, mode + ".sock");
  const prior = await lstat(unix).catch((e: unknown) => {
    if (isRecord(e) && e.code === "ENOENT") return null;
    throw e;
  });
  if (prior) {
    if (!prior.isSocket() || prior.uid !== process.getuid?.())
      throw new Error("ERR_SOCKET");
    await unlink(unix);
  }
  Bun.serve({
    unix,
    development: false,
    maxRequestBodySize: 2048,
    fetch(request, server) {
      server.timeout(request, 90);
      return handler(request);
    },
    error: () => new Response(null, { status: 503 }),
  });
  await chmod(unix, 0o600);
}
if (import.meta.main) {
  process.umask(0o077);
  if (Bun.env.BUN_CONFIG_VERBOSE_FETCH || Bun.env.GSLIVE_SESSION_FILE)
    process.exit(1);
  try {
    await serveAccess();
  } catch {
    console.error("ERR_COLLECTOR_ACCESS_START");
    process.exitCode = 1;
  }
}
