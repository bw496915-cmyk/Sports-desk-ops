import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  findPatternInText,
  isSkippableBinaryPath,
} from "../scripts/check_stale_pointers.ts";

const SCRIPT_PATH = join(
  import.meta.dir,
  "..",
  "scripts",
  "check_stale_pointers.ts",
);

function runChecker(args: readonly string[]): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  const result = Bun.spawnSync([process.execPath, SCRIPT_PATH, ...args]);
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describe("check_stale_pointers", () => {
  test("findPatternInText reports file, line, and text per hit", () => {
    const text = "clean line\nstale needle here\nanother needle line\n";
    expect(findPatternInText("needle", text, "a/b.ts")).toEqual([
      { file: "a/b.ts", line: 2, text: "stale needle here" },
      { file: "a/b.ts", line: 3, text: "another needle line" },
    ]);
    expect(findPatternInText("absent", text, "a/b.ts")).toEqual([]);
  });

  test("isSkippableBinaryPath skips known binary extensions only", () => {
    expect(isSkippableBinaryPath("assets/logo.png")).toBe(true);
    expect(isSkippableBinaryPath("fonts/x.WOFF2")).toBe(true);
    expect(isSkippableBinaryPath("lib/foo.ts")).toBe(false);
    expect(isSkippableBinaryPath("bin/dx")).toBe(false);
  });

  test("CLI exits 2 without a pattern", () => {
    const result = runChecker([]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("ERR_STALE_POINTER_USAGE");
  });

  test("CLI exits 1 when the pattern is present in the tree", () => {
    const result = runChecker(["check_coverage_floor"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("scripts/check_coverage_floor.ts");
    expect(result.stderr).toContain("ERR_STALE_POINTER_FOUND");
  });

  test("CLI exits 0 for an absent pattern (and citations pass)", () => {
    // Assembled at runtime: the literal must not appear in this tracked
    // file or the checker would (correctly) find it in the test itself.
    const absentPattern = `zzz_${"stale"}_pointer_absent_zzz`;
    const result = runChecker([absentPattern]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("check:stale-pointers: OK");
    expect(result.stdout).toContain("check:spec-citations: ok");
  });
});
