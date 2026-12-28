#!/usr/bin/env bun
/**
 * Ad-hoc CLI & Backtest Reporter for NHL Pre-Tip (T-60m) Multi-Book Odds Movement.
 *
 * Usage:
 *   bun run nhl:odds:report -- --r2 --dates 2026-11-10,2026-11-11,2026-11-12 --md
 *   bun run nhl:odds:report -- --input path/to/ticks.jsonl.zst --json
 *
 * @file scripts/nhl_pretip_odds_report.ts
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  flagValue,
  hasFlag,
  parseCliArgs,
  printHelp,
  wantsHelp,
} from "../lib/cli_args.ts";
import { NhlOddsWatcher } from "../lib/nhl_odds_watcher.ts";
import {
  DEFAULT_NHL_PRETIP_CONFIG,
  PreTipReportRenderer,
} from "../lib/pretip_odds_movement.ts";

const HELP = `
nhl:odds:report — NHL T-60m multi-book ML + Total movement & first/last-mover backtest CLI

Usage:
  bun run nhl:odds:report -- [flags]

Flags:
  --r2                      Read 4c-odds-archive, desk-archive, and PPM overlay from R2
  --no-ppm-overlay          Skip PPM Partner 118 overlay
  --no-desk-latest          Skip desk/v1/4c/board/latest.json
  --local-fourc             Read local 4C probe corpus via resolveFourcRoot()
  --input <path>            Explicit .jsonl / .jsonl.zst / .json file (repeatable)
  --dates <YYYY-MM-DD,...>  Comma-separated dates under 4c/board/ (or local probes)
  --max-runs <N>            Max R2 runs to scan when --dates is omitted (default: 150)
  --window-min <N>          Pre-tip window in minutes (default: 60)
  --min-prob-pts <N>        Minimum implied probability move in pts (default: 1.5)
  --min-total-line <N>      Minimum total line shift (default: 0.5)
  --json                    Print JSON report (default unless --md)
  --md                      Print Markdown report
  --out <path>              Write formatted output to file as well
  -h, --help                Show help
`.trim();

function splitCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

const parsed = parseCliArgs(process.argv.slice(2), {
  valueFlags: [
    "--input",
    "--dates",
    "--max-runs",
    "--window-min",
    "--min-prob-pts",
    "--min-total-line",
    "--out",
  ],
});

if (wantsHelp(parsed)) {
  printHelp(HELP);
  process.exit(0);
}

const inputs = parsed.values.get("--input") ?? [];
const datesRaw = flagValue(parsed, "--dates", "");
const dates = datesRaw === "" ? [] : splitCsv(datesRaw);
const useLocalFourc = hasFlag(parsed, "--local-fourc");
const useR2 = hasFlag(parsed, "--r2") || (inputs.length === 0 && !useLocalFourc);

const maxR2Runs = Number(flagValue(parsed, "--max-runs", "150"));
const windowMin = Number(
  flagValue(
    parsed,
    "--window-min",
    String(DEFAULT_NHL_PRETIP_CONFIG.windowBeforeTipMs / 60_000),
  ),
);
const minProbDeltaPct = Number(
  flagValue(
    parsed,
    "--min-prob-pts",
    String(DEFAULT_NHL_PRETIP_CONFIG.minProbDeltaPct),
  ),
);
const minTotalLineDelta = Number(
  flagValue(
    parsed,
    "--min-total-line",
    String(DEFAULT_NHL_PRETIP_CONFIG.minTotalLineDelta),
  ),
);

const report = await NhlOddsWatcher.generateReport({
  inputs,
  dates,
  useLocalFourc,
  useR2,
  includeDeskLatest: useR2 && !hasFlag(parsed, "--no-desk-latest"),
  includePpmOverlay: useR2 && !hasFlag(parsed, "--no-ppm-overlay"),
  maxR2Runs,
  config: {
    windowBeforeTipMs: windowMin * 60_000,
    minProbDeltaPct,
    minTotalLineDelta,
  },
});

const wantsMd = hasFlag(parsed, "--md") && !hasFlag(parsed, "--json");
const rendered = wantsMd
  ? PreTipReportRenderer.formatMarkdown(report)
  : `${JSON.stringify(report, null, 2)}\n`;

const outPath = flagValue(parsed, "--out", "");
if (outPath !== "") {
  const absOut = resolve(outPath);
  await mkdir(dirname(absOut), { recursive: true });
  await writeFile(absOut, rendered, "utf8");
}

process.stdout.write(rendered);
