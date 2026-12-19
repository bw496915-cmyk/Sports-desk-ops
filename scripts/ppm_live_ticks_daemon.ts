#!/usr/bin/env bun
/**
 * Centralized real-time Pandora (`wss://pandora.ganchrow.com`) Socket.IO tick collector daemon.
 *
 * Subscribes anonymously (`partnerId: "118"`, `flavor: "live"`) to `eventData` + per-event
 * `eventCoefficients.<eID>` and persists live `(eID, tsMs)` score/clock/lock ticks into SQLite
 * (`ppm_live_ticks`) via `PpmLiveTickStore`.
 *
 * Usage:
 *   bun run scripts/ppm_live_ticks_daemon.ts --db scratch/ppm-live-ticks.sqlite
 *   bun run scripts/ppm_live_ticks_daemon.ts --db scratch/ppm-live-ticks.sqlite --duration-sec 15 --max-events 40
 */

import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Database } from "bun:sqlite";

import {
  PPM_PROD_FEED_URL,
  PpmLiveTicksCollector,
} from "../lib/ppm_live_ticks_collector.ts";
import { PpmLiveTickStore } from "../lib/ppm_live_ticks_store.ts";
import { assertRemoteBridgeWsUrl } from "../lib/ws_backpressure.ts";

interface CliOptions {
  readonly dbPath: string;
  readonly durationSec: number | null;
  readonly maxEvents: number;
  readonly url: string;
}

function parseCli(argv: readonly string[]): CliOptions | "help" {
  let dbPath = "scratch/ppm-live-ticks.sqlite";
  let durationSec: number | null = null;
  let maxEvents = 150;
  let url = PPM_PROD_FEED_URL;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help") return "help";
    const next = argv[i + 1];
    if (next === undefined) throw new Error(`${token} requires a value`);
    i += 1;
    if (token === "--db") {
      dbPath = next;
    } else if (token === "--duration-sec") {
      const n = Number(next);
      if (!Number.isFinite(n) || n <= 0)
        throw new Error("--duration-sec must be > 0");
      durationSec = n;
    } else if (token === "--max-events") {
      const n = Number(next);
      if (!Number.isInteger(n) || n <= 0)
        throw new Error("--max-events must be a positive integer");
      maxEvents = n;
    } else if (token === "--url") {
      url = assertRemoteBridgeWsUrl(next).toString();
    } else {
      throw new Error(`unknown flag: ${token}`);
    }
  }
  return { dbPath, durationSec, maxEvents, url };
}

async function main(): Promise<void> {
  const parsed = parseCli(process.argv.slice(2));
  if (parsed === "help") {
    console.log(
      "Usage: bun run scripts/ppm_live_ticks_daemon.ts [--db <path>] [--duration-sec <n>] [--max-events <n>] [--url <wss://...>]",
    );
    return;
  }

  const absDb = resolve(process.cwd(), parsed.dbPath);
  await mkdir(dirname(absDb), { recursive: true });
  const db = new Database(absDb);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  const store = new PpmLiveTickStore({ db });

  const collector = new PpmLiveTicksCollector({
    store,
    url: parsed.url,
    maxSubscribedEvents: parsed.maxEvents,
    onError: (err) => {
      process.stderr.write(`[ppm-live-ticks] error: ${err.message}\n`);
    },
  });

  const shutdown = (): void => {
    collector.close();
    const stats = collector.getStats();
    const persisted = db
      .query(
        "SELECT COUNT(*) AS ticks, COUNT(DISTINCT event_id) AS events, SUM(score_changed) AS score_changes FROM ppm_live_ticks",
      )
      .get() as { ticks: number; events: number; score_changes: number | null };
    db.close();
    console.log(
      JSON.stringify(
        {
          dbPath: parsed.dbPath,
          stats,
          sqlite: {
            ticks: persisted.ticks,
            events: persisted.events,
            scoreChanges: Number(persisted.score_changes ?? 0),
          },
        },
        null,
        2,
      ),
    );
  };

  process.on("SIGINT", () => {
    shutdown();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    shutdown();
    process.exit(0);
  });

  collector.start();

  if (parsed.durationSec !== null) {
    await new Promise<void>((resolveWait) => {
      setTimeout(() => {
        shutdown();
        resolveWait();
      }, parsed.durationSec! * 1000);
    });
  }
}

await main();
