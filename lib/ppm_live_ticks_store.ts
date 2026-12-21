/**
 * Centralized event-centric real-time tick store for `ppm.sportswidgets.pro/live`
 * (`supplier: "ganchrow"`, `partnerId: 118`, `endpoint: "ppm-live-ticks"`).
 *
 * Combines:
 *   1. An O(1)-append, O(log N)-query in-memory per-event ring buffer (`PpmLiveTickStore`)
 *      keyed by `eventId` (`eID`) for sub-microsecond live anomaly evaluation.
 *   2. Optional WAL-safe `bun:sqlite` persistence (`ppm_live_ticks` + `ppm_live_events`)
 *      keyed by `(event_id, ts_ms)` for post-trade replay and forensic audit.
 *   3. Channel-aware bet-vs-tick evaluator (`evaluateBetAgainstTicks`) that joins incoming
 *      wagers from either `f402-bet-ticker` or `p118-bet-report` (`gslive` / `gsbuilder`)
 *      against `(eID, placedAtMs .. acceptedAtMs + lookaheadMs)` to compute live
 *      `timeUntilNextScoreSec`, `SCORE_DURING_DELAY_WINDOW`, `SUB_5S_SCORE_SNIPE`,
 *      `SUB_15S_SCORE_SNIPE`, `ACCEPTED_WHILE_BLOCKED`, and `FEED_STALL_AT_PLACEMENT`
 *      without per-bet `getEventLog` polling.
 *
 * @file lib/ppm_live_ticks_store.ts
 */

import type { PlacementSurface } from "@sportsdesk-ops/contracts";
import type { Database } from "bun:sqlite";

export const PPM_TICK_STORE_TAXONOMY = {
  office: "buckeye",
  supplier: "ganchrow",
  partnerId: 118,
  endpoint: "ppm-live-ticks",
} as const;

export type BetPlacementChannel =
  | Exclude<PlacementSurface, "unknown">
  | "alert"
  | "gateway"
  | "blocked"
  | "non_sports_drop"
  | "other";

export type BetSourceEndpoint = "f402-bet-ticker" | "p118-bet-report";

export type TickAnomalyCode =
  | "SCORE_DURING_DELAY_WINDOW"
  | "SUB_5S_SCORE_SNIPE"
  | "SUB_15S_SCORE_SNIPE"
  | "ACCEPTED_WHILE_BLOCKED"
  | "FEED_STALL_AT_PLACEMENT";

export interface PpmLiveTickInput {
  readonly eventId: number;
  readonly tsMs: number;
  readonly homeScore: number;
  readonly awayScore: number;
  readonly period?: number;
  readonly clockSec?: number;
  readonly halftime?: boolean;
  readonly isBlocked?: boolean;
  readonly lsGuid?: string;
  readonly rawSha256?: string;
}

export interface PpmLiveTick {
  readonly eventId: number;
  readonly tsMs: number;
  readonly homeScore: number;
  readonly awayScore: number;
  readonly period: number;
  readonly clockSec: number;
  readonly halftime: boolean;
  readonly isBlocked: boolean;
  readonly scoreChanged: boolean;
  readonly lsGuid: string;
  readonly rawSha256: string;
}

/**
 * Copy with one field changed, built in declared order. `{ ...tick, scoreChanged }` redefines a
 * property, which the AOT compiler treats as a shape change.
 */
function withScoreChanged(
  tick: PpmLiveTick,
  scoreChanged: boolean,
): PpmLiveTick {
  return {
    eventId: tick.eventId,
    tsMs: tick.tsMs,
    homeScore: tick.homeScore,
    awayScore: tick.awayScore,
    period: tick.period,
    clockSec: tick.clockSec,
    halftime: tick.halftime,
    isBlocked: tick.isBlocked,
    scoreChanged,
    lsGuid: tick.lsGuid,
    rawSha256: tick.rawSha256,
  };
}

export interface BetTickJoinInput {
  readonly betId: string;
  readonly eventId: number;
  readonly partnerUserId: string;
  readonly agent?: string;
  readonly rootMasterAgent?: string;
  readonly siteDomain?: string;
  readonly store?: string;
  readonly endpoint: BetSourceEndpoint;
  readonly channel: BetPlacementChannel;
  /** Placement timestamp in Unix milliseconds (`logTime * 1000`). */
  readonly placedAtMs: number;
  /** Acceptance timestamp in Unix milliseconds (`acceptTime * 1000`, defaults to `placedAtMs`). */
  readonly acceptedAtMs?: number;
  readonly stakeUsd?: number;
}

export interface BetTickEvaluation {
  readonly betId: string;
  readonly eventId: number;
  readonly partnerUserId: string;
  readonly agent: string;
  readonly endpoint: BetSourceEndpoint;
  readonly channel: BetPlacementChannel;
  readonly tickSource: typeof PPM_TICK_STORE_TAXONOMY;
  readonly placedAtMs: number;
  readonly acceptedAtMs: number;
  readonly delayMs: number;
  readonly ticksInspected: number;
  readonly scoreAtPlacement: readonly [number, number] | null;
  readonly blockedAtAcceptance: boolean;
  readonly scoreChangedDuringDelay: boolean;
  readonly timeUntilNextScoreSec: number | null;
  readonly priorTickAgeMs: number | null;
  readonly anomalies: readonly TickAnomalyCode[];
}

export const PPM_LIVE_TICKS_DDL = `
CREATE TABLE IF NOT EXISTS ppm_live_ticks (
  event_id INTEGER NOT NULL,
  ts_ms INTEGER NOT NULL,
  home_score INTEGER NOT NULL,
  away_score INTEGER NOT NULL,
  period INTEGER NOT NULL DEFAULT 0,
  clock_sec INTEGER NOT NULL DEFAULT 0,
  halftime INTEGER NOT NULL DEFAULT 0,
  is_blocked INTEGER NOT NULL DEFAULT 0,
  score_changed INTEGER NOT NULL DEFAULT 0,
  ls_guid TEXT NOT NULL DEFAULT '',
  supplier TEXT NOT NULL DEFAULT 'ganchrow',
  partner_id INTEGER NOT NULL DEFAULT 118,
  endpoint TEXT NOT NULL DEFAULT 'ppm-live-ticks',
  raw_sha256 TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (event_id, ts_ms)
);

CREATE INDEX IF NOT EXISTS idx_ppm_live_ticks_score
  ON ppm_live_ticks (event_id, score_changed, ts_ms);
`;

export function ensurePpmLiveTicksSchema(db: Database): void {
  db.exec(PPM_LIVE_TICKS_DDL);
}

/** Lower-bound binary search on sorted `ticks[i].tsMs >= targetMs`. */
function lowerBoundTs(ticks: readonly PpmLiveTick[], targetMs: number): number {
  let lo = 0;
  let hi = ticks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ticks[mid]!.tsMs < targetMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface PpmLiveTickStoreOptions {
  readonly db?: Database;
  readonly maxTicksPerEvent?: number;
}

/**
 * Centralized event-centric tick store backed by a bounded per-event in-memory ring buffer
 * with optional SQLite write-through persistence.
 */
export class PpmLiveTickStore {
  readonly taxonomy = PPM_TICK_STORE_TAXONOMY;
  private readonly maxTicksPerEvent: number;
  private readonly db: Database | null;
  private readonly buffers = new Map<number, PpmLiveTick[]>();
  private readonly insertStmt: ReturnType<Database["query"]> | null;

  constructor(options: PpmLiveTickStoreOptions = {}) {
    this.maxTicksPerEvent = Math.max(
      16,
      Math.trunc(options.maxTicksPerEvent ?? 512),
    );
    this.db = options.db ?? null;
    if (this.db !== null) {
      ensurePpmLiveTicksSchema(this.db);
      this.insertStmt = this.db.query(`
        INSERT INTO ppm_live_ticks (
          event_id, ts_ms, home_score, away_score, period, clock_sec,
          halftime, is_blocked, score_changed, ls_guid, supplier, partner_id,
          endpoint, raw_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ganchrow', 118, 'ppm-live-ticks', ?)
        ON CONFLICT(event_id, ts_ms) DO UPDATE SET
          home_score = excluded.home_score,
          away_score = excluded.away_score,
          period = excluded.period,
          clock_sec = excluded.clock_sec,
          halftime = excluded.halftime,
          is_blocked = excluded.is_blocked,
          score_changed = excluded.score_changed,
          ls_guid = CASE WHEN excluded.ls_guid <> '' THEN excluded.ls_guid ELSE ppm_live_ticks.ls_guid END,
          raw_sha256 = CASE WHEN excluded.raw_sha256 <> '' THEN excluded.raw_sha256 ELSE ppm_live_ticks.raw_sha256 END
      `);
    } else {
      this.insertStmt = null;
    }
  }

  /** Append one live tick (deduped by `(eventId, tsMs)`), computing `scoreChanged` against prior tick. */
  ingestTick(input: PpmLiveTickInput): PpmLiveTick {
    let ring = this.buffers.get(input.eventId);
    if (ring === undefined) {
      ring = [];
      this.buffers.set(input.eventId, ring);
    }

    const prev = ring.length > 0 ? ring[ring.length - 1]! : null;
    let scoreChanged = false;
    if (prev !== null && input.tsMs > prev.tsMs) {
      scoreChanged =
        prev.homeScore !== input.homeScore ||
        prev.awayScore !== input.awayScore;
    }

    const tick: PpmLiveTick = {
      eventId: input.eventId,
      tsMs: input.tsMs,
      homeScore: input.homeScore,
      awayScore: input.awayScore,
      period: input.period ?? 0,
      clockSec: input.clockSec ?? 0,
      halftime: input.halftime === true,
      isBlocked: input.isBlocked === true,
      scoreChanged,
      lsGuid: input.lsGuid ?? "",
      rawSha256: input.rawSha256 ?? "",
    };

    if (prev !== null && prev.tsMs === tick.tsMs) {
      // Replace same-ms duplicate while preserving scoreChanged against tick before prev
      const beforePrev = ring.length >= 2 ? ring[ring.length - 2]! : null;
      const recomputedChanged =
        beforePrev !== null &&
        (beforePrev.homeScore !== tick.homeScore ||
          beforePrev.awayScore !== tick.awayScore);
      // Build the full literal in declared order: `{ ...tick, scoreChanged }` redefines a
      // property and the AOT compiler treats that as a shape change.
      const merged = withScoreChanged(tick, recomputedChanged);
      ring[ring.length - 1] = merged;
      this.persistTick(merged);
      return merged;
    }

    if (prev === null || tick.tsMs > prev.tsMs) {
      ring.push(tick);
      if (ring.length > this.maxTicksPerEvent) {
        ring.splice(0, ring.length - this.maxTicksPerEvent);
      }
    } else {
      // Out-of-order tick: insert in sorted position and recompute adjacent scoreChanged flags
      const idx = lowerBoundTs(ring, tick.tsMs);
      if (ring[idx]?.tsMs === tick.tsMs) {
        ring[idx] = tick;
      } else {
        ring.splice(idx, 0, tick);
      }
      this.recomputeScoreFlags(ring, Math.max(0, idx - 1));
      if (ring.length > this.maxTicksPerEvent) {
        ring.splice(0, ring.length - this.maxTicksPerEvent);
      }
    }

    const stored = ring[lowerBoundTs(ring, tick.tsMs)] ?? tick;
    this.persistTick(stored);
    return stored;
  }

  /** Batch ingest multiple ticks inside one SQLite transaction when persistence is enabled. */
  ingestBatch(inputs: readonly PpmLiveTickInput[]): readonly PpmLiveTick[] {
    if (this.db === null) {
      return inputs.map((item) => this.ingestTick(item));
    }
    const out: PpmLiveTick[] = [];
    const tx = this.db.transaction(() => {
      for (const item of inputs) {
        out.push(this.ingestTick(item));
      }
    });
    tx();
    return out;
  }

  /** Query ticks in `[fromMs, toMs]` for one `eventId` (hot in-memory ring buffer first, SQLite fallback). */
  queryWindow(
    eventId: number,
    fromMs: number,
    toMs: number,
  ): readonly PpmLiveTick[] {
    const ring = this.buffers.get(eventId);
    if (ring !== undefined && ring.length > 0 && ring[0]!.tsMs <= fromMs) {
      const start = lowerBoundTs(ring, fromMs);
      const end = lowerBoundTs(ring, toMs + 1);
      return ring.slice(start, end);
    }
    if (this.db !== null) {
      const rows = this.db
        .query(
          `
          SELECT event_id, ts_ms, home_score, away_score, period, clock_sec,
                 halftime, is_blocked, score_changed, ls_guid, raw_sha256
          FROM ppm_live_ticks
          WHERE event_id = ? AND ts_ms >= ? AND ts_ms <= ?
          ORDER BY ts_ms ASC
        `,
        )
        .all(eventId, fromMs, toMs) as Record<string, unknown>[];
      return rows.map((row) => ({
        eventId: Number(row["event_id"]),
        tsMs: Number(row["ts_ms"]),
        homeScore: Number(row["home_score"]),
        awayScore: Number(row["away_score"]),
        period: Number(row["period"]),
        clockSec: Number(row["clock_sec"]),
        halftime: Number(row["halftime"]) === 1,
        isBlocked: Number(row["is_blocked"]) === 1,
        scoreChanged: Number(row["score_changed"]) === 1,
        lsGuid: String(row["ls_guid"] ?? ""),
        rawSha256: String(row["raw_sha256"] ?? ""),
      }));
    }
    if (ring === undefined || ring.length === 0) return [];
    const start = lowerBoundTs(ring, fromMs);
    const end = lowerBoundTs(ring, toMs + 1);
    return ring.slice(start, end);
  }

  /** Evaluate one wager (from `f402-bet-ticker` or `p118-bet-report`) against stored ticks for its `eventId`. */
  evaluateBet(
    bet: BetTickJoinInput,
    options: {
      readonly lookbackMs?: number;
      readonly lookaheadMs?: number;
      readonly maxStallMs?: number;
    } = {},
  ): BetTickEvaluation {
    const lookbackMs = options.lookbackMs ?? 60_000;
    const lookaheadMs = options.lookaheadMs ?? 20_000;
    const maxStallMs = options.maxStallMs ?? 45_000;
    const acceptedAtMs = bet.acceptedAtMs ?? bet.placedAtMs;
    const windowTicks = this.queryWindow(
      bet.eventId,
      bet.placedAtMs - lookbackMs,
      acceptedAtMs + lookaheadMs,
    );
    return evaluateBetAgainstTicks(bet, windowTicks, { maxStallMs });
  }

  eventCount(): number {
    return this.buffers.size;
  }

  private recomputeScoreFlags(ring: PpmLiveTick[], fromIndex: number): void {
    for (let i = Math.max(0, fromIndex); i < ring.length; i += 1) {
      const curr = ring[i]!;
      const prev = i > 0 ? ring[i - 1]! : null;
      const changed =
        prev !== null &&
        (prev.homeScore !== curr.homeScore ||
          prev.awayScore !== curr.awayScore);
      if (curr.scoreChanged !== changed) {
        ring[i] = withScoreChanged(curr, changed);
      }
    }
  }

  private persistTick(tick: PpmLiveTick): void {
    if (this.insertStmt === null) return;
    this.insertStmt.run(
      tick.eventId,
      tick.tsMs,
      tick.homeScore,
      tick.awayScore,
      tick.period,
      tick.clockSec,
      tick.halftime ? 1 : 0,
      tick.isBlocked ? 1 : 0,
      tick.scoreChanged ? 1 : 0,
      tick.lsGuid,
      tick.rawSha256,
    );
  }
}

/**
 * Pure real-time anomaly evaluator joining one wager against sorted ticks for its `eventId`.
 * Replaces per-bet `getEventLog` polling with centralized `(eID, tsMs)` tick evaluation.
 */
export function evaluateBetAgainstTicks(
  bet: BetTickJoinInput,
  sortedTicks: readonly PpmLiveTick[],
  options: { readonly maxStallMs?: number } = {},
): BetTickEvaluation {
  const maxStallMs = options.maxStallMs ?? 45_000;
  const acceptedAtMs = Math.max(
    bet.placedAtMs,
    bet.acceptedAtMs ?? bet.placedAtMs,
  );
  const delayMs = acceptedAtMs - bet.placedAtMs;

  let latestAtOrBeforePlacement: PpmLiveTick | null = null;
  let latestAtOrBeforeAccept: PpmLiveTick | null = null;
  let scoreChangedDuringDelay = false;
  let firstScoreAfterPlacementMs: number | null = null;

  for (const tick of sortedTicks) {
    if (tick.tsMs <= bet.placedAtMs) {
      latestAtOrBeforePlacement = tick;
    }
    if (tick.tsMs <= acceptedAtMs) {
      latestAtOrBeforeAccept = tick;
    }
    if (
      tick.scoreChanged &&
      tick.tsMs > bet.placedAtMs &&
      tick.tsMs <= acceptedAtMs
    ) {
      scoreChangedDuringDelay = true;
    }
    if (
      tick.scoreChanged &&
      tick.tsMs >= bet.placedAtMs &&
      firstScoreAfterPlacementMs === null
    ) {
      firstScoreAfterPlacementMs = tick.tsMs;
    }
  }

  const priorTickAgeMs =
    latestAtOrBeforePlacement === null
      ? null
      : bet.placedAtMs - latestAtOrBeforePlacement.tsMs;
  const blockedAtAcceptance = latestAtOrBeforeAccept?.isBlocked === true;
  const timeUntilNextScoreSec =
    firstScoreAfterPlacementMs === null
      ? null
      : Math.round(
          ((firstScoreAfterPlacementMs - bet.placedAtMs) / 1000) * 100,
        ) / 100;

  const anomalies: TickAnomalyCode[] = [];
  if (scoreChangedDuringDelay) anomalies.push("SCORE_DURING_DELAY_WINDOW");
  if (
    timeUntilNextScoreSec !== null &&
    timeUntilNextScoreSec >= 0 &&
    timeUntilNextScoreSec <= 5
  ) {
    anomalies.push("SUB_5S_SCORE_SNIPE");
  }
  if (
    timeUntilNextScoreSec !== null &&
    timeUntilNextScoreSec >= 0 &&
    timeUntilNextScoreSec <= 15
  ) {
    anomalies.push("SUB_15S_SCORE_SNIPE");
  }
  if (blockedAtAcceptance) anomalies.push("ACCEPTED_WHILE_BLOCKED");
  if (priorTickAgeMs === null || priorTickAgeMs > maxStallMs) {
    anomalies.push("FEED_STALL_AT_PLACEMENT");
  }

  return {
    betId: bet.betId,
    eventId: bet.eventId,
    partnerUserId: bet.partnerUserId
      .trim()
      .replace(/^player_/i, "")
      .toUpperCase(),
    agent: bet.agent?.trim() ?? "",
    endpoint: bet.endpoint,
    channel: bet.channel,
    tickSource: PPM_TICK_STORE_TAXONOMY,
    placedAtMs: bet.placedAtMs,
    acceptedAtMs,
    delayMs,
    ticksInspected: sortedTicks.length,
    scoreAtPlacement:
      latestAtOrBeforePlacement === null
        ? null
        : [
            latestAtOrBeforePlacement.homeScore,
            latestAtOrBeforePlacement.awayScore,
          ],
    blockedAtAcceptance,
    scoreChangedDuringDelay,
    timeUntilNextScoreSec,
    priorTickAgeMs,
    anomalies,
  };
}
