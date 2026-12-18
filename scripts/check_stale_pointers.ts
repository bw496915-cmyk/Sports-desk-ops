#!/usr/bin/env bun
/**
 * @file scripts/check_stale_pointers.ts
 * @description Fails when a literal pattern (typically a removed script or
 *   symbol name) still appears anywhere in the tracked tree. Companion to
 *   check:spec-citations, which it runs after a clean scan: a rename/dedupe
 *   sweep is only done when both pass.
 *
 * Usage: bun scripts/check_stale_pointers.ts <literal-pattern>
 * Exit codes: 0 clean, 1 stale hits found or citation gate failed, 2 usage/git error.
 */
import { join, resolve } from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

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

export function findPatternInText(
  pattern: string,
  text: string,
  file: string,
): StaleHit[] {
  const hits: StaleHit[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.includes(pattern)) {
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

function runSpecCitations(): number {
  console.log("check:stale-pointers: running check:spec-citations");
  const result = spawnSyncBounded(["bun", "run", "check:spec-citations"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  if (result.exitCode !== 0) {
    console.error(
      `ERR_STALE_POINTER_CITATIONS: check:spec-citations failed (exit ${result.exitCode})`,
    );
    return 1;
  }
  return 0;
}

async function main(): Promise<number> {
  const pattern = process.argv[2];
  if (pattern === undefined || process.argv.length > 3) {
    console.error(
      "ERR_STALE_POINTER_USAGE: expected exactly one literal pattern argument",
    );
    console.error(
      "Usage: bun scripts/check_stale_pointers.ts <literal-pattern>",
    );
    return 2;
  }
  const files = trackedFiles();
  if (files === null) return 2;

  const hits: StaleHit[] = [];
  let binarySkipped = 0;
  for (const file of files) {
    if (isSkippableBinaryPath(file)) {
      binarySkipped += 1;
      continue;
    }
    let text: string;
    try {
      text = await Bun.file(join(REPO_ROOT, file)).text();
    } catch (error) {
      console.error(
        `ERR_STALE_POINTER_READ: cannot read ${file}: ${String(error)}`,
      );
      return 1;
    }
    hits.push(...findPatternInText(pattern, text, file));
  }

  if (hits.length > 0) {
    for (const hit of hits) {
      console.error(`${hit.file}:${hit.line}: ${hit.text}`);
    }
    console.error(
      `ERR_STALE_POINTER_FOUND: ${hits.length} occurrence(s) of ${JSON.stringify(pattern)} in tracked tree`,
    );
    return 1;
  }
  console.log(
    `check:stale-pointers: OK — no occurrence of ${JSON.stringify(pattern)} in ${files.length} tracked file(s) (${binarySkipped} binary skipped)`,
  );
  return runSpecCitations();
}

if (import.meta.main) {
  process.exit(await main());
}
