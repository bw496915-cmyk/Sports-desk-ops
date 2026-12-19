#!/usr/bin/env bun
/**
 * Day-by-day GSLive WebLog/event-log backfill.
 *
 * Runs the existing refresh once per desk day (America/Chicago), oldest-last, writes a per-day
 * artifact under `Scratch/gslive-weblogs/backfill/<YYYY-MM-DD>/`, appends normalized audits to a
 * shared history, and resumes from `backfill-cursor.json`. The live `latest.json` is never
 * overwritten by a historical window.
 *
 * Usage:
 *   bun run gslive:weblogs:backfill --days 7
 *   bun run gslive:weblogs:backfill --days 30 --to-date 2026-11-24 --max-bets 200
 *   bun run gslive:weblogs:backfill --days 7 --dry-run --json
 *
 * @file Scripts/gslive_weblog_backfill.ts
 */

import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  addDaysYmd,
  computeDeskDayStartEpochSeconds,
  resolveDeskDateYmd,
} from "../lib/gslive_manager_deeplink_sidecar.ts";

export const DEFAULT_BACKFILL_DAYS = 7;
export const MAX_BACKFILL_DAYS = 90;
export const DEFAULT_OUT_DIR = "Scratch/gslive-weblogs/backfill";
export const DEFAULT_CURSOR_PATH =
  "Scratch/gslive-weblogs/backfill-cursor.json";
export const DEFAULT_HISTORY_PATH =
  "Scratch/gslive-weblogs/audit-history.ndjson";
const MAX_BETS = 500;
const MAX_DELAY_MS = 10_000;
const WINDOW_TIMEOUT_MS = 15 * 60_000;

export type BackfillDateFilterBy = "calcTime" | "betTime" | "logTime";

export interface BackfillWindow {
  readonly dateYmd: string;
  readonly fromEpochSec: number;
  readonly toEpochSec: number;
}

export interface CursorWindow {
  readonly status: "complete" | "failed";
  readonly exitCode: number;
  readonly finishedAt: string;
  readonly artifact: string;
}

export interface CursorDoc {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly windows: Readonly<Record<string, CursorWindow>>;
}

export interface BackfillResult {
  readonly dateYmd: string;
  readonly status: "complete" | "failed" | "skipped" | "pending";
  readonly exitCode: number;
  readonly durationMs: number;
  readonly artifact: string;
  readonly error?: string | undefined;
}

export interface BackfillSummary {
  readonly days: number;
  readonly toDateYmd: string;
  readonly outDir: string;
  readonly cursorPath: string;
  readonly historyPath: string;
  readonly results: readonly BackfillResult[];
}

const USAGE = `Usage: bun run gslive:weblogs:backfill [options]

Runs the GSLive WebLog/event-log refresh once per desk day, oldest-last, with a resume cursor.

Options:
  --days <n>              Days to backfill, 1..${MAX_BACKFILL_DAYS} (default: ${DEFAULT_BACKFILL_DAYS}).
  --to-date <YYYY-MM-DD>  Newest desk date (default: today, America/Chicago).
  --out-dir <path>        Per-day artifacts (default: ${DEFAULT_OUT_DIR}).
  --cursor <path>         Resume cursor (default: ${DEFAULT_CURSOR_PATH}).
  --history <path>        Shared normalized audit history (default: ${DEFAULT_HISTORY_PATH}).
  --max-bets <n>          Sampled bets per day, suspects first (default: 100, max: ${MAX_BETS}).
  --delay-ms <n>          Delay between live calls (default: 250).
  --date-filter-by <f>    calcTime | betTime | logTime (default: betTime).
  --keep-going            Continue after a failed day (default: stop).
  --force                 Re-run days already marked complete.
  --dry-run               Print the windows and cursor state; no network, no writes.
  --json                  Emit the structured summary.
  -h, --help              Show this help.

The refresh is invoked as a child process per day, so a day's failure cannot corrupt the cursor or
the live latest.json artifact. Delete a cursor entry to re-run only that day.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Newest-first desk-day windows; `to` is the last second of the desk day. */
export function planBackfillWindows(options: {
  readonly days: number;
  readonly toDateYmd?: string | undefined;
  readonly now?: Date | undefined;
}): BackfillWindow[] {
  const days = Math.trunc(options.days);
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_BACKFILL_DAYS) {
    throw new RangeError(
      `--days must be an integer in [1, ${MAX_BACKFILL_DAYS}] (got ${options.days})`,
    );
  }
  const toDateYmd =
    options.toDateYmd?.trim() || resolveDeskDateYmd(options.now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(toDateYmd)) {
    throw new Error(
      `--to-date must be YYYY-MM-DD (got ${JSON.stringify(toDateYmd)})`,
    );
  }
  const windows: BackfillWindow[] = [];
  for (let index = 0; index < days; index += 1) {
    const dateYmd = addDaysYmd(toDateYmd, -index);
    const fromEpochSec = computeDeskDayStartEpochSeconds(dateYmd);
    const toEpochSec =
      computeDeskDayStartEpochSeconds(addDaysYmd(dateYmd, 1)) - 1;
    if (
      !Number.isFinite(fromEpochSec) ||
      !Number.isFinite(toEpochSec) ||
      fromEpochSec > toEpochSec
    ) {
      throw new Error(`Invalid desk-day window for ${dateYmd}`);
    }
    windows.push({ dateYmd, fromEpochSec, toEpochSec });
  }
  return windows;
}

export async function loadCursor(path: string): Promise<CursorDoc> {
  if (!existsSync(path)) {
    return {
      schemaVersion: 1,
      updatedAt: new Date(0).toISOString(),
      windows: {},
    };
  }
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  if (
    !isRecord(parsed) ||
    parsed.schemaVersion !== 1 ||
    typeof parsed.updatedAt !== "string" ||
    !isRecord(parsed.windows)
  ) {
    throw new Error(`Invalid backfill cursor at ${path}`);
  }
  const windows: Record<string, CursorWindow> = {};
  for (const [key, value] of Object.entries(parsed.windows)) {
    if (
      !isRecord(value) ||
      (value.status !== "complete" && value.status !== "failed") ||
      typeof value.exitCode !== "number" ||
      typeof value.finishedAt !== "string" ||
      typeof value.artifact !== "string"
    ) {
      throw new Error(`Invalid backfill cursor entry "${key}" at ${path}`);
    }
    windows[key] = {
      status: value.status,
      exitCode: value.exitCode,
      finishedAt: value.finishedAt,
      artifact: value.artifact,
    };
  }
  return {
    schemaVersion: 1,
    updatedAt: parsed.updatedAt,
    windows,
  };
}

export async function saveCursor(
  path: string,
  cursor: CursorDoc,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(cursor, null, 2)}\n`, {
    mode: 0o600,
  });
  await chmod(temp, 0o600);
  await rename(temp, path);
}

export function isWindowComplete(
  cursor: CursorDoc,
  window: BackfillWindow,
): boolean {
  const entry = cursor.windows[window.dateYmd];
  return entry?.status === "complete" && existsSync(entry.artifact);
}

function parseInteger(
  name: string,
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(
      `--${name} must be an integer (got ${JSON.stringify(raw)})`,
    );
  }
  return value;
}

function artifactPathFor(outDir: string, window: BackfillWindow): string {
  return join(outDir, window.dateYmd, "latest.json");
}

async function main(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: false,
    options: {
      days: { type: "string" },
      "to-date": { type: "string" },
      "out-dir": { type: "string" },
      cursor: { type: "string" },
      history: { type: "string" },
      "max-bets": { type: "string" },
      "delay-ms": { type: "string" },
      "date-filter-by": { type: "string" },
      "keep-going": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }

  const days = parseInteger("days", values.days, DEFAULT_BACKFILL_DAYS);
  const maxBets = parseInteger("max-bets", values["max-bets"], 100);
  if (maxBets < 1 || maxBets > MAX_BETS) {
    throw new Error(`--max-bets must be in [1, ${MAX_BETS}]`);
  }
  const delayMs = parseInteger("delay-ms", values["delay-ms"], 250);
  if (delayMs < 0 || delayMs > MAX_DELAY_MS) {
    throw new Error(`--delay-ms must be in [0, ${MAX_DELAY_MS}]`);
  }
  const dateFilterBy = (values["date-filter-by"] ??
    "betTime") as BackfillDateFilterBy;
  if (
    dateFilterBy !== "calcTime" &&
    dateFilterBy !== "betTime" &&
    dateFilterBy !== "logTime"
  ) {
    throw new Error(
      `--date-filter-by must be calcTime, betTime, or logTime (got ${JSON.stringify(dateFilterBy)})`,
    );
  }

  const repoRoot = resolve(import.meta.dir, "..");
  const outDir = resolve(repoRoot, values["out-dir"] ?? DEFAULT_OUT_DIR);
  const cursorPath = resolve(repoRoot, values.cursor ?? DEFAULT_CURSOR_PATH);
  const historyPath = resolve(repoRoot, values.history ?? DEFAULT_HISTORY_PATH);
  const windows = planBackfillWindows({
    days,
    ...(values["to-date"] === undefined
      ? {}
      : { toDateYmd: values["to-date"] }),
  });
  const cursor = await loadCursor(cursorPath);

  if (values["dry-run"]) {
    const summary: BackfillSummary = {
      days,
      toDateYmd: windows[0]?.dateYmd ?? "",
      outDir,
      cursorPath,
      historyPath,
      results: windows.map((window) => ({
        dateYmd: window.dateYmd,
        status: isWindowComplete(cursor, window) ? "skipped" : "pending",
        exitCode: 0,
        durationMs: 0,
        artifact: artifactPathFor(outDir, window),
      })),
    };
    if (values.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`backfill dry-run: ${days} desk day(s), ${outDir}`);
      for (const window of windows) {
        const done = isWindowComplete(cursor, window);
        console.log(
          `  ${window.dateYmd}  ${window.fromEpochSec}..${window.toEpochSec}  ${done ? "skip (complete)" : "pending"}`,
        );
      }
    }
    return;
  }

  const refreshScript = resolve(repoRoot, "scripts/gslive_weblog_refresh.ts");
  const results: BackfillResult[] = [];
  let nextCursor: CursorDoc = cursor;

  for (const window of windows) {
    const artifact = artifactPathFor(outDir, window);
    if (!values.force && isWindowComplete(nextCursor, window)) {
      results.push({
        dateYmd: window.dateYmd,
        status: "skipped",
        exitCode: 0,
        durationMs: 0,
        artifact,
      });
      continue;
    }

    await mkdir(dirname(artifact), { recursive: true, mode: 0o700 });
    const started = performance.now();
    const child = Bun.spawn(
      [
        process.execPath,
        refreshScript,
        "--from",
        String(window.fromEpochSec),
        "--to",
        String(window.toEpochSec),
        "--date-ymd",
        window.dateYmd,
        "--out",
        artifact,
        "--history-out",
        historyPath,
        "--max-bets",
        String(maxBets),
        "--delay-ms",
        String(delayMs),
        "--date-filter-by",
        dateFilterBy,
      ],
      {
        cwd: repoRoot,
        env: { ...Bun.env },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(WINDOW_TIMEOUT_MS),
      },
    );
    const [exitCode, _stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const durationMs = Math.round(performance.now() - started);
    const failed = exitCode !== 0;
    nextCursor = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      windows: {
        ...nextCursor.windows,
        [window.dateYmd]: {
          status: failed ? "failed" : "complete",
          exitCode,
          finishedAt: new Date().toISOString(),
          artifact,
        },
      },
    };
    await saveCursor(cursorPath, nextCursor);

    const errorTail = failed
      ? stderr.trim().split("\n").slice(-4).join("\n")
      : undefined;
    results.push({
      dateYmd: window.dateYmd,
      status: failed ? "failed" : "complete",
      exitCode,
      durationMs,
      artifact,
      ...(errorTail === undefined || errorTail === ""
        ? {}
        : { error: errorTail }),
    });
    if (!values.json) {
      console.log(
        `  ${window.dateYmd}  ${failed ? "FAIL" : "ok"}  ${durationMs}ms  ${artifact}`,
      );
      if (failed && errorTail !== undefined && errorTail !== "") {
        console.error(errorTail);
      }
    }
    if (failed && !values["keep-going"]) {
      if (!values.json) console.error("stopping after failed day");
      break;
    }
  }

  const summary: BackfillSummary = {
    days,
    toDateYmd: windows[0]?.dateYmd ?? "",
    outDir,
    cursorPath,
    historyPath,
    results,
  };
  if (values.json) {
    console.log(JSON.stringify({ summary }, null, 2));
  } else {
    const complete = results.filter((r) => r.status === "complete").length;
    const failed = results.filter((r) => r.status === "failed").length;
    const skipped = results.filter((r) => r.status === "skipped").length;
    console.log(
      `backfill: ${complete} complete, ${failed} failed, ${skipped} skipped; history ${historyPath}`,
    );
  }
}

if (import.meta.main) {
  try {
    await main(Bun.argv.slice(2));
  } catch (error) {
    console.error(
      `gslive-weblogs-backfill: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
