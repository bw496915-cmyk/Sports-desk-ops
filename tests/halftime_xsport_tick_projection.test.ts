import { describe, expect, test } from "bun:test";
import {
  ALERT_COMPRESSED_2H_OVER,
  ALERT_IMPLIED_2H_DIVERGENCE,
  ALERT_SYNC_HALFTIME_XSPORT,
  MARKET_KIND_TOTAL,
  MKT_REQUIRED_LIVE_XGAME,
  PERIOD_HALFTIME,
  PERIOD_Q2,
  PERIOD_Q3,
  PERIOD_Q4,
  SIDE_OVER,
  createHalftimeSurveillanceArena,
  evaluateCrossSportHalftimeTicket,
  type HalftimeSurveillanceArena,
} from "../packages/sportsdesk-ops/src/risk/halftime_xsport_parlay_rule.ts";
import {
  Q3_START_CONFIRM_CLOCK_SEC,
  advanceHalftimeTickProjection,
  createHalftimeTickProjectionState,
  type HalftimeTickProjectionState,
  type PpmHalftimeTick,
} from "../packages/sportsdesk-ops/src/risk/halftime_xsport_tick_projection.ts";

interface HydratedLeg {
  readonly eventId: number;
  readonly sportCode: number;
  readonly booked: number;
  readonly close: number;
}

const NBA: HydratedLeg = {
  eventId: 210861191,
  sportCode: 2,
  booked: 21950,
  close: 23150,
};
const NFL: HydratedLeg = {
  eventId: 197769761,
  sportCode: 3,
  booked: 6050,
  close: 5150,
};

function writeLegs(
  arena: HalftimeSurveillanceArena,
  projected: readonly [
    HalftimeTickProjectionState,
    HalftimeTickProjectionState,
  ],
): void {
  for (const [index, leg] of [NBA, NFL].entries()) {
    const state = projected[index]!;
    arena.legEventIdU32Col[index] = leg.eventId;
    arena.legSportCodeU8Col[index] = leg.sportCode;
    arena.legMarketKindU8Col[index] = MARKET_KIND_TOTAL;
    arena.legSideCodeU8Col[index] = SIDE_OVER;
    arena.legPeriodCodeU8Col[index] = state.periodCode;
    arena.legPeriodClockSecU16Col[index] = state.clockSec;
    arena.legBookedLineHundredthsI32Col[index] = leg.booked;
    arena.legCloseLineHundredthsI32Col[index] = leg.close;
    arena.legScore1HHundredthsI32Col[index] = state.score1HHundredths;
  }
}

function makeArena(): HalftimeSurveillanceArena {
  const arena = createHalftimeSurveillanceArena(1, 2);
  arena.ticketNumberU32Col[0] = 772750714;
  arena.marketClassMaskU8Col[0] = MKT_REQUIRED_LIVE_XGAME;
  arena.legStartIdxU32Col[0] = 0;
  arena.legCountU16Col[0] = 2;
  return arena;
}

function next(
  state: HalftimeTickProjectionState,
  tick: PpmHalftimeTick,
): HalftimeTickProjectionState {
  return advanceHalftimeTickProjection(state, tick);
}

describe("halftime_xsport_tick_projection", () => {
  test("freezes period-3+ scores and maps the low-clock intermission to HALFTIME", () => {
    let nba = createHalftimeTickProjectionState();
    let nfl = createHalftimeTickProjectionState();

    nba = next(nba, { period: 2, clockSec: 355, totalScoreHundredths: 7600 });
    expect(nba).toMatchObject({
      periodCode: PERIOD_Q2,
      clockSec: 355,
      score1HHundredths: 7600,
      halfClosed: false,
      q3Started: false,
    });

    // Transition rows with a null period must not move the projection.
    const unchanged = next(nba, {
      period: null,
      clockSec: null,
      totalScoreHundredths: 99999,
    });
    expect(unchanged).toBe(nba);

    // First period-3 row is intermission (clock 1), not Q3: freeze the score.
    nba = next(nba, { period: 3, clockSec: 1, totalScoreHundredths: 12200 });
    expect(nba).toMatchObject({
      periodCode: PERIOD_HALFTIME,
      clockSec: 0,
      score1HHundredths: 12200,
      halfClosed: true,
      q3Started: false,
    });

    // Stale period-2 clock-0 row during intermission keeps the frozen score.
    const staleP2 = next(nba, {
      period: 2,
      clockSec: 0,
      totalScoreHundredths: 99999,
    });
    expect(staleP2).toMatchObject({
      periodCode: PERIOD_Q2,
      clockSec: 0,
      score1HHundredths: 12200,
    });

    // Q3 is confirmed only once its clock crosses the observed start threshold.
    expect(Q3_START_CONFIRM_CLOCK_SEC).toBe(600);
    const q3 = next(staleP2, {
      period: 3,
      clockSec: 717,
      totalScoreHundredths: 13000,
    });
    expect(q3).toMatchObject({
      periodCode: PERIOD_Q3,
      clockSec: 717,
      score1HHundredths: 12200,
      q3Started: true,
    });

    // After Q3 has started, a late stale period-2 row is ignored, score stays frozen.
    expect(
      next(q3, { period: 2, clockSec: 0, totalScoreHundredths: 99999 }),
    ).toBe(q3);

    const q4 = next(q3, {
      period: 4,
      clockSec: 3,
      totalScoreHundredths: 23200,
    });
    expect(q4).toMatchObject({
      periodCode: PERIOD_Q4,
      clockSec: 3,
      score1HHundredths: 12200,
      q3Started: true,
    });

    // NFL: intermission after 23-13, then Q3 clock 623, final score 37-40 stays frozen.
    nfl = next(nfl, { period: 2, clockSec: 94, totalScoreHundredths: 3000 });
    nfl = next(nfl, { period: 3, clockSec: 1, totalScoreHundredths: 3600 });
    expect(nfl).toMatchObject({
      periodCode: PERIOD_HALFTIME,
      score1HHundredths: 3600,
      q3Started: false,
    });
    nfl = next(nfl, { period: 3, clockSec: 623, totalScoreHundredths: 3600 });
    expect(nfl).toMatchObject({ periodCode: PERIOD_Q3, clockSec: 623 });
    nfl = next(nfl, { period: 4, clockSec: 8, totalScoreHundredths: 7700 });
    expect(nfl).toMatchObject({
      periodCode: PERIOD_Q4,
      clockSec: 8,
      score1HHundredths: 3600,
    });
  });

  test("replays the hydrated ticket through projection + evaluation without live-score runaway", () => {
    let nba = createHalftimeTickProjectionState();
    let nfl = createHalftimeTickProjectionState();
    const arena = makeArena();
    const steps: readonly {
      readonly label: string;
      readonly nba: PpmHalftimeTick;
      readonly nfl: PpmHalftimeTick;
      readonly newBits: number;
      readonly mask: number;
      readonly peak: number;
      readonly flagged: number;
      readonly projectedPeriods: readonly [number, number];
    }[] = [
      {
        label: "placement 02:52:11.810Z",
        nba: { period: 2, clockSec: 355, totalScoreHundredths: 7600 },
        nfl: { period: 2, clockSec: 94, totalScoreHundredths: 3000 },
        newBits: 0x0002,
        mask: 0x0002,
        peak: 2397,
        flagged: 0,
        projectedPeriods: [PERIOD_Q2, PERIOD_Q2],
      },
      {
        label: "first both-late 02:58:19.794Z",
        nba: { period: 2, clockSec: 180, totalScoreHundredths: 10000 },
        nfl: { period: 2, clockSec: 14, totalScoreHundredths: 3000 },
        newBits: 0x0003,
        mask: 0x0003,
        peak: 2397,
        flagged: 0,
        projectedPeriods: [PERIOD_Q2, PERIOD_Q2],
      },
      {
        label: "first 0x0007 03:06:00.838Z (NFL in intermission)",
        nba: { period: 2, clockSec: 61, totalScoreHundredths: 11600 },
        nfl: { period: 3, clockSec: 1, totalScoreHundredths: 3600 },
        newBits: 0x0007,
        mask: 0x0007,
        peak: 2397,
        flagged: 0,
        projectedPeriods: [PERIOD_Q2, PERIOD_HALFTIME],
      },
      {
        label: "settled halftime 03:08:46Z",
        nba: { period: 2, clockSec: 4, totalScoreHundredths: 12200 },
        nfl: { period: 3, clockSec: 1, totalScoreHundredths: 3600 },
        newBits: 0x0007,
        mask: 0x0007,
        peak: 2397,
        flagged: 0,
        projectedPeriods: [PERIOD_Q2, PERIOD_HALFTIME],
      },
      {
        label: "Q3 actually starts 03:24:53Z",
        nba: { period: 3, clockSec: 717, totalScoreHundredths: 12200 },
        nfl: { period: 3, clockSec: 623, totalScoreHundredths: 3600 },
        newBits: 0x0006,
        mask: 0x0007,
        peak: 2397,
        flagged: 0,
        projectedPeriods: [PERIOD_Q3, PERIOD_Q3],
      },
      {
        label: "final 04:43:25Z (raw scores 232 / 77, frozen at 122 / 36)",
        nba: { period: 4, clockSec: 3, totalScoreHundredths: 23200 },
        nfl: { period: 4, clockSec: 8, totalScoreHundredths: 7700 },
        newBits: 0x0006,
        mask: 0x0007,
        peak: 2397,
        flagged: 0,
        projectedPeriods: [PERIOD_Q4, PERIOD_Q4],
      },
    ];

    for (const step of steps) {
      nba = next(nba, step.nba);
      nfl = next(nfl, step.nfl);
      expect([nba.periodCode, nfl.periodCode]).toEqual([
        ...step.projectedPeriods,
      ]);
      writeLegs(arena, [nba, nfl]);
      expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(step.newBits);
      expect(arena.alertMaskU32Col[0]).toBe(step.mask);
      expect(arena.maxDivergenceBpsU16Col[0]).toBe(step.peak);
      expect(arena.flaggedLegIdxU32Col[0]).toBe(step.flagged);
    }

    // First-half scores stayed frozen through Q3/Q4/final; no 23200/7700 ever reached the rule.
    expect(nba.score1HHundredths).toBe(12200);
    expect(nfl.score1HHundredths).toBe(3600);
    expect(arena.alertMaskU32Col[0]).toBe(
      ALERT_SYNC_HALFTIME_XSPORT |
        ALERT_IMPLIED_2H_DIVERGENCE |
        ALERT_COMPRESSED_2H_OVER,
    );
  });
});
