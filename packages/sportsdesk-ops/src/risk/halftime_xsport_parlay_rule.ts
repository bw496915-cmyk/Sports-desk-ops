/**
 * @file packages/sportsdesk-ops/src/risk/halftime_xsport_parlay_rule.ts
 * @description Zero-allocation hot-path surveillance rule for synchronized Q2/halftime cross-sport live parlays.
 *
 * Alert bits merge monotonically into `alertMaskU32Col` (never cleared) and the peak divergence
 * metric/flagged leg are retained for the ticket. All lines and scores are integer hundredths;
 * the evaluate path allocates nothing (Errors are created only for invalid rows/slices).
 */

const ZERO = 0 as const;
const ONE = 1 as const;

export const NULL_SENTINEL_U32 = 0xffffffff as const;
export const INT32_MIN_SENTINEL = -2147483648 as const;

// MarketClassMask8 bits (decoupled from bridge/channel provenance)
export const MKT_LIVE_IN_PLAY = 0x01 as const;
export const MKT_BETBUILDER_SGP = 0x02 as const;
export const MKT_CROSS_GAME_PARLAY = 0x04 as const;
export const MKT_REQUIRED_LIVE_XGAME = MKT_LIVE_IN_PLAY | MKT_CROSS_GAME_PARLAY;

// Market kind & side codes
export const MARKET_KIND_TOTAL = 4 as const;
export const SIDE_OVER = 1 as const;
export const SIDE_UNDER = 2 as const;

// Period / game-clock state codes
export const PERIOD_PREGAME = 0 as const;
export const PERIOD_Q1 = 1 as const;
export const PERIOD_Q2 = 2 as const;
export const PERIOD_Q3 = 3 as const;
export const PERIOD_Q4 = 4 as const;
export const PERIOD_HALFTIME = 5 as const;

// Late-Q2 clock floor in remaining seconds (<= 180s left in Q2 or full halftime intermission)
export const LATE_Q2_MAX_REMAINING_SEC = 180 as const;

// Fixed-point scaling & thresholds
export const BPS_SCALE = 10000 as const;
export const DIVERGENCE_THRESHOLD_BPS = 1000 as const; // 10.00% implied 2H divergence

// Monotonic ticket alert bitmask flags (merged via |=, never cleared)
export const ALERT_SYNC_HALFTIME_XSPORT = 0x0001 as const;
export const ALERT_IMPLIED_2H_DIVERGENCE = 0x0002 as const;
export const ALERT_COMPRESSED_2H_OVER = 0x0004 as const;
export const ALERT_INFLATED_2H_UNDER = 0x0008 as const;

// Typed fault registry code
export const ERR_SOA_ROW_BOUNDS = "ERR_SOA_ROW_BOUNDS" as const;

const U16_MAX = 0xffff as const;

export interface HalftimeSurveillanceArena {
  readonly ticketCapacity: number;
  readonly legCapacity: number;

  // Ticket-major CSR slice directory (row 0 is valid; NULL_SENTINEL_U32 = tombstone)
  readonly ticketNumberU32Col: Uint32Array;
  readonly marketClassMaskU8Col: Uint8Array;
  readonly legStartIdxU32Col: Uint32Array;
  readonly legCountU16Col: Uint16Array;
  readonly alertMaskU32Col: Uint32Array;
  readonly maxDivergenceBpsU16Col: Uint16Array;
  readonly flaggedLegIdxU32Col: Uint32Array;

  // Leg-major contiguous SoA columns (all lines/scores in integer hundredths)
  readonly legEventIdU32Col: Uint32Array;
  readonly legSportCodeU8Col: Uint8Array;
  readonly legMarketKindU8Col: Uint8Array;
  readonly legSideCodeU8Col: Uint8Array;
  readonly legPeriodCodeU8Col: Uint8Array;
  readonly legPeriodClockSecU16Col: Uint16Array;
  readonly legBookedLineHundredthsI32Col: Int32Array;
  readonly legCloseLineHundredthsI32Col: Int32Array;
  readonly legScore1HHundredthsI32Col: Int32Array;
}

export function createHalftimeSurveillanceArena(
  ticketCapacity: number,
  legCapacity: number,
): HalftimeSurveillanceArena {
  const flaggedLegIdxU32Col = new Uint32Array(ticketCapacity);
  flaggedLegIdxU32Col.fill(NULL_SENTINEL_U32);

  return {
    ticketCapacity,
    legCapacity,
    ticketNumberU32Col: new Uint32Array(ticketCapacity),
    marketClassMaskU8Col: new Uint8Array(ticketCapacity),
    legStartIdxU32Col: new Uint32Array(ticketCapacity),
    legCountU16Col: new Uint16Array(ticketCapacity),
    alertMaskU32Col: new Uint32Array(ticketCapacity),
    maxDivergenceBpsU16Col: new Uint16Array(ticketCapacity),
    flaggedLegIdxU32Col,
    legEventIdU32Col: new Uint32Array(legCapacity),
    legSportCodeU8Col: new Uint8Array(legCapacity),
    legMarketKindU8Col: new Uint8Array(legCapacity),
    legSideCodeU8Col: new Uint8Array(legCapacity),
    legPeriodCodeU8Col: new Uint8Array(legCapacity),
    legPeriodClockSecU16Col: new Uint16Array(legCapacity),
    legBookedLineHundredthsI32Col: new Int32Array(legCapacity),
    legCloseLineHundredthsI32Col: new Int32Array(legCapacity),
    legScore1HHundredthsI32Col: new Int32Array(legCapacity),
  };
}

/**
 * Evaluates a single ticket row in-place with zero heap allocations.
 * Merges newly detected alerts monotonically into `alertMaskU32Col[ticketRow]`.
 * Tombstoned tickets (`ticketNumberU32Col === NULL_SENTINEL_U32`) are skipped.
 */
export function evaluateCrossSportHalftimeTicket(
  arena: HalftimeSurveillanceArena,
  ticketRow: number,
): number {
  if (
    !Number.isInteger(ticketRow) ||
    ticketRow < ZERO ||
    ticketRow >= arena.ticketCapacity
  ) {
    throw new Error(
      `${ERR_SOA_ROW_BOUNDS}: ticketRow ${ticketRow} out of bounds.`,
    );
  }

  if (arena.ticketNumberU32Col[ticketRow] === NULL_SENTINEL_U32) {
    return ZERO;
  }

  const classMask = arena.marketClassMaskU8Col[ticketRow]!;
  if ((classMask & MKT_REQUIRED_LIVE_XGAME) !== MKT_REQUIRED_LIVE_XGAME) {
    return ZERO;
  }

  const legCount = arena.legCountU16Col[ticketRow]!;
  const legStart = arena.legStartIdxU32Col[ticketRow]!;
  const legEnd = legStart + legCount;
  if (legEnd > arena.legCapacity) {
    throw new Error(
      `${ERR_SOA_ROW_BOUNDS}: leg slice [${legStart}..${legEnd}) exceeds capacity.`,
    );
  }
  if (legCount <= ONE) {
    return ZERO;
  }

  const firstEventId = arena.legEventIdU32Col[legStart]!;
  const firstSportCode = arena.legSportCodeU8Col[legStart]!;
  let distinctEventFound: number = ZERO;
  let distinctSportFound: number = ZERO;
  let allLegsInSyncHalftimeWindow: number = ONE;

  let peakDivergenceBps: number = ZERO;
  let peakFlaggedLegIdx: number = NULL_SENTINEL_U32;
  let newAlerts: number = ZERO;

  for (let idx = legStart; idx < legEnd; idx++) {
    const eventId = arena.legEventIdU32Col[idx]!;
    if (eventId !== firstEventId) {
      distinctEventFound = ONE;
    }

    // Equivalent to popcount(sportMask) >= 2, but compares the full U8 code: the 5-bit mask
    // (sportCode & 31) silently merged codes differing by 32 (e.g. 1 and 33).
    const sportCode = arena.legSportCodeU8Col[idx]!;
    if (sportCode !== firstSportCode) {
      distinctSportFound = ONE;
    }

    // Synchronized window check: either in HALFTIME intermission or <= 180s left in Q2
    const periodCode = arena.legPeriodCodeU8Col[idx]!;
    const clockRemainingSec = arena.legPeriodClockSecU16Col[idx]!;
    const inHalftimeWindow =
      periodCode === PERIOD_HALFTIME ||
      (periodCode === PERIOD_Q2 &&
        clockRemainingSec <= LATE_Q2_MAX_REMAINING_SEC);

    if (!inHalftimeWindow) {
      allLegsInSyncHalftimeWindow = ZERO;
    }

    // Rule-level first-half guard: only Q1/Q2/HALFTIME legs may drive 2H divergence.
    // Without this, a caller that keeps feeding live score1H through Q3/Q4 produces an
    // unbounded peak (hydrated replay: 16407 bps, flagged leg 1) while the mask stays 0x7.
    // Q3/Q4/pregame/unknown periods contribute nothing on THIS call. The skip is per-call,
    // not sticky: the columns are re-read next call, so a leg whose period was unknown/late
    // and later resolves to Q1/Q2/HALFTIME is evaluated then (mask union is monotonic).
    if (
      periodCode !== PERIOD_Q1 &&
      periodCode !== PERIOD_Q2 &&
      periodCode !== PERIOD_HALFTIME
    ) {
      continue;
    }

    // Implied second-half total divergence check for full-game Total legs
    const marketKind = arena.legMarketKindU8Col[idx]!;
    if (marketKind !== MARKET_KIND_TOTAL) {
      continue;
    }

    const bookedTotal = arena.legBookedLineHundredthsI32Col[idx]!;
    const closeTotal = arena.legCloseLineHundredthsI32Col[idx]!;
    const score1H = arena.legScore1HHundredthsI32Col[idx]!;

    if (
      bookedTotal === INT32_MIN_SENTINEL ||
      closeTotal === INT32_MIN_SENTINEL ||
      score1H === INT32_MIN_SENTINEL ||
      closeTotal <= ONE
    ) {
      continue;
    }

    const implied2H = bookedTotal - score1H;
    const expected2H = closeTotal >> ONE;
    const delta2H = implied2H - expected2H;

    if (delta2H === INT32_MIN_SENTINEL) {
      continue;
    }

    const absDelta2H = delta2H < ZERO ? -delta2H : delta2H;
    const divergenceBps = Math.trunc((absDelta2H * BPS_SCALE) / expected2H);

    if (divergenceBps > peakDivergenceBps) {
      peakDivergenceBps = divergenceBps;
      peakFlaggedLegIdx = idx;
    }

    if (divergenceBps >= DIVERGENCE_THRESHOLD_BPS) {
      newAlerts |= ALERT_IMPLIED_2H_DIVERGENCE;
      const sideCode = arena.legSideCodeU8Col[idx]!;
      if (sideCode === SIDE_OVER && delta2H < ZERO) {
        newAlerts |= ALERT_COMPRESSED_2H_OVER;
      } else if (sideCode === SIDE_UNDER && delta2H > ZERO) {
        newAlerts |= ALERT_INFLATED_2H_UNDER;
      }
    }
  }

  if (
    distinctEventFound === ONE &&
    distinctSportFound === ONE &&
    allLegsInSyncHalftimeWindow === ONE
  ) {
    newAlerts |= ALERT_SYNC_HALFTIME_XSPORT;
  }

  // Monotonic alert union & peak metric retention (U16 column saturates rather than wrapping)
  if (newAlerts !== ZERO) {
    arena.alertMaskU32Col[ticketRow] =
      (arena.alertMaskU32Col[ticketRow]! | newAlerts) >>> 0;
  }
  if (peakDivergenceBps > arena.maxDivergenceBpsU16Col[ticketRow]!) {
    arena.maxDivergenceBpsU16Col[ticketRow] = Math.min(
      peakDivergenceBps,
      U16_MAX,
    );
    arena.flaggedLegIdxU32Col[ticketRow] = peakFlaggedLegIdx;
  }

  // Return value = bits detected on THIS call, not a delta against alertMask. A repeated
  // in-window state can return bits already in alertMask (e.g. 0x0007 again at halftime after
  // 03:06). An alert emitter must key on newly set bits: (maskAfter & ~emittedMask) >>> 0,
  // or (maskAfter & ~maskBefore) >>> 0 — never on mask != 0 or on this return value alone.
  return newAlerts;
}
