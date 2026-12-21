import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import {
  PPM_TICK_STORE_TAXONOMY,
  PpmLiveTickStore,
} from "../lib/ppm_live_ticks_store.ts";

describe("PpmLiveTickStore", () => {
  test("tags ticks with locked Ganchrow Partner 118 taxonomy and detects score-during-delay + sub-5s snipes", () => {
    const db = new Database(":memory:");
    try {
      const store = new PpmLiveTickStore({ db, maxTicksPerEvent: 64 });
      expect(store.taxonomy).toEqual({
        office: "buckeye",
        supplier: "ganchrow",
        partnerId: 118,
        endpoint: "ppm-live-ticks",
      });

      const base = 1_795_605_000_000;
      store.ingestBatch([
        {
          eventId: 9_941_021,
          tsMs: base - 10_000,
          homeScore: 0,
          awayScore: 0,
          period: 1,
          clockSec: 420,
        },
        {
          eventId: 9_941_021,
          tsMs: base - 2_000,
          homeScore: 0,
          awayScore: 0,
          period: 1,
          clockSec: 428,
        },
        // Score flips 3s after bet placement, while bet is still in 6s acceptance delay + market blocked
        {
          eventId: 9_941_021,
          tsMs: base + 3_000,
          homeScore: 1,
          awayScore: 0,
          period: 1,
          clockSec: 433,
          isBlocked: true,
        },
        {
          eventId: 9_941_021,
          tsMs: base + 8_000,
          homeScore: 1,
          awayScore: 0,
          period: 1,
          clockSec: 438,
          isBlocked: false,
        },
      ]);

      const evalP118 = store.evaluateBet({
        betId: "1085085020",
        eventId: 9_941_021,
        partnerUserId: "WC9380_0",
        agent: "ADAM",
        endpoint: "p118-bet-report",
        channel: "gslive",
        placedAtMs: base,
        acceptedAtMs: base + 6_000,
        stakeUsd: 100,
      });

      expect(evalP118.scoreAtPlacement).toEqual([0, 0]);
      expect(evalP118.delayMs).toBe(6_000);
      expect(evalP118.timeUntilNextScoreSec).toBe(3);
      expect(evalP118.scoreChangedDuringDelay).toBe(true);
      expect(evalP118.blockedAtAcceptance).toBe(true);
      expect(evalP118.anomalies).toContain("SCORE_DURING_DELAY_WINDOW");
      expect(evalP118.anomalies).toContain("SUB_5S_SCORE_SNIPE");
      expect(evalP118.anomalies).toContain("SUB_15S_SCORE_SNIPE");
      expect(evalP118.anomalies).toContain("ACCEPTED_WHILE_BLOCKED");
      expect(evalP118.anomalies).not.toContain("FEED_STALL_AT_PLACEMENT");

      // Same centralized tick store serves GSBUILDER wagers arriving on f402-bet-ticker too
      const evalTicker = store.evaluateBet({
        betId: "770291525",
        eventId: 9_941_021,
        partnerUserId: "player_dec100",
        agent: "FSU15MA1",
        endpoint: "f402-bet-ticker",
        channel: "gsbuilder",
        placedAtMs: base + 10_000,
        acceptedAtMs: base + 12_000,
        stakeUsd: 250,
      });
      expect(evalTicker.partnerUserId).toBe("DEC100");
      expect(evalTicker.channel).toBe("gsbuilder");
      expect(evalTicker.scoreAtPlacement).toEqual([1, 0]);
      expect(evalTicker.anomalies).toEqual([]);

      // Verify SQLite write-through persistence matches ring buffer
      const persisted = db
        .query(
          "SELECT COUNT(*) AS n, SUM(score_changed) AS changes FROM ppm_live_ticks WHERE event_id = ?",
        )
        .get(9_941_021) as { n: number; changes: number };
      expect(persisted.n).toBe(4);
      expect(persisted.changes).toBe(1);
      expect(PPM_TICK_STORE_TAXONOMY.partnerId).toBe(118);
    } finally {
      db.close();
    }
  });

  test("falls back to SQLite when ring buffer evicts older ticks and flags feed stalls", () => {
    const db = new Database(":memory:");
    try {
      const store = new PpmLiveTickStore({ db, maxTicksPerEvent: 16 });
      const base = 1_795_600_000_000;
      for (let i = 0; i < 25; i += 1) {
        store.ingestTick({
          eventId: 55_001,
          tsMs: base + i * 1_000,
          homeScore: i >= 5 ? 1 : 0,
          awayScore: 0,
        });
      }
      // Query evicted early ticks [base..base+6000] -> served seamlessly from SQLite
      const early = store.queryWindow(55_001, base, base + 6_000);
      expect(early).toHaveLength(7);
      expect(early.find((t) => t.scoreChanged)?.tsMs).toBe(base + 5_000);

      // Bet placed on an event with no recent ticks flags FEED_STALL_AT_PLACEMENT
      const stalled = store.evaluateBet({
        betId: "STALL-1",
        eventId: 99_999,
        partnerUserId: "RB33272",
        endpoint: "p118-bet-report",
        channel: "gslive",
        placedAtMs: base + 100_000,
      });
      expect(stalled.anomalies).toEqual(["FEED_STALL_AT_PLACEMENT"]);
      expect(stalled.priorTickAgeMs).toBeNull();
    } finally {
      db.close();
    }
  });
});
