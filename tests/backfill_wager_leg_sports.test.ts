import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts/backfill_wager_leg_sports.ts");

function runBackfill(args: string[]) {
  const r = Bun.spawnSync([process.execPath, SCRIPT, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    cwd: ROOT,
  });
  return {
    code: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
  };
}

describe("backfill_wager_leg_sports CLI", () => {
  test("--help prints usage and exits 0 without touching any database", () => {
    const r = runBackfill(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("backfill_wager_leg_sports.ts");
    expect(r.stdout).toContain("--dry-run");
  });

  test("missing required --db/--catalog fails closed with exit 2", () => {
    const r = runBackfill([]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("usage:");
  });

  test("unreadable catalog fails closed instead of guessing sports", () => {
    const r = runBackfill([
      "--db",
      join(ROOT, "does-not-exist.sqlite"),
      "--catalog",
      join(ROOT, "does-not-exist-catalog.json"),
    ]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("cannot read --catalog JSON");
  });
});
