/**
 * @file staged_check.ts
 * @description The staged file set that `check:staged` type-checks.
 *
 * Bun has no `--staged` flag on `bun check` (it is native on `bun fmt`, and this repository's lint
 * script implements its own), so the set comes from git: `git diff --cached -z --name-only`. Two
 * details are load-bearing:
 *
 * - the listing is NUL-separated, because a path may contain a space (`src/lib/terminal links.ts`);
 * - an empty set is a legitimate answer. A bare `bun check` type-checks the whole project instead of
 *   nothing, so the caller must skip rather than invoke it with zero files.
 *
 * `bun check` on Bun 1.4.5 (the pin) rejects `--no-follow-imports` (`error: Unknown flag`), so
 * `filterFollowImportDiagnostics` reproduces the documented attribution rule: keep diagnostics for
 * the named files and every `tsconfig.json` / program error, hide diagnostics that belong only to
 * files those staged files import. Measured 2026-12-04 on `1.4.5+a7733435c`.
 */

import { isAbsolute, resolve } from "node:path";

/** Extensions `bun check` type-checks in this repository. */
export const TYPECHECK_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"] as const;

export function isTypecheckable(path: string): boolean {
  return TYPECHECK_EXTENSIONS.some((extension) => path.endsWith(extension));
}

/** Parse `git diff --cached -z --name-only` output. */
export function parseStagedFiles(stdout: string): string[] {
  return stdout.split("\0").filter((file) => file.length > 0);
}

/** The staged paths worth type-checking, sorted for a stable invocation. */
export function typecheckableStagedFiles(files: readonly string[]): string[] {
  return files.filter(isTypecheckable).sort();
}

/** What `filterFollowImportDiagnostics` kept, hid, and treated as unfilterable. */
export interface FollowImportFilter {
  /** Output lines to show: staged-file diagnostics plus every non-attributable line. */
  readonly lines: readonly string[];
  /** Diagnostics kept for staged files (and `tsconfig.json`). */
  readonly kept: number;
  /** Diagnostics hidden because they belong to an imported, non-staged file. */
  readonly hidden: number;
  /** A `tsconfig.json` or program error that must always fail the check. */
  readonly hasProgramError: boolean;
}

/** `path(line,column): message` — Bun's one-line diagnostic shape when piped or `--no-pretty`. */
const FILE_DIAGNOSTIC = /^(.+)\((\d+),(\d+)\): (.+)$/;

/** Errors that are not attributed to a source file, e.g. a missing global type. */
const PROGRAM_ERROR = /^(?:error TS\d+:|error:)/;

/** A `tsconfig.json` diagnostic (including variants such as `tsconfig.test.json`). */
const TSCONFIG_PATH = /(^|\/)tsconfig(\.[^/]+)?\.json$/;

/**
 * Keep only the diagnostics that belong to `stagedFiles`, preserving every program-level line.
 * `cwd` resolves both the staged paths and the paths Bun prints, so relative and absolute output
 * match the same file.
 */
export function filterFollowImportDiagnostics(
  stdout: string,
  stagedFiles: readonly string[],
  cwd: string,
): FollowImportFilter {
  const staged = new Set(stagedFiles.map((file) => resolve(cwd, file)));
  const lines: string[] = [];
  let kept = 0;
  let hidden = 0;
  let hasProgramError = false;

  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;

    const diagnostic = FILE_DIAGNOSTIC.exec(line);
    if (diagnostic) {
      const printedPath = diagnostic[1]!;
      const absolute = isAbsolute(printedPath)
        ? printedPath
        : resolve(cwd, printedPath);
      if (TSCONFIG_PATH.test(printedPath)) {
        kept += 1;
        hasProgramError = true;
        lines.push(line);
      } else if (staged.has(absolute)) {
        kept += 1;
        lines.push(line);
      } else {
        hidden += 1;
      }
      continue;
    }

    // A program error or a continuation line for one: never filtered.
    if (PROGRAM_ERROR.test(line)) hasProgramError = true;
    lines.push(line);
  }

  return { lines, kept, hidden, hasProgramError };
}
