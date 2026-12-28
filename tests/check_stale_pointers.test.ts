import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findPatternInText,
  isSkippableBinaryPath,
  normalizeRepoPath,
  parsePatternFileText,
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
    exitCode: result.exitCode ?? 1,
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

  test("findPatternInText word mode requires word boundaries", () => {
    const text = "xxneedle yy\na needle here\nneedle-1 suffix\n";
    expect(findPatternInText("needle", text, "f.ts", true)).toEqual([
      { file: "f.ts", line: 2, text: "a needle here" },
      { file: "f.ts", line: 3, text: "needle-1 suffix" },
    ]);
    expect(findPatternInText("needle", text, "f.ts")).toHaveLength(3);
  });

  test("parsePatternFileText parses reason and allowlist columns", () => {
    const parsed = parsePatternFileText(
      "# comment\n\nold_name\treason text\tlib/a.ts, tests/b.ts\nplain\n",
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.pattern).toBe("old_name");
    expect(parsed[0]!.reason).toBe("reason text");
    expect([...parsed[0]!.allowFiles]).toEqual(["lib/a.ts", "tests/b.ts"]);
    expect(parsed[1]).toEqual({
      pattern: "plain",
      reason: "",
      allowFiles: new Set(),
    });
  });

  test("parsePatternFileText merges duplicate pattern entries", () => {
    const parsed = parsePatternFileText(
      "dup_name\tfirst reason\tlib/a.ts\ndup_name\tsecond reason\ttests/b.ts\n",
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.reason).toBe("first reason");
    expect([...parsed[0]!.allowFiles]).toEqual(["lib/a.ts", "tests/b.ts"]);
  });

  test("findPatternInText word mode escapes regex metacharacters", () => {
    expect(findPatternInText("a.b", "axb\na.b\n", "f.ts", true)).toEqual([
      { file: "f.ts", line: 2, text: "a.b" },
    ]);
  });

  test("normalizeRepoPath canonicalizes ./ prefixes and duplicate slashes", () => {
    expect(normalizeRepoPath("./scripts")).toBe("scripts");
    expect(normalizeRepoPath("././scripts//deep/")).toBe("scripts/deep");
    expect(normalizeRepoPath("scripts/")).toBe("scripts");
    expect(normalizeRepoPath("scripts")).toBe("scripts");
    expect(normalizeRepoPath(" bunfig.toml ")).toBe("bunfig.toml");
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

  test("CLI exits 2 for an empty pattern", () => {
    const result = runChecker([""]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("ERR_STALE_POINTER_USAGE");
    expect(result.stderr).toContain("non-empty");
  });

  test("CLI --word requires word boundaries; substring still hits", () => {
    const partial = `est${":colocated"}`;
    const substring = runChecker([partial, "--no-citations"]);
    expect(substring.exitCode).toBe(1);
    const word = runChecker([partial, "--word", "--no-citations"]);
    expect(word.exitCode).toBe(0);
  });

  test("CLI --exclude skips subtrees", () => {
    const result = runChecker([
      "check_coverage_floor",
      "--exclude",
      ".github",
      "--exclude",
      "bunfig.toml",
      "--exclude",
      "scripts",
      "--exclude",
      "tests",
      "--no-citations",
    ]);
    expect(result.exitCode).toBe(0);
  });

  test("CLI --exclude normalizes ./ prefixes without over-excluding", () => {
    const partial = runChecker([
      "check_coverage_floor",
      "--exclude",
      "./scripts",
      "--no-citations",
    ]);
    expect(partial.exitCode).toBe(1);
    expect(partial.stderr).toContain("ERR_STALE_POINTER_FOUND");

    const clean = runChecker([
      "check_coverage_floor",
      "--exclude",
      "./.github",
      "--exclude",
      "./bunfig.toml",
      "--exclude",
      "./scripts",
      "--exclude",
      "./tests",
      "--no-citations",
    ]);
    expect(clean.exitCode).toBe(0);
  });

  test("CLI --json emits structured results with pre-truncation counts", () => {
    const result = runChecker([
      "check_coverage_floor",
      "--json",
      "--no-citations",
      "--max-hits",
      "2",
    ]);
    expect(result.exitCode).toBe(1);
    const data = JSON.parse(
      result.stdout.slice(result.stdout.indexOf("{")),
    ) as {
      ok: boolean;
      patterns: Array<{
        hitCount: number;
        truncated: boolean;
        hits: unknown[];
      }>;
    };
    expect(data.ok).toBe(false);
    expect(data.patterns[0]!.hitCount).toBeGreaterThan(2);
    expect(data.patterns[0]!.truncated).toBe(true);
    expect(data.patterns[0]!.hits).toHaveLength(2);
  });

  test("parsePatternFileText handles CRLF and whitespace-only lines", () => {
    const parsed = parsePatternFileText(
      "  spaced_name  \ttrimmed reason\tlib/a.ts\r\n   \nnext_name\r\n",
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.pattern).toBe("spaced_name");
    expect(parsed[0]!.reason).toBe("trimmed reason");
    expect(parsed[1]!.pattern).toBe("next_name");
  });

  test("CLI exits 2 for unknown flags and unreadable or empty pattern files", () => {
    expect(runChecker(["--bogus"]).exitCode).toBe(2);
    const missing = runChecker(["--file", "/nonexistent/stale-patterns.txt"]);
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toContain("cannot read pattern file");
    const emptyPath = join(
      tmpdir(),
      `stale-pointers-empty-${crypto.randomUUID()}.txt`,
    );
    writeFileSync(emptyPath, "# only a comment\n\n");
    const empty = runChecker(["--file", emptyPath]);
    expect(empty.exitCode).toBe(2);
    expect(empty.stderr).toContain("no patterns in");
  });

  test("CLI --file reports reasons and fails on any pattern hit", () => {
    const absent = `absent_${"retired"}_name`;
    const patternFile = join(
      tmpdir(),
      `stale-pointers-multi-${crypto.randomUUID()}.txt`,
    );
    writeFileSync(
      patternFile,
      `${absent}\tnothing here\ncheck_coverage_floor\tretired checker name\n`,
    );
    const result = runChecker(["--file", patternFile, "--no-citations"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("retired checker name");
    expect(result.stderr).toContain("ERR_STALE_POINTER_FOUND");
  });

  test("CLI --file honors per-pattern allowlist", () => {
    const present = "check_coverage_floor";
    const patternFile = join(
      tmpdir(),
      `stale-pointers-${crypto.randomUUID()}.txt`,
    );
    writeFileSync(
      patternFile,
      `${present}\treason text\t./scripts/check_coverage_floor.ts\n`,
    );
    const result = runChecker([
      "--file",
      patternFile,
      "--exclude",
      ".github",
      "--exclude",
      "bunfig.toml",
      "--exclude",
      "tests",
      "--no-citations",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("check:stale-pointers: OK");
  });
});
