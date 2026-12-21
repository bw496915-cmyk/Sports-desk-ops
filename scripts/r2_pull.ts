#!/usr/bin/env bun
/**
 * Pull R2 snapshot objects into the local fixture cache — dry-run by default.
 *
 *   bun scripts/r2_pull.ts f402-bet-ticker/latest.json   # dry: prints the plan, no network
 *   bun scripts/r2_pull.ts f402-bet-ticker/latest.json --execute
 *
 * `--execute` resolves credentials through `R2S3Client.fromEnvOrSecrets()`
 * (env first, then the Bun secrets keychain; see `lib/r2_s3_client.ts`) and
 * writes each object to `fixtures/r2/<key with / flattened to __>` (override
 * with `--dir=<path>`). The directory is gitignored: pulled snapshots carry
 * agent/customer identifiers.
 *
 * Failure is never silent-empty: a missing key, a zero-byte body, and a
 * transport error are three distinct statuses, reported per key, and any of
 * them makes the exit code 1 (0 = all pulled, 2 = usage).
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  argValue,
  flattenR2Key,
  parseDryRunMode,
  planStep,
  positionalArgs,
  sha256HexOfBytes,
  shortSha256,
  type PlanLog,
} from "../lib/dry_run_plan.ts";
import { R2S3Client, resolveR2S3Options } from "../lib/r2_s3_client.ts";

export type PullStatus = "pulled" | "missing" | "empty" | "failed";

export interface PullResult {
  readonly key: string;
  readonly status: PullStatus;
  /** Local fixture path; present only for `pulled`. */
  readonly path?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly error?: string;
}

/** Fetch one object; `null` means the key does not exist (never "empty"). */
export type FetchBytes = (key: string) => Promise<Uint8Array | null>;

export interface PullDeps {
  readonly fetchBytes: FetchBytes;
  readonly log: PlanLog;
}

/**
 * Pull `keys` into `dir` through the injected fetcher. Per-key failures are
 * captured in the result list instead of aborting the batch.
 */
export async function pullKeys(
  keys: readonly string[],
  deps: PullDeps,
  dir: string,
): Promise<PullResult[]> {
  const results: PullResult[] = [];
  for (const key of keys) {
    let flat: string;
    try {
      flat = flattenR2Key(key);
    } catch (err) {
      results.push({
        key,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    let body: Uint8Array | null;
    try {
      body = await deps.fetchBytes(key);
    } catch (err) {
      results.push({
        key,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (body === null) {
      results.push({ key, status: "missing" });
      deps.log(`[missing] ${key} — no such object in bucket (not cached)`);
      continue;
    }
    if (body.byteLength === 0) {
      results.push({ key, status: "empty", bytes: 0 });
      deps.log(`[empty] ${key} — zero-byte body, refusing to cache it`);
      continue;
    }
    const path = join(dir, flat);
    await mkdir(dir, { recursive: true });
    await Bun.write(path, body);
    const sha256 = sha256HexOfBytes(body);
    results.push({
      key,
      status: "pulled",
      path,
      bytes: body.byteLength,
      sha256,
    });
    deps.log(
      `[ok] ${key}  ${body.byteLength} bytes  sha256=${shortSha256(body)}…  -> ${path}`,
    );
  }
  return results;
}

export interface MainDeps {
  readonly log?: PlanLog;
  readonly errorLog?: PlanLog;
  /** Test seam: replaces the real R2 client on the `--execute` path. */
  readonly fetchBytes?: FetchBytes;
}

/** Build the real fetcher over the shared R2 adapter; `null` when unconfigured. */
export async function makeR2FetchBytes(): Promise<FetchBytes | null> {
  const client = await R2S3Client.fromEnvOrSecrets();
  if (client === null) return null;
  return async (key) => {
    if (!(await client.exists(key))) return null;
    return new Uint8Array(await client.file(key).arrayBuffer());
  };
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  deps: MainDeps = {},
): Promise<number> {
  const log: PlanLog = deps.log ?? ((line) => console.log(line));
  const errorLog: PlanLog = deps.errorLog ?? ((line) => console.error(line));
  const mode = parseDryRunMode(argv);
  const keys = positionalArgs(argv);
  const dir = argValue(argv, "--dir") ?? "fixtures/r2";

  if (keys.length === 0) {
    errorLog(
      "usage: bun scripts/r2_pull.ts <key...> [--execute] [--dir=<path>]",
    );
    return 2;
  }

  // Env-only bucket resolution for the dry-run plan line: reads names, never
  // values, and never touches the keychain or the network.
  const bucket =
    resolveR2S3Options()?.bucket ?? "(unresolved — set R2_BUCKET_NAME)";

  let fetchBytes: FetchBytes | undefined = deps.fetchBytes;
  if (mode === "dry") {
    for (const key of keys) {
      planStep(
        mode,
        "r2.get",
        { key, bucket, dest: join(dir, flattenR2KeySafe(key)) },
        log,
      );
    }
    return 0;
  }

  for (const key of keys) {
    planStep(
      mode,
      "r2.get",
      { key, bucket, dest: join(dir, flattenR2KeySafe(key)) },
      log,
    );
  }
  fetchBytes ??= (await makeR2FetchBytes()) ?? undefined;
  if (fetchBytes === undefined) {
    errorLog(
      "[error] R2 credentials unresolved: need R2_ACCESS_KEY_ID + " +
        "R2_SECRET_ACCESS_KEY + R2_BUCKET_NAME + CLOUDFLARE_ACCOUNT_ID " +
        "from the environment or the com.bookdeskops.sportsdesk keychain",
    );
    return 1;
  }

  const results = await pullKeys(
    keys,
    { fetchBytes: fetchBytes as FetchBytes, log },
    dir,
  );
  return results.every((r) => r.status === "pulled") ? 0 : 1;
}

/** Flatten for display only; the real guard runs again inside `pullKeys`. */
function flattenR2KeySafe(key: string): string {
  try {
    return flattenR2Key(key);
  } catch {
    // ignore: fail-closed fallback return ("(invalid key)") when the guarded operation throws
    return "(invalid key)";
  }
}

if (import.meta.main) {
  process.exit(await main());
}
