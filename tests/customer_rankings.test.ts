/**
 * @file tests/customer_rankings.test.ts
 * @description Unit tests for batched player rankings, Gini calculations, and proxy conduit detection.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bandCompositeScore,
  buildFormulaCohorts,
  compositeScore,
  computeGini,
  periodWindow,
  runBatchedRanking,
  type CustomerAccumulator,
  type PlayerRankingRecord,
} from "../lib/customer_rankings.ts";

/** Score an accumulator through the slim engine's composite, banded for display. */
function scoreAccumulator(acc: CustomerAccumulator) {
  const stakesUsd = acc.stakesSample.map((c) => c / 100);
  const handleUsd = acc.handleCents / 100;
  const sorted = [...stakesUsd].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median =
    sorted.length === 0
      ? 0
      : sorted.length % 2 === 0
        ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
        : (sorted[mid] ?? 0);
  const score = compositeScore({
    customerId: acc.login,
    agentId: acc.agentId,
    agentKey: acc.agentKey,
    masterAgent: acc.masterAgent,
    totalWagers: acc.wagerCount,
    handleUsd,
    avgStakeUsd: acc.wagerCount > 0 ? handleUsd / acc.wagerCount : 0,
    medianStakeUsd: median,
    maxStakeUsd: stakesUsd.reduce((m, v) => Math.max(m, v), 0),
    toWinUsd: acc.toWinCents / 100,
    stakeGini: computeGini(stakesUsd),
    alertRatePct:
      acc.wagerCount > 0 ? (acc.alertCount / acc.wagerCount) * 100 : 0,
    dominantSport: "unknown",
    dominantBetType: "unknown",
  });
  return { score, ...bandCompositeScore(score) };
}

describe("computeGini", () => {
  it("returns 0 for empty or single-element arrays", () => {
    expect(computeGini([])).toBe(0);
    expect(computeGini([100])).toBe(0);
  });

  it("returns 0 for perfectly flat stake sizing", () => {
    expect(computeGini([100, 100, 100, 100, 100])).toBe(0);
  });

  it("returns high Gini for extreme stake inequality (tilt / martingale)", () => {
    const stakes = [10, 10, 10, 10, 10, 10, 10, 10, 10000];
    const gini = computeGini(stakes);
    expect(gini).toBeGreaterThan(0.7);
    expect(gini).toBeLessThanOrEqual(1.0);
  });

  it("handles standard pro bettor sizing (Gini 0.05 to 0.25)", () => {
    const proStakes = [2200, 2200, 2500, 2200, 3000, 2200, 2500];
    const gini = computeGini(proStakes);
    expect(gini).toBeGreaterThan(0.01);
    expect(gini).toBeLessThan(0.25);
  });
});

describe("compositeScore banding", () => {
  it("classifies flat-stake originator in the top bands with a clamped limit", () => {
    const acc: CustomerAccumulator = {
      login: "PRO_ORIGINATOR",
      agentId: "AGENT1",
      agentKey: "AGENT1",
      masterAgent: "MASTER1",
      wagerCount: 500,
      handleCents: 500 * 250000, // $2,500/ticket
      toWinCents: 500 * 227200,
      alertCount: 400, // 80% alert rate
      blockedCount: 2,
      stakesSample: Array.from({ length: 50 }, () => 2500),
      types: { S: 495, L: 5 },
      sports: { FOOTBALL: 500 },
      minDate: "2026-10-15",
      maxDate: "2026-11-05",
      keyNumberBuysCount: 0,
      halfPointBuysCount: 0,
      seatIds: new Set(["AGENT1"]),
      maxStakeCents: 250000,
      agentCandidates: new Map(),
    };

    const res = scoreAccumulator(acc);
    expect(res.score).toBeGreaterThanOrEqual(16.0);
    expect(res.tier === "TIER_1" || res.tier === "TIER_2").toBe(true);
    expect(res.limitUsd).toBeLessThanOrEqual(500);
    expect(res.delaySec).toBeGreaterThanOrEqual(2.0);
  });

  it("classifies recreational square as Tier 5 with retail limit", () => {
    const acc: CustomerAccumulator = {
      login: "SQUARE_JOE",
      agentId: "AGENT2",
      agentKey: "AGENT2",
      masterAgent: "MASTER1",
      wagerCount: 10,
      handleCents: 10 * 2000, // $20/ticket
      toWinCents: 10 * 50000,
      alertCount: 0,
      blockedCount: 0,
      stakesSample: [5, 10, 20, 15, 25, 50, 10, 100, 5, 20],
      types: { P: 8, S: 2 },
      sports: { FOOTBALL: 10 },
      minDate: "2026-10-20",
      maxDate: "2026-11-01",
      keyNumberBuysCount: 0,
      halfPointBuysCount: 0,
      seatIds: new Set(["AGENT2"]),
      maxStakeCents: 10000,
      agentCandidates: new Map(),
    };

    const res = scoreAccumulator(acc);
    expect(res.score).toBeLessThan(8.0);
    expect(res.tier).toBe("TIER_5");
    expect(res.limitUsd).toBe(5000);
    expect(res.delaySec).toBe(0.0);
  });
});

describe("buildFormulaCohorts", () => {
  function player(
    overrides: Partial<PlayerRankingRecord>,
  ): PlayerRankingRecord {
    const base: PlayerRankingRecord = {
      rank: 1,
      customerId: "P1",
      agentId: "AGENT1",
      agentKey: "AGENT1",
      masterAgent: "MASTER1",
      totalWagers: 10,
      handleUsd: 1000,
      avgStakeUsd: 100,
      medianStakeUsd: 100,
      maxStakeUsd: 100,
      toWinUsd: 900,
      stakeGini: 0.1,
      alertRatePct: 0,
      dominantSport: "football",
      dominantBetType: "S",
      compositeScore: 5,
      tier: "TIER_5",
      tierLabel: "Tier 5: Recreational / Retail",
      recommendedLimitUsd: 5000,
      recommendedDelaySeconds: 0,
      recommendedLineShadeCents: 0,
      shadowCopyRatio: 0,
      isProxyConduit: false,
      autoExecute: false,
    };
    return Object.assign(base, overrides);
  }

  it("counts only measured CLV and derives powered/elite/profitable subsets", () => {
    const cohorts = buildFormulaCohorts([
      player({ customerId: "UNMEASURED", clvBps: null }),
      player({ customerId: "NEGATIVE", clvBps: -20 }),
      player({ customerId: "POSITIVE_UNPOWERED", clvBps: 50 }),
      player({
        customerId: "ELITE_PROFITABLE",
        clvBps: 150,
        sharpCandidateGatePassed: true,
        lifetimeNetUsd: 100,
      }),
      player({
        customerId: "POWERED_UNPROFITABLE",
        clvBps: 80,
        sharpCandidateGatePassed: true,
        lifetimeNetUsd: -5,
      }),
    ]);

    expect(cohorts.activeAccounts).toBe(5);
    expect(cohorts.clvMeasuredCount).toBe(4);
    expect(cohorts.positiveClvCount).toBe(3);
    expect(cohorts.poweredPositiveClvCount).toBe(2);
    expect(cohorts.eliteClv100BpsCount).toBe(1);
    expect(cohorts.profitablePositiveClvCount).toBe(1);
    expect(cohorts.meanClvBps).toBe(65);
  });
});

describe("periodWindow", () => {
  it("accepts valid periods", () => {
    expect(periodWindow("7d")).toBe("7d");
    expect(periodWindow("lifetime")).toBe("lifetime");
    expect(periodWindow("all")).toBe("lifetime");
  });

  it("rejects invalid periods with RangeError", () => {
    expect(() => periodWindow("24h")).toThrow();
  });
});

describe("runBatchedRanking", () => {
  it("aggregates the 30-day window and flags proxy conduits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sportsdesk-rankings-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      const rows = [
        ...Array.from({ length: 12 }, (_, idx) =>
          JSON.stringify({
            Login: "CONDUIT_PRO",
            AgentLogin: "SUB_CONDUIT",
            AmountWagered: 5000000, // $50,000 -> $600k total (>= $500k conduit threshold)
            ToWinAmount: 4545000,
            InsertDateTime: `2026-11-0${(idx % 8) + 1} 14:00:00`,
            WagerType: "S",
            TicketWriter: "ALERT_SHARP",
            ShortDesc: "NFL Football Spread",
          }),
        ),
        JSON.stringify({
          Login: "RETAIL_1",
          AgentLogin: "SUB_RETAIL",
          AmountWagered: 5000,
          ToWinAmount: 15000,
          InsertDateTime: "2026-11-05 18:00:00",
          WagerType: "P",
          TicketWriter: "INTERNET",
          ShortDesc: "NBA Basketball Parlay",
        }),
      ];
      writeFileSync(corpusPath, `${rows.join("\n")}\n`, "utf8");

      const res = await runBatchedRanking({
        corpusPath,
        windowCutoff: "2026-10-15",
        limitPlayers: 20,
      });
      expect(res.inWindowWagers).toBeGreaterThan(0);
      expect(res.totalHandleUsd).toBeGreaterThan(0);
      expect(res.activeCustomerCount).toBeGreaterThan(0);
      expect(res.conduitSubAgentCount).toBeGreaterThan(0);
      expect(res.topRankedPlayers.length).toBeGreaterThan(0);

      for (const player of res.topRankedPlayers) {
        expect(player.rank).toBeGreaterThan(0);
        expect(player.autoExecute).toBe(false);
        expect(player.compositeScore).toBeGreaterThanOrEqual(0);
      }

      // Top players should be sorted by score desc
      for (let i = 1; i < res.topRankedPlayers.length; i++) {
        const prev = res.topRankedPlayers[i - 1]!;
        const curr = res.topRankedPlayers[i]!;
        expect(prev.compositeScore).toBeGreaterThanOrEqual(curr.compositeScore);
      }
      expect(res.formulaCohorts?.activeAccounts).toBe(res.activeCustomerCount);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("derives formula cohorts for Football key-number buyers, half-point hook buyers, and multi-seat clusters", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sportsdesk-formula-cohorts-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      const rows: string[] = [
        // 5 Football spread half-point buys onto key number 3 -> qualifies for both Key# (>=3) and Half-Pt Hook (>=5 & >=5%), across 2 seats
        ...Array.from({ length: 5 }, (_, idx) =>
          JSON.stringify({
            Login: "HOOK_SHARP",
            CustomerID: idx < 2 ? "HOOK_SHARP_0" : "HOOK_SHARP_1",
            AgentLogin: "MOOSEM",
            AmountWagered: 50000,
            ToWinAmount: 45450,
            InsertDateTime: `2026-11-0${idx + 1} 12:00:00`,
            WagerType: "S",
            TicketWriter: "Internet",
            ShortDesc: "S.Football #308 Buffalo -2½ -120 - buying ½ For Game",
          }),
        ),
        JSON.stringify({
          Login: "REC_PLAIN",
          CustomerID: "REC_PLAIN",
          AgentLogin: "AG2",
          AmountWagered: 10000,
          ToWinAmount: 9090,
          InsertDateTime: "2026-11-05 12:00:00",
          WagerType: "S",
          TicketWriter: "Internet",
          ShortDesc: "S.Basketball #558 Magic -4 -110 - For Game",
        }),
      ];
      writeFileSync(corpusPath, `${rows.join("\n")}\n`, "utf8");

      const res = await runBatchedRanking({
        corpusPath,
        windowCutoff: "2026-10-15",
        limitPlayers: 20,
      });
      // Players key by Login: HOOK_SHARP_0/_1 are two seats of HOOK_SHARP.
      const hook = res.topRankedPlayers.find(
        (p) => p.customerId === "HOOK_SHARP",
      );
      expect(hook?.keyNumberBuys30d).toBe(5);
      expect(hook?.halfPointBuys30d).toBe(5);
      expect(hook?.halfPointBuyRatePct).toBe(100);
      expect(hook?.seatCount).toBe(2);
      expect(hook?.isKeyNumberBuyer).toBe(true);
      expect(hook?.isHalfPointHookBuyer).toBe(true);
      expect(hook?.isMultiSeatCluster).toBe(true);
      expect(res.formulaCohorts?.keyNumberBuyersCount).toBe(1);
      expect(res.formulaCohorts?.halfPointHookBuyersCount).toBe(1);
      expect(res.formulaCohorts?.multiSeatClustersCount).toBe(1);
      expect(res.formulaCohorts?.hookOrSyndicateCount).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies corpus semantics: cent amounts, TicketWriter alerts, Login seat merging, and the window cutoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sportsdesk-rankings-semantics-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      const desc = "S.Football #308 Buffalo -2½ -120 - buying ½ For Game";
      const row = (
        customerId: string,
        amountCents: number,
        date: string,
        writer: string,
      ) =>
        JSON.stringify({
          Login: "SEATPRO",
          CustomerID: customerId,
          AgentLogin: "AGENTX",
          AmountWagered: amountCents, // corpus units are cents: 5000 = $50.00
          ToWinAmount: 4500,
          InsertDateTime: date,
          WagerType: "S",
          TicketWriter: writer,
          ShortDesc: desc,
        });
      const rows = [
        row("SEATPRO_0", 5000, "2026-11-05 10:00:00", "Internet"),
        row("SEATPRO_1", 15000, "2026-11-06 10:00:00", "ALERT"),
        row("SEATPRO_1", 5000, "2026-11-07 10:00:00", "Internet"),
        // Before the 30d cutoff: must not contribute handle, wagers, or buys.
        row("SEATPRO_0", 999000, "2026-10-01 10:00:00", "Internet"),
      ];
      writeFileSync(corpusPath, `${rows.join("\n")}\n`, "utf8");

      const res = await runBatchedRanking({
        corpusPath,
        windowCutoff: "2026-10-15",
        limitPlayers: 20,
      });

      expect(res.topRankedPlayers).toHaveLength(1);
      const player = res.topRankedPlayers[0]!;
      expect(player.customerId).toBe("SEATPRO");
      expect(player.totalWagers).toBe(3);
      expect(player.handleUsd).toBe(250);
      expect(player.avgStakeUsd).toBeCloseTo(250 / 3, 6);
      expect(player.alertRatePct).toBeCloseTo(100 / 3, 6);
      expect(player.seatCount).toBe(2);
      // Buys count only on non-alert rows (the two Internet rows).
      expect(player.keyNumberBuys30d).toBe(2);
      expect(player.halfPointBuys30d).toBe(2);
      expect(player.isMultiSeatCluster).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
