#!/usr/bin/env bun
/**
 * @file scripts/check_stale_pointers.ts
 * @description Fails when a retired identifier (typically a removed script or
 *   symbol name) still appears anywhere in the tracked tree. On a clean scan,
 *   chains check:spec-citations so a rename/dedupe sweep is only done when
 *   both pass.
 *
 * Usage:
 *   bun scripts/check_stale_pointers.ts <literal-pattern> [flags]
 *   bun scripts/check_stale_pointers.ts --file scripts/stale-pointers.txt [flags]
 *
 * Pattern file format: one pattern per line, tab-separated
 * `pattern<TAB>reason<TAB>allowlist` (reason and allowlist optional;
 * allowlist is comma-separated repo-relative paths exempt for that pattern).
 * Lines starting with `#` and blank lines are ignored. The pattern file
 * itself is always skipped: it necessarily contains the names it guards.
 *
 * Exit codes: 0 clean, 1 hits found or citation gate failed, 2 usage/git error.
 */
import { join, resolve } from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const DEFAULT_MAX_HITS = 100;

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "ico",
  "avif",
  "heic",
  "gz",
  "zip",
  "pdf",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "mp3",
  "mp4",
  "wasm",
  "sqlite",
  "sqlite3",
  "db",
]);

export interface StaleHit {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

export interface StalePattern {
  readonly pattern: string;
  readonly reason: string;
  readonly allowFiles: ReadonlySet<string>;
}

interface PatternResult {
  readonly pattern: StalePattern;
  readonly totalHits: number;
  readonly truncated: boolean;
  readonly hits: readonly StaleHit[];
}

interface CheckerOptions {
  readonly patterns: readonly StalePattern[];
  readonly excludes: readonly string[];
  readonly patternFileRel: string | null;
  readonly wordMatch: boolean;
  readonly json: boolean;
  readonly maxHits: number;
  readonly runCitations: boolean;
}

/**
 * Repo-relative path as `git ls-files` spells it: no leading `./`, no
 * duplicate or trailing slashes. Applied to --exclude values and pattern
 * allowlist entries so `./scripts`, `scripts/`, and `scripts` all match
 * the same tracked paths.
 */
export function normalizeRepoPath(raw: string): string {
  let path = raw.trim().replace(/\/{2,}/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  return path.replace(/\/+$/, "");
}

function usageError(message: string): never {
  console.error(`ERR_STALE_POINTER_USAGE: ${message}`);
  console.error(
    "Usage: bun scripts/check_stale_pointers.ts <pattern> | --file <patterns.txt>\n" +
      "       [--exclude <path>]... [--word] [--json] [--max-hits <n>] [--no-citations]",
  );
  process.exit(2);
}

export function parsePatternFileText(text: string): StalePattern[] {
  const byPattern = new Map<string, StalePattern>();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const [rawPattern = "", reason = "", allow = ""] = line.split("\t");
    const pattern = rawPattern.trim();
    if (pattern === "") continue;
    const allowFiles = new Set(
      allow
        .split(",")
        .map((entry) => normalizeRepoPath(entry))
        .filter(Boolean),
    );
    const existing = byPattern.get(pattern);
    if (existing) {
      // Duplicate entries merge: first reason wins, allowlists union. Scan
      // results are keyed by pattern string, so duplicates must not survive
      // as separate entries (they would double-count the same hits).
      byPattern.set(pattern, {
        pattern,
        reason: existing.reason || reason.trim(),
        allowFiles: new Set([...existing.allowFiles, ...allowFiles]),
      });
    } else {
      byPattern.set(pattern, { pattern, reason: reason.trim(), allowFiles });
    }
  }
  return [...byPattern.values()];
}

async function loadPatternFile(
  absolutePath: string,
  displayPath: string,
): Promise<StalePattern[]> {
  let text: string;
  try {
    text = await Bun.file(absolutePath).text();
  } catch (error) {
    usageError(`cannot read pattern file "${displayPath}": ${String(error)}`);
  }
  const patterns = parsePatternFileText(text);
  if (patterns.length === 0) {
    usageError(`no patterns in ${displayPath}`);
  }
  return patterns;
}

async function parseArgs(argv: readonly string[]): Promise<CheckerOptions> {
  const excludes: string[] = [];
  let wordMatch = false;
  let json = false;
  let maxHits = DEFAULT_MAX_HITS;
  let runCitations = true;
  let file: string | null = null;
  const literal: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--file") {
      file = argv[i + 1] ?? usageError("--file requires a path");
      i += 1;
    } else if (arg === "--exclude") {
      excludes.push(
        normalizeRepoPath(
          argv[i + 1] ?? usageError("--exclude requires a path"),
        ),
      );
      i += 1;
    } else if (arg === "--word") {
      wordMatch = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--max-hits") {
      const raw =
        argv[i + 1] ?? usageError("--max-hits requires a positive integer");
      const value = Number(raw);
      if (!Number.isInteger(value) || value <= 0) {
        usageError("--max-hits requires a positive integer");
      }
      maxHits = value;
      i += 1;
    } else if (arg === "--no-citations") {
      runCitations = false;
    } else if (arg.startsWith("-")) {
      usageError(`unknown flag: ${arg}`);
    } else {
      literal.push(arg);
    }
  }

  if (file !== null && literal.length > 0) {
    usageError("cannot combine --file with a positional pattern");
  }
  if (file === null && literal.length === 0) {
    usageError("expected a pattern or --file <path>");
  }
  if (literal.length > 1) {
    usageError("expected exactly one positional pattern");
  }

  if (file !== null) {
    const absolutePath = resolve(REPO_ROOT, file);
    const patterns = await loadPatternFile(absolutePath, file);
    return {
      patterns,
      excludes,
      patternFileRel: absolutePath.startsWith(`${REPO_ROOT}/`)
        ? absolutePath.slice(REPO_ROOT.length + 1)
        : null,
      wordMatch,
      json,
      maxHits,
      runCitations,
    };
  }

  const pattern = literal[0]!;
  if (pattern.trim() === "") {
    usageError("pattern must be non-empty");
  }
  return {
    patterns: [{ pattern, reason: "", allowFiles: new Set() }],
    excludes,
    patternFileRel: null,
    wordMatch,
    json,
    maxHits,
    runCitations,
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function findPatternInText(
  pattern: string,
  text: string,
  file: string,
  wordMatch = false,
): StaleHit[] {
  const hits: StaleHit[] = [];
  const lines = text.split("\n");
  const wordPattern = wordMatch
    ? new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(pattern)}(?![A-Za-z0-9_])`)
    : null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const matched = wordPattern
      ? wordPattern.test(line)
      : line.includes(pattern);
    if (matched) {
      hits.push({ file, line: i + 1, text: line.trim().slice(0, 200) });
    }
  }
  return hits;
}

export function isSkippableBinaryPath(file: string): boolean {
  const dot = file.lastIndexOf(".");
  if (dot < 0) return false;
  return BINARY_EXTENSIONS.has(file.slice(dot + 1).toLowerCase());
}

function isExcluded(file: string, excludes: readonly string[]): boolean {
  return excludes.some((ex) => file === ex || file.startsWith(`${ex}/`));
}

function trackedFiles(): string[] | null {
  const result = spawnSyncBounded(["git", "ls-files"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    console.error(
      `ERR_STALE_POINTER_GIT: git ls-files failed (exit ${result.exitCode}): ${new TextDecoder().decode(result.stderr).trim()}`,
    );
    return null;
  }
  return new TextDecoder()
    .decode(result.stdout)
    .trim()
    .split("\n")
    .filter(Boolean);
}

function runSpecCitations(forwardOutput: boolean): number {
  const result = spawnSyncBounded(["bun", "run", "check:spec-citations"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (forwardOutput) {
    const stdout = new TextDecoder().decode(result.stdout);
    const stderr = new TextDecoder().decode(result.stderr);
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  }
  if (result.exitCode !== 0) {
    console.error(
      `ERR_STALE_POINTER_CITATIONS: check:spec-citations failed (exit ${result.exitCode})`,
    );
    return 1;
  }
  return 0;
}

async function main(): Promise<number> {
  const options = await parseArgs(process.argv.slice(2));
  const files = trackedFiles();
  if (files === null) return 2;

  const hitsByPattern = new Map<string, StaleHit[]>(
    options.patterns.map((entry) => [entry.pattern, []]),
  );
  let binarySkipped = 0;
  for (const file of files) {
    if (file === options.patternFileRel) continue;
    if (isSkippableBinaryPath(file)) {
      binarySkipped += 1;
      continue;
    }
    if (isExcluded(file, options.excludes)) continue;
    let text: string;
    try {
      text = await Bun.file(join(REPO_ROOT, file)).text();
    } catch (error) {
      console.error(
        `ERR_STALE_POINTER_READ: cannot read ${file}: ${String(error)}`,
      );
      return 1;
    }
    for (const entry of options.patterns) {
      if (entry.allowFiles.has(file)) continue;
      hitsByPattern
        .get(entry.pattern)!
        .push(
          ...findPatternInText(entry.pattern, text, file, options.wordMatch),
        );
    }
  }

  const results: PatternResult[] = options.patterns.map((entry) => {
    const all = hitsByPattern.get(entry.pattern)!;
    return {
      pattern: entry,
      totalHits: all.length,
      truncated: all.length > options.maxHits,
      hits: all.slice(0, options.maxHits),
    };
  });
  const totalHits = results.reduce((sum, r) => sum + r.totalHits, 0);

  if (options.json) {
    let citations: { ran: boolean; ok: boolean } | undefined;
    let citationExit = 0;
    if (totalHits === 0 && options.runCitations) {
      const code = runSpecCitations(false);
      citations = { ran: true, ok: code === 0 };
      citationExit = code;
    }
    console.log(
      JSON.stringify(
        {
          ok: totalHits === 0 && citationExit === 0,
          trackedFiles: files.length,
          binarySkipped,
          patterns: results.map((r) => ({
            pattern: r.pattern.pattern,
            reason: r.pattern.reason,
            hitCount: r.totalHits,
            truncated: r.truncated,
            hits: r.hits,
          })),
          ...(citations ? { citations } : {}),
        },
        null,
        2,
      ),
    );
    return totalHits > 0 ? 1 : citationExit;
  }

  for (const result of results) {
    if (result.totalHits === 0) {
      console.log(
        `check:stale-pointers: OK — no occurrence of ${JSON.stringify(result.pattern.pattern)} in ${files.length} tracked file(s) (${binarySkipped} binary skipped)`,
      );
      continue;
    }
    console.error(
      `${result.pattern.pattern}${result.pattern.reason ? ` — ${result.pattern.reason}` : ""}:`,
    );
    for (const hit of result.hits) {
      console.error(`${hit.file}:${hit.line}: ${hit.text}`);
    }
    if (result.truncated) {
      console.error(
        `  … truncated at ${result.hits.length} of ${result.totalHits} (--max-hits)`,
      );
    }
  }
  if (totalHits > 0) {
    console.error(
      `ERR_STALE_POINTER_FOUND: ${totalHits} occurrence(s) of ${options.patterns.map((p) => JSON.stringify(p.pattern)).join(", ")} in tracked tree`,
    );
    return 1;
  }
  if (!options.runCitations) return 0;
  console.log("check:stale-pointers: running check:spec-citations");
  return runSpecCitations(true);
}

if (import.meta.main) {
  process.exit(await main());
}
