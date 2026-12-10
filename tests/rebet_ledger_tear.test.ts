/**
 * @file tests/rebet_ledger_tear.test.ts
 * @description Pins the rebet ledger tear model: sequential appends stay unique,
 * and the shrunk concurrent replay still writes the same opportunity twice.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const TEAR = join(REPO_ROOT, "node_modules", ".bin", "tear");
const MODEL = "tests/rebet_ledger.tear.ts";
/** Shrunk on 2026-12-10 from a 2-step search to one concurrent round. */
const DUPLICATE_APPEND = "tpbt1_VFBCVAEBsxiADk5zZUMBAAADAAAAAgECAAADAEeDaK4";

function runTear(args: readonly string[]) {
  expect(existsSync(TEAR)).toBe(true);
  return spawnSyncBounded([TEAR, "test", MODEL, ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("sequential appends keep one row per dedupe key", () => {
  const result = runTear(["--concurrency", "1", "--runs", "20"]);
  expect(result.stderr.toString()).toBe("");
  expect(result.stdout.toString()).toContain("20/20 passed");
  expect(result.exitCode).toBe(0);
});

test("one concurrent round appends the same opportunity twice", () => {
  const result = runTear([
    "--test",
    "rebet-ledger-dedupe",
    "--replay",
    DUPLICATE_APPEND,
  ]);
  const output = `${result.stdout.toString()}${result.stderr.toString()}`;
  expect(output).toContain("one-row-per-dedupe-key");
  expect(output).toContain(
    '{"written":1,"skipped":0}, {"written":1,"skipped":0}',
  );
  expect(result.exitCode).toBe(1);
});
