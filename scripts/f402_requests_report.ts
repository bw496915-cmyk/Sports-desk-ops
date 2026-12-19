#!/usr/bin/env bun
/**
 * How many live F402 requests did we send, and when?
 *
 * Reads the append-only journal the request limiter writes (one line per run) and aggregates a
 * window, so a throttle can be attributed to a labelled client instead of guessed at.
 *
 *   bun run scripts/f402_requests_report.ts
 *   bun run scripts/f402_requests_report.ts --since-min 240
 *   bun run scripts/f402_requests_report.ts --json | jq '.summary.requests'
 *
 * Exit: 0 report printed · 2 bad flag or value.
 */
import { DEFAULT_REQUEST_JOURNAL_PATH } from "../lib/repo_paths.ts";
import {
  readRequestJournal,
  summarizeRequests,
} from "../lib/f402_request_limiter.ts";

const USAGE = `usage: scripts/f402_requests_report.ts [--since-min N] [--journal PATH] [--json]

Options:
  --since-min <n>   Window in minutes (default 40)
  --journal <path>  Journal file (default: F402_REQUEST_JOURNAL or <repo>/scratch/f402-requests.jsonl)
  --json            Emit JSON instead of the text report
  -h, --help        This text

Examples:
  bun run scripts/f402_requests_report.ts
  bun run scripts/f402_requests_report.ts --since-min 240
  bun run scripts/f402_requests_report.ts --journal /tmp/f402-requests.jsonl
  bun run scripts/f402_requests_report.ts --json | jq '.summary.requests'
`;

function fail(message: string): never {
  console.error(`error: ${message}\n\n${USAGE}`);
  process.exit(2);
}

function valueOf(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    fail(`${flag} needs a value; e.g. ${flag} 40`);
  }
  return value;
}

const args = Bun.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) {
  process.stdout.write(USAGE);
  process.exit(0);
}

let journalPath =
  Bun.env.F402_REQUEST_JOURNAL?.trim() || DEFAULT_REQUEST_JOURNAL_PATH;
let sinceMin = 40;
let asJson = false;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--json") {
    asJson = true;
  } else if (arg === "--journal") {
    journalPath = valueOf(args, index, "--journal");
    index += 1;
  } else if (arg === "--since-min") {
    const raw = valueOf(args, index, "--since-min");
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      fail(
        `--since-min must be a positive integer (got "${raw}"); e.g. --since-min 40`,
      );
    }
    sinceMin = parsed;
    index += 1;
  } else if (arg !== undefined) {
    fail(`unknown flag "${arg}"; run --help for the accepted set`);
  }
}

const { entries, unreadable } = await readRequestJournal(journalPath);
const summary = summarizeRequests(entries, Date.now() - sinceMin * 60_000);

if (asJson) {
  console.log(
    JSON.stringify(
      { journalPath, sinceMin, entries: entries.length, unreadable, summary },
      null,
      2,
    ),
  );
  process.exit(0);
}

const iso = (ms: number | null): string =>
  ms === null ? "-" : new Date(ms).toISOString();
console.log(
  `journal: ${journalPath} (${entries.length} run(s), ${unreadable} unreadable line(s))`,
);
console.log(
  `window:  last ${sinceMin} min — ${iso(summary.firstAtMs)} → ${iso(summary.lastAtMs)}`,
);
console.log(
  `total:   ${summary.requests} request(s) across ${summary.runs} run(s), ${summary.retries} retr(ies), ${summary.exhaustedRuns} budget exhaustion(s)`,
);
if (summary.byLabel.length > 0) {
  console.log("by label:");
  for (const row of summary.byLabel) {
    console.log(
      `  ${row.label.padEnd(28)} ${String(row.runs).padStart(4)} run(s)  ${String(row.requests).padStart(6)} req`,
    );
  }
}
if (summary.runs === 0) {
  console.log(
    "note: no runs recorded in this window — live clients journal one line on close()",
  );
}
