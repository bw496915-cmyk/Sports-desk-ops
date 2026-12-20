#!/usr/bin/env bun
/**
 * @file scripts/check_staged.ts
 * @description Type-check only the TypeScript files staged for commit.
 *
 *   bun run check:staged                      # staged .ts/.tsx/.mts/.cts files
 *   bun run check:staged --no-follow-imports  # fail only on errors in those files
 *   bun run check:staged --root <dir>         # check another checkout (tests)
 *
 * `bun check` has no `--staged`; the file set comes from `git diff --cached`. The listing is
 * NUL-separated so a path containing a space survives, and an empty set exits 0 without invoking
 * `bun check` — a bare `bun check` type-checks the whole project rather than nothing.
 *
 * `--no-follow-imports` reproduces the attribution rule from the upstream `bun check` docs. The
 * pinned runtime (Bun 1.4.5, measured 2026-12-04) rejects the flag itself with
 * `error: Unknown flag "--no-follow-imports"`, so the script runs the plain check with piped
 * one-line diagnostics and filters them through `filterFollowImportDiagnostics`: errors in staged
 * files and every `tsconfig.json`/program error keep the check red, errors that belong only to
 * imported files the staged set did not touch are reported as hidden and do not fail the run.
 * Without the flag the behavior is unchanged: `bun check` streams directly and its exit code is
 * the script's exit code.
 */
import {
  filterFollowImportDiagnostics,
  parseStagedFiles,
  typecheckableStagedFiles,
} from "../lib/staged_check.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const argv = Bun.argv.slice(2);
const rootIndex = argv.indexOf("--root");
const ROOT =
  rootIndex === -1 ? `${import.meta.dir}/..` : (argv[rootIndex + 1] ?? ".");
const noFollowImports = argv.includes("--no-follow-imports");

const staged = spawnSyncBounded(
  [
    "git",
    "diff",
    "--cached",
    "-z",
    "--name-only",
    "--diff-filter=ACMR",
    "--",
    ".",
  ],
  { cwd: ROOT, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
);
if (staged.exitCode !== 0) {
  console.error(
    `check:staged: git diff --cached failed: ${staged.stderr.toString().trim()}`,
  );
  process.exit(2);
}

const files = typecheckableStagedFiles(
  parseStagedFiles(staged.stdout.toString()),
);
if (files.length === 0) {
  // Deliberately not a project-wide check: nothing staged means nothing to verify, and widening the
  // scope here would turn a fast pre-commit step into a full type-check.
  console.log(
    "check:staged: no staged TypeScript files — nothing to check (not a project-wide check)",
  );
  process.exit(0);
}

if (!noFollowImports) {
  const checked = spawnSyncBounded([process.execPath, "check", ...files], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exit(checked.exitCode ?? 1);
}

// `--no-pretty` keeps one diagnostic per line, which is the shape the filter parses. Piped output
// already defaults to it; passing it keeps the contract explicit if Bun changes that default.
const checked = spawnSyncBounded(
  [process.execPath, "check", "--no-pretty", ...files],
  { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
);
const filtered = filterFollowImportDiagnostics(
  checked.stdout.toString(),
  files,
  ROOT,
);

if (filtered.lines.length > 0) console.log(filtered.lines.join("\n"));
if (filtered.hidden > 0) {
  console.log(
    `check:staged: hid ${filtered.hidden} error(s) from files the staged set imports (--no-follow-imports)`,
  );
}
if (filtered.kept > 0 || filtered.hasProgramError) {
  process.stderr.write(checked.stderr);
  process.exit(1);
}
if (checked.exitCode !== 0 && filtered.hidden === 0) {
  // Bun failed without a diagnostic we could attribute or intentionally hide: fail closed and show
  // the raw summary rather than reporting a clean run.
  process.stderr.write(checked.stderr);
  process.exit(checked.exitCode ?? 1);
}
process.exit(0);
