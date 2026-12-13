/**
 * @file tests/f402_ticker_health.test.ts
 * @description The `--status` verdict: a quiet feed and a dead daemon must not
 * look the same, and a stale lock must be named rather than silently cleared.
 */

import { describe, expect, test } from "bun:test";

import {
  TICKER_HEARTBEAT_STALE_FLOOR_MS,
  buildTickerStatus,
  evaluateTickerHealth,
  heartbeatStaleAfterMs,
  heartbeatView,
} from "../lib/f402_ticker_health.ts";

const nowMs = Date.parse("2026-12-13T16:00:00Z");
const at = (secondsAgo: number): string =>
  new Date(nowMs - secondsAgo * 1000).toISOString();

const view = (
  secondsAgo: number,
  intervalMs: number | null = 5_000,
): ReturnType<typeof heartbeatView> =>
  heartbeatView(
    { at: at(secondsAgo), status: "sent", watermark: 12, rows: 3, intervalMs },
    nowMs,
  );

const freeLock = { held: false, pid: null, acquiredAt: null, alive: null };

describe("heartbeatStaleAfterMs", () => {
  test("allows three missed polls, with a floor for short intervals", () => {
    expect(heartbeatStaleAfterMs(5_000)).toBe(TICKER_HEARTBEAT_STALE_FLOOR_MS);
    expect(heartbeatStaleAfterMs(60_000)).toBe(180_000);
    expect(heartbeatStaleAfterMs(null)).toBe(TICKER_HEARTBEAT_STALE_FLOOR_MS);
    expect(heartbeatStaleAfterMs(0)).toBe(TICKER_HEARTBEAT_STALE_FLOOR_MS);
  });
});

describe("heartbeatView", () => {
  test("computes age from the stamp and keeps only typed fields", () => {
    expect(view(12)).toEqual({
      at: at(12),
      ageMs: 12_000,
      status: "sent",
      watermark: 12,
      rows: 3,
      intervalMs: 5_000,
    });
  });

  test("refuses a file with no usable stamp", () => {
    expect(heartbeatView(null, nowMs)).toBeNull();
    expect(heartbeatView({ status: "sent" }, nowMs)).toBeNull();
    expect(heartbeatView({ at: "not-a-date" }, nowMs)).toBeNull();
  });

  test("a future stamp is not a negative age", () => {
    const future = heartbeatView(
      { at: new Date(nowMs + 30_000).toISOString(), status: "sent" },
      nowMs,
    );
    expect(future?.ageMs).toBe(0);
  });
});

describe("evaluateTickerHealth", () => {
  test("a fresh heartbeat with no lock is healthy", () => {
    expect(
      evaluateTickerHealth({ lock: freeLock, heartbeat: view(10) }),
    ).toEqual({ ok: true, reasons: [] });
  });

  test("a heartbeat older than three polls is stale", () => {
    const health = evaluateTickerHealth({
      lock: freeLock,
      heartbeat: view(120, 5_000),
    });
    expect(health.ok).toBe(false);
    expect(health.reasons[0]).toContain("heartbeat-stale");
    expect(health.reasons[0]).toContain("120000ms");
  });

  test("a long interval is judged by its own cadence, not the floor", () => {
    // 120s old, but the daemon polls every 60s: three missed polls is 180s.
    expect(
      evaluateTickerHealth({ lock: freeLock, heartbeat: view(120, 60_000) }),
    ).toEqual({ ok: true, reasons: [] });
  });

  test("a lock whose pid is gone is named", () => {
    const health = evaluateTickerHealth({
      lock: { held: true, pid: 999, acquiredAt: at(90), alive: false },
      heartbeat: view(10),
    });
    expect(health.ok).toBe(false);
    expect(health.reasons).toContain("lock-held-by-dead-pid");
  });

  test("a live lock with a fresh heartbeat is healthy", () => {
    expect(
      evaluateTickerHealth({
        lock: { held: true, pid: 4242, acquiredAt: at(30), alive: true },
        heartbeat: view(10),
      }).ok,
    ).toBe(true);
  });

  test("no heartbeat yet is unknown, not a failure", () => {
    expect(evaluateTickerHealth({ lock: freeLock, heartbeat: null }).ok).toBe(
      true,
    );
  });
});

describe("buildTickerStatus", () => {
  test("assembles the json payload from local facts", () => {
    const status = buildTickerStatus({
      stateDir: "/state",
      maps: { openCards: 8, confirmedCards: 1, confirmIntents: 0 },
      confirmed: {
        oldest: at(600),
        newest: at(60),
      },
      lock: { pid: 4242, acquiredAt: at(30), argv: ["--once"] },
      lockAlive: true,
      heartbeat: view(10),
      quarantinedFiles: 2,
    });
    expect(status.schemaVersion).toBe(1);
    expect(status.lock).toEqual({
      held: true,
      pid: 4242,
      acquiredAt: at(30),
      alive: true,
    });
    expect(status.maps.openCards).toBe(8);
    expect(status.quarantinedFiles).toBe(2);
    expect(status.health).toEqual({ ok: true, reasons: [] });
  });

  test("an absent lock is held:false, not a null object", () => {
    const status = buildTickerStatus({
      stateDir: "/state",
      maps: { openCards: 0, confirmedCards: 0, confirmIntents: 0 },
      confirmed: { oldest: null, newest: null },
      lock: null,
      lockAlive: null,
      heartbeat: null,
      quarantinedFiles: 0,
    });
    expect(status.lock).toEqual(freeLock);
    expect(status.heartbeat).toBeNull();
  });
});
