#!/usr/bin/env bun
/**
 * @file scripts/check_coverage_floor.ts
 * @description Aggregate coverage ratchet over `coverage/lcov.info` produced by
 *   `bun run test:colocated --coverage` (upstream Bun reporters are configured in
 *   bunfig.toml). Bun 1.4.5 `coverageThreshold` behaved per file in measurement
 *   (2026-12-18), not on the aggregate, so the aggregate floor is enforced here
 *   from lcov totals.
 *
 * Measured 2026-12-18 (Bun 1.4.5, clean origin/main worktree, colocated subset
 * lib/ scripts/ workers/): lcov totals 49.39% lines (37613/76153), 53.05%
 * functions (1946/3668), 294 files. Default floors sit ~3pts under measured.
 *
 * Profiles: `colocated` (default, PR gate via test:colocated --coverage) and
 * `tests` (main-push gate via the verify job's tests/ run, measured
 * 2026-12-18 locally: lcov 76.70% lines (219939/286769), 82.37% functions
 * (12923/15689), 982 files; floors ~3.5pts under). Explicit --lines/--functions
 * override the selected profile regardless of argument order.
 *
 * Floors are measured values, not aspirations. Raise them only with a
 * re-measured aggregate in the same commit; if coverage falls below a floor,
 * fix the coverage or re-baseline explicitly in the commit body with the new
 * measurement — never lower a floor silently to make the gate pass.
 *
 * Usage: bun scripts/check_coverage_floor.ts [--profile colocated|tests] [--lcov <path>] [--lines <0..1>] [--functions <0..1>]
 * Exit codes: 0 passed, 1 floor missed or unreadable lcov, 2 usage error.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const DEFAULT_LCOV_PATH = path.join(REPO_ROOT, "coverage", "lcov.info");
export const DEFAULT_LINE_FLOOR = 0.46;
export const DEFAULT_FUNCTION_FLOOR = 0.5;
export const TESTS_LINE_FLOOR = 0.73;
export const TESTS_FUNCTION_FLOOR = 0.79;

export const COVERAGE_PROFILES = {
  colocated: { lines: DEFAULT_LINE_FLOOR, functions: DEFAULT_FUNCTION_FLOOR },
  tests: { lines: TESTS_LINE_FLOOR, functions: TESTS_FUNCTION_FLOOR },
} as const;

export type CoverageProfileName = keyof typeof COVERAGE_PROFILES;

interface CoverageTotals {
  readonly files: number;
  readonly linesFound: number;
  readonly linesHit: number;
  readonly functionsFound: number;
  readonly functionsHit: number;
}

interface CoverageFloorOptions {
  readonly lcovPath: string;
  readonly profile: CoverageProfileName;
  readonly lineFloor: number;
  readonly functionFloor: number;
}

function usageError(message: string): never {
  console.error(`ERR_COVERAGE_FLOOR_USAGE: ${message}`);
  console.error(
    "Usage: bun scripts/check_coverage_floor.ts [--profile colocated|tests] [--lcov <path>] [--lines <0..1>] [--functions <0..1>]",
  );
  process.exit(2);
}

function parseFloor(flag: string, raw: string | undefined): number {
  const value = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    usageError(
      `${flag} expects a number in [0, 1], got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

export function parseArgs(argv: readonly string[]): CoverageFloorOptions {
  let lcovPath = DEFAULT_LCOV_PATH;
  let profile: CoverageProfileName = "colocated";
  let explicitLines: number | undefined;
  let explicitFunctions: number | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--profile") {
      if (value !== "colocated" && value !== "tests") {
        usageError(
          `unknown profile ${JSON.stringify(value)} (expected colocated|tests)`,
        );
      }
      profile = value;
      i += 1;
    } else if (flag === "--lcov") {
      if (value === undefined) usageError("--lcov expects a path");
      lcovPath = path.resolve(REPO_ROOT, value);
      i += 1;
    } else if (flag === "--lines") {
      explicitLines = parseFloor(flag, value);
      i += 1;
    } else if (flag === "--functions") {
      explicitFunctions = parseFloor(flag, value);
      i += 1;
    } else {
      usageError(`unknown argument ${JSON.stringify(flag)}`);
    }
  }
  const profileFloors = COVERAGE_PROFILES[profile];
  return {
    lcovPath,
    profile,
    lineFloor: explicitLines ?? profileFloors.lines,
    functionFloor: explicitFunctions ?? profileFloors.functions,
  };
}

function countField(prefix: string, line: string): number {
  const raw = line.slice(prefix.length);
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `ERR_COVERAGE_LCOV_PARSE: malformed ${prefix} record ${JSON.stringify(line)}`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(
      `ERR_COVERAGE_LCOV_PARSE: count out of range in record ${JSON.stringify(line)}`,
    );
  }
  return value;
}

interface LcovRecordCounts {
  linesFound?: number;
  linesHit?: number;
  functionsFound?: number;
  functionsHit?: number;
}

export function sumLcovTotals(text: string): CoverageTotals {
  let files = 0;
  let linesFound = 0;
  let linesHit = 0;
  let functionsFound = 0;
  let functionsHit = 0;
  let currentSf: string | null = null;
  let current: LcovRecordCounts = {};

  const finishRecord = (): void => {
    if (currentSf === null) {
      throw new Error(
        "ERR_COVERAGE_LCOV_PARSE: end_of_record without a preceding SF record",
      );
    }
    const {
      linesFound: lf,
      linesHit: lh,
      functionsFound: fnf,
      functionsHit: fnh,
    } = current;
    if (
      lf === undefined ||
      lh === undefined ||
      fnf === undefined ||
      fnh === undefined
    ) {
      throw new Error(
        `ERR_COVERAGE_LCOV_PARSE: incomplete lcov record for ${JSON.stringify(currentSf)} (LF/LH/FNF/FNH all required)`,
      );
    }
    if (lh > lf || fnh > fnf) {
      throw new Error(
        `ERR_COVERAGE_LCOV_PARSE: inconsistent counts for ${JSON.stringify(currentSf)} (LH=${lh} LF=${lf} FNH=${fnh} FNF=${fnf})`,
      );
    }
    files += 1;
    linesFound += lf;
    linesHit += lh;
    functionsFound += fnf;
    functionsHit += fnh;
    currentSf = null;
    current = {};
  };

  const setCount = (
    field: keyof LcovRecordCounts,
    prefix: string,
    line: string,
  ): void => {
    if (currentSf === null) {
      throw new Error(
        `ERR_COVERAGE_LCOV_PARSE: ${prefix} record outside an SF record: ${JSON.stringify(line)}`,
      );
    }
    if (current[field] !== undefined) {
      throw new Error(
        `ERR_COVERAGE_LCOV_PARSE: duplicate ${prefix} record for ${JSON.stringify(currentSf)}`,
      );
    }
    current[field] = countField(prefix, line);
  };

  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("SF:")) {
      if (currentSf !== null) finishRecord();
      currentSf = line.slice(3);
    } else if (line.startsWith("LF:")) setCount("linesFound", "LF:", line);
    else if (line.startsWith("LH:")) setCount("linesHit", "LH:", line);
    else if (line.startsWith("FNF:")) setCount("functionsFound", "FNF:", line);
    else if (line.startsWith("FNH:")) setCount("functionsHit", "FNH:", line);
    else if (line === "end_of_record") finishRecord();
  }
  if (currentSf !== null) finishRecord();
  return { files, linesFound, linesHit, functionsFound, functionsHit };
}

function formatPct(ratio: number): string {
  return `${(ratio * 100).toFixed(2)}%`;
}

function main(): number {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(options.lcovPath)) {
    console.error(
      `ERR_COVERAGE_LCOV_MISSING: no lcov report at ${options.lcovPath}; run bun run test:colocated --coverage first`,
    );
    return 1;
  }
  let totals: CoverageTotals;
  try {
    totals = sumLcovTotals(readFileSync(options.lcovPath, "utf8"));
  } catch (error) {
    console.error(
      `ERR_COVERAGE_LCOV_PARSE: cannot read lcov totals from ${options.lcovPath}: ${String(error)}`,
    );
    return 1;
  }
  if (totals.linesFound === 0 || totals.functionsFound === 0) {
    console.error(
      `ERR_COVERAGE_LCOV_EMPTY: lcov report at ${options.lcovPath} has no line/function totals (${totals.files} file record(s))`,
    );
    return 1;
  }
  const linesRatio = totals.linesHit / totals.linesFound;
  const functionsRatio = totals.functionsHit / totals.functionsFound;
  const misses: string[] = [];
  if (linesRatio < options.lineFloor) {
    misses.push(
      `lines ${formatPct(linesRatio)} (${totals.linesHit}/${totals.linesFound}) < floor ${formatPct(options.lineFloor)}`,
    );
  }
  if (functionsRatio < options.functionFloor) {
    misses.push(
      `functions ${formatPct(functionsRatio)} (${totals.functionsHit}/${totals.functionsFound}) < floor ${formatPct(options.functionFloor)}`,
    );
  }
  if (misses.length > 0) {
    console.error(
      `ERR_COVERAGE_FLOOR_MISS [profile ${options.profile}]: aggregate coverage below floor over ${totals.files} file(s): ${misses.join("; ")}`,
    );
    return 1;
  }
  console.log(
    `check:coverage-floor: OK [profile ${options.profile}] — lines ${formatPct(linesRatio)} (${totals.linesHit}/${totals.linesFound}) >= ${formatPct(options.lineFloor)}, functions ${formatPct(functionsRatio)} (${totals.functionsHit}/${totals.functionsFound}) >= ${formatPct(options.functionFloor)} (${totals.files} files)`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
