/**
 * @file tests/halftime_xsport_parlay_rule.test.ts
 * @description Verification harness for the synchronized Q2/halftime cross-sport parlay rule
 * (Ticket #1093651667-1 / G326261006), plus boundary, monotonicity and zero-allocation tests.
 *
 * Live evidence status: [UNVERIFIED_MCP_NOT_MOUNTED] — bookdeskops-mcp, desk-mcp,
 * bookdeskops-search-graph and sportsdesk-customer-drilldown_drilldown are not mounted in this
 * runtime. The verified play-by-play anchors below are operator-supplied; mapping 9:52 PM EST to
 * the game clock/score still requires ppm_live_ticks_lines + wager_search in an MCP client.
 * See docs/evidence/halftime_xsport_parlay_ticket_1093651667-1.md.
 */

import { describe, expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import {
  ALERT_COMPRESSED_2H_OVER,
  ALERT_IMPLIED_2H_DIVERGENCE,
  ALERT_INFLATED_2H_UNDER,
  ALERT_SYNC_HALFTIME_XSPORT,
  BPS_SCALE,
  DIVERGENCE_THRESHOLD_BPS,
  ERR_SOA_ROW_BOUNDS,
  INT32_MIN_SENTINEL,
  LATE_Q2_MAX_REMAINING_SEC,
  MARKET_KIND_TOTAL,
  MKT_CROSS_GAME_PARLAY,
  MKT_LIVE_IN_PLAY,
  MKT_REQUIRED_LIVE_XGAME,
  NULL_SENTINEL_U32,
  PERIOD_HALFTIME,
  PERIOD_Q1,
  PERIOD_Q2,
  PERIOD_Q3,
  PERIOD_Q4,
  SIDE_OVER,
  SIDE_UNDER,
  createHalftimeSurveillanceArena,
  evaluateCrossSportHalftimeTicket,
  type HalftimeSurveillanceArena,
} from "../packages/sportsdesk-ops/src/risk/halftime_xsport_parlay_rule.ts";

const TICKET_CAPACITY = 8;
const LEG_CAPACITY = 64;
const TICKET_NUMBER = 772_750_714;

/**
 * Local hydration provenance (no live MCP): ticket row from
 * data/sportsdesk.sqlite (sportsdesk_wagers + sportsdesk_wager_legs), closing
 * totals from R2 sportsdesk-ops-reports ppm-prematch-lines, live state from
 * R2 ppm-live-ticks. Bridge key 1093651667-1 = Ticket#1093651667-1.
 */
const HYDRATED_TICKET = {
  ticketKey: "772750714-1",
  ticketNumber: "772750714",
  bridgeKey: "1093651667-1",
  customerId: "DR137_0",
  agentId: "DREW",
  placedAtMs: 1_797_216_731_810, // 2026-12-14T02:52:11.810Z = 9:52:11.810 PM EST
  riskUsd: 167,
  toWinUsd: 511.05,
  status: "won",
  legs: [
    {
      eventId: 210861191,
      sport: "Basketball",
      sportId: 2,
      selection: "Over 219.5 +101",
      booked: 21950,
      close: 23150,
      closeTsMs: 1_797_214_255_009, // 02:10:55.009Z closing, market_id 5 TOTAL FG
    },
    {
      eventId: 197769761,
      sport: "Football",
      sportId: 3,
      selection: "Over 60.5 +102",
      booked: 6050,
      close: 5150,
      closeTsMs: 1_797_211_297_016, // 01:21:37.016Z closing, market_id 5 TOTAL FG
    },
  ],
};

// Verified play-by-play anchors (operator-supplied, Dec 13 2026; not re-captured via MCP here).
const ANCHOR_NBA_QUARTERS = {
  NO: [27, 41, 24, 30],
  SAC: [27, 27, 24, 32],
} as const;
const ANCHOR_NBA_HALF = { NO: 68, SAC: 54 } as const;
const ANCHOR_NFL_QUARTERS = {
  BUF: [7, 6, 14, 13],
  GB: [3, 20, 7, 7],
} as const;
const ANCHOR_NFL_HALF = { BUF: 13, GB: 23 } as const;
// Exact epoch-ms windows the un-mounted MCP tools were given (9:47..9:57 PM EST, mid 9:52 PM EST).
const ANCHOR_MCP_WINDOW = {
  startMs: 1_797_216_420_000,
  midMs: 1_797_216_720_000,
  endMs: 1_797_217_020_000,
} as const;

interface TestLeg {
  readonly eventId: number;
  readonly sportCode: number;
  readonly marketKind?: number;
  readonly sideCode?: number;
  readonly periodCode?: number;
  readonly clockSec?: number;
  readonly booked: number;
  readonly close: number;
  readonly score1H: number;
}

function makeArena(): HalftimeSurveillanceArena {
  return createHalftimeSurveillanceArena(TICKET_CAPACITY, LEG_CAPACITY);
}

function writeTicket(
  arena: HalftimeSurveillanceArena,
  row: number,
  legs: readonly TestLeg[],
  opts: {
    readonly ticketNumber?: number;
    readonly classMask?: number;
    readonly legStart?: number;
  } = {},
): void {
  const start = opts.legStart ?? 0;
  arena.ticketNumberU32Col[row] = opts.ticketNumber ?? TICKET_NUMBER + row;
  arena.marketClassMaskU8Col[row] = opts.classMask ?? MKT_REQUIRED_LIVE_XGAME;
  arena.legStartIdxU32Col[row] = start;
  arena.legCountU16Col[row] = legs.length;
  for (let index = 0; index < legs.length; index++) {
    const leg = legs[index]!;
    const legIdx = start + index;
    arena.legEventIdU32Col[legIdx] = leg.eventId;
    arena.legSportCodeU8Col[legIdx] = leg.sportCode;
    arena.legMarketKindU8Col[legIdx] = leg.marketKind ?? MARKET_KIND_TOTAL;
    arena.legSideCodeU8Col[legIdx] = leg.sideCode ?? SIDE_OVER;
    arena.legPeriodCodeU8Col[legIdx] = leg.periodCode ?? PERIOD_HALFTIME;
    arena.legPeriodClockSecU16Col[legIdx] = leg.clockSec ?? 0;
    arena.legBookedLineHundredthsI32Col[legIdx] = leg.booked;
    arena.legCloseLineHundredthsI32Col[legIdx] = leg.close;
    arena.legScore1HHundredthsI32Col[legIdx] = leg.score1H;
  }
}

// Ticket #772750714-1 / bridge 1093651667-1: hydrated NBA + NFL legs with the real
// closing totals (231.5 / 51.5), at the verified halftime scores; integer hundredths.
const HARNESS_LEGS: readonly TestLeg[] = [
  {
    eventId: 210861191,
    sportCode: 2, // catalog sport_id 2 = Basketball
    sideCode: SIDE_OVER,
    booked: 21950,
    close: 23150,
    score1H: 12200,
  },
  {
    eventId: 197769761,
    sportCode: 3, // catalog sport_id 3 = Football
    sideCode: SIDE_OVER,
    booked: 6050,
    close: 5150,
    score1H: 3600,
  },
];

// Both legs at their pre-game half expectation (no divergence) — isolates sync alerts.
const SYNC_ONLY_LEGS: readonly TestLeg[] = [
  {
    eventId: 210861191,
    sportCode: 2,
    booked: 23775,
    close: 23150,
    score1H: 12200,
  },
  {
    eventId: 197769761,
    sportCode: 3,
    booked: 6175,
    close: 5150,
    score1H: 3600,
  },
];

function divergenceLeg(
  booked: number,
  sideCode: number,
  overrides: Partial<TestLeg> = {},
): TestLeg {
  return {
    eventId: 501,
    sportCode: 4,
    sideCode,
    booked,
    close: 20000,
    score1H: 10000,
    ...overrides,
  };
}

function neutralLeg(overrides: Partial<TestLeg> = {}): TestLeg {
  return divergenceLeg(20000, SIDE_OVER, {
    eventId: 502,
    sportCode: 1,
    ...overrides,
  });
}

describe("halftime_xsport_parlay_rule", () => {
  test("pins alert bit masks and fixed-point constants", () => {
    expect(ALERT_SYNC_HALFTIME_XSPORT).toBe(0x0001);
    expect(ALERT_IMPLIED_2H_DIVERGENCE).toBe(0x0002);
    expect(ALERT_COMPRESSED_2H_OVER).toBe(0x0004);
    expect(ALERT_INFLATED_2H_UNDER).toBe(0x0008);
    expect(MKT_LIVE_IN_PLAY).toBe(0x01);
    expect(MKT_CROSS_GAME_PARLAY).toBe(0x04);
    expect(MKT_REQUIRED_LIVE_XGAME).toBe(0x05);
    expect(BPS_SCALE).toBe(10000);
    expect(DIVERGENCE_THRESHOLD_BPS).toBe(1000);
    expect(LATE_Q2_MAX_REMAINING_SEC).toBe(180);
    expect(MARKET_KIND_TOTAL).toBe(4);
    expect(SIDE_OVER).toBe(1);
    expect(SIDE_UNDER).toBe(2);
  });

  test("hydrated halftime harness (real close 231.5/51.5): 0x0007, peak 1576 bps, leg 0", () => {
    const arena = makeArena();
    writeTicket(arena, 0, HARNESS_LEGS, { ticketNumber: TICKET_NUMBER });

    // Leg 0: implied 9750 vs expected 11575 -> 1576 bps (over, discounted);
    // Leg 1: implied 2450 vs expected 2575 -> 485 bps (below threshold).
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0007);
    expect(arena.alertMaskU32Col[0]).toBe(
      ALERT_SYNC_HALFTIME_XSPORT |
        ALERT_IMPLIED_2H_DIVERGENCE |
        ALERT_COMPRESSED_2H_OVER,
    );
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(1576);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);
  });

  test("verified anchors are internally consistent and match the harness half scores", () => {
    const sum = (values: readonly number[]): number =>
      values.reduce((total, value) => total + value, 0);

    expect(sum(ANCHOR_NBA_QUARTERS.NO)).toBe(122);
    expect(sum(ANCHOR_NBA_QUARTERS.SAC)).toBe(110);
    expect(ANCHOR_NBA_QUARTERS.NO[0]! + ANCHOR_NBA_QUARTERS.NO[1]!).toBe(68);
    expect(ANCHOR_NBA_QUARTERS.SAC[0]! + ANCHOR_NBA_QUARTERS.SAC[1]!).toBe(54);
    expect(sum(ANCHOR_NBA_QUARTERS.NO) + sum(ANCHOR_NBA_QUARTERS.SAC)).toBe(
      232,
    );
    expect(sum(ANCHOR_NFL_QUARTERS.BUF)).toBe(40);
    expect(sum(ANCHOR_NFL_QUARTERS.GB)).toBe(37);
    expect(ANCHOR_NFL_QUARTERS.BUF[0]! + ANCHOR_NFL_QUARTERS.BUF[1]!).toBe(13);
    expect(ANCHOR_NFL_QUARTERS.GB[0]! + ANCHOR_NFL_QUARTERS.GB[1]!).toBe(23);
    expect(sum(ANCHOR_NFL_QUARTERS.BUF) + sum(ANCHOR_NFL_QUARTERS.GB)).toBe(77);

    // Harness score1H values are the verified halftime totals, in hundredths.
    expect(HARNESS_LEGS[0]!.score1H).toBe(
      (ANCHOR_NBA_HALF.NO + ANCHOR_NBA_HALF.SAC) * 100,
    );
    expect(HARNESS_LEGS[1]!.score1H).toBe(
      (ANCHOR_NFL_HALF.BUF + ANCHOR_NFL_HALF.GB) * 100,
    );

    // 2026-12-13 21:47/21:52/21:57 EST == 2026-12-14 02:47/02:52/02:57 UTC (EST is UTC-5).
    expect(new Date(ANCHOR_MCP_WINDOW.startMs).toISOString()).toBe(
      "2026-12-14T02:47:00.000Z",
    );
    expect(new Date(ANCHOR_MCP_WINDOW.midMs).toISOString()).toBe(
      "2026-12-14T02:52:00.000Z",
    );
    expect(new Date(ANCHOR_MCP_WINDOW.endMs).toISOString()).toBe(
      "2026-12-14T02:57:00.000Z",
    );
  });

  test("full-game tick replay re-derives the anchor quarter splits and finals", () => {
    // Period-ending home–away scores from the R2 tick replay (SAC–NO, GB–BUF).
    const nbaEnds = [
      [27, 27],
      [54, 68],
      [78, 92],
      [110, 122],
    ] as const;
    const nflEnds = [
      [3, 7],
      [23, 13],
      [30, 27],
      [37, 40],
    ] as const;
    const quarters = (
      ends: readonly (readonly [number, number])[],
    ): { home: number[]; away: number[] } => ({
      home: ends.map(([home], i) => home - (i === 0 ? 0 : ends[i - 1]![0])),
      away: ends.map(([, away], i) => away - (i === 0 ? 0 : ends[i - 1]![1])),
    });
    const nba = quarters(nbaEnds);
    const nfl = quarters(nflEnds);
    expect(nba.home).toEqual([...ANCHOR_NBA_QUARTERS.SAC]);
    expect(nba.away).toEqual([...ANCHOR_NBA_QUARTERS.NO]);
    expect(nfl.home).toEqual([...ANCHOR_NFL_QUARTERS.GB]);
    expect(nfl.away).toEqual([...ANCHOR_NFL_QUARTERS.BUF]);
    expect(nba.home.reduce((total, value) => total + value, 0)).toBe(110);
    expect(nba.away.reduce((total, value) => total + value, 0)).toBe(122);
    expect(nfl.home.reduce((total, value) => total + value, 0)).toBe(37);
    expect(nfl.away.reduce((total, value) => total + value, 0)).toBe(40);
  });

  test("hydrated ticket + R2 closes replace the hardcoded harness inputs", () => {
    expect(HYDRATED_TICKET.ticketKey).toBe("772750714-1");
    expect(HYDRATED_TICKET.bridgeKey).toBe("1093651667-1");
    expect(HYDRATED_TICKET.placedAtMs).toBe(1_797_216_731_810);
    expect(new Date(HYDRATED_TICKET.placedAtMs).toISOString()).toBe(
      "2026-12-14T02:52:11.810Z",
    );
    expect(HYDRATED_TICKET.legs[0]!.eventId).toBe(210861191);
    expect(HYDRATED_TICKET.legs[1]!.eventId).toBe(197769761);
    // Catalog: sport_id 2 = Basketball, 3 = Football. structuredLegs[1].sport is
    // mislabeled BASKETBALL in the local ticket payload, so map sport from the event.
    expect(HYDRATED_TICKET.legs[0]!.sportId).toBe(2);
    expect(HYDRATED_TICKET.legs[1]!.sportId).toBe(3);
    expect(HARNESS_LEGS[0]!.sportCode).toBe(2);
    expect(HARNESS_LEGS[1]!.sportCode).toBe(3);
    expect(HYDRATED_TICKET.legs[0]!.booked).toBe(HARNESS_LEGS[0]!.booked);
    expect(HYDRATED_TICKET.legs[1]!.booked).toBe(HARNESS_LEGS[1]!.booked);
    expect(HYDRATED_TICKET.legs[0]!.close).toBe(HARNESS_LEGS[0]!.close);
    expect(HYDRATED_TICKET.legs[1]!.close).toBe(HARNESS_LEGS[1]!.close);
    // R2 closing totals: 231.5 at 02:10:55.009Z and 51.5 at 01:21:37.016Z.
    expect(HYDRATED_TICKET.legs[0]!.close).toBe(23150);
    expect(HYDRATED_TICKET.legs[1]!.close).toBe(5150);
    expect(new Date(HYDRATED_TICKET.legs[0]!.closeTsMs).toISOString()).toBe(
      "2026-12-14T02:10:55.009Z",
    );
    expect(new Date(HYDRATED_TICKET.legs[1]!.closeTsMs).toISOString()).toBe(
      "2026-12-14T01:21:37.016Z",
    );
    expect(HYDRATED_TICKET.riskUsd).toBe(167);
    expect(HYDRATED_TICKET.toWinUsd).toBe(511.05);
    expect(HYDRATED_TICKET.status).toBe("won");
  });

  test("hydrated 02:52:11.810Z placement snapshot: divergence-only 0x0002", () => {
    // Actual R2 ppm-live-ticks state at ticket placement:
    //   NBA event 210861191: SAC 33 - NO 43 = 76, Q2 clock 355 (>180), last tick 02:52:10.879Z.
    //   NFL event 197769761: GB 23 - BUF 7 = 30, Q2 clock 94 (<=180), last tick 02:51:58.595Z.
    // Sync alert does NOT fire (NBA not late Q2); both totals diverge: 2397 & 1844 bps.
    const arena = makeArena();
    writeTicket(arena, 0, [
      {
        eventId: 210861191,
        sportCode: 2,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_Q2,
        clockSec: 355,
        booked: 21950,
        close: 23150,
        score1H: 7600,
      },
      {
        eventId: 197769761,
        sportCode: 3,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_Q2,
        clockSec: 94,
        booked: 6050,
        close: 5150,
        score1H: 3000,
      },
    ]);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(
      ALERT_IMPLIED_2H_DIVERGENCE,
    );
    expect(arena.alertMaskU32Col[0]).toBe(0x0002);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(2397);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);
  });

  test("hydrated stateful sequence: 0x0002 -> 0x0003 at first sync -> 0x0007 at 03:06:00.838Z", () => {
    const arena = makeArena();
    const placementLegs: readonly TestLeg[] = [
      {
        eventId: 210861191,
        sportCode: 2,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_Q2,
        clockSec: 355,
        booked: 21950,
        close: 23150,
        score1H: 7600,
      },
      {
        eventId: 197769761,
        sportCode: 3,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_Q2,
        clockSec: 94,
        booked: 6050,
        close: 5150,
        score1H: 3000,
      },
    ];
    writeTicket(arena, 0, placementLegs);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0002);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(2397);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);

    // First both-legs-late tick: 02:58:19.794Z. NBA 43-57 = 100 at Q2 clock 180;
    // NFL still 23-7 = 30 at Q2 clock 14. New: sync + NFL divergence (1844 bps).
    const firstSyncLegs: readonly TestLeg[] = [
      {
        eventId: 210861191,
        sportCode: 2,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_Q2,
        clockSec: 180,
        booked: 21950,
        close: 23150,
        score1H: 10000,
      },
      {
        eventId: 197769761,
        sportCode: 3,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_Q2,
        clockSec: 14,
        booked: 6050,
        close: 5150,
        score1H: 3000,
      },
    ];
    writeTicket(arena, 0, firstSyncLegs);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0003);
    expect(arena.alertMaskU32Col[0]).toBe(0x0003);
    // The placement snapshot's 2397 bps peak is retained (strict > only).
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(2397);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);

    // A fresh arena evaluated at the same first-sync snapshot: peak 1844 / leg 1.
    const freshSync = makeArena();
    writeTicket(freshSync, 0, firstSyncLegs);
    expect(evaluateCrossSportHalftimeTicket(freshSync, 0)).toBe(0x0003);
    expect(freshSync.maxDivergenceBpsU16Col[0]).toBe(1844);
    expect(freshSync.flaggedLegIdxU32Col[0]).toBe(1);

    // 03:06:00.838Z: first 0x0007. NBA 50-66 = 116 at Q2 clock 61 crosses the
    // compressed-OVER threshold (1058 bps). NFL is 23-13 = 36 at raw p3 clock 1,
    // which projects to HALFTIME; both legs are in window, so new bits are 0x0007
    // (sync was already set at 02:58:19.794Z).
    writeTicket(arena, 0, [
      {
        eventId: 210861191,
        sportCode: 2,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_Q2,
        clockSec: 61,
        booked: 21950,
        close: 23150,
        score1H: 11600,
      },
      {
        eventId: 197769761,
        sportCode: 3,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_HALFTIME,
        clockSec: 0,
        booked: 6050,
        close: 5150,
        score1H: 3600,
      },
    ]);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0007);
    expect(arena.alertMaskU32Col[0]).toBe(0x0007);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(2397);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);

    // Settled halftime: NBA 68-54 = 122, NFL 23-13 = 36 (both mapped to HALFTIME).
    // Fresh evaluation gives 0x0007 / 1576; the stateful 2397 peak stays.
    writeTicket(arena, 0, HARNESS_LEGS);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0007);
    expect(arena.alertMaskU32Col[0]).toBe(0x0007);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(2397);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);

    // Rule-level guard: raw Q4 live scores 232 / 77 are ignored for divergence.
    writeTicket(arena, 0, [
      {
        eventId: 210861191,
        sportCode: 2,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_Q4,
        clockSec: 200,
        booked: 21950,
        close: 23150,
        score1H: 23200,
      },
      {
        eventId: 197769761,
        sportCode: 3,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_Q4,
        clockSec: 200,
        booked: 6050,
        close: 5150,
        score1H: 7700,
      },
    ]);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0);
    expect(arena.alertMaskU32Col[0]).toBe(0x0007);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(2397);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);
  });

  test("rule-level guard: post-halftime live scores are ignored for divergence", () => {
    for (const periodCode of [PERIOD_Q3, PERIOD_Q4]) {
      const arena = makeArena();
      writeTicket(arena, 0, [
        {
          eventId: 210861191,
          sportCode: 2,
          sideCode: SIDE_OVER,
          periodCode,
          clockSec: 200,
          booked: 21950,
          close: 23150,
          score1H: 23200,
        },
        {
          eventId: 197769761,
          sportCode: 3,
          sideCode: SIDE_OVER,
          periodCode,
          clockSec: 200,
          booked: 6050,
          close: 5150,
          score1H: 7700,
        },
      ]);
      expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0);
      expect(arena.alertMaskU32Col[0]).toBe(0);
      expect(arena.maxDivergenceBpsU16Col[0]).toBe(0);
      expect(arena.flaggedLegIdxU32Col[0]).toBe(NULL_SENTINEL_U32);
    }
  });

  test("unknown-period legs are skipped per call and re-evaluated once the period resolves", () => {
    const arena = makeArena();
    writeTicket(
      arena,
      0,
      HARNESS_LEGS.map((leg) => ({ ...leg, periodCode: 9, clockSec: 0 })),
    );
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0);
    expect(arena.alertMaskU32Col[0]).toBe(0);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(0);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(NULL_SENTINEL_U32);

    // Same legs, now Q2: the guard did not memoize the skip.
    writeTicket(
      arena,
      0,
      HARNESS_LEGS.map((leg) => ({
        ...leg,
        periodCode: PERIOD_Q2,
        clockSec: 100,
      })),
    );
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0007);
    expect(arena.alertMaskU32Col[0]).toBe(0x0007);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(1576);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);
  });

  test("late Q2 arrival after a Q3 tick still sets sync and divergence", () => {
    const arena = makeArena();
    // Q3 NBA leg is skipped; the Q2 NFL leg alone contributes divergence (1844 bps).
    writeTicket(arena, 0, [
      { ...HARNESS_LEGS[0]!, periodCode: PERIOD_Q3, clockSec: 100 },
      {
        ...HARNESS_LEGS[1]!,
        periodCode: PERIOD_Q2,
        clockSec: 100,
        score1H: 3000,
      },
    ]);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0002);
    expect(arena.alertMaskU32Col[0]).toBe(0x0002);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(1844);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(1);

    // NBA period resolves to Q2: sync + NBA divergence/compressed + NFL divergence, no loss.
    writeTicket(arena, 0, [
      { ...HARNESS_LEGS[0]!, periodCode: PERIOD_Q2, clockSec: 100 },
      {
        ...HARNESS_LEGS[1]!,
        periodCode: PERIOD_Q2,
        clockSec: 100,
        score1H: 3000,
      },
    ]);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0007);
    expect(arena.alertMaskU32Col[0]).toBe(0x0007);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(1844);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(1);
  });

  test("return bits are per-call detections, not deltas; emitter must diff alertMask", () => {
    const arena = makeArena();
    writeTicket(arena, 0, HARNESS_LEGS);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0007);
    const firstMask = arena.alertMaskU32Col[0]!;

    // Same state again: return is recomputed (0x0007) while the cumulative mask is unchanged.
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0007);
    expect(arena.alertMaskU32Col[0]).toBe(firstMask);
    expect((arena.alertMaskU32Col[0]! & ~firstMask) >>> 0).toBe(0);

    // A lower-divergence state still returns the sync bit already present in mask 0x0007.
    writeTicket(arena, 0, SYNC_ONLY_LEGS);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0001);
    expect(arena.alertMaskU32Col[0]).toBe(0x0007);
  });

  test("0x0007 is halftime-snapshot-specific: hypothetical late-Q2 pair changes the output", () => {
    // Pairing NBA 62-45 (107) with NFL 23-7 (30) never co-occurred in the R2
    // ticks (NFL reached 23-13 at 02:59:48.539Z before NBA hit 62-45 at
    // 03:02:40.881Z), but it isolates the late-Q2 arithmetic with real closes:
    //   NBA 107 -> implied 11250 vs expected 11575 = 280 bps (< 1000).
    //   NFL 30  -> implied 3050 vs expected 2575 = 1844 bps (OVER, delta > 0:
    //   divergence only, no compressed-OVER bit).
    const arena = makeArena();
    writeTicket(arena, 0, [
      {
        eventId: 210861191,
        sportCode: 2,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_Q2,
        clockSec: 144,
        booked: 21950,
        close: 23150,
        score1H: 10700,
      },
      {
        eventId: 197769761,
        sportCode: 3,
        sideCode: SIDE_OVER,
        periodCode: PERIOD_Q2,
        clockSec: 177,
        booked: 6050,
        close: 5150,
        score1H: 3000,
      },
    ]);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(
      ALERT_SYNC_HALFTIME_XSPORT | ALERT_IMPLIED_2H_DIVERGENCE,
    );
    expect(arena.alertMaskU32Col[0]).toBe(0x0003);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(1844);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(1);
  });

  test("gates: required class mask, leg count, and tombstoned tickets", () => {
    for (const classMask of [
      0,
      MKT_LIVE_IN_PLAY,
      MKT_CROSS_GAME_PARLAY,
      MKT_LIVE_IN_PLAY | 0x20,
    ]) {
      const arena = makeArena();
      writeTicket(arena, 0, HARNESS_LEGS, { classMask });
      expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0);
      expect(arena.alertMaskU32Col[0]).toBe(0);
      expect(arena.flaggedLegIdxU32Col[0]).toBe(NULL_SENTINEL_U32);
    }

    for (const legCount of [0, 1]) {
      const arena = makeArena();
      writeTicket(arena, 0, HARNESS_LEGS.slice(0, legCount));
      arena.legCountU16Col[0] = legCount;
      expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0);
      expect(arena.alertMaskU32Col[0]).toBe(0);
    }

    const arena = makeArena();
    writeTicket(arena, 0, HARNESS_LEGS, {
      ticketNumber: NULL_SENTINEL_U32,
    });
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0);
    expect(arena.alertMaskU32Col[0]).toBe(0);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(0);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(NULL_SENTINEL_U32);

    // A live row after the tombstone still evaluates normally.
    arena.ticketNumberU32Col[0] = TICKET_NUMBER;
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0007);
  });

  test("bounds: invalid ticket rows and leg slices fail with ERR_SOA_ROW_BOUNDS", () => {
    const arena = makeArena();
    for (const row of [-1, TICKET_CAPACITY, 0.5, Number.NaN]) {
      expect(() => evaluateCrossSportHalftimeTicket(arena, row)).toThrow(
        ERR_SOA_ROW_BOUNDS,
      );
    }
    writeTicket(arena, 1, []);
    arena.marketClassMaskU8Col[1] = MKT_REQUIRED_LIVE_XGAME;
    arena.ticketNumberU32Col[1] = 42;
    arena.legStartIdxU32Col[1] = LEG_CAPACITY - 1;
    arena.legCountU16Col[1] = 2;
    expect(() => evaluateCrossSportHalftimeTicket(arena, 1)).toThrow(
      ERR_SOA_ROW_BOUNDS,
    );
    // A one-leg row still has to point at an in-capacity slice.
    arena.legStartIdxU32Col[1] = LEG_CAPACITY;
    arena.legCountU16Col[1] = 1;
    expect(() => evaluateCrossSportHalftimeTicket(arena, 1)).toThrow(
      ERR_SOA_ROW_BOUNDS,
    );
  });

  test("sync alert requires distinct events, >=2 sports, and all legs in late Q2/HT", () => {
    const evaluate = (legs: readonly TestLeg[]): number => {
      const arena = makeArena();
      writeTicket(arena, 0, legs);
      return evaluateCrossSportHalftimeTicket(arena, 0);
    };

    expect(evaluate(SYNC_ONLY_LEGS)).toBe(0x0001);

    // Late Q2 boundary: 180s remaining qualifies; 181s does not.
    const q2 = (clockSec: number): TestLeg => ({
      ...SYNC_ONLY_LEGS[0]!,
      periodCode: PERIOD_Q2,
      clockSec,
    });
    expect(evaluate([q2(180), { ...SYNC_ONLY_LEGS[1]! }])).toBe(0x0001);
    expect(evaluate([q2(181), { ...SYNC_ONLY_LEGS[1]! }])).toBe(0);
    expect(evaluate([q2(0), { ...SYNC_ONLY_LEGS[1]! }])).toBe(0x0001);
    // One leg outside the window suppresses the sync alert.
    expect(
      evaluate([
        { ...SYNC_ONLY_LEGS[0]! },
        { ...SYNC_ONLY_LEGS[1]!, periodCode: PERIOD_Q3 },
      ]),
    ).toBe(0);
    expect(
      evaluate([
        { ...SYNC_ONLY_LEGS[0]!, periodCode: PERIOD_Q2, clockSec: 180 },
        { ...SYNC_ONLY_LEGS[1]!, periodCode: PERIOD_Q2, clockSec: 180 },
      ]),
    ).toBe(0x0001);

    // Same event id → not distinct events.
    expect(
      evaluate([
        { ...SYNC_ONLY_LEGS[0]! },
        { ...SYNC_ONLY_LEGS[1]!, eventId: SYNC_ONLY_LEGS[0]!.eventId },
      ]),
    ).toBe(0);
    // Same sport → not distinct sports.
    expect(
      evaluate([
        { ...SYNC_ONLY_LEGS[0]! },
        { ...SYNC_ONLY_LEGS[1]!, sportCode: SYNC_ONLY_LEGS[0]!.sportCode },
      ]),
    ).toBe(0);
    // Sport codes compare as full U8 values: 1 vs 33 (which a 5-bit mask would merge) are distinct.
    expect(
      evaluate([
        { ...SYNC_ONLY_LEGS[0]!, sportCode: 1 },
        { ...SYNC_ONLY_LEGS[1]!, sportCode: 33 },
      ]),
    ).toBe(0x0001);
    expect(
      evaluate([
        { ...SYNC_ONLY_LEGS[0]!, sportCode: 200 },
        { ...SYNC_ONLY_LEGS[1]!, sportCode: 201 },
      ]),
    ).toBe(0x0001);
    expect(
      evaluate([
        { ...SYNC_ONLY_LEGS[0]!, sportCode: 200 },
        { ...SYNC_ONLY_LEGS[1]!, sportCode: 200 },
      ]),
    ).toBe(0);
    // Extremes: code 0, 31 and 255 all participate.
    expect(
      evaluate([
        { ...SYNC_ONLY_LEGS[0]!, sportCode: 0 },
        { ...SYNC_ONLY_LEGS[1]!, sportCode: 31 },
      ]),
    ).toBe(0x0001);
    expect(
      evaluate([
        { ...SYNC_ONLY_LEGS[0]!, sportCode: 255 },
        { ...SYNC_ONLY_LEGS[1]!, sportCode: 7 },
      ]),
    ).toBe(0x0001);
    // Three distinct sports still produce one sync bit.
    expect(
      evaluate([
        { ...SYNC_ONLY_LEGS[0]! },
        { ...SYNC_ONLY_LEGS[1]! },
        {
          ...SYNC_ONLY_LEGS[1]!,
          eventId: 503,
          sportCode: 7,
        },
      ]),
    ).toBe(0x0001);
  });

  test("divergence threshold 1000 bps is inclusive and side-dependent", () => {
    const run = (leg0: TestLeg): HalftimeSurveillanceArena => {
      const arena = makeArena();
      writeTicket(arena, 0, [leg0, neutralLeg()]);
      evaluateCrossSportHalftimeTicket(arena, 0);
      return arena;
    };

    // booked 21000, close 20000 (expected 10000), score1H 10000 -> +1000 bps.
    const overUp = run(divergenceLeg(21000, SIDE_OVER));
    expect(overUp.alertMaskU32Col[0]).toBe(
      ALERT_SYNC_HALFTIME_XSPORT | ALERT_IMPLIED_2H_DIVERGENCE,
    );
    expect(overUp.maxDivergenceBpsU16Col[0]).toBe(1000);
    expect(overUp.flaggedLegIdxU32Col[0]).toBe(0);

    const underUp = run(divergenceLeg(21000, SIDE_UNDER));
    expect(underUp.alertMaskU32Col[0]).toBe(
      ALERT_SYNC_HALFTIME_XSPORT |
        ALERT_IMPLIED_2H_DIVERGENCE |
        ALERT_INFLATED_2H_UNDER,
    );

    // booked 19000 -> -1000 bps: OVER is compressed, UNDER is divergence-only.
    const overDown = run(divergenceLeg(19000, SIDE_OVER));
    expect(overDown.alertMaskU32Col[0]).toBe(
      ALERT_SYNC_HALFTIME_XSPORT |
        ALERT_IMPLIED_2H_DIVERGENCE |
        ALERT_COMPRESSED_2H_OVER,
    );
    const underDown = run(divergenceLeg(19000, SIDE_UNDER));
    expect(underDown.alertMaskU32Col[0]).toBe(
      ALERT_SYNC_HALFTIME_XSPORT | ALERT_IMPLIED_2H_DIVERGENCE,
    );

    // 999 bps is below threshold; the peak metric still tracks it.
    const below = run(divergenceLeg(20999, SIDE_UNDER));
    expect(below.alertMaskU32Col[0]).toBe(ALERT_SYNC_HALFTIME_XSPORT);
    expect(below.maxDivergenceBpsU16Col[0]).toBe(999);
    expect(below.flaggedLegIdxU32Col[0]).toBe(0);

    // Zero divergence leaves the flagged leg sentinel.
    const flat = run(divergenceLeg(20000, SIDE_OVER));
    expect(flat.alertMaskU32Col[0]).toBe(ALERT_SYNC_HALFTIME_XSPORT);
    expect(flat.maxDivergenceBpsU16Col[0]).toBe(0);
    expect(flat.flaggedLegIdxU32Col[0]).toBe(NULL_SENTINEL_U32);
  });

  test("non-total legs and sentinel/invalid total fields skip divergence only", () => {
    const run = (leg0: TestLeg): HalftimeSurveillanceArena => {
      const arena = makeArena();
      writeTicket(arena, 0, [leg0, neutralLeg()]);
      evaluateCrossSportHalftimeTicket(arena, 0);
      return arena;
    };

    const nonTotal = run(divergenceLeg(40000, SIDE_UNDER, { marketKind: 1 }));
    expect(nonTotal.alertMaskU32Col[0]).toBe(ALERT_SYNC_HALFTIME_XSPORT);
    expect(nonTotal.maxDivergenceBpsU16Col[0]).toBe(0);
    expect(nonTotal.flaggedLegIdxU32Col[0]).toBe(NULL_SENTINEL_U32);

    for (const patch of [
      { booked: INT32_MIN_SENTINEL },
      { close: INT32_MIN_SENTINEL },
      { score1H: INT32_MIN_SENTINEL },
      { close: 1 },
    ]) {
      const arena = run(divergenceLeg(40000, SIDE_UNDER, patch));
      expect(arena.alertMaskU32Col[0]).toBe(ALERT_SYNC_HALFTIME_XSPORT);
      expect(arena.maxDivergenceBpsU16Col[0]).toBe(0);
      expect(arena.flaggedLegIdxU32Col[0]).toBe(NULL_SENTINEL_U32);
    }
  });

  test("peak metric saturates at U16 instead of wrapping on extreme divergence", () => {
    const arena = makeArena();
    // close 2 -> expected 1; booked 1.5e9 -> divergence far beyond 0xffff.
    writeTicket(arena, 0, [
      divergenceLeg(1_500_000_000, SIDE_UNDER, { close: 2, score1H: 0 }),
      neutralLeg(),
    ]);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(
      ALERT_SYNC_HALFTIME_XSPORT |
        ALERT_IMPLIED_2H_DIVERGENCE |
        ALERT_INFLATED_2H_UNDER,
    );
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(0xffff);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);
  });

  test("alerts are monotonic; peak metric and flagged leg retain the max (strict >)", () => {
    const arena = makeArena();
    writeTicket(arena, 0, HARNESS_LEGS);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0007);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(1576);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);

    // Lower the divergence to zero: only sync is newly detected, old bits/metrics stay.
    writeTicket(arena, 0, SYNC_ONLY_LEGS);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(
      ALERT_SYNC_HALFTIME_XSPORT,
    );
    expect(arena.alertMaskU32Col[0]).toBe(0x0007);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(1576);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);

    // Leg 1 now triggers 1500 bps UNDER: adds bits, but does not displace the 1576 peak.
    writeTicket(arena, 0, [
      neutralLeg({ eventId: 501, sportCode: 4 }),
      divergenceLeg(21500, SIDE_UNDER, { eventId: 502, sportCode: 1 }),
    ]);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(
      ALERT_SYNC_HALFTIME_XSPORT |
        ALERT_IMPLIED_2H_DIVERGENCE |
        ALERT_INFLATED_2H_UNDER,
    );
    expect(arena.alertMaskU32Col[0]).toBe(
      ALERT_SYNC_HALFTIME_XSPORT |
        ALERT_IMPLIED_2H_DIVERGENCE |
        ALERT_COMPRESSED_2H_OVER |
        ALERT_INFLATED_2H_UNDER,
    );
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(1576);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);

    // A 2000 bps leg 1 becomes the new peak and flagged leg.
    writeTicket(arena, 0, [
      neutralLeg({ eventId: 501, sportCode: 4 }),
      divergenceLeg(22000, SIDE_UNDER, { eventId: 502, sportCode: 1 }),
    ]);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(
      ALERT_SYNC_HALFTIME_XSPORT |
        ALERT_IMPLIED_2H_DIVERGENCE |
        ALERT_INFLATED_2H_UNDER,
    );
    expect(arena.alertMaskU32Col[0]).toBe(0x000f);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(2000);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(1);
  });

  test("ties keep the first leg and flagged index is the absolute leg index", () => {
    // Two legs with the same 1558 bps divergence: strict > keeps leg 0.
    const arena = makeArena();
    writeTicket(arena, 0, [
      divergenceLeg(18442, SIDE_OVER),
      divergenceLeg(18442, SIDE_OVER, { eventId: 502, sportCode: 1 }),
    ]);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0007);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(1558);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);

    // Row 2 starts at leg index 5; the flagged leg must be 6, not 1.
    const shifted = makeArena();
    writeTicket(
      shifted,
      2,
      [
        { ...SYNC_ONLY_LEGS[0]! },
        { ...HARNESS_LEGS[0]!, eventId: 502, sportCode: 1 },
      ],
      { legStart: 5 },
    );
    expect(evaluateCrossSportHalftimeTicket(shifted, 2)).toBe(
      ALERT_SYNC_HALFTIME_XSPORT |
        ALERT_IMPLIED_2H_DIVERGENCE |
        ALERT_COMPRESSED_2H_OVER,
    );
    expect(shifted.maxDivergenceBpsU16Col[2]).toBe(1576);
    expect(shifted.flaggedLegIdxU32Col[2]).toBe(6);
  });

  test("deterministic fuzz matches an independent reference evaluator", () => {
    let seed = 0x9e3779b9;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const pick = (bound: number): number => next() % bound;
    const maybeSentinel = (value: number): number =>
      pick(13) === 0 ? INT32_MIN_SENTINEL : value;
    const interestingSport = [0, 31, 32, 33, 200, 255];

    const randomLeg = (): TestLeg => ({
      eventId: pick(4),
      sportCode:
        pick(5) === 0
          ? interestingSport[pick(interestingSport.length)]!
          : pick(64),
      marketKind: pick(4) === 0 ? 1 : MARKET_KIND_TOTAL,
      sideCode: pick(2) === 0 ? SIDE_OVER : SIDE_UNDER,
      periodCode: pick(6),
      clockSec: pick(260),
      booked: maybeSentinel(pick(50000) - 5000),
      close: maybeSentinel(pick(30001)),
      score1H: maybeSentinel(pick(20001)),
    });

    interface ReferenceResult {
      readonly returnMask: number;
      readonly mask: number;
      readonly maxDivergence: number;
      readonly flagged: number;
    }

    const reference = (
      legs: readonly TestLeg[],
      classMask: number,
      ticketNumber: number,
      legStart: number,
    ): ReferenceResult => {
      const empty = {
        returnMask: 0,
        mask: 0,
        maxDivergence: 0,
        flagged: NULL_SENTINEL_U32,
      };
      if (
        ticketNumber === NULL_SENTINEL_U32 ||
        (classMask & MKT_REQUIRED_LIVE_XGAME) !== MKT_REQUIRED_LIVE_XGAME ||
        legs.length <= 1
      ) {
        return empty;
      }
      let newAlerts = 0;
      let peak = 0;
      let flagged = NULL_SENTINEL_U32;
      for (let index = 0; index < legs.length; index++) {
        const leg = legs[index]!;
        // Match the rule-level first-half guard: Q1/Q2/HALFTIME may drive 2H divergence.
        const periodCode = leg.periodCode ?? PERIOD_HALFTIME;
        if (
          periodCode !== PERIOD_Q1 &&
          periodCode !== PERIOD_Q2 &&
          periodCode !== PERIOD_HALFTIME
        ) {
          continue;
        }
        if ((leg.marketKind ?? MARKET_KIND_TOTAL) !== MARKET_KIND_TOTAL) {
          continue;
        }
        const booked = leg.booked;
        const close = leg.close;
        const score1H = leg.score1H;
        if (
          booked === INT32_MIN_SENTINEL ||
          close === INT32_MIN_SENTINEL ||
          score1H === INT32_MIN_SENTINEL ||
          close <= 1
        ) {
          continue;
        }
        const expected = Math.floor(close / 2);
        const delta = booked - score1H - expected;
        if (delta === INT32_MIN_SENTINEL) continue;
        const bps = Math.trunc((Math.abs(delta) * BPS_SCALE) / expected);
        if (bps > peak) {
          peak = bps;
          flagged = legStart + index;
        }
        if (bps >= DIVERGENCE_THRESHOLD_BPS) {
          newAlerts |= ALERT_IMPLIED_2H_DIVERGENCE;
          if ((leg.sideCode ?? SIDE_OVER) === SIDE_OVER && delta < 0) {
            newAlerts |= ALERT_COMPRESSED_2H_OVER;
          } else if ((leg.sideCode ?? SIDE_OVER) === SIDE_UNDER && delta > 0) {
            newAlerts |= ALERT_INFLATED_2H_UNDER;
          }
        }
      }
      const events = new Set(legs.map((leg) => leg.eventId));
      const sports = new Set(legs.map((leg) => leg.sportCode));
      const allInWindow = legs.every(
        (leg) =>
          (leg.periodCode ?? PERIOD_HALFTIME) === PERIOD_HALFTIME ||
          ((leg.periodCode ?? PERIOD_HALFTIME) === PERIOD_Q2 &&
            (leg.clockSec ?? 0) <= LATE_Q2_MAX_REMAINING_SEC),
      );
      if (events.size >= 2 && sports.size >= 2 && allInWindow) {
        newAlerts |= ALERT_SYNC_HALFTIME_XSPORT;
      }
      return {
        returnMask: newAlerts,
        mask: newAlerts,
        maxDivergence: Math.min(peak, 0xffff),
        flagged,
      };
    };

    const classMasks = [
      MKT_REQUIRED_LIVE_XGAME,
      MKT_LIVE_IN_PLAY,
      MKT_CROSS_GAME_PARLAY,
      0,
      MKT_REQUIRED_LIVE_XGAME | 0x20,
    ];
    for (let caseIndex = 0; caseIndex < 300; caseIndex++) {
      const arena = makeArena();
      const legs = Array.from({ length: pick(5) }, randomLeg);
      const classMask = classMasks[pick(classMasks.length)]!;
      const ticketNumber =
        pick(11) === 0 ? NULL_SENTINEL_U32 : TICKET_NUMBER + caseIndex;
      const legStart =
        legs.length === 0
          ? pick(LEG_CAPACITY + 1)
          : pick(LEG_CAPACITY - legs.length + 1);
      writeTicket(arena, 0, legs, { classMask, ticketNumber, legStart });

      const expected = reference(legs, classMask, ticketNumber, legStart);
      const actual = evaluateCrossSportHalftimeTicket(arena, 0);
      expect(actual).toBe(expected.returnMask);
      expect(arena.alertMaskU32Col[0]).toBe(expected.mask);
      expect(arena.maxDivergenceBpsU16Col[0]).toBe(expected.maxDivergence);
      expect(arena.flaggedLegIdxU32Col[0]).toBe(expected.flagged);

      // Re-evaluation is idempotent for state and returns the same detected bits.
      expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(
        expected.returnMask,
      );
      expect(arena.alertMaskU32Col[0]).toBe(expected.mask);
      expect(arena.maxDivergenceBpsU16Col[0]).toBe(expected.maxDivergence);
      expect(arena.flaggedLegIdxU32Col[0]).toBe(expected.flagged);
    }
  });

  test("hot path allocates zero objects (heapStats Obj delta <= 0)", () => {
    const arena = makeArena();
    writeTicket(arena, 0, HARNESS_LEGS, { ticketNumber: TICKET_NUMBER });
    let sink = 0;
    for (let i = 0; i < 1_000; i++) {
      sink += evaluateCrossSportHalftimeTicket(arena, 0);
    }
    Bun.gc(true);
    const before = heapStats().objectCount;
    for (let i = 0; i < 5_000; i++) {
      sink += evaluateCrossSportHalftimeTicket(arena, 0);
    }
    const after = heapStats().objectCount;
    expect(sink).toBeGreaterThan(0);
    expect(after - before).toBeLessThanOrEqual(0);
  });
});
