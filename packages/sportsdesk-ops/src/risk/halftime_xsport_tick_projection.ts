/**
 * @file halftime_xsport_tick_projection.ts
 * @description Project raw PPM live ticks into the rule's first-half snapshot contract.
 *
 * The rule reads a frozen first-half score and a rule period/clock. Raw PPM ticks do neither
 * directly: Q3+ points keep arriving, and intermission is represented by early low-clock
 * `period=3` rows (with stale `period=2` clock-0 rows) rather than a halftime code 5.
 *
 * Contract enforced here:
 *  - Q1/Q2: live running score is the first-half score; period/clock pass through.
 *  - The first period-3+ observation closes the half and freezes the score. Later ticks never
 *    change `score1HHundredths`, so Q3/Q4 points cannot inflate the divergence peak.
 *  - Before Q3's clock has been confirmed (>= `Q3_START_CONFIRM_CLOCK_SEC`), low-clock period-3
 *    rows map to `PERIOD_HALFTIME` with clock 0. Once Q3's clock is seen, period-3 rows map to
 *    `PERIOD_Q3` and late stale Q1/Q2 rows are ignored.
 *  - Stale Q2 clock-0 rows during intermission keep the frozen score and still satisfy the
 *    late-Q2 window (clock 0 <= 180).
 *
 * The thresholds are derived from the two replayed games (Q3 first clocks 717 and 623; first
 * low-clock period-3 rows 3 and 1). A feed with a different clock convention needs its own
 * projector — do not treat this as a universal PPM contract.
 */
import {
  PERIOD_HALFTIME,
  PERIOD_PREGAME,
  PERIOD_Q1,
  PERIOD_Q2,
  PERIOD_Q3,
  PERIOD_Q4,
} from "./halftime_xsport_parlay_rule.ts";

/** First Q3 clock high enough to confirm the intermission has ended (observed: 623, 717). */
export const Q3_START_CONFIRM_CLOCK_SEC = 600 as const;

export interface PpmHalftimeTick {
  /** Raw PPM `period` field: 1/2 = Q1/Q2, 3/4 = Q3/Q4, null on transition rows. */
  readonly period: number | null | undefined;
  /** Raw PPM `clock_sec` (remaining seconds in the period; null allowed). */
  readonly clockSec: number | null | undefined;
  /** Current total score in integer hundredths (home + away). */
  readonly totalScoreHundredths: number;
}

export interface HalftimeTickProjectionState {
  /** Rule period code (Q1..Q4, or HALFTIME during intermission). */
  readonly periodCode: number;
  /** Remaining seconds in the period (0 during intermission). */
  readonly clockSec: number;
  /** Live score before the half, frozen first-half score after it. */
  readonly score1HHundredths: number;
  readonly halfClosed: boolean;
  readonly q3Started: boolean;
}

export function createHalftimeTickProjectionState(): HalftimeTickProjectionState {
  return {
    periodCode: PERIOD_PREGAME,
    clockSec: 0,
    score1HHundredths: 0,
    halfClosed: false,
    q3Started: false,
  };
}

function normalizedClock(clockSec: number | null | undefined): number {
  if (
    clockSec === null ||
    clockSec === undefined ||
    !Number.isFinite(clockSec)
  ) {
    return 0;
  }
  return Math.max(0, Math.trunc(clockSec));
}

function projectAfterHalf(
  state: HalftimeTickProjectionState,
  period: number,
  clockSec: number,
): HalftimeTickProjectionState {
  // Once Q3 has started, ignore late/stale Q1/Q2 rows instead of regressing to a live window.
  if (state.q3Started && period <= PERIOD_Q2) {
    return state;
  }
  if (period === PERIOD_Q3) {
    if (state.q3Started || clockSec >= Q3_START_CONFIRM_CLOCK_SEC) {
      return {
        ...state,
        periodCode: PERIOD_Q3,
        clockSec,
        q3Started: true,
        halfClosed: true,
      };
    }
    // Early low-clock period-3 rows are the intermission, not Q3.
    return {
      ...state,
      periodCode: PERIOD_HALFTIME,
      clockSec: 0,
      halfClosed: true,
    };
  }
  if (period === PERIOD_Q4) {
    return {
      ...state,
      periodCode: PERIOD_Q4,
      clockSec,
      q3Started: true,
      halfClosed: true,
    };
  }
  if (period === PERIOD_Q1 || period === PERIOD_Q2) {
    // Stale intermission rows: keep the frozen score; Q2 clock 0 still satisfies late-Q2.
    return { ...state, periodCode: period, clockSec };
  }
  if (period === PERIOD_HALFTIME) {
    return {
      ...state,
      periodCode: PERIOD_HALFTIME,
      clockSec: 0,
      halfClosed: true,
    };
  }
  return { ...state, periodCode: period, clockSec };
}

/**
 * Advance one leg's projection from one raw tick. Pure: pass the previous state and keep the
 * returned state for the next tick. Null/transition periods and invalid scores leave state as-is.
 */
export function advanceHalftimeTickProjection(
  state: HalftimeTickProjectionState,
  tick: PpmHalftimeTick,
): HalftimeTickProjectionState {
  const period = tick.period;
  if (period === null || period === undefined) {
    return state;
  }
  if (!Number.isInteger(period) || period < PERIOD_PREGAME) {
    return state;
  }
  if (
    !Number.isFinite(tick.totalScoreHundredths) ||
    tick.totalScoreHundredths < 0
  ) {
    return state;
  }
  const total = Math.trunc(tick.totalScoreHundredths);
  const clockSec = normalizedClock(tick.clockSec);

  if (!state.halfClosed) {
    if (period === PERIOD_Q1 || period === PERIOD_Q2) {
      return {
        periodCode: period,
        clockSec,
        score1HHundredths: total,
        halfClosed: false,
        q3Started: false,
      };
    }
    if (period === PERIOD_PREGAME) {
      return state;
    }
    // First period-3+ observation closes the first half at the current total.
    return projectAfterHalf(
      {
        ...state,
        score1HHundredths: total,
        halfClosed: true,
      },
      period,
      clockSec,
    );
  }

  return projectAfterHalf(state, period, clockSec);
}
