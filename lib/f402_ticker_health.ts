/**
 * @file lib/f402_ticker_health.ts
 * @description A verdict for the ticker daemon, from local files only.
 *
 * `--status` prints what the daemon believes; this module decides whether that
 * is healthy. Two failures look identical from the outside — a quiet feed and a
 * daemon that died an hour ago — unless the heartbeat's age is compared with the
 * interval that produced it, and the lock's pid with the process table.
 */

import type { TickerLockInfo } from "./f402_ticker_lock.ts";

export const TICKER_STATUS_SCHEMA_VERSION = 1 as const;

/** A heartbeat is never judged stale sooner than this, even at a 2s interval. */
export const TICKER_HEARTBEAT_STALE_FLOOR_MS = 60_000;

export interface TickerHeartbeatView {
  readonly at: string;
  readonly ageMs: number;
  readonly status: string;
  readonly watermark: number | null;
  readonly rows: number | null;
  readonly intervalMs: number | null;
}

export interface TickerLockView {
  readonly held: boolean;
  readonly pid: number | null;
  readonly acquiredAt: string | null;
  readonly alive: boolean | null;
}

export interface TickerHealth {
  readonly ok: boolean;
  readonly reasons: readonly string[];
}

export interface TickerStatus {
  readonly schemaVersion: typeof TICKER_STATUS_SCHEMA_VERSION;
  readonly stateDir: string;
  readonly maps: {
    readonly openCards: number;
    readonly confirmedCards: number;
    readonly confirmIntents: number;
  };
  readonly confirmed: {
    readonly oldest: string | null;
    readonly newest: string | null;
  };
  readonly lock: TickerLockView;
  readonly heartbeat: TickerHeartbeatView | null;
  readonly quarantinedFiles: number;
  readonly health: TickerHealth;
}

/**
 * Stale after three missed polls, floored so a short interval cannot make a
 * healthy daemon look dead between two ticks.
 */
export function heartbeatStaleAfterMs(intervalMs: number | null): number {
  const measured = intervalMs !== null && intervalMs > 0 ? intervalMs * 3 : 0;
  return Math.max(TICKER_HEARTBEAT_STALE_FLOOR_MS, measured);
}

export function evaluateTickerHealth(input: {
  readonly lock: TickerLockView;
  readonly heartbeat: TickerHeartbeatView | null;
}): TickerHealth {
  const reasons: string[] = [];
  if (input.lock.held && input.lock.alive === false) {
    reasons.push("lock-held-by-dead-pid");
  }
  const heartbeat = input.heartbeat;
  if (heartbeat !== null) {
    const staleAfter = heartbeatStaleAfterMs(heartbeat.intervalMs);
    if (heartbeat.ageMs > staleAfter) {
      reasons.push(
        `heartbeat-stale (age=${heartbeat.ageMs}ms > ${staleAfter}ms)`,
      );
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** Interprets the heartbeat file's JSON; null when it carries no usable timestamp. */
export function heartbeatView(
  raw: Readonly<Record<string, unknown>> | null,
  nowMs: number,
): TickerHeartbeatView | null {
  if (raw === null) return null;
  const at = raw["at"];
  if (typeof at !== "string") return null;
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return null;
  const number = (key: string): number | null => {
    const value = raw[key];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  };
  const status = raw["status"];
  return {
    at,
    ageMs: Math.max(0, nowMs - atMs),
    status: typeof status === "string" ? status : "unknown",
    watermark: number("watermark"),
    rows: number("rows"),
    intervalMs: number("intervalMs"),
  };
}

/** Assembles the `--status --json` payload; pure so the shape is testable. */
export function buildTickerStatus(input: {
  readonly stateDir: string;
  readonly maps: {
    readonly openCards: number;
    readonly confirmedCards: number;
    readonly confirmIntents: number;
  };
  readonly confirmed: {
    readonly oldest: string | null;
    readonly newest: string | null;
  };
  readonly lock: TickerLockInfo | null;
  readonly lockAlive: boolean | null;
  readonly heartbeat: TickerHeartbeatView | null;
  readonly quarantinedFiles: number;
}): TickerStatus {
  const lock: TickerLockView =
    input.lock === null
      ? { held: false, pid: null, acquiredAt: null, alive: null }
      : {
          held: true,
          pid: input.lock.pid,
          acquiredAt: input.lock.acquiredAt,
          alive: input.lockAlive,
        };
  return {
    schemaVersion: TICKER_STATUS_SCHEMA_VERSION,
    stateDir: input.stateDir,
    maps: input.maps,
    confirmed: input.confirmed,
    lock,
    heartbeat: input.heartbeat,
    quarantinedFiles: input.quarantinedFiles,
    health: evaluateTickerHealth({ lock, heartbeat: input.heartbeat }),
  };
}
