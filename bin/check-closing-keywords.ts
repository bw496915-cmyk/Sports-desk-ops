#!/usr/bin/env bun
/**
 * Fail when a commit message or an agent-facing doc pairs a GitHub closing
 * keyword with an issue reference. See `lib/closing_keywords.ts`.
 *
 *   bun run check:closing-keywords
 *   bun run check:closing-keywords -- path/to/file
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import { ClosingKeywords } from "../lib/closing_keywords.ts";

const DEFAULT_FILES = [
  "AGENTS.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "CONTRIBUTING.md",
] as const;

const USAGE =
  "usage: bun run check:closing-keywords [--base <ref>] [--no-commits] [file...]";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    base: { type: "string", default: "origin/main" },
    "no-commits": { type: "boolean", default: false },
  },
  strict: true,
  allowPositionals: true,
});

const files = positionals.length > 0 ? positionals : [...DEFAULT_FILES];
const reports: string[] = [];

for (const file of files) {
  const text = readFileSync(resolve(file), "utf8");
  const hits = ClosingKeywords.find(text);
  if (hits.length > 0) reports.push(ClosingKeywords.format(file, hits));
}

if (!values["no-commits"]) {
  const log = spawnSyncBounded(
    ["git", "log", "--format=%H%n%B%x1e", `${values.base}..HEAD`],
    { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
  );
  if (log.exitCode !== 0) {
    console.error(
      `check:closing-keywords: git log ${values.base}..HEAD failed\n${log.stderr.toString()}`,
    );
    process.exit(2);
  }
  const chunks = log.stdout.toString().split("\x1e");
  for (const chunk of chunks) {
    const trimmed = chunk.trim();
    if (trimmed === "") continue;
    const newline = trimmed.indexOf("\n");
    const sha = newline === -1 ? trimmed : trimmed.slice(0, newline);
    const body = newline === -1 ? "" : trimmed.slice(newline + 1);
    const hits = ClosingKeywords.find(body);
    if (hits.length > 0) {
      reports.push(ClosingKeywords.format(sha.slice(0, 12), hits));
    }
  }
}

if (reports.length > 0) {
  console.error(
    "GitHub closes an issue when a closing keyword is followed by a reference, including inside backticks and negated sentences.\n" +
      reports.join("\n"),
  );
  console.error(`\n${USAGE}`);
  process.exit(1);
}

const commitNote = values["no-commits"]
  ? "commits skipped"
  : `commits ${values.base}..HEAD`;
console.log(
  `check:closing-keywords: no closing-keyword references (${files.length} file(s), ${commitNote})`,
);
