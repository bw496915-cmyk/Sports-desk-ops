import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts/verify_vendor_sha.ts");
const MANIFEST = join(
  ROOT,
  "tests/fixtures/bun-resolve-upstream/.vendor-manifest.json",
);
const PROBE = join(ROOT, "tests/fixtures/bun-resolve-upstream/resolve/baz.js");

function run(args: readonly string[] = []): {
  exitCode: number;
  output: string;
} {
  const result = Bun.spawnSync([process.execPath, SCRIPT, ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode ?? 1,
    output: result.stdout.toString() + result.stderr.toString(),
  };
}

describe("verify_vendor_sha", () => {
  test("vendored tree matches the pinned manifest", () => {
    const result = run();
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain("vendor-sha: OK");
    expect(result.output).toContain("9749a87");
  });

  test("--write is idempotent on an untampered tree", () => {
    const before = readFileSync(MANIFEST);
    const result = run(["--write"]);
    expect(result.exitCode, result.output).toBe(0);
    expect(readFileSync(MANIFEST).equals(before)).toBe(true);
  });

  test("a tampered vendored file fails with ERR_VENDOR_DRIFT and names it", () => {
    const original = readFileSync(PROBE);
    try {
      writeFileSync(PROBE, Buffer.concat([original, Buffer.from("x")]));
      const result = run();
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("ERR_VENDOR_DRIFT");
      expect(result.output).toContain("resolve/baz.js");
    } finally {
      writeFileSync(PROBE, original);
    }
    const after = run();
    expect(after.exitCode, after.output).toBe(0);
  });
});
