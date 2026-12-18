// ranking_rollup.integration.test.ts
// The hierarchy has real AgentID -> Login aliases (JAKEMASTER -> BLUEMASTER). Sub-agent
// rollups must bucket by the canonical agentKey; grouping by agentId inflates concentration
// and splits one agent into two topSubAgents rows.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildSubAgentRollups,
  runBatchedRanking,
  type PlayerRankingRecord,
} from "../lib/customer_rankings.ts";

function player(overrides: Partial<PlayerRankingRecord>): PlayerRankingRecord {
  return {
    rank: 1,
    customerId: "C1",
    agentId: "BLUEMASTER",
    agentKey: "BLUEMASTER",
    masterAgent: "NOLAWOLF",
    totalWagers: 10,
    handleUsd: 100,
    avgStakeUsd: 10,
    medianStakeUsd: 10,
    maxStakeUsd: 10,
    toWinUsd: 90,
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
    ...overrides,
  };
}

describe("buildSubAgentRollups groups by agentKey", () => {
  test("JAKEMASTER and BLUEMASTER bettors roll up to one bucket", () => {
    const rollups = buildSubAgentRollups([
      player({
        customerId: "JAK_BETTOR",
        agentId: "JAKEMASTER",
        agentKey: "BLUEMASTER",
        handleUsd: 60,
      }),
      player({
        customerId: "BLUE_BETTOR",
        agentId: "BLUEMASTER",
        agentKey: "BLUEMASTER",
        handleUsd: 40,
      }),
    ]);
    expect(rollups).toHaveLength(1);
    expect(rollups[0]?.agentKey).toBe("BLUEMASTER");
    expect(rollups[0]?.agentId).toBe("BLUEMASTER");
    expect(rollups[0]?.customerCount).toBe(2);
  });

  test("concentration denominator is total over agentKey, not agentId", () => {
    const rollups = buildSubAgentRollups([
      player({
        customerId: "JAK_BETTOR",
        agentId: "JAKEMASTER",
        agentKey: "BLUEMASTER",
        handleUsd: 60,
      }),
      player({
        customerId: "BLUE_BETTOR",
        agentId: "BLUEMASTER",
        agentKey: "BLUEMASTER",
        handleUsd: 40,
      }),
    ]);
    const bucket = rollups[0]!;
    // Splitting by agentId would give each bucket 100% concentration.
    expect(bucket.totalHandleUsd).toBe(100);
    expect(bucket.topCustomer).toBe("JAK_BETTOR");
    expect(bucket.topCustomerHandleUsd).toBe(60);
    expect(bucket.topCustomerConcentrationPct).toBe(60);
  });
});

describe("runBatchedRanking topSubAgents uses agentKey", () => {
  test("the aliased agent gets one topSubAgents entry, not two", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sportsdesk-agentkey-rollup-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      const wager = (login: string, agentId: string, amountCents: number) =>
        JSON.stringify({
          Login: login,
          CustomerID: login,
          AgentID: agentId,
          AgentLogin: "BLUEMASTER",
          AmountWagered: amountCents,
          ToWinAmount: amountCents,
          InsertDateTime: "2026-11-05 12:00:00",
          WagerType: "S",
          TicketWriter: "Internet",
          ShortDesc: "NBA Basketball Spread",
        });
      writeFileSync(
        corpusPath,
        `${[wager("CUST_JAK", "JAKEMASTER", 6000), wager("CUST_BLUE", "BLUEMASTER", 4000)].join("\n")}\n`,
        "utf8",
      );
      const res = await runBatchedRanking({
        corpusPath,
        windowCutoff: "2026-10-15",
        limitPlayers: 20,
      });
      expect(res.topSubAgents).toHaveLength(1);
      expect(res.activeSubAgentCount).toBe(1);
      const bucket = res.topSubAgents[0]!;
      expect(bucket.agentKey).toBe("BLUEMASTER");
      expect(bucket.agentId).toBe("BLUEMASTER");
      expect(bucket.customerCount).toBe(2);
      expect(bucket.totalHandleUsd).toBe(100);
      expect(bucket.topCustomerConcentrationPct).toBe(60);
      expect(
        res.topRankedPlayers.every((p) => p.agentKey === "BLUEMASTER"),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
