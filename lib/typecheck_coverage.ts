/**
 * @file lib/typecheck_coverage.ts
 * @description Typecheck-coverage audit: every file the root tsconfig excludes
 *              must be claimed by some other project's include set, or it
 *              silently falls out of every typecheck run. Enumeration is
 *              purely syntactic (each project's own include/files patterns,
 *              expanded with Bun.Glob; include/exclude/files are not inherited
 *              through `extends`) — it does not invoke tsc/bun-check.
 */
import { readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { readJsoncStrictSync } from "./jsonc_strict.ts";

export interface TypecheckCoverageReport {
  /** Root-relative posix paths excluded by the root tsconfig. */
  readonly rootExcludedFiles: readonly string[];
  /** Excluded files no project claims — typecheck dead zones. */
  readonly uncoveredFiles: readonly string[];
  readonly claimedFiles: number;
}

const SKIP_SEGMENTS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".worktrees",
  "scratch",
  "Scratch",
]);

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

function readConfigJson(configPath: string): Record<string, unknown> | null {
  try {
    const json = readJsoncStrictSync(configPath);
    return isRecord(json) ? json : null;
  } catch {
    // ignore: unreadable or invalid config reads as no config
    return null;
  }
}

/**
 * Include patterns for one project. TypeScript does not inherit
 * `include`/`exclude`/`files` through `extends` (only compilerOptions):
 * a config without its own `include` defaults to all files under its own
 * directory, unless it declares `files` (solution-style configs compile
 * only those entries — possibly none).
 */
function effectiveIncludePatterns(
  configPath: string,
  rootDir: string,
): string[] {
  const json = readConfigJson(configPath);
  const baseDir = dirname(configPath);
  if (json !== null && "include" in json) {
    return stringArray(json.include).map((pattern) =>
      toPosix(join(relative(rootDir, baseDir), pattern)),
    );
  }
  if (json !== null && "files" in json) return [];
  const relDir = toPosix(relative(rootDir, baseDir));
  return [relDir === "" ? "**/*" : `${relDir}/**/*`];
}

/** A project's own exclude patterns only (never inherited). */
function effectiveExcludePatterns(
  configPath: string,
  rootDir: string,
): string[] {
  const json = readConfigJson(configPath);
  if (json === null || !("exclude" in json)) return [];
  const baseDir = dirname(configPath);
  return stringArray(json.exclude).map((pattern) =>
    toPosix(join(relative(rootDir, baseDir), pattern)),
  );
}

function matchesAnyPattern(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => new Bun.Glob(pattern).match(path));
}

/** The config's own `files` entries (root-relative); not inherited. */
function effectiveFilesEntries(configPath: string, rootDir: string): string[] {
  const json = readConfigJson(configPath);
  if (json === null) return [];
  const baseDir = dirname(configPath);
  return stringArray(json.files).map((entry) =>
    toPosix(join(relative(rootDir, baseDir), entry)),
  );
}

/**
 * Files reachable through `compilerOptions.paths` targets and relative
 * `types` entries — program inputs that `include` never lists (e.g. the
 * generated nsh types tree).
 */
function effectiveAmbientPatterns(
  configPath: string,
  rootDir: string,
): string[] {
  const json = readConfigJson(configPath);
  if (json === null) return [];
  const baseDir = dirname(configPath);
  const patterns: string[] = [];
  const options = isRecord(json.compilerOptions) ? json.compilerOptions : null;
  if (options !== null && isRecord(options.paths)) {
    for (const targets of Object.values(options.paths)) {
      for (const target of stringArray(targets)) {
        const abs = toPosix(join(relative(rootDir, baseDir), target));
        patterns.push(abs);
        // Ambient declaration trees reference each other below the mapped
        // glob level (e.g. types/fs/promises.d.ts under a "./types/*.d.ts"
        // mapping); claim the target's directory subtree as well.
        const star = abs.indexOf("*");
        if (star > 0) {
          const dir = abs.slice(0, abs.lastIndexOf("/", star));
          patterns.push(`${dir}/**/*.d.ts`);
        }
      }
    }
  }
  for (const entry of stringArray(options?.types)) {
    if (entry.startsWith(".")) {
      patterns.push(toPosix(join(relative(rootDir, baseDir), entry)));
    }
  }
  return patterns;
}

function hasSkipSegment(path: string): boolean {
  return path.split("/").some((segment) => SKIP_SEGMENTS.has(segment));
}

const TS_SOURCE_RE = /\.(ts|tsx|mts|cts)$/;

/** Only TS-family files can be program inputs; configs/dist outputs never are. */
function isTsSourceFile(path: string): boolean {
  return TS_SOURCE_RE.test(path);
}

async function expandPatterns(
  rootDir: string,
  patterns: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const pattern of patterns) {
    const glob = new Bun.Glob(pattern);
    for await (const match of glob.scan({ cwd: rootDir, onlyFiles: true })) {
      const posix = toPosix(match);
      if (isTsSourceFile(posix)) out.add(posix);
    }
  }
  return out;
}

function findProjectConfigs(rootDir: string): string[] {
  // Manual walk: Bun.Glob skips dot-directories (e.g. packages/nsh-desk/.nsh),
  // which hold real project configs.
  const configs: string[] = [];
  const pending: string[] = [rootDir];
  const visitedDirs = new Set<string>();
  while (pending.length > 0) {
    const dir = pending.pop()!;
    // Symlinked-directory cycles would otherwise be walked until PATH_MAX;
    // a realpath visited-set terminates them immediately.
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      // ignore: skip directories that vanish mid-scan
      continue;
    }
    if (visitedDirs.has(realDir)) continue;
    visitedDirs.add(realDir);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      // ignore: skip directories that vanish mid-scan
      continue;
    }
    for (const name of entries) {
      if (SKIP_SEGMENTS.has(name)) continue;
      const full = join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        // ignore: skip entries that vanish mid-scan
        continue;
      }
      if (isDir) {
        pending.push(full);
      } else if (/^tsconfig.*\.json$/.test(name)) {
        configs.push(full);
      }
    }
  }
  return configs.sort();
}

/**
 * Enumerate root-excluded files and subtract everything claimed by any
 * project config in the tree (include patterns through extends chains,
 * plus `files` entries).
 */
export async function collectTypecheckCoverage(
  rootDir: string,
): Promise<TypecheckCoverageReport> {
  const rootConfigPath = resolve(rootDir, "tsconfig.json");
  const rootJson = readJsoncStrictSync(rootConfigPath) as Record<
    string,
    unknown
  >;
  const excludeEntries = stringArray(rootJson.exclude);

  const excluded = new Set<string>();
  for (const entry of excludeEntries) {
    const abs = resolve(rootDir, entry);
    let isDir = false;
    try {
      isDir = statSync(abs).isDirectory();
    } catch {
      isDir = false;
    }
    const patterns =
      isDir && !entry.includes("*") ? [`${entry}/**/*`] : [entry];
    for (const match of await expandPatterns(rootDir, patterns)) {
      // Nested scratch worktrees / vendored checkouts under an excluded
      // directory are not coverage targets for this repo's projects.
      if (!hasSkipSegment(match)) excluded.add(match);
    }
  }

  const claimed = new Set<string>();
  for (const configPath of findProjectConfigs(rootDir)) {
    const patterns = [
      ...effectiveIncludePatterns(configPath, rootDir),
      ...effectiveFilesEntries(configPath, rootDir),
      ...effectiveAmbientPatterns(configPath, rootDir),
    ];
    const excludes = effectiveExcludePatterns(configPath, rootDir);
    for (const match of await expandPatterns(rootDir, patterns)) {
      // A project's own exclude subtracts from its claim (e.g. the root
      // project must not "claim" the very files it excludes).
      if (!matchesAnyPattern(match, excludes)) claimed.add(match);
    }
  }

  const rootExcludedFiles = [...excluded].sort();
  return {
    rootExcludedFiles,
    uncoveredFiles: rootExcludedFiles.filter((f) => !claimed.has(f)),
    claimedFiles: claimed.size,
  };
}
