/**
 * Live DOD6 login corpus: CSV fixture + the current live captures.
 *
 * This is the benchmark's default workload. It is intentionally a moving target: it reflects what
 * the desk is actually seeing, so the diff must warn when its digest changes. Use
 * `bun run bench:corpus` plus `--corpus-manifest=...` when a fixed workload is required.
 */

import { z } from "zod";

import type { BenchCorpusSource } from "./corpus.ts";

export const LIVE_CSV_PATH = "tests/fixtures/dod6-lifetime-sample.csv";
export const LIVE_WAGERS_PATH = "data/live-wagers.json";
export const LIVE_BETS_PATH = "data/live-bets.json";

const wagersSchema = z.object({
  LIST: z
    .array(
      z.object({
        Login: z.string().optional(),
        CustomerID: z.string().optional(),
      }),
    )
    .optional(),
});

const betsSchema = z.object({
  games: z.array(z.object({ customerID: z.string().optional() })).optional(),
});

export interface LiveBenchCorpus {
  readonly logins: readonly string[];
  readonly sources: readonly BenchCorpusSource[];
}

async function readJson(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new Error(`${path}: missing; cannot read the live corpus`);
  }
  try {
    return await file.json();
  } catch (cause) {
    throw new Error(`${path}: invalid JSON`, { cause });
  }
}

function capturedAt(path: string): string {
  return new Date(Bun.file(path).lastModified).toISOString();
}

function csvLogins(text: string): string[] {
  const logins: string[] = [];
  for (const line of text.split("\n").slice(1)) {
    const login = line.split(",")[0]?.trim();
    if (login) logins.push(login);
  }
  return logins;
}

export async function readLiveBenchCorpus(): Promise<LiveBenchCorpus> {
  const csvFile = Bun.file(LIVE_CSV_PATH);
  if (!(await csvFile.exists())) {
    throw new Error(`${LIVE_CSV_PATH}: missing`);
  }
  const csv = new Set(csvLogins(await csvFile.text()));

  const wagersResult = wagersSchema.safeParse(await readJson(LIVE_WAGERS_PATH));
  if (!wagersResult.success) {
    throw new Error(`${LIVE_WAGERS_PATH}: unexpected shape`);
  }
  const wagerLogins = new Set<string>();
  for (const row of wagersResult.data.LIST ?? []) {
    for (const value of [row.Login, row.CustomerID]) {
      if (typeof value === "string" && value.trim() !== "") {
        wagerLogins.add(value.trim());
      }
    }
  }

  const betsResult = betsSchema.safeParse(await readJson(LIVE_BETS_PATH));
  if (!betsResult.success) {
    throw new Error(`${LIVE_BETS_PATH}: unexpected shape`);
  }
  const betLogins = new Set<string>();
  for (const row of betsResult.data.games ?? []) {
    if (typeof row.customerID === "string" && row.customerID.trim() !== "") {
      betLogins.add(row.customerID.trim());
    }
  }

  const logins = [...new Set([...csv, ...wagerLogins, ...betLogins])].sort();
  if (logins.length === 0) throw new Error("live corpus is empty");

  return Object.freeze({
    logins: Object.freeze(logins),
    sources: Object.freeze([
      {
        path: LIVE_CSV_PATH,
        logins: csv.size,
        capturedAt: capturedAt(LIVE_CSV_PATH),
      },
      {
        path: LIVE_WAGERS_PATH,
        logins: wagerLogins.size,
        capturedAt: capturedAt(LIVE_WAGERS_PATH),
      },
      {
        path: LIVE_BETS_PATH,
        logins: betLogins.size,
        capturedAt: capturedAt(LIVE_BETS_PATH),
      },
    ]),
  });
}
