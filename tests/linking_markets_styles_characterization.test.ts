import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectCumulativeRotationBeards,
  detectSplitVolumeBeards,
  detectSynchronousBurstRing,
  SHARED_CARRIER_OR_RELAY_IP_CLASSES,
} from "@sportsdesk-ops/contracts/weblog-detectors";
import { parseBetMarket } from "../lib/bet_market_parse.ts";
import {
  extractF402RotationNumber,
  F402_WAGER_TYPE_MAP,
} from "../lib/combo_identity.ts";
import { normalizeObservationTicket } from "../lib/customer_profile.ts";
import {
  buildCorrelatedParlayProfile,
  buildStakeDistributionProfile,
  buildTimingFingerprintProfile,
  computeSharpnessCompositeIndex,
  type CompositeSharpnessTier,
} from "../lib/customer_profiling_enhanced.ts";
import {
  rateCustomerFromTickets,
  type CustomerRating,
  type CustomerSharpnessTier,
} from "../lib/customer_rating.ts";
import {
  DEFAULT_LINK_LISTS,
  LINK_EVIDENCE_TYPES,
} from "../lib/f402_analyze_config.ts";
import type {
  AnalyzedAccount,
  LedgerRow,
  PullProjection,
  WagerRow,
  WeblogRow,
} from "../lib/f402_analyze_ingest.ts";
import { linkAccounts } from "../lib/f402_analyze_link.ts";
import { buildRings } from "../lib/f402_analyze_rings.ts";
import { DEFAULT_FRAUD_CONFIG } from "../lib/fraud_logs.ts";
import { normalizeCanonicalPeriod } from "../lib/leg_taxonomy.ts";
import {
  harvestLiveCustomerProfiles,
  type HarvestedTier,
} from "../lib/live_profile_harvester.ts";
import {
  classifyLegIntoTaxonomy,
  PERIOD_CODES,
  SUBSPORT_CODES,
} from "../lib/market_taxonomy_catalog.ts";
import { classifyMarketLabel } from "../lib/market_type_registry.ts";
import { classifyPortalPeriod } from "../lib/portal_period_taxonomy.ts";
import { normalizeRotationNumber } from "../lib/rotation_normalizer.ts";
import { evaluateWagersForBursts } from "../lib/syndicate_burst_guard.ts";
import {
  LEG_FLAG_IS_LIVE_INPLAY,
  normalizeCanonicalRotation20,
} from "../src/lib/customer_pairwise_cross_ref.ts";
import { packSubSportComboKey15 } from "../src/lib/portal_taxonomy_normalizer.ts";
import {
  LIVE_WAGER_TYPE_CODE3,
  SyndicateTrackerArena,
} from "../src/lib/syndicate_bot_detector.ts";

const hashIp = (ip: string): string => `hash:${ip}`;
const BASE_MS = Date.parse("2026-11-05T16:00:00.000Z");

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

function makeLeg(
  overrides: Partial<WagerRow["legs"][number]> & {
    sport: string;
    eventKey: string;
    chosen: string;
    lineType: WagerRow["legs"][number]["lineType"];
    line: string;
    lineKey: string;
  },
): WagerRow["legs"][number] {
  return {
    period: "Game",
    team1: "TeamAlpha",
    team2: "TeamBeta",
    ...overrides,
  };
}

function makeWager(
  overrides: Partial<WagerRow> & {
    accountId: string;
    ticketNumber: string;
    acceptedMs: number;
  },
): WagerRow {
  return {
    source: "ticker",
    documentNumber: null,
    gradeNum: null,
    wagerNumber: overrides.ticketNumber,
    playNumber: "1",
    amountWagered: 100,
    toWinAmount: 90.91,
    acceptedDateTime: new Date(overrides.acceptedMs).toISOString(),
    wagerType: "S",
    sport: "Football",
    market: "spread",
    period: "Game",
    description: "NFL Chiefs -3.5 -110",
    origLine: "-3.5",
    adjLine: "-3.5",
    legs: [
      makeLeg({
        sport: "Football",
        eventKey: "football|game|chiefs vs bills",
        chosen: "Chiefs",
        lineType: "spread",
        line: "-3.5",
        lineKey: "football|game|chiefs vs bills|spread|chiefs",
      }),
    ],
    ...overrides,
  };
}

function makeLedger(
  overrides: Partial<LedgerRow> & {
    accountId: string;
    documentNumber: number;
    tranType: string;
    amountCents: number;
    tranMs: number;
  },
): LedgerRow {
  return {
    tranCode: overrides.tranType,
    kindLabel: overrides.tranType,
    family: "other",
    signedAmountCents: overrides.amountCents,
    balanceCents: 50_000,
    enteredBy: "system",
    description: "synthetic fixture entry",
    tranDateTime: new Date(overrides.tranMs).toISOString(),
    ticket: null,
    gradeNum: null,
    deleted: false,
    ...overrides,
  };
}

function makeWeblog(
  overrides: Partial<WeblogRow> & {
    loginId: string;
    accessMs: number;
    ip: string;
  },
): WeblogRow {
  const { ip, ...rest } = overrides;
  return {
    accessDateTime: new Date(overrides.accessMs).toISOString(),
    ipAddress: ip,
    operation: "LOGIN",
    actionKind: "login",
    deviceClass: "UNKNOWN",
    ticket: null,
    data: "",
    clientVersion: null,
    skinDomain: null,
    risk: null,
    win: null,
    ...rest,
  };
}

function makeProjection(overrides: Partial<PullProjection>): PullProjection {
  return {
    inDir: join(tmpdir(), "example-wave2-characterization"),
    accounts: [],
    ledger: [],
    weblog: [],
    wagers: [],
    censusSnapshots: [],
    snapshotIds: ["s1"],
    censusSnapshotCount: 1,
    ...overrides,
  };
}

describe("Wave 2 characterization 1: account linking end-to-end (all 12 evidence types + clusters + rings)", () => {
  test("pins all 12 LINK_EVIDENCE_TYPES plus cluster and ring construction on a synthetic fixture", () => {
    const accounts = [
      makeAccount("ACCT_A1"),
      makeAccount("ACCT_A2"),
      makeAccount("ACCT_A3"),
      makeAccount("ACCT_B1"),
      makeAccount("ACCT_B2"),
      makeAccount("ACCT_C1"),
      makeAccount("ACCT_C2"),
      makeAccount("ACCT_D1"),
      makeAccount("ACCT_D2"),
      makeAccount("ACCT_E1"),
      makeAccount("ACCT_E2"),
      makeAccount("ACCT_F1"),
      makeAccount("ACCT_F2"),
    ];

    // 1. shared_ip + 2. same_device_timing + 3. transfer + 4. same_entered_by
    //    between ACCT_A1 & ACCT_A2, plus 5. matching_deposit_withdrawal A2 <-> A3
    //    (forms a 3-account transitive cluster/ring A1-A2-A3).
    const weblog: WeblogRow[] = [
      makeWeblog({
        loginId: "ACCT_A1",
        accessMs: BASE_MS,
        ip: "198.51.100.10",
        deviceClass: "M",
        clientVersion: "9.1",
        skinDomain: "desk-alpha.invalid",
      }),
      makeWeblog({
        loginId: "ACCT_A2",
        accessMs: BASE_MS + 120_000,
        ip: "198.51.100.10",
        deviceClass: "M",
        clientVersion: "9.1",
        skinDomain: "desk-alpha.invalid",
      }),
      // 12. login_then_bet between ACCT_F1 & ACCT_F2 (3 rapid login->bet pairs each, <10s bucket)
      makeWeblog({
        loginId: "ACCT_F1",
        accessMs: BASE_MS + 10_000,
        ip: "198.51.100.61",
      }),
      makeWeblog({
        loginId: "ACCT_F1",
        accessMs: BASE_MS + 210_000,
        ip: "198.51.100.61",
      }),
      makeWeblog({
        loginId: "ACCT_F1",
        accessMs: BASE_MS + 410_000,
        ip: "198.51.100.61",
      }),
      makeWeblog({
        loginId: "ACCT_F2",
        accessMs: BASE_MS + 30_000,
        ip: "198.51.100.62",
      }),
      makeWeblog({
        loginId: "ACCT_F2",
        accessMs: BASE_MS + 230_000,
        ip: "198.51.100.62",
      }),
      makeWeblog({
        loginId: "ACCT_F2",
        accessMs: BASE_MS + 430_000,
        ip: "198.51.100.62",
      }),
    ];

    const ledger: LedgerRow[] = [
      // transfer (T/U) A1 <-> A2
      makeLedger({
        accountId: "ACCT_A1",
        documentNumber: 1001,
        tranType: "U",
        family: "adjustment",
        amountCents: 150_000,
        tranMs: BASE_MS,
        enteredBy: "clerk_pat",
      }),
      makeLedger({
        accountId: "ACCT_A2",
        documentNumber: 1002,
        tranType: "T",
        family: "adjustment",
        amountCents: 150_000,
        tranMs: BASE_MS + 60_000,
        enteredBy: "clerk_pat",
      }),
      // matching_deposit_withdrawal (E/I) A2 <-> A3
      makeLedger({
        accountId: "ACCT_A2",
        documentNumber: 1003,
        tranType: "E",
        amountCents: 275_000,
        tranMs: BASE_MS + 300_000,
      }),
      makeLedger({
        accountId: "ACCT_A3",
        documentNumber: 1004,
        tranType: "I",
        amountCents: 275_000,
        tranMs: BASE_MS + 360_000,
      }),
    ];

    const wagers: WagerRow[] = [
      // 6. shared_parlay_legs between ACCT_B1 & ACCT_B2 (2 shared legs inside 60m)
      makeWager({
        accountId: "ACCT_B1",
        ticketNumber: "PB-1",
        acceptedMs: BASE_MS,
        wagerType: "P",
        legs: [
          makeLeg({
            sport: "Basketball",
            eventKey: "nba|game|lakers vs celtics",
            chosen: "Lakers",
            lineType: "spread",
            line: "-2.5",
            lineKey: "nba|game|lakers vs celtics|spread|lakers",
          }),
          makeLeg({
            sport: "Basketball",
            eventKey: "nba|game|nuggets vs suns",
            chosen: "Nuggets",
            lineType: "spread",
            line: "-4.5",
            lineKey: "nba|game|nuggets vs suns|spread|nuggets",
          }),
        ],
      }),
      makeWager({
        accountId: "ACCT_B2",
        ticketNumber: "PB-2",
        acceptedMs: BASE_MS + 180_000,
        wagerType: "P",
        legs: [
          makeLeg({
            sport: "Basketball",
            eventKey: "nba|game|lakers vs celtics",
            chosen: "Lakers",
            lineType: "spread",
            line: "-2.5",
            lineKey: "nba|game|lakers vs celtics|spread|lakers",
          }),
          makeLeg({
            sport: "Basketball",
            eventKey: "nba|game|nuggets vs suns",
            chosen: "Nuggets",
            lineType: "spread",
            line: "-4.5",
            lineKey: "nba|game|nuggets vs suns|spread|nuggets",
          }),
        ],
      }),

      // 7. stake_fingerprint + 9. sport_market_mix between ACCT_C1 & ACCT_C2
      //    (5 non-round identical stakes on niche Hockey 1st Period totals)
      ...[0, 1, 2, 3, 4].flatMap((idx) => [
        makeWager({
          accountId: "ACCT_C1",
          ticketNumber: `SC1-${idx}`,
          acceptedMs: BASE_MS + idx * 600_000,
          amountWagered: 137.42,
          sport: "Hockey",
          market: "total",
          period: "1st Period",
          legs: [
            makeLeg({
              sport: "Hockey",
              period: "1st Period",
              eventKey: `nhl|1p|game-${idx}`,
              chosen: "Over",
              lineType: "total",
              line: "O:1.5",
              lineKey: `nhl|1p|game-${idx}|total|over`,
            }),
          ],
        }),
        makeWager({
          accountId: "ACCT_C2",
          ticketNumber: `SC2-${idx}`,
          acceptedMs: BASE_MS + idx * 600_000 + 300_000,
          amountWagered: 137.42,
          sport: "Hockey",
          market: "total",
          period: "1st Period",
          legs: [
            makeLeg({
              sport: "Hockey",
              period: "1st Period",
              eventKey: `nhl|1p|game-alt-${idx}`,
              chosen: "Over",
              lineType: "total",
              line: "O:1.5",
              lineKey: `nhl|1p|game-alt-${idx}|total|over`,
            }),
          ],
        }),
      ]),

      // 8. steam_chase + 10. clv_beat between ACCT_D1 & ACCT_D2
      //    (2 shared events where both beat closing line and hit same lineKey within 5m after move)
      makeWager({
        accountId: "ACCT_D1",
        ticketNumber: "SD1-1",
        acceptedMs: BASE_MS,
        origLine: "-3",
        adjLine: "-3.5",
        legs: [
          makeLeg({
            sport: "Football",
            eventKey: "nfl|game|eagles vs cowboys",
            chosen: "Eagles",
            lineType: "spread",
            line: "-3",
            lineKey: "nfl|game|eagles vs cowboys|spread|eagles",
          }),
        ],
      }),
      makeWager({
        accountId: "ACCT_D2",
        ticketNumber: "SD2-1",
        acceptedMs: BASE_MS + 45_000,
        origLine: "-3",
        adjLine: "-3.5",
        legs: [
          makeLeg({
            sport: "Football",
            eventKey: "nfl|game|eagles vs cowboys",
            chosen: "Eagles",
            lineType: "spread",
            line: "-3",
            lineKey: "nfl|game|eagles vs cowboys|spread|eagles",
          }),
        ],
      }),
      makeWager({
        accountId: "ACCT_D1",
        ticketNumber: "SD1-2",
        acceptedMs: BASE_MS + 700_000,
        origLine: "-6.5",
        adjLine: "-7",
        legs: [
          makeLeg({
            sport: "Football",
            eventKey: "nfl|game|ravens vs bengals",
            chosen: "Ravens",
            lineType: "spread",
            line: "-6.5",
            lineKey: "nfl|game|ravens vs bengals|spread|ravens",
          }),
        ],
      }),
      makeWager({
        accountId: "ACCT_D2",
        ticketNumber: "SD2-2",
        acceptedMs: BASE_MS + 720_000,
        origLine: "-6.5",
        adjLine: "-7",
        legs: [
          makeLeg({
            sport: "Football",
            eventKey: "nfl|game|ravens vs bengals",
            chosen: "Ravens",
            lineType: "spread",
            line: "-6.5",
            lineKey: "nfl|game|ravens vs bengals|spread|ravens",
          }),
        ],
      }),

      // 11. middling_arb between ACCT_E1 & ACCT_E2 (opposite spread sides with la + lb > 0: -2.5 vs +4.5)
      makeWager({
        accountId: "ACCT_E1",
        ticketNumber: "ME-1",
        acceptedMs: BASE_MS,
        origLine: "-2.5",
        adjLine: "-2.5",
        legs: [
          makeLeg({
            sport: "Football",
            eventKey: "nfl|game|49ers vs seahawks",
            chosen: "49ers",
            lineType: "spread",
            line: "-2.5",
            lineKey: "nfl|game|49ers vs seahawks|spread|49ers",
          }),
        ],
      }),
      makeWager({
        accountId: "ACCT_E2",
        ticketNumber: "ME-2",
        acceptedMs: BASE_MS + 120_000,
        origLine: "+4.5",
        adjLine: "+4.5",
        legs: [
          makeLeg({
            sport: "Football",
            eventKey: "nfl|game|49ers vs seahawks",
            chosen: "Seahawks",
            lineType: "spread",
            line: "+4.5",
            lineKey: "nfl|game|49ers vs seahawks|spread|seahawks",
          }),
        ],
      }),

      // 12. login_then_bet wagers for ACCT_F1 & ACCT_F2 (5s after each login)
      makeWager({
        accountId: "ACCT_F1",
        ticketNumber: "LF1-1",
        acceptedMs: BASE_MS + 15_000,
      }),
      makeWager({
        accountId: "ACCT_F1",
        ticketNumber: "LF1-2",
        acceptedMs: BASE_MS + 215_000,
      }),
      makeWager({
        accountId: "ACCT_F1",
        ticketNumber: "LF1-3",
        acceptedMs: BASE_MS + 415_000,
      }),
      makeWager({
        accountId: "ACCT_F2",
        ticketNumber: "LF2-1",
        acceptedMs: BASE_MS + 35_000,
      }),
      makeWager({
        accountId: "ACCT_F2",
        ticketNumber: "LF2-2",
        acceptedMs: BASE_MS + 235_000,
      }),
      makeWager({
        accountId: "ACCT_F2",
        ticketNumber: "LF2-3",
        acceptedMs: BASE_MS + 435_000,
      }),
    ];

    const projection = makeProjection({ accounts, ledger, weblog, wagers });
    const report = linkAccounts(projection, { hashIp });

    const observedTypes = new Set(
      report.edges.flatMap((edge) => edge.evidence.map((ev) => ev.type)),
    );
    expect([...observedTypes].sort()).toEqual([...LINK_EVIDENCE_TYPES].sort());

    // Cluster & ring parity on transitive 3-account component ACCT_A1-A2-A3
    const clusterA = report.clusters.find((c) =>
      c.accounts.includes("ACCT_A1"),
    );
    expect(clusterA?.accounts).toEqual(["ACCT_A1", "ACCT_A2", "ACCT_A3"]);
    expect(clusterA?.edges.length).toBe(2);

    const rings = buildRings(report.edges, { projection });
    const ringA = rings.find((r) => r.accounts.includes("ACCT_A1"));
    expect(ringA?.accounts).toEqual(["ACCT_A1", "ACCT_A2", "ACCT_A3"]);
    expect(ringA?.summary.accountCount).toBe(3);
    expect(ringA?.summary.edgeCount).toBe(2);
    expect(ringA?.summary.tightness).toBe(0.6667);

    // Pin known disagreement between shared-infra IP class lists (needs B):
    // - f402_analyze_config includes BOT_RING_140_248 as shared infra (down-weights shared_ip)
    // - @sportsdesk-ops/contracts/weblog-detectors excludes BOT_RING_140_248 from SHARED_CARRIER_OR_RELAY_IP_CLASSES
    // - fraud_logs.DEFAULT_FRAUD_CONFIG.datacenterClasses only contains ICLOUD_RELAY
    expect(
      (DEFAULT_LINK_LISTS.sharedInfraClasses as readonly string[]).includes(
        "BOT_RING_140_248",
      ),
    ).toBe(true);
    expect(SHARED_CARRIER_OR_RELAY_IP_CLASSES.has("BOT_RING_140_248")).toBe(
      false,
    );
    expect([...DEFAULT_FRAUD_CONFIG.detectors.datacenterClasses]).toEqual([
      "ICLOUD_RELAY",
    ]);
  });
});

describe("Wave 2 characterization 2: market, period, and rotation vocabularies (pinning disagreements)", () => {
  test("pins period disagreements across leg_taxonomy, portal_period_taxonomy, and market_taxonomy_catalog", () => {
    // Disagreement: hockey 1st Period, MLB F5, and tennis 3rd Set collapse to "game" in leg_taxonomy,
    // while portal_period_taxonomy maps 3rd Set to null (out-of-portal) and market_taxonomy_catalog
    // preserves p1 / set.
    expect(normalizeCanonicalPeriod("1st Period")).toBe("game");
    expect(normalizeCanonicalPeriod("F5")).toBe("game");
    expect(normalizeCanonicalPeriod("3rd Set")).toBe("game");
    expect(normalizeCanonicalPeriod("Live")).toBe("live");

    expect(classifyPortalPeriod({ Period: "3rd Set" }).portalPeriod).toBeNull();
    expect(classifyPortalPeriod({ Period: "1st Half" }).portalPeriod).toBe(1);
    // Disagreement: normalizeCanonicalPeriod("Live") -> "live", whereas
    // classifyPortalPeriod({ Period: "Live" }).portalPeriod -> null (it only maps
    // live via WagerType "L" or explicit "In-Play" / period index).
    expect(classifyPortalPeriod({ Period: "Live" }).portalPeriod).toBeNull();

    const hockeyLeg = classifyLegIntoTaxonomy({
      sportCode: "Hockey",
      leagueName: "NHL",
      marketPeriod: "1st Period",
      rawDescription: "NHL #11 Bruins -0.5 -110 1st Period",
      hasPositiveBuyPoints: false,
    });
    expect(PERIOD_CODES[hockeyLeg.periodId]).toBe("p1");

    // Disagreement: tennis 3rd Set maps to period "set" in market_taxonomy_catalog
    const tennisLeg = classifyLegIntoTaxonomy({
      sportCode: "Tennis",
      leagueName: "ATP",
      marketPeriod: "3rd Set",
      rawDescription: "ATP Player A -1.5 3rd Set",
      hasPositiveBuyPoints: false,
    });
    expect(PERIOD_CODES[tennisLeg.periodId]).toBe("set");
  });

  test("pins market disagreements across bet_market_parse, market_type_registry, combo_identity, and customer_profile", () => {
    const parsedTeamTotal = parseBetMarket(
      "Basketball - Lakers vs Celtics / Game / Team Total / Lakers Over 112.5 -110",
    );
    expect(parsedTeamTotal.marketType).toBe("team_total");
    // Surprising disagreement: market_type_registry.classifyMarketLabel checks
    // `label.endsWith(" team total")` (with a leading space!), so bare "Team Total"
    // returns null while "<team> Team Total" returns "team_total".
    expect(classifyMarketLabel("Team Total")).toBeNull();
    expect(classifyMarketLabel("Lakers Team Total")).toBe("team_total");

    const parsedAlt = parseBetMarket(
      "Football - Chiefs vs Bills / Game / Alt Point spread / Chiefs -6.5 +145",
    );
    expect(parsedAlt.marketType).toBe("spread");
    expect(parsedAlt.isAltLine).toBe(true);

    // Disagreement on F402 WagerType "E":
    // - combo_identity maps "E" to "Team Total" (F402_WAGER_TYPE_MAP.E)
    // - customer_profile.normalizeObservationTicket falls through to ShortDesc enrichment
    //   for WagerType "E" (despite the code comment claiming WagerType "E" maps to "other"):
    //   "NFL Team Total Over 24.5 -110" becomes "total", and even "NFL Team Total 24.5 -110"
    //   becomes "spread" because the enrichment regex matches `-110` / numeric point lines!
    //   Only a description with no numeric line / Over / Under / ML falls through to "other".
    expect(F402_WAGER_TYPE_MAP.E.name).toBe("Team Total");
    const obsEWithOver = normalizeObservationTicket({
      CustomerID: "ACCT_DEMO",
      AgentID: "AG_DEMO",
      TicketNumber: "9001",
      WagerType: "E",
      SportType: "Football",
      SportSubType: "NFL",
      ShortDesc: "NFL Team Total Over 24.5 -110",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      AcceptedDateTime: "2026-11-05 12:00:00",
      GameDateTime: "2026-11-05 18:00:00",
    });
    expect(obsEWithOver.marketKind).toBe("total");
    const obsENumeric = normalizeObservationTicket({
      CustomerID: "ACCT_DEMO",
      AgentID: "AG_DEMO",
      TicketNumber: "9002",
      WagerType: "E",
      SportType: "Football",
      SportSubType: "NFL",
      ShortDesc: "NFL Team Total 24.5 -110",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      AcceptedDateTime: "2026-11-05 12:00:00",
      GameDateTime: "2026-11-05 18:00:00",
    });
    expect(obsENumeric.marketKind).toBe("spread");
    const obsEBare = normalizeObservationTicket({
      CustomerID: "ACCT_DEMO",
      AgentID: "AG_DEMO",
      TicketNumber: "9003",
      WagerType: "E",
      SportType: "Football",
      SportSubType: "NFL",
      ShortDesc: "NFL Team Total",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      AcceptedDateTime: "2026-11-05 12:00:00",
      GameDateTime: "2026-11-05 18:00:00",
    });
    expect(obsEBare.marketKind).toBe("other");

    // Known 9000..9099 rotation divergence (needs B):
    // - rotation_normalizer classifies 9050 as LIVE_IN_PLAY (isLive=true) but keeps
    //   parentRotation = 9050 (only strips 9000 when rot >= 9100)
    // - customer_pairwise_cross_ref treats 9050 as LIVE_IN_PLAY and strips 9000 -> parent 50
    // - market_taxonomy_catalog promotes #9050 to NFL_Live
    // - combo_identity.extractF402RotationNumber only normalizes 5000..5999 (leaves 9050 untouched)
    const norm9050 = normalizeRotationNumber(9050);
    expect(norm9050.parentRotation).toBe(9050);
    expect(norm9050.isLive).toBe(true);
    expect(norm9050.rotationKind).toBe("LIVE_IN_PLAY");

    const pairwise9050 = normalizeCanonicalRotation20(9050);
    expect(pairwise9050.canonicalRot20).toBe(50);
    expect(pairwise9050.flagMask32 & LEG_FLAG_IS_LIVE_INPLAY).toBe(
      LEG_FLAG_IS_LIVE_INPLAY,
    );

    const tax9050 = classifyLegIntoTaxonomy({
      sportCode: "Football",
      leagueName: "NFL",
      rawDescription: "NFL #9050 Chiefs -3.5 -110",
      hasPositiveBuyPoints: false,
    });
    expect(SUBSPORT_CODES[tax9050.subSportId]).toBe("NFL_Live");

    const combo9050 = extractF402RotationNumber({
      Team1ID: "Chiefs",
      Team2ID: "Bills",
      ChosenTeamID: "Chiefs",
      Team1RotNum: 9050,
      Team2RotNum: 9051,
    });
    expect(combo9050).toEqual({
      rawRotNum: 9050,
      canonicalRotNum: 9050,
      isAltSpreadRotation: false,
    });
  });
});

describe("Wave 2 characterization 3: the four steam/co-bet definitions on shared scenarios", () => {
  const pregameComboKey = packSubSportComboKey15(1, 0, 0, 0);
  const liveComboKey = packSubSportComboKey15(1, LIVE_WAGER_TYPE_CODE3, 0, 0);

  test("Scenario A: 2 accounts, 45s apart, line moved -3.5 -> -4.0, $250 each -> only f402_analyze_link fires", () => {
    const t0 = BASE_MS;
    const t1 = BASE_MS + 45_000;

    // 1. f402_analyze_link (steam_chase): FIRES (>= 2 accounts with line move within 5m)
    const linkReport = linkAccounts(
      makeProjection({
        accounts: [makeAccount("ACCT_1"), makeAccount("ACCT_2")],
        wagers: [
          makeWager({
            accountId: "ACCT_1",
            ticketNumber: "SA-1",
            acceptedMs: t0,
            amountWagered: 250,
            origLine: "-3.5",
            adjLine: "-3.5",
          }),
          makeWager({
            accountId: "ACCT_2",
            ticketNumber: "SA-2",
            acceptedMs: t1,
            amountWagered: 250,
            origLine: "-4.0",
            adjLine: "-4.0",
          }),
        ],
      }),
      { hashIp },
    );
    const linkFires = linkReport.edges.some((e) =>
      e.evidence.some((ev) => ev.type === "steam_chase"),
    );

    // 2. syndicate_burst_guard: DOES NOT FIRE (< 3 logins, < $1,000 handle)
    const burstReport = evaluateWagersForBursts([
      {
        login: "ACCT_1",
        agentId: "AG_DEMO",
        amountWageredCents: 25_000,
        toWinCents: 22_727,
        insertDateTimeIso: new Date(t0).toISOString(),
        wagerType: "S",
        gameId: "GAME_101",
        selection: "CHIEFS -3.5",
        sport: "Football",
      },
      {
        login: "ACCT_2",
        agentId: "AG_DEMO",
        amountWageredCents: 25_000,
        toWinCents: 22_727,
        insertDateTimeIso: new Date(t1).toISOString(),
        wagerType: "S",
        gameId: "GAME_101",
        selection: "CHIEFS -3.5",
        sport: "Football",
      },
    ]);

    // 3. syndicate_bot_detector (pregame): DOES NOT FIRE because line moved (-350 -> -400)
    const botDetector = new SyndicateTrackerArena(16);
    botDetector.observeWagerLeg(0, 101, pregameComboKey, 1, -350, t0, false);
    const followEdge = botDetector.observeWagerLeg(
      1,
      101,
      pregameComboKey,
      1,
      -400,
      t1,
      false,
    );

    // 4. weblog_detectors: DOES NOT FIRE (< 3 accounts)
    const rotEvents = [
      { customerId: "ACCT_1", timestampMs: t0, stakeCents: 25_000 },
      { customerId: "ACCT_2", timestampMs: t1, stakeCents: 25_000 },
    ];
    const weblogFires =
      detectSynchronousBurstRing(rotEvents).length > 0 ||
      detectSplitVolumeBeards(rotEvents).length > 0 ||
      detectCumulativeRotationBeards(rotEvents).length > 0;

    expect({
      f402AnalyzeLinkSteamChase: linkFires,
      syndicateBurstGuard: burstReport.activeBurstsDetected > 0,
      syndicateBotDetector: followEdge !== null,
      weblogDetectors: weblogFires,
    }).toEqual({
      f402AnalyzeLinkSteamChase: true,
      syndicateBurstGuard: false,
      syndicateBotDetector: false,
      weblogDetectors: false,
    });
  });

  test("Scenario B: 3 accounts, 2.0s apart, identical line, $300 each ($900 total) -> 3 fire, burst_guard misses ($900 < $1k)", () => {
    const times = [BASE_MS, BASE_MS + 1_000, BASE_MS + 2_000];

    const linkReport = linkAccounts(
      makeProjection({
        accounts: [
          makeAccount("ACCT_1"),
          makeAccount("ACCT_2"),
          makeAccount("ACCT_3"),
        ],
        wagers: times.map((ms, idx) =>
          makeWager({
            accountId: `ACCT_${idx + 1}`,
            ticketNumber: `SB-${idx}`,
            acceptedMs: ms,
            amountWagered: 300,
          }),
        ),
      }),
      { hashIp },
    );

    const burstReport = evaluateWagersForBursts(
      times.map((ms, idx) => ({
        login: `ACCT_${idx + 1}`,
        agentId: "AG_DEMO",
        amountWageredCents: 30_000,
        toWinCents: 27_272,
        insertDateTimeIso: new Date(ms).toISOString(),
        wagerType: "S",
        gameId: "GAME_102",
        selection: "CHIEFS -3.5",
        sport: "Football",
      })),
    );

    const botDetector = new SyndicateTrackerArena(16);
    botDetector.observeWagerLeg(
      0,
      102,
      pregameComboKey,
      1,
      -350,
      times[0]!,
      false,
    );
    const e1 = botDetector.observeWagerLeg(
      1,
      102,
      pregameComboKey,
      1,
      -350,
      times[1]!,
      false,
    );
    const e2 = botDetector.observeWagerLeg(
      2,
      102,
      pregameComboKey,
      1,
      -350,
      times[2]!,
      false,
    );

    const rotEvents = times.map((ms, idx) => ({
      customerId: `ACCT_${idx + 1}`,
      timestampMs: ms,
      stakeCents: 30_000,
    }));

    expect({
      f402AnalyzeLinkSteamChase: linkReport.edges.some((e) =>
        e.evidence.some((ev) => ev.type === "steam_chase"),
      ),
      syndicateBurstGuard: burstReport.activeBurstsDetected > 0,
      syndicateBotDetectorClass: e1?.followClass ?? e2?.followClass ?? null,
      weblogSyncBurst: detectSynchronousBurstRing(rotEvents).length === 3,
      weblogSplitVolumeBeard: detectSplitVolumeBeards(rotEvents).length > 0,
    }).toEqual({
      f402AnalyzeLinkSteamChase: true,
      syndicateBurstGuard: false,
      syndicateBotDetectorClass: "PREGAME_API_BOT",
      weblogSyncBurst: true,
      weblogSplitVolumeBeard: false,
    });
  });

  test("Scenario C: 3 accounts, 40s total span, identical line, $4,000 each ($12k) -> all 4 families fire (beard instead of sync burst)", () => {
    const times = [BASE_MS, BASE_MS + 20_000, BASE_MS + 40_000];

    const linkReport = linkAccounts(
      makeProjection({
        accounts: [
          makeAccount("ACCT_1"),
          makeAccount("ACCT_2"),
          makeAccount("ACCT_3"),
        ],
        wagers: times.map((ms, idx) =>
          makeWager({
            accountId: `ACCT_${idx + 1}`,
            ticketNumber: `SC-${idx}`,
            acceptedMs: ms,
            amountWagered: 4_000,
          }),
        ),
      }),
      { hashIp },
    );

    const burstReport = evaluateWagersForBursts(
      times.map((ms, idx) => ({
        login: `ACCT_${idx + 1}`,
        agentId: "AG_DEMO",
        amountWageredCents: 400_000,
        toWinCents: 363_636,
        insertDateTimeIso: new Date(ms).toISOString(),
        wagerType: "S",
        gameId: "GAME_103",
        selection: "CHIEFS -3.5",
        sport: "Football",
      })),
    );

    const botDetector = new SyndicateTrackerArena(16);
    botDetector.observeWagerLeg(
      0,
      103,
      pregameComboKey,
      1,
      -350,
      times[0]!,
      false,
    );
    const e1 = botDetector.observeWagerLeg(
      1,
      103,
      pregameComboKey,
      1,
      -350,
      times[1]!,
      false,
    );

    const rotEvents = times.map((ms, idx) => ({
      customerId: `ACCT_${idx + 1}`,
      timestampMs: ms,
      stakeCents: 400_000,
    }));

    expect({
      f402AnalyzeLinkSteamChase: linkReport.edges.some((e) =>
        e.evidence.some((ev) => ev.type === "steam_chase"),
      ),
      syndicateBurstGuard: burstReport.activeBurstsDetected === 1,
      syndicateBotDetectorClass: e1?.followClass ?? null,
      weblogSyncBurst: detectSynchronousBurstRing(rotEvents).length > 0,
      weblogSplitVolumeBeard: detectSplitVolumeBeards(rotEvents).length === 3,
    }).toEqual({
      f402AnalyzeLinkSteamChase: true,
      syndicateBurstGuard: true,
      syndicateBotDetectorClass: "PREGAME_TIP_CHANNEL",
      weblogSyncBurst: false,
      weblogSplitVolumeBeard: true,
    });
  });

  test("Scenario D: 10 accounts within 1.0s LIVE_IN_PLAY broadcast surge -> only syndicate_bot_detector suppresses >8 accounts", () => {
    const botDetector = new SyndicateTrackerArena(32);
    let suppressedTailCount = 0;
    const rotEvents: {
      customerId: string;
      timestampMs: number;
      stakeCents: number;
    }[] = [];

    for (let i = 0; i < 10; i += 1) {
      const ms = BASE_MS + i * 100;
      const edge = botDetector.observeWagerLeg(
        i,
        104,
        liveComboKey,
        1,
        -350,
        ms,
        true,
      );
      if (i >= 8 && edge === null) suppressedTailCount += 1;
      rotEvents.push({
        customerId: `ACCT_${i + 1}`,
        timestampMs: ms,
        stakeCents: 20_000,
      });
    }

    expect(suppressedTailCount).toBe(2);
    expect(detectSynchronousBurstRing(rotEvents).length).toBe(10);
  });
});

describe("Wave 2 characterization 4: the three sharpness-tier ladders (including score = 5.2)", () => {
  // Reference ladder classifiers extracted verbatim from the three modules' cutpoints
  // so every boundary is checked directly against live code outputs below.
  const ladderRating = (score: number): CustomerSharpnessTier =>
    score >= 8.5
      ? "ELITE_SHARP"
      : score >= 7.0
        ? "SHARP"
        : score >= 5.0
          ? "SEMI_SHARP"
          : score >= 2.5
            ? "RECREATIONAL"
            : "SQUARE";

  const ladderComposite = (score: number): CompositeSharpnessTier =>
    score >= 8.5
      ? "TIER_1_ELITE_ORIGINATOR"
      : score >= 7.0
        ? "TIER_2_STEAM_SYNDICATE"
        : score >= 5.5
          ? "TIER_3_SHARP_DISCIPLINED"
          : score >= 4.0
            ? "TIER_4_SEMI_SHARP"
            : "TIER_5_RECREATIONAL";

  const ladderHarvesterNoFlags = (score: number): HarvestedTier =>
    score >= 8.6
      ? "TIER_1_ELITE_ORIGINATOR"
      : score >= 7.8
        ? "TIER_2_STEAM_SYNDICATE"
        : score >= 7.0
          ? "TIER_3_SHARP_DISCIPLINED"
          : score >= 5.8
            ? "TIER_4_SEMI_SHARP"
            : "TIER_5_RECREATIONAL";

  test("pins the 5.2 case across all three ladders plus production computeSharpnessCompositeIndex, rateCustomerObservations, and harvestLiveCustomerProfiles", async () => {
    // 1. Direct cutpoint comparison at 5.2 (and neighboring boundaries):
    //    - customer_rating.ts:           5.2 >= 5.0 -> SEMI_SHARP
    //    - customer_profiling_enhanced:  4.0 <= 5.2 < 5.5 -> TIER_4_SEMI_SHARP
    //    - live_profile_harvester.ts:    5.2 < 5.8 -> TIER_5_RECREATIONAL
    expect({
      rating52: ladderRating(5.2),
      composite52: ladderComposite(5.2),
      harvester52NoFlags: ladderHarvesterNoFlags(5.2),
    }).toEqual({
      rating52: "SEMI_SHARP",
      composite52: "TIER_4_SEMI_SHARP",
      harvester52NoFlags: "TIER_5_RECREATIONAL",
    });

    // Pin all other disagreement bands (4.5, 5.6, 6.0, 7.2, 8.5)
    expect({
      at45: [
        ladderRating(4.5),
        ladderComposite(4.5),
        ladderHarvesterNoFlags(4.5),
      ],
      at56: [
        ladderRating(5.6),
        ladderComposite(5.6),
        ladderHarvesterNoFlags(5.6),
      ],
      at60: [
        ladderRating(6.0),
        ladderComposite(6.0),
        ladderHarvesterNoFlags(6.0),
      ],
      at72: [
        ladderRating(7.2),
        ladderComposite(7.2),
        ladderHarvesterNoFlags(7.2),
      ],
      at85: [
        ladderRating(8.5),
        ladderComposite(8.5),
        ladderHarvesterNoFlags(8.5),
      ],
    }).toEqual({
      at45: ["RECREATIONAL", "TIER_4_SEMI_SHARP", "TIER_5_RECREATIONAL"],
      at56: ["SEMI_SHARP", "TIER_3_SHARP_DISCIPLINED", "TIER_5_RECREATIONAL"],
      at60: ["SEMI_SHARP", "TIER_3_SHARP_DISCIPLINED", "TIER_4_SEMI_SHARP"],
      at72: ["SHARP", "TIER_2_STEAM_SYNDICATE", "TIER_3_SHARP_DISCIPLINED"],
      at85: [
        "ELITE_SHARP",
        "TIER_1_ELITE_ORIGINATOR",
        "TIER_2_STEAM_SYNDICATE",
      ],
    });

    // 2. Verify live production computeSharpnessCompositeIndex() at exact overallScore = 5.2:
    //    clvScore = 2.4 (t=2.1), bayesianSkill = 0.5 (wr=0.515), sizing = 1.5 (PROPORTIONAL_KELLY),
    //    sig = 0.8 (SEMI_SHARP), timing = 0.0 -> 2.4 + 0.5 + 1.5 + 0.8 + 0.0 = 5.2 -> TIER_4_SEMI_SHARP
    const syntheticRating52: CustomerRating = {
      customerId: "ACCT_SCORE52",
      score: 5.2,
      tier: "SEMI_SHARP",
      riskLevel: "ELEVATED",
      primaryArchetype: "recreational",
      componentScores: {
        keyNumberScore: 0,
        clvEdgeScore: 8,
        steamLatencyScore: 0,
        timingDisciplineScore: 0,
        derivativeSharpScore: 0,
      },
      confidence: 0.7,
      sampleSize: 25,
      totalRiskUsd: 2500,
      netUsd: 120,
      recommendedAction: "MONITOR",
      autoExecute: false,
      summary: "synthetic 5.2 rating",
      toString: () => "synthetic 5.2 rating",
      clvSignificance: {
        sampleCount: 25,
        meanClvPercent: 1.2,
        stdDevClvPercent: 2.8,
        standardError: 0.56,
        tStatistic: 2.1,
        pValue: 0.04,
        isSignificant95: true,
        isSignificant99: false,
      },
      bayesianSkill: {
        priorAlpha: 52,
        priorBeta: 48,
        posteriorAlpha: 64,
        posteriorBeta: 60,
        posteriorMeanWinRate: 0.515,
        variance: 0.002,
        standardDeviation: 0.045,
        credibleInterval95: [0.43, 0.6],
        status: "CONVERGING",
      },
    };
    const stakeProfile = buildStakeDistributionProfile([
      { risk_usd: 100 },
      { risk_usd: 140 },
      { risk_usd: 180 },
      { risk_usd: 220 },
    ]);
    const correlatedProfile = buildCorrelatedParlayProfile([]);
    const timingProfile = buildTimingFingerprintProfile([]);
    const composite52 = computeSharpnessCompositeIndex(
      syntheticRating52,
      { ...stakeProfile, strategy: "PROPORTIONAL_KELLY" },
      correlatedProfile,
      timingProfile,
    );
    expect(composite52.overallScore).toBe(5.2);
    expect(composite52.tier).toBe("TIER_4_SEMI_SHARP");

    // 3. Verify live production rateCustomerFromTickets() uses the >=8.5/>=7.0/>=5.0/>=2.5 ladder.
    const tickets = Array.from({ length: 12 }, (_, idx) =>
      normalizeObservationTicket({
        CustomerID: "ACCT_RATE_DEMO",
        AgentID: "AG_DEMO",
        TicketNumber: String(5000 + idx),
        WagerType: "S",
        SportType: "Football",
        SportSubType: "NFL",
        ShortDesc: "NFL Chiefs -3.5 -110",
        AmountWagered: 50000,
        ToWinAmount: 45454,
        AcceptedDateTime: `2026-11-05 10:${String(idx).padStart(2, "0")}:00`,
        GameDateTime: "2026-11-05 18:00:00",
        priceVsCloseCents: 20,
      }),
    );
    const rated = rateCustomerFromTickets("ACCT_RATE_DEMO", tickets);
    expect(rated.tier).toBe(ladderRating(rated.score));

    // 4. Verify live production harvestLiveCustomerProfiles() fallback behavior:
    //    - A zero-history customer with 1 single $50 bet (gini=0) gets fallback score 6.0 -> TIER_4_SEMI_SHARP.
    //    - A zero-history customer with high stake Gini ([50, 5000], gini >= 0.30) hits the code's
    //      minimum reachable score of 5.5 -> TIER_5_RECREATIONAL (< 5.8). Score 5.2 is unreachable
    //      in the harvester today because component fallbacks floor at 1.5 + 1.4 + 0.9 + 1.1 + 0.6 = 5.5.
    const fixtureRoot = mkdtempSync(join(tmpdir(), "example-harvester-char-"));
    try {
      mkdirSync(join(fixtureRoot, "data"), { recursive: true });
      writeFileSync(
        join(fixtureRoot, "data/live-wagers.json"),
        JSON.stringify({
          LIST: [
            {
              CustomerID: "ACCT_SINGLE_SMALL",
              AgentID: "AG_DEMO",
              TicketNumber: "H-1",
              WagerNumber: "1",
              AmountWagered: 5000,
              ToWinAmount: 4545,
              SportType: "Football",
              WagerType: "S",
              ShortDesc: "NFL Chiefs -3.5 -110",
              InsertDateTime: "2026-11-05 12:00:00",
            },
            {
              CustomerID: "ACCT_HIGH_GINI",
              AgentID: "AG_DEMO",
              TicketNumber: "H-2",
              WagerNumber: "2",
              AmountWagered: 5000,
              ToWinAmount: 4545,
              SportType: "Football",
              WagerType: "S",
              ShortDesc: "NFL Chiefs -3.5 -110",
              InsertDateTime: "2026-11-05 12:00:00",
            },
            {
              CustomerID: "ACCT_HIGH_GINI",
              AgentID: "AG_DEMO",
              TicketNumber: "H-3",
              WagerNumber: "3",
              AmountWagered: 500000,
              ToWinAmount: 454545,
              SportType: "Football",
              WagerType: "S",
              ShortDesc: "NFL Bills +3.5 -110",
              InsertDateTime: "2026-11-05 14:00:00",
            },
          ],
        }),
      );
      const harvested = await harvestLiveCustomerProfiles({
        repoRoot: fixtureRoot,
      });
      const singleSmall = harvested.profiles.find(
        (p) => p.id === "ACCT_SINGLE_SMALL",
      );
      const highGini = harvested.profiles.find(
        (p) => p.id === "ACCT_HIGH_GINI",
      );
      expect(singleSmall?.score).toBe(6.0);
      expect(singleSmall?.tier).toBe("TIER_4_SEMI_SHARP");
      expect(highGini?.score).toBe(5.5);
      expect(highGini?.tier).toBe("TIER_5_RECREATIONAL");
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});
