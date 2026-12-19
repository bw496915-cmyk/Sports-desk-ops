import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import {
  ensureGsliveBotStoreSchema,
  querySuspectedBotsJoined,
  upsertGsliveUserDetail,
  upsertGsliveUsersListRoster,
  upsertSuspectedBotsActivity,
} from "../lib/gslive_bot_store.ts";
import type {
  GsliveUserDetail,
  GsliveUsersListResult,
} from "../lib/gslive_users_directory.ts";
import {
  USERS_REPORT_BOTS_TOKEN,
  type SuspectedBotsReportResult,
} from "../lib/gslive_users_report.ts";

function sampleRoster(
  overrides: Partial<GsliveUsersListResult> = {},
): GsliveUsersListResult {
  const bots = [
    {
      id: "2374924",
      username: "WC9380_0",
      partnerUserId: "WC9380_0",
      agent: "ADAM",
      groupName: "ADAM",
      groupId: "100",
      kind: "agent",
      isSuspectedBot: true,
      isBlocked: false,
      rejectAll: false,
      regDate: "2025-12-12 08:13:28",
      currency: "USD",
      platform: "GSLIVE",
      idPlayer: "2374924",
      store: "WISEGUYS",
      language: "en",
    },
    {
      id: "2814988",
      username: "WC085",
      partnerUserId: "WC085",
      agent: "WC214A",
      groupName: "WC085",
      groupId: "200",
      kind: "player",
      isSuspectedBot: true,
      isBlocked: false,
      rejectAll: false,
      regDate: "2026-09-05 15:27:48",
      currency: "USD",
      platform: "GSLIVE",
      idPlayer: "2814988",
      store: "WISEGUYS",
      language: "en",
    },
  ] as const;

  return {
    url: "https://plive.sportswidgets.pro/manager-tools/usersList/?t=1795607529000",
    capturedAt: "2026-11-25T11:53:18.000Z",
    rawSha256: "a".repeat(64),
    sessionSource: "keychain",
    totalCount: 30_171,
    suspectedBotCount: bots.length,
    blockedCount: 0,
    rows: bots,
    suspectedBots: bots,
    ...overrides,
  };
}

function sampleDetail(
  overrides: Partial<GsliveUserDetail> = {},
): GsliveUserDetail {
  return {
    id: "2374924",
    partnerUserId: "WC9380_0",
    username: "WC9380_0",
    regDate: "2025-12-12 08:13:28",
    rating: "3",
    totalEv: -215.5,
    isSuspectedBot: true,
    isBlocked: false,
    frozenGroup: true,
    comments: "flagged cluster under ADAM",
    sportGroup: "100",
    assignedProfileName: "ADAM",
    assignedProfileKind: "agent",
    allGroups: [
      { id: "100", groupName: "ADAM", kind: "agent", writable: true },
    ],
    url: "https://plive.sportswidgets.pro/manager-tools/users/?includeGroups=true&partnerUser=WC9380_0",
    capturedAt: "2026-11-25T11:54:00.000Z",
    rawSha256: "b".repeat(64),
    sessionSource: "keychain",
    ...overrides,
  };
}

function sampleActivity(
  overrides: Partial<SuspectedBotsReportResult> = {},
): SuspectedBotsReportResult {
  return {
    url: "https://plive.sportswidgets.pro/manager-tools/reports/?from=1795002729&to=1795607529&partnerId=118&kind=users-report&player=*BOTS*",
    fromEpochSec: 1_795_002_729,
    toEpochSec: 1_795_607_529,
    partnerId: 118,
    player: USERS_REPORT_BOTS_TOKEN,
    capturedAt: "2026-11-25T11:52:13.000Z",
    rawSha256: "c".repeat(64),
    envelope: "array",
    sessionSource: "keychain",
    rows: [
      {
        userId: "2374924",
        partnerUserId: "WC9380_0",
        partnerId: 118,
        agent: "ADAM",
        groupName: "ADAM",
        isSuspectedBot: true,
        wagerCount: 19,
        legCount: 19,
        betUsd: 2_211,
        riskUsd: 2_211,
        toWinUsd: 2_000,
        profitUsd: -431,
        premiumUsd: 0,
        fromEpochSec: 1_795_002_729,
        toEpochSec: 1_795_607_529,
        capturedAt: "2026-11-25T11:52:13.000Z",
      },
    ],
    ...overrides,
  };
}

describe("gslive_bot_store", () => {
  test("upserts roster, detail enrichment, and windowed activity without clobbering fields", () => {
    const db = new Database(":memory:");
    try {
      ensureGsliveBotStoreSchema(db);

      const rosterSummary = upsertGsliveUsersListRoster(db, sampleRoster());
      expect(rosterSummary.upsertedRows).toBe(2);
      expect(rosterSummary.totalDirectoryCount).toBe(30_171);

      // Enrich WC9380_0 with users/ detail (rating, totalEv, frozenGroup)
      const detailSummary = upsertGsliveUserDetail(db, sampleDetail());
      expect(detailSummary.partnerUserId).toBe("WC9380_0");

      // Re-ingesting usersList preserves detail-only fields (rating, totalEv, frozenGroup)
      // while detail preserved usersList-only fields (agent, store, currency).
      upsertGsliveUsersListRoster(
        db,
        sampleRoster({ rawSha256: "d".repeat(64) }),
      );

      // Upsert 7d windowed activity (only WC9380_0 active; WC085 dormant)
      const actSummary = upsertSuspectedBotsActivity(db, sampleActivity());
      expect(actSummary.upsertedRows).toBe(1);

      const joined = querySuspectedBotsJoined(db);
      expect(joined).toHaveLength(2);

      const active = joined[0]!;
      expect(active.partnerUserId).toBe("WC9380_0");
      expect(active.agent).toBe("ADAM");
      expect(active.store).toBe("WISEGUYS");
      expect(active.rating).toBe("3");
      expect(active.totalEv).toBe(-215.5);
      expect(active.frozenGroup).toBe(true);
      expect(active.latestWagerCount).toBe(19);
      expect(active.latestRiskUsd).toBe(2_211);
      expect(active.latestProfitUsd).toBe(-431);

      const dormant = joined[1]!;
      expect(dormant.partnerUserId).toBe("WC085");
      expect(dormant.agent).toBe("WC214A");
      expect(dormant.latestWagerCount).toBeNull();
      expect(dormant.latestRiskUsd).toBeNull();

      // Provenance ledger records every ingest run with deterministic UUIDv5 IDs
      const runCount = db
        .query("SELECT COUNT(*) AS n FROM gslive_bot_ingest_runs")
        .get() as { n: number };
      expect(runCount.n).toBe(4);
    } finally {
      db.close();
    }
  });

  test("reconciles cleared suspected-bot flags on a newer full unfiltered usersList snapshot", () => {
    const db = new Database(":memory:");
    try {
      upsertGsliveUsersListRoster(db, sampleRoster());
      expect(querySuspectedBotsJoined(db)).toHaveLength(2);

      // Next full snapshot has only WC9380_0 flagged (WC085 was cleared via notSuspectedBot)
      const firstOnly = sampleRoster().suspectedBots.slice(0, 1);
      upsertGsliveUsersListRoster(
        db,
        sampleRoster({
          rawSha256: "e".repeat(64),
          suspectedBotCount: 1,
          rows: firstOnly,
          suspectedBots: firstOnly,
        }),
      );

      const remaining = querySuspectedBotsJoined(db);
      expect(remaining.map((row) => row.partnerUserId)).toEqual(["WC9380_0"]);
    } finally {
      db.close();
    }
  });

  test("keeps separate 7d and 30d windows and idempotently replays identical runs", () => {
    const db = new Database(":memory:");
    try {
      upsertGsliveUsersListRoster(db, sampleRoster());
      const run7dFirst = upsertSuspectedBotsActivity(db, sampleActivity());
      const run7dReplay = upsertSuspectedBotsActivity(db, sampleActivity());
      expect(run7dReplay.runId).toBe(run7dFirst.runId);

      // Add a wider 30d window with the same toEpochSec
      upsertSuspectedBotsActivity(
        db,
        sampleActivity({
          fromEpochSec: 1_793_015_529,
          rawSha256: "f".repeat(64),
          rows: [
            {
              ...sampleActivity().rows[0]!,
              fromEpochSec: 1_793_015_529,
              wagerCount: 68,
              riskUsd: 7_947,
            },
          ],
        }),
      );

      const windowCount = db
        .query("SELECT COUNT(*) AS n FROM gslive_bot_window_activity")
        .get() as { n: number };
      expect(windowCount.n).toBe(2);

      // Joined view prefers the latest (and tightest) window when to_epoch_sec ties
      const joined = querySuspectedBotsJoined(db);
      expect(joined[0]?.latestWagerCount).toBe(19);
    } finally {
      db.close();
    }
  });
});
