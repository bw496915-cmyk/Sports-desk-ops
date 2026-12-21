import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_FUNCTION_FLOOR,
  DEFAULT_LINE_FLOOR,
  parseArgs,
  sumLcovTotals,
} from "../scripts/check_coverage_floor.ts";

const SCRIPT_PATH = join(
  import.meta.dir,
  "..",
  "scripts",
  "check_coverage_floor.ts",
);

const FIXTURE_LCOV = [
  "TN:",
  "SF:lib/example_a.ts",
  "LF:10",
  "LH:5",
  "FNF:4",
  "FNH:2",
  "end_of_record",
  "SF:lib/example_b.ts",
  "LF:10",
  "LH:10",
  "FNF:2",
  "FNH:2",
  "end_of_record",
  "",
].join("\n");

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

describe("check_coverage_floor", () => {
  test("sumLcovTotals aggregates LF/LH/FNF/FNH across files", () => {
    expect(sumLcovTotals(FIXTURE_LCOV)).toEqual({
      files: 2,
      linesFound: 20,
      linesHit: 15,
      functionsFound: 6,
      functionsHit: 4,
    });
  });

  test("sumLcovTotals rejects malformed count records", () => {
    expect(() => sumLcovTotals("SF:x.ts\nLF:nope\n")).toThrow(
      "ERR_COVERAGE_LCOV_PARSE",
    );
    expect(() => sumLcovTotals("SF:x.ts\nLF:\n")).toThrow(
      "ERR_COVERAGE_LCOV_PARSE",
    );
    expect(() => sumLcovTotals("SF:x.ts\nLF:0x10\n")).toThrow(
      "ERR_COVERAGE_LCOV_PARSE",
    );
  });

  test("sumLcovTotals rejects incomplete records", () => {
    expect(() =>
      sumLcovTotals("SF:lib/truncated.ts\nLF:10\nLH:10\nend_of_record\n"),
    ).toThrow("ERR_COVERAGE_LCOV_PARSE: incomplete");
    expect(() => sumLcovTotals("SF:lib/truncated.ts\n")).toThrow(
      "ERR_COVERAGE_LCOV_PARSE: incomplete",
    );
  });

  test("sumLcovTotals rejects inconsistent counts", () => {
    expect(() =>
      sumLcovTotals("SF:lib/x.ts\nLF:10\nLH:20\nFNF:1\nFNH:1\nend_of_record\n"),
    ).toThrow("ERR_COVERAGE_LCOV_PARSE: inconsistent");
    expect(() =>
      sumLcovTotals("SF:lib/x.ts\nLF:10\nLH:5\nFNF:1\nFNH:2\nend_of_record\n"),
    ).toThrow("ERR_COVERAGE_LCOV_PARSE: inconsistent");
  });

  test("sumLcovTotals rejects duplicates and stray counts", () => {
    expect(() => sumLcovTotals("LF:10\n")).toThrow("outside an SF record");
    expect(() =>
      sumLcovTotals("SF:lib/x.ts\nLF:10\nLF:9\nLH:1\nFNF:1\nFNH:1\n"),
    ).toThrow("duplicate LF: record");
    expect(() => sumLcovTotals("end_of_record\n")).toThrow(
      "without a preceding SF record",
    );
  });

  test("sumLcovTotals accepts CRLF line endings", () => {
    expect(sumLcovTotals(FIXTURE_LCOV.replaceAll("\n", "\r\n"))).toEqual({
      files: 2,
      linesFound: 20,
      linesHit: 15,
      functionsFound: 6,
      functionsHit: 4,
    });
  });

  test("parseArgs defaults to the ratchet floors", () => {
    const options = parseArgs([]);
    expect(options.lineFloor).toBe(DEFAULT_LINE_FLOOR);
    expect(options.functionFloor).toBe(DEFAULT_FUNCTION_FLOOR);
  });

  test("CLI passes at the default floors and fails closed otherwise", () => {
    const dir = mkdtempSync(join(tmpdir(), "coverage-floor-"));
    try {
      const lcovPath = join(dir, "lcov.info");
      writeFileSync(lcovPath, FIXTURE_LCOV);

      const passing = runChecker(["--lcov", lcovPath]);
      expect(passing.exitCode).toBe(0);
      expect(passing.stdout).toContain("check:coverage-floor: OK");

      const missingFloor = runChecker(["--lcov", lcovPath, "--lines", "0.99"]);
      expect(missingFloor.exitCode).toBe(1);
      expect(missingFloor.stderr).toContain("ERR_COVERAGE_FLOOR_MISS");

      const missingReport = runChecker(["--lcov", join(dir, "absent.info")]);
      expect(missingReport.exitCode).toBe(1);
      expect(missingReport.stderr).toContain("ERR_COVERAGE_LCOV_MISSING");

      const truncatedPath = join(dir, "truncated.info");
      writeFileSync(
        truncatedPath,
        "SF:lib/covered.ts\nLF:10\nLH:20\nFNF:10\nFNH:10\nend_of_record\nSF:lib/truncated.ts\n",
      );
      const truncated = runChecker(["--lcov", truncatedPath]);
      expect(truncated.exitCode).toBe(1);
      expect(truncated.stderr).toContain("ERR_COVERAGE_LCOV_PARSE");

      const missingValue = runChecker(["--lines"]);
      expect(missingValue.exitCode).toBe(2);
      expect(missingValue.stderr).toContain("ERR_COVERAGE_FLOOR_USAGE");

      const unknownFlag = runChecker(["--bogus", "1"]);
      expect(unknownFlag.exitCode).toBe(2);
      expect(unknownFlag.stderr).toContain("ERR_COVERAGE_FLOOR_USAGE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
