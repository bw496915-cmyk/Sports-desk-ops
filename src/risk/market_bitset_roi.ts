/**
 * @file src/risk/market_bitset_roi.ts
 * @description Zero-allocation SoA kernel for evaluating `pureSubset` vs `touchesAny`
 * settled ticket ROI across a market-ID bitset mask.
 */

const WORD_SHIFT = 5;
const BIT_MASK = 31;
const SLOT_PURE_SINGLE = 0;
const SLOT_PURE_PARLAY = 1;
const SLOT_ANY_SINGLE = 2;
const SLOT_ANY_PARLAY = 3;
const SLOT_COUNT = 4;

/** Boolean flags packed into a `Uint32Array` bitset; the words are not exposed. */
export interface FlagBitset {
  has(index: number): boolean;
  set(index: number): void;
  clear(index: number): void;
}

export interface SettledTicketBitsetSoA {
  readonly ticketCount: number;
  /** Source id per ticket (a small value, not a flag). */
  readonly sourceId: Uint32Array;
  /** Boolean flags as a bitset: bit `i` set means ticket `i` is settled. */
  readonly isSettled: FlagBitset;
  readonly stakeCentsLo: Uint32Array;
  readonly stakeCentsHi: Int32Array;
  readonly netCentsLo: Uint32Array;
  readonly netCentsHi: Int32Array;
  readonly bitOffset: Uint32Array;
  readonly bitCount: Uint16Array;
  readonly legCount?: Uint16Array;
  readonly ticketBitIds: Uint16Array;
}

export interface BitsetRoiScratch {
  readonly settledTickets: Uint32Array;
  readonly stakeLo: Uint32Array;
  readonly stakeHi: Int32Array;
  readonly netLo: Uint32Array;
  readonly netHi: Int32Array;
}

export interface BitsetRoiBucketResult {
  readonly settledTickets: number;
  readonly stakeCents: bigint;
  readonly netCents: bigint;
  readonly roiBps: number | null;
}

export interface BitsetRoiEvaluation {
  readonly pureSubset: BitsetRoiBucketResult;
  readonly touchesAny: BitsetRoiBucketResult;
  readonly pureSubsetSingle: BitsetRoiBucketResult;
  readonly pureSubsetParlay: BitsetRoiBucketResult;
  readonly touchesAnySingle: BitsetRoiBucketResult;
  readonly touchesAnyParlay: BitsetRoiBucketResult;
}

export function createBitsetRoiScratch(): BitsetRoiScratch {
  return {
    settledTickets: new Uint32Array(SLOT_COUNT),
    stakeLo: new Uint32Array(SLOT_COUNT),
    stakeHi: new Int32Array(SLOT_COUNT),
    netLo: new Uint32Array(SLOT_COUNT),
    netHi: new Int32Array(SLOT_COUNT),
  };
}

function joinSigned64(lo: number, hi: number): bigint {
  return (BigInt(hi) << 32n) | BigInt(lo >>> 0);
}

function addSigned64IntoSlot(
  loArr: Uint32Array,
  hiArr: Int32Array,
  slot: number,
  addLo: number,
  addHi: number,
): void {
  const prevLo = loArr[slot]!;
  const sumLo = (prevLo + (addLo >>> 0)) >>> 0;
  const carry = sumLo < prevLo ? 1 : 0;
  loArr[slot] = sumLo;
  hiArr[slot] = (hiArr[slot]! + addHi + carry) | 0;
}

function readSlotResult(
  scratch: BitsetRoiScratch,
  slot: number,
): BitsetRoiBucketResult {
  const settledTickets = scratch.settledTickets[slot]!;
  const stakeCents = joinSigned64(
    scratch.stakeLo[slot]!,
    scratch.stakeHi[slot]!,
  );
  const netCents = joinSigned64(scratch.netLo[slot]!, scratch.netHi[slot]!);
  const roiBps =
    stakeCents > 0n
      ? Math.round((Number(netCents) * 10_000) / Number(stakeCents))
      : null;
  return { settledTickets, stakeCents, netCents, roiBps };
}

function combineSlots(
  a: BitsetRoiBucketResult,
  b: BitsetRoiBucketResult,
): BitsetRoiBucketResult {
  const settledTickets = a.settledTickets + b.settledTickets;
  const stakeCents = a.stakeCents + b.stakeCents;
  const netCents = a.netCents + b.netCents;
  const roiBps =
    stakeCents > 0n
      ? Math.round((Number(netCents) * 10_000) / Number(stakeCents))
      : null;
  return { settledTickets, stakeCents, netCents, roiBps };
}

/**
 * Evaluates settled ticket ROI for `queryMask` (`sourceFilter === 0` matches all sources).
 * Splits single (`legCount === 1`) vs parlay (`legCount > 1`) via 4-slot scratch buffer
 * while conserving `pureSubset = pureSubsetSingle + pureSubsetParlay` to the exact cent.
 */
export function evaluateRoiForMarketBitset(
  soa: SettledTicketBitsetSoA,
  queryMask: Uint32Array,
  sourceFilter: number,
  scratch: BitsetRoiScratch,
): BitsetRoiEvaluation {
  scratch.settledTickets.fill(0);
  scratch.stakeLo.fill(0);
  scratch.stakeHi.fill(0);
  scratch.netLo.fill(0);
  scratch.netHi.fill(0);

  const maskLen = queryMask.length;
  for (let i = 0; i < soa.ticketCount; i++) {
    if (!soa.isSettled.has(i)) continue;
    if (sourceFilter !== 0 && soa.sourceId[i] !== sourceFilter) continue;

    const offset = soa.bitOffset[i]!;
    const count = soa.bitCount[i]!;
    if (count === 0) continue;

    let anyMatch = false;
    let allMatch = true;
    for (let k = 0; k < count; k++) {
      const bitId = soa.ticketBitIds[offset + k]!;
      const wordIdx = bitId >>> WORD_SHIFT;
      const hit =
        wordIdx < maskLen &&
        ((queryMask[wordIdx]! >>> (bitId & BIT_MASK)) & 1) === 1;
      if (hit) {
        anyMatch = true;
      } else {
        allMatch = false;
        if (anyMatch) break;
      }
    }

    if (!anyMatch) continue;

    const sLo = soa.stakeCentsLo[i]!;
    const sHi = soa.stakeCentsHi[i]!;
    const nLo = soa.netCentsLo[i]!;
    const nHi = soa.netCentsHi[i]!;

    const legs = soa.legCount !== undefined ? soa.legCount[i]! : count;
    const isParlaySlot = legs > 1 ? 1 : 0;
    const anySlot = SLOT_ANY_SINGLE + isParlaySlot;

    scratch.settledTickets[anySlot] =
      (scratch.settledTickets[anySlot]! + 1) >>> 0;
    addSigned64IntoSlot(scratch.stakeLo, scratch.stakeHi, anySlot, sLo, sHi);
    addSigned64IntoSlot(scratch.netLo, scratch.netHi, anySlot, nLo, nHi);

    if (allMatch) {
      const pureSlot = SLOT_PURE_SINGLE + isParlaySlot;
      scratch.settledTickets[pureSlot] =
        (scratch.settledTickets[pureSlot]! + 1) >>> 0;
      addSigned64IntoSlot(scratch.stakeLo, scratch.stakeHi, pureSlot, sLo, sHi);
      addSigned64IntoSlot(scratch.netLo, scratch.netHi, pureSlot, nLo, nHi);
    }
  }

  const pureSubsetSingle = readSlotResult(scratch, SLOT_PURE_SINGLE);
  const pureSubsetParlay = readSlotResult(scratch, SLOT_PURE_PARLAY);
  const touchesAnySingle = readSlotResult(scratch, SLOT_ANY_SINGLE);
  const touchesAnyParlay = readSlotResult(scratch, SLOT_ANY_PARLAY);

  return {
    pureSubset: combineSlots(pureSubsetSingle, pureSubsetParlay),
    touchesAny: combineSlots(touchesAnySingle, touchesAnyParlay),
    pureSubsetSingle,
    pureSubsetParlay,
    touchesAnySingle,
    touchesAnyParlay,
  };
}

export interface TicketBitsetInputRow {
  readonly sourceId: number;
  readonly isSettled: boolean;
  readonly stakeCents: bigint;
  readonly netCents: bigint;
  readonly legMarketIds: readonly (number | null)[];
}

function splitSigned64(value: bigint): readonly [lo: number, hi: number] {
  const lo = Number(value & 0xffff_ffffn) >>> 0;
  const hi = Number(value >> 32n) | 0;
  return [lo, hi];
}

/**
 * Packs normalized ticket rows into `SettledTicketBitsetSoA`.
 * Null `ppm_market_id` legs are encoded as `0` (`BIT_UNMAPPED`) so `pureSubset`
 * automatically isolates parlays containing any unmapped leg.
 */
export function buildSettledTicketBitsetSoA(
  tickets: readonly TicketBitsetInputRow[],
): SettledTicketBitsetSoA {
  const ticketCount = tickets.length;
  const sourceId = new Uint32Array(ticketCount);
  const settledWords = new Uint32Array((ticketCount + 31) >>> 5);
  const isSettled: FlagBitset = {
    has: (i) => (settledWords[i >>> 5]! & (1 << (i & 31))) !== 0,
    set: (i) => {
      settledWords[i >>> 5]! |= 1 << (i & 31);
    },
    clear: (i) => {
      settledWords[i >>> 5]! &= ~(1 << (i & 31));
    },
  };
  const stakeCentsLo = new Uint32Array(ticketCount);
  const stakeCentsHi = new Int32Array(ticketCount);
  const netCentsLo = new Uint32Array(ticketCount);
  const netCentsHi = new Int32Array(ticketCount);
  const bitOffset = new Uint32Array(ticketCount);
  const bitCount = new Uint16Array(ticketCount);
  const legCount = new Uint16Array(ticketCount);

  let totalBits = 0;
  for (let i = 0; i < ticketCount; i++) {
    totalBits += tickets[i]!.legMarketIds.length;
  }
  const ticketBitIds = new Uint16Array(totalBits);

  let cursor = 0;
  for (let i = 0; i < ticketCount; i++) {
    const t = tickets[i]!;
    sourceId[i] = t.sourceId & 0xff;
    if (t.isSettled) isSettled.set(i);

    const [sLo, sHi] = splitSigned64(t.stakeCents);
    const [nLo, nHi] = splitSigned64(t.netCents);
    stakeCentsLo[i] = sLo;
    stakeCentsHi[i] = sHi;
    netCentsLo[i] = nLo;
    netCentsHi[i] = nHi;

    bitOffset[i] = cursor;
    legCount[i] = t.legMarketIds.length;
    let distinctForTicket = 0;
    for (let k = 0; k < t.legMarketIds.length; k++) {
      const mId = t.legMarketIds[k];
      const bit = mId !== null && mId !== undefined && mId > 0 ? mId : 0;
      let dup = false;
      for (let prev = 0; prev < distinctForTicket; prev++) {
        if (ticketBitIds[cursor + prev] === bit) {
          dup = true;
          break;
        }
      }
      if (!dup) {
        ticketBitIds[cursor + distinctForTicket] = bit;
        distinctForTicket++;
      }
    }
    bitCount[i] = distinctForTicket;
    cursor += distinctForTicket;
  }

  return {
    ticketCount,
    sourceId,
    isSettled,
    stakeCentsLo,
    stakeCentsHi,
    netCentsLo,
    netCentsHi,
    bitOffset,
    bitCount,
    legCount,
    ticketBitIds: ticketBitIds.subarray(0, cursor),
  };
}

export interface SqlResolvedLegRow {
  readonly source_id: number;
  readonly native_ticket_id: string;
  readonly stake_cents: number | bigint;
  readonly net_cents: number | bigint | null;
  readonly ppm_market_id: number | null;
}

/**
 * Collapses `v_resolved_legs` SQLite rows (plus optional `net_cents` settlement)
 * into ticket-level `SettledTicketBitsetSoA`.
 */
export function packResolvedSqlLegsToSoA(
  rows: readonly SqlResolvedLegRow[],
): SettledTicketBitsetSoA {
  const byTicket = new Map<
    string,
    {
      sourceId: number;
      isSettled: boolean;
      stakeCents: bigint;
      netCents: bigint;
      legMarketIds: (number | null)[];
    }
  >();

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const key = `${r.source_id}\0${r.native_ticket_id}`;
    let ticket = byTicket.get(key);
    if (!ticket) {
      ticket = {
        sourceId: r.source_id,
        isSettled: r.net_cents !== null && r.net_cents !== undefined,
        stakeCents: BigInt(r.stake_cents),
        netCents:
          r.net_cents !== null && r.net_cents !== undefined
            ? BigInt(r.net_cents)
            : 0n,
        legMarketIds: [],
      };
      byTicket.set(key, ticket);
    } else {
      ticket.stakeCents += BigInt(r.stake_cents);
      if (r.net_cents !== null && r.net_cents !== undefined) {
        ticket.isSettled = true;
        ticket.netCents += BigInt(r.net_cents);
      }
    }
    ticket.legMarketIds.push(r.ppm_market_id);
  }

  return buildSettledTicketBitsetSoA([...byTicket.values()]);
}

export interface MarketClassMaskSpec {
  readonly mcName: string;
  readonly mask: Uint32Array;
}

export interface MarketClassRoiSummary {
  readonly mcName: string;
  readonly evaluation: BitsetRoiEvaluation;
}

/**
 * Evaluates `pureSubset` and `touchesAny` ROI across all market-class bitmasks
 * reusing a single caller-owned `BitsetRoiScratch` buffer.
 */
export function evaluateRoiByMarketClass(
  soa: SettledTicketBitsetSoA,
  classes: readonly MarketClassMaskSpec[],
  sourceFilter: number,
  scratch: BitsetRoiScratch,
): MarketClassRoiSummary[] {
  const out: MarketClassRoiSummary[] = [];
  for (let i = 0; i < classes.length; i++) {
    const c = classes[i]!;
    out.push({
      mcName: c.mcName,
      evaluation: evaluateRoiForMarketBitset(
        soa,
        c.mask,
        sourceFilter,
        scratch,
      ),
    });
  }
  return out;
}

/**
 * Joins ticket-level `getGrading` outcomes (`nativeTicketId -> netCents`) onto the first leg
 * of each ticket so multi-leg parlays never double-count `net_cents`.
 */
export function applyGradingToSqlLegs(
  rows: readonly SqlResolvedLegRow[],
  gradingByTicket: ReadonlyMap<string, bigint>,
): SqlResolvedLegRow[] {
  const seenTickets = new Set<string>();
  const out: SqlResolvedLegRow[] = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const key = `${r.source_id}\0${r.native_ticket_id}`;
    const isFirstLeg = !seenTickets.has(key);
    if (isFirstLeg) seenTickets.add(key);

    const gradedNet = isFirstLeg
      ? (gradingByTicket.get(r.native_ticket_id) ?? null)
      : null;
    out.push({
      source_id: r.source_id,
      native_ticket_id: r.native_ticket_id,
      stake_cents: r.stake_cents,
      net_cents: gradedNet !== null ? gradedNet : r.net_cents,
      ppm_market_id: r.ppm_market_id,
    });
  }
  return out;
}

export interface CustomerTicketRoiInput extends TicketBitsetInputRow {
  readonly customerId: string;
}

export interface CustomerWinningSummary {
  readonly totalCustomers: number;
  readonly winningCustomers: number;
  readonly losingCustomers: number;
  readonly breakevenCustomers: number;
  readonly winRateBps: number | null;
  readonly pureSubsetWinningCustomers: number;
}

/**
 * Counts unique customers who are net-positive (`SUM(netCents) > 0n`) on settled tickets
 * matching `queryMask` (both `touchesAny` and `pureSubset`).
 */
export function countWinningCustomersForBitset(
  tickets: readonly CustomerTicketRoiInput[],
  queryMask: Uint32Array,
  sourceFilter: number,
): CustomerWinningSummary {
  const anyNetByCust = new Map<string, bigint>();
  const pureNetByCust = new Map<string, bigint>();
  const maskLen = queryMask.length;

  for (let i = 0; i < tickets.length; i++) {
    const t = tickets[i]!;
    if (!t.isSettled) continue;
    if (sourceFilter !== 0 && t.sourceId !== sourceFilter) continue;
    if (t.legMarketIds.length === 0) continue;

    let anyMatch = false;
    let allMatch = true;
    for (let k = 0; k < t.legMarketIds.length; k++) {
      const mId = t.legMarketIds[k];
      const bitId = mId !== null && mId !== undefined && mId > 0 ? mId : 0;
      const wordIdx = bitId >>> WORD_SHIFT;
      const hit =
        wordIdx < maskLen &&
        ((queryMask[wordIdx]! >>> (bitId & BIT_MASK)) & 1) === 1;
      if (hit) {
        anyMatch = true;
      } else {
        allMatch = false;
        if (anyMatch) break;
      }
    }

    if (!anyMatch) continue;
    anyNetByCust.set(
      t.customerId,
      (anyNetByCust.get(t.customerId) ?? 0n) + t.netCents,
    );
    if (allMatch) {
      pureNetByCust.set(
        t.customerId,
        (pureNetByCust.get(t.customerId) ?? 0n) + t.netCents,
      );
    }
  }

  let winningCustomers = 0;
  let losingCustomers = 0;
  let breakevenCustomers = 0;
  for (const net of anyNetByCust.values()) {
    if (net > 0n) winningCustomers++;
    else if (net < 0n) losingCustomers++;
    else breakevenCustomers++;
  }

  let pureSubsetWinningCustomers = 0;
  for (const net of pureNetByCust.values()) {
    if (net > 0n) pureSubsetWinningCustomers++;
  }

  const totalCustomers = anyNetByCust.size;
  return {
    totalCustomers,
    winningCustomers,
    losingCustomers,
    breakevenCustomers,
    winRateBps:
      totalCustomers > 0
        ? Math.round((winningCustomers * 10_000) / totalCustomers)
        : null,
    pureSubsetWinningCustomers,
  };
}

/**
 * Builds one `Uint32Array` bitmask per `mc_name` directly from catalog metadata rows.
 */
export function buildMarketClassMasks(
  catalog: readonly {
    readonly ppm_market_id: number;
    readonly mc_name: string | null;
  }[],
  maxMarketId: number,
): MarketClassMaskSpec[] {
  const words = (maxMarketId + 1 + BIT_MASK) >>> WORD_SHIFT;
  const byClass = new Map<string, Uint32Array>();

  for (let i = 0; i < catalog.length; i++) {
    const row = catalog[i]!;
    if (
      !row.mc_name ||
      row.ppm_market_id <= 0 ||
      row.ppm_market_id > maxMarketId
    )
      continue;
    let mask = byClass.get(row.mc_name);
    if (!mask) {
      mask = new Uint32Array(words);
      byClass.set(row.mc_name, mask);
    }
    mask[row.ppm_market_id >>> WORD_SHIFT] =
      (mask[row.ppm_market_id >>> WORD_SHIFT]! |
        (1 << (row.ppm_market_id & BIT_MASK))) >>>
      0;
  }

  const out: MarketClassMaskSpec[] = [];
  for (const [mcName, mask] of byClass.entries()) {
    out.push({ mcName, mask });
  }
  return out;
}
