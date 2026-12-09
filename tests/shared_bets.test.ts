import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectCumulativeRotationBeards,
  detectSplitVolumeBeards,
  detectSynchronousBurstRing,
  type RotationBetEvent,
} from "@sportsdesk-ops/contracts/weblog-detectors";
import type {
  AnalyzedAccount,
  PullProjection,
  WagerRow,
} from "../lib/f402_analyze_ingest.ts";
import { linkAccounts } from "../lib/f402_analyze_link.ts";
import {
  detectAnalyzeLinkSteamChase,
  detectBurstGuardSyndicateSteam,
  detectDualRegimeLeaderFollowerSteam,
  detectWeblogRotationCoBets,
  SHARED_BET_DEFINITION_NAMES,
  type DualRegimeWagerLegInput,
} from "../lib/shared_bets.ts";
import {
  evaluateWagersForBursts,
  type RawWagerInput,
} from "../lib/syndicate_burst_guard.ts";
import { SyndicateTrackerArena } from "../src/lib/syndicate_bot_detector.ts";
import {
  packSubSportComboKey15,
  type SubSportComboPackedKey15,
} from "../src/lib/portal_taxonomy_normalizer.ts";

const BASE_MS = Date.parse("2026-11-05T16:00:00.000Z");
const hashIp = (ip: string): string => `hash:${ip}`;

function makeAccount(accountId: string): AnalyzedAccount {
  return {
    accountId,
    login: accountId,
    nameFirst: accountId,
    agentBySnapshot: { s1: "AG_DEMO" },
    snapshots: ["s1"],
    creditLimitCents: 100_000,
    agentChanged: false,
  };
}

function makeWager(
  accountId: string,
  ticketNumber: string,
  acceptedMs: number,
  origLine: string,
  adjLine: string,
): WagerRow {
  return {
    source: "ticker",
    accountId,
    ticketNumber,
    documentNumber: null,
    gradeNum: null,
    wagerNumber: ticketNumber,
    playNumber: "1",
    amountWagered: 250,
    toWinAmount: 227.27,
    acceptedDateTime: new Date(acceptedMs).toISOString(),
    acceptedMs,
    wagerType: "S",
    sport: "Football",
    market: "spread",
    period: "Game",
    description: `NFL Chiefs ${origLine} -110`,
    origLine,
    adjLine,
    legs: [
      {
        sport: "Football",
        period: "Game",
        team1: "Chiefs",
        team2: "Bills",
        eventKey: "nfl|game|chiefs vs bills",
        chosen: "Chiefs",
        lineType: "spread",
        line: origLine,
        lineKey: "nfl|game|chiefs vs bills|spread|chiefs",
      },
    ],
  };
}

describe("lib/shared_bets.ts named wrappers preserve exact behavior of all four definitions", () => {
  test("exports all four canonical shared-bet definition names", () => {
    expect([...SHARED_BET_DEFINITION_NAMES]).toEqual([
      "analyze_link_steam_chase",
      "burst_guard_syndicate_steam",
      "dual_regime_leader_follower",
      "weblog_rotation_co_bets",
    ]);
  });

  test("Definition 1: detectAnalyzeLinkSteamChase matches linkAccounts steam_chase edges verbatim", () => {
    const projection: PullProjection = {
      inDir: join(tmpdir(), "example-shared-bets-def1"),
      accounts: [makeAccount("ACCT_S1"), makeAccount("ACCT_S2")],
      ledger: [],
      weblog: [],
      wagers: [
        makeWager("ACCT_S1", "T1", BASE_MS, "-3.5", "-4.0"),
        makeWager("ACCT_S2", "T2", BASE_MS + 45_000, "-3.5", "-4.0"),
      ],
      censusSnapshots: [],
      snapshotIds: ["s1"],
      censusSnapshotCount: 1,
    };

    const wrapped = detectAnalyzeLinkSteamChase(projection, { hashIp });
    const direct = linkAccounts(projection, { hashIp });
    const expected = direct.edges
      .map((edge) => ({
        a: edge.a,
        b: edge.b,
        edgeScore: edge.score,
        steamEvidence: edge.evidence.filter((ev) => ev.type === "steam_chase"),
      }))
      .filter((edge) => edge.steamEvidence.length > 0);

    expect(wrapped).toEqual(expected);
    expect(wrapped).toHaveLength(1);
    expect(wrapped[0]?.a).toBe("ACCT_S1");
    expect(wrapped[0]?.b).toBe("ACCT_S2");
  });

  test("Definition 2: detectBurstGuardSyndicateSteam matches evaluateWagersForBursts verbatim", () => {
    const wagers: RawWagerInput[] = [
      {
        login: "ACCT_B1",
        agentId: "AG_DEMO",
        amountWageredCents: 40_000,
        toWinCents: 36_364,
        insertDateTimeIso: new Date(BASE_MS).toISOString(),
        wagerType: "S",
        gameId: "GAME_901",
        selection: "CHIEFS -3.5",
        sport: "Football",
      },
      {
        login: "ACCT_B2",
        agentId: "AG_DEMO",
        amountWageredCents: 40_000,
        toWinCents: 36_364,
        insertDateTimeIso: new Date(BASE_MS + 10_000).toISOString(),
        wagerType: "S",
        gameId: "GAME_901",
        selection: "CHIEFS -3.5",
        sport: "Football",
      },
      {
        login: "ACCT_B3",
        agentId: "AG_DEMO",
        amountWageredCents: 40_000,
        toWinCents: 36_364,
        insertDateTimeIso: new Date(BASE_MS + 20_000).toISOString(),
        wagerType: "S",
        gameId: "GAME_901",
        selection: "CHIEFS -3.5",
        sport: "Football",
      },
    ];

    const wrapped = detectBurstGuardSyndicateSteam(wagers);
    const direct = evaluateWagersForBursts(wagers);

    expect(wrapped.activeBurstsDetected).toBe(direct.activeBurstsDetected);
    expect(wrapped.activeBurstsDetected).toBe(1);
    expect(wrapped.quarantinedHandleUsd).toBe(direct.quarantinedHandleUsd);
    const stripBurstId = <T extends { burstId: string }>({
      burstId: _id,
      ...rest
    }: T) => rest;
    const stripDirectiveIds = (d: (typeof wrapped.directives)[number]) => ({
      ...d,
      quarantineId: "<ephemeral>",
      createdAtIso: "<ephemeral>",
      burst: stripBurstId(d.burst),
    });
    expect(wrapped.bursts.map(stripBurstId)).toEqual(
      direct.bursts.map(stripBurstId),
    );
    expect(wrapped.directives.map(stripDirectiveIds)).toEqual(
      direct.directives.map(stripDirectiveIds),
    );
  });

  test("Definition 3: detectDualRegimeLeaderFollowerSteam matches SyndicateTrackerArena.observeWagerLeg verbatim", () => {
    const pregameKey = packSubSportComboKey15(
      1,
      0,
      0,
      1,
    ) as SubSportComboPackedKey15;
    const legs: DualRegimeWagerLegInput[] = [
      {
        customerRow: 1,
        eventId32: 451,
        packedComboKey15: pregameKey,
        sideCode2: 1,
        linePoints100: -350,
        nowEpochMs: BASE_MS,
        isGsLiveBridge: false,
      },
      {
        customerRow: 2,
        eventId32: 451,
        packedComboKey15: pregameKey,
        sideCode2: 1,
        linePoints100: -350,
        nowEpochMs: BASE_MS + 3_000,
        isGsLiveBridge: false,
      },
      {
        customerRow: 3,
        eventId32: 451,
        packedComboKey15: pregameKey,
        sideCode2: 1,
        linePoints100: -350,
        nowEpochMs: BASE_MS + 40_000,
        isGsLiveBridge: false,
      },
    ];

    const wrapped = detectDualRegimeLeaderFollowerSteam(legs, 16);

    const directArena = new SyndicateTrackerArena(16);
    const expected = [];
    for (const leg of legs) {
      const edge = directArena.observeWagerLeg(
        leg.customerRow,
        leg.eventId32,
        leg.packedComboKey15,
        leg.sideCode2,
        leg.linePoints100,
        leg.nowEpochMs,
        leg.isGsLiveBridge,
      );
      if (edge !== null) expected.push({ ...edge });
    }

    expect(wrapped).toEqual(expected);
    expect(wrapped).toHaveLength(2);
    expect(wrapped[0]?.followClass).toBe("PREGAME_API_BOT");
    expect(wrapped[1]?.followClass).toBe("PREGAME_TIP_CHANNEL");
  });

  test("Definition 4: detectWeblogRotationCoBets matches all three contracts weblog detectors verbatim", () => {
    const events: RotationBetEvent[] = [
      {
        customerId: "ACCT_W1",
        timestampMs: BASE_MS,
        stakeCents: 900_000,
      },
      {
        customerId: "ACCT_W2",
        timestampMs: BASE_MS + 1_000,
        stakeCents: 900_000,
      },
      {
        customerId: "ACCT_W3",
        timestampMs: BASE_MS + 2_000,
        stakeCents: 900_000,
      },
    ];

    const wrapped = detectWeblogRotationCoBets(events);
    expect(wrapped).toEqual({
      synchronousBurstAccounts: detectSynchronousBurstRing(events),
      splitVolumeBeardAccounts: detectSplitVolumeBeards(events),
      cumulativeRotationBeardAccounts: detectCumulativeRotationBeards(events),
    });
    expect(wrapped.synchronousBurstAccounts).toHaveLength(3);
    expect(wrapped.splitVolumeBeardAccounts).toHaveLength(3);
    expect(wrapped.cumulativeRotationBeardAccounts).toHaveLength(3);
  });
});
