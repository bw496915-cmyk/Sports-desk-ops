/**
 * @file src/lib/syndicate_ring_similarity.ts
 * @description Zero-allocation syndicate-ring similarity scorer. Combines CustomerProfileSoA
 * metrics (key-number buy rate, price vs close, sharp/CLV/churn) with pairwise ticket timestamps
 * on the same event, market, and football key number (3/7/10/14/21).
 *
 * The arena allocates all buffers once. `score()` sorts a preallocated ticket index, accumulates
 * customer-pair edges in an open-addressed typed-array table, and writes the top-K edges into a
 * fixed array. `detectRings()` runs union-find over the scored edges. No `Map`, `Set`, per-pair
 * objects, or growing arrays are used on the hot path; `edgeAt()`/`readRing()` reuse one view.
 */

import type {
  CustomerBehavioralArchetype,
  CustomerProfile,
} from "../../lib/customer_profile.ts";

export const SYNDICATE_KEY_NUMBERS = [3, 7, 10, 14, 21] as const;
export type SyndicateKeyNumber = (typeof SYNDICATE_KEY_NUMBERS)[number];

export const KEY_TOUCH_3 = 1 << 0;
export const KEY_TOUCH_7 = 1 << 1;
export const KEY_TOUCH_10 = 1 << 2;
export const KEY_TOUCH_14 = 1 << 3;
export const KEY_TOUCH_21 = 1 << 4;
export const KEY_TOUCH_ALL =
  KEY_TOUCH_3 | KEY_TOUCH_7 | KEY_TOUCH_10 | KEY_TOUCH_14 | KEY_TOUCH_21;

export const ARCHETYPE_UNKNOWN = 0;
export const ARCHETYPE_KEY_NUMBER_BUYER = 1;
export const ARCHETYPE_CLOSING_LINE_SHARP = 2;
export const ARCHETYPE_EARLY_LINE_MOVER = 3;
export const ARCHETYPE_IN_PLAY_SPECIALIST = 4;
export const ARCHETYPE_RECREATIONAL = 5;

/** Bit for a football key number, or 0 for a non-key number. */
export function keyNumberBit(keyNumber: number): number {
  switch (keyNumber) {
    case 3:
      return KEY_TOUCH_3;
    case 7:
      return KEY_TOUCH_7;
    case 10:
      return KEY_TOUCH_10;
    case 14:
      return KEY_TOUCH_14;
    case 21:
      return KEY_TOUCH_21;
    default:
      return 0;
  }
}

export function archetypeCodeOf(
  archetype: CustomerBehavioralArchetype | string | undefined,
): number {
  switch (archetype) {
    case "key_number_buyer":
      return ARCHETYPE_KEY_NUMBER_BUYER;
    case "closing_line_sharp":
      return ARCHETYPE_CLOSING_LINE_SHARP;
    case "early_line_mover":
      return ARCHETYPE_EARLY_LINE_MOVER;
    case "in_play_specialist":
    case "post_halftime_specialist":
      return ARCHETYPE_IN_PLAY_SPECIALIST;
    case "recreational":
    case "square":
      return ARCHETYPE_RECREATIONAL;
    default:
      return ARCHETYPE_UNKNOWN;
  }
}

export interface CustomerProfileKeyMetrics {
  /** Football spread key-number rate, basis points (0..10000). */
  readonly keyNumberBuyRatioBps?: number | undefined;
  readonly onKeySpreadCount?: number | undefined;
  readonly totalSpreadCount?: number | undefined;
  readonly avgPriceVsCloseCents?: number | undefined;
  /** Bitset of key numbers touched; see `KEY_TOUCH_*`. */
  readonly keyTouchMask?: number | undefined;
  readonly archetype?: CustomerBehavioralArchetype | string | undefined;
}

export interface CustomerProfileSoARow {
  readonly customerId: string;
  readonly ticketCount?: number | undefined;
  readonly keyNumberBuyRatioBps?: number | undefined;
  readonly onKeySpreadCount?: number | undefined;
  readonly totalSpreadCount?: number | undefined;
  readonly avgPriceVsCloseCents?: number | undefined;
  readonly sharpScoreBps?: number | undefined;
  readonly clvBps?: number | undefined;
  readonly churnHazardBps?: number | undefined;
  readonly delaySeconds?: number | undefined;
  readonly wagerLimitCents?: number | undefined;
  readonly keyTouchMask?: number | undefined;
  readonly archetypeCode?: number | undefined;
}

export interface SyndicateRingEdge {
  readonly customerRowA: number;
  readonly customerRowB: number;
  readonly scoreBps: number;
  readonly coOccurrences: number;
  readonly sameEventCount: number;
  readonly sameSideCount: number;
  readonly avgLagMs: number;
  readonly profileScoreBps: number;
  readonly keyScoreBps: number;
  readonly temporalScoreBps: number;
  readonly keyTouchMask: number;
}

export interface SyndicateRingComponent {
  readonly ringId: number;
  readonly memberCount: number;
  readonly totalEdgeScoreBps: number;
}

interface MutableSyndicateRingEdge {
  customerRowA: number;
  customerRowB: number;
  scoreBps: number;
  coOccurrences: number;
  sameEventCount: number;
  sameSideCount: number;
  avgLagMs: number;
  profileScoreBps: number;
  keyScoreBps: number;
  temporalScoreBps: number;
  keyTouchMask: number;
}

interface MutableSyndicateRingComponent {
  ringId: number;
  memberCount: number;
  totalEdgeScoreBps: number;
}

export interface SyndicateRingOptions {
  /** Maximum |timestamp delta| for a co-occurrence. Default 120_000 ms. */
  readonly windowMs?: number | undefined;
  /** Minimum co-occurring ticket pairs per customer pair. Default 2. */
  readonly minCoOccurrences?: number | undefined;
  /** Minimum same-event pairs. Default 1. */
  readonly minSameEventOccurrences?: number | undefined;
  /** Minimum 0..1 profile similarity. Default 0.55. */
  readonly minProfileSimilarity?: number | undefined;
  /** Minimum 0..1 blended score. Default 0.6. */
  readonly minScore?: number | undefined;
  readonly temporalWeight?: number | undefined;
  readonly keyWeight?: number | undefined;
  readonly profileWeight?: number | undefined;
  /** Default 64; keeps the best edges without sorting an unbounded result set. */
  readonly topK?: number | undefined;
  readonly requireSameEvent?: boolean | undefined;
  readonly requireSameMarket?: boolean | undefined;
  readonly requireSameSide?: boolean | undefined;
  /** Price-vs-close distance that maps to similarity 0. Default 5000 cents ($50). */
  readonly priceDeltaScaleCents?: number | undefined;
}

interface ResolvedSyndicateRingOptions {
  windowMs: number;
  minCoOccurrences: number;
  minSameEventOccurrences: number;
  minProfileSimilarity: number;
  minScore: number;
  temporalWeight: number;
  keyWeight: number;
  profileWeight: number;
  weightSum: number;
  topK: number;
  requireSameEvent: boolean;
  requireSameMarket: boolean;
  requireSameSide: boolean;
  priceDeltaScaleCents: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value >= 1 ? 1 : value;
}

function clampBps(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value >= 10_000 ? 10_000 : Math.trunc(value);
}

function clampInt32(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const truncated = Math.trunc(value);
  return truncated > 2_147_483_647
    ? 2_147_483_647
    : truncated < -2_147_483_648
      ? -2_147_483_648
      : truncated;
}

function isPowerOfTwo(value: number): boolean {
  return Number.isInteger(value) && value > 0 && (value & (value - 1)) === 0;
}

function nextPowerOfTwo(value: number): number {
  let size = 1;
  while (size < value) size <<= 1;
  return size;
}

function popcount32(value: number): number {
  let v = value >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function resolveOptions(
  options: SyndicateRingOptions = {},
): ResolvedSyndicateRingOptions {
  const temporalWeight = Math.max(0, options.temporalWeight ?? 0.4);
  const keyWeight = Math.max(0, options.keyWeight ?? 0.35);
  const profileWeight = Math.max(0, options.profileWeight ?? 0.25);
  const weightSum = temporalWeight + keyWeight + profileWeight;
  if (!(weightSum > 0))
    throw new RangeError("Syndicate ring weights must sum > 0");
  const topK = Math.trunc(options.topK ?? 64);
  if (!Number.isSafeInteger(topK) || topK < 1 || topK > 1024) {
    throw new RangeError("topK must be an integer in [1, 1024]");
  }
  const windowMs = Math.trunc(options.windowMs ?? 120_000);
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError("windowMs must be > 0");
  }
  return {
    windowMs,
    minCoOccurrences: Math.max(1, Math.trunc(options.minCoOccurrences ?? 2)),
    minSameEventOccurrences: Math.max(
      1,
      Math.trunc(options.minSameEventOccurrences ?? 1),
    ),
    minProfileSimilarity: clamp01(options.minProfileSimilarity ?? 0.55),
    minScore: clamp01(options.minScore ?? 0.6),
    temporalWeight,
    keyWeight,
    profileWeight,
    weightSum,
    topK,
    requireSameEvent: options.requireSameEvent !== false,
    requireSameMarket: options.requireSameMarket !== false,
    requireSameSide: options.requireSameSide === true,
    priceDeltaScaleCents: Math.max(
      1,
      Math.trunc(options.priceDeltaScaleCents ?? 5_000),
    ),
  };
}

/**
 * Contiguous CustomerProfile SoA. `appendRow` hashes the login into two 32-bit words and keeps an
 * open-addressed index, so `find` does not allocate. Key-number metrics are supplied explicitly via
 * `CustomerProfileKeyMetrics`; `appendCustomerProfile` maps the canonical `CustomerProfile`
 * book/ticket fields.
 */
export class CustomerProfileSoA {
  public readonly capacity: number;
  public length = 0;

  public readonly loginKey32Words: Uint32Array;
  public readonly ticketCount: Uint32Array;
  public readonly keyNumberBuyRatioBps: Uint16Array;
  public readonly onKeySpreadCount: Uint32Array;
  public readonly totalSpreadCount: Uint32Array;
  public readonly avgPriceVsCloseCents: Int32Array;
  public readonly sharpScoreBps: Int32Array;
  public readonly clvBps: Int32Array;
  public readonly churnHazardBps: Uint16Array;
  public readonly delaySeconds: Uint16Array;
  public readonly wagerLimitCents: Float64Array;
  public readonly keyTouchMask: Uint32Array;
  public readonly archetypeCode: Uint8Array;

  private readonly indexSlots: Uint32Array;
  private readonly indexMask: number;
  private readonly hashScratch: Uint32Array;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(
        "CustomerProfileSoA capacity must be a positive integer",
      );
    }
    this.capacity = capacity;
    this.loginKey32Words = new Uint32Array(capacity * 2);
    this.ticketCount = new Uint32Array(capacity);
    this.keyNumberBuyRatioBps = new Uint16Array(capacity);
    this.onKeySpreadCount = new Uint32Array(capacity);
    this.totalSpreadCount = new Uint32Array(capacity);
    this.avgPriceVsCloseCents = new Int32Array(capacity);
    this.sharpScoreBps = new Int32Array(capacity);
    this.clvBps = new Int32Array(capacity);
    this.churnHazardBps = new Uint16Array(capacity);
    this.delaySeconds = new Uint16Array(capacity);
    this.wagerLimitCents = new Float64Array(capacity);
    this.keyTouchMask = new Uint32Array(capacity);
    this.archetypeCode = new Uint8Array(capacity);

    const slots = nextPowerOfTwo(Math.max(16, capacity * 2));
    if (!isPowerOfTwo(slots))
      throw new RangeError("profile index slots must be a power of two");
    this.indexSlots = new Uint32Array(slots);
    this.indexMask = slots - 1;
    this.hashScratch = new Uint32Array(2);
  }

  public appendCustomerProfile(
    profile: CustomerProfile,
    metrics: CustomerProfileKeyMetrics = {},
  ): number {
    const onKeySpreadCount = Math.max(
      0,
      Math.trunc(metrics.onKeySpreadCount ?? 0),
    );
    const totalSpreadCount = Math.max(
      0,
      Math.trunc(metrics.totalSpreadCount ?? 0),
    );
    const ratio =
      metrics.keyNumberBuyRatioBps ??
      (totalSpreadCount > 0
        ? Math.round((onKeySpreadCount / totalSpreadCount) * 10_000)
        : 0);
    const book = profile.book;
    return this.appendRow({
      customerId: profile.customerId,
      ticketCount: Math.max(0, Math.trunc(profile.tickets.n)),
      keyNumberBuyRatioBps: ratio,
      onKeySpreadCount,
      totalSpreadCount,
      avgPriceVsCloseCents: metrics.avgPriceVsCloseCents ?? 0,
      sharpScoreBps: clampBps((book.sharpScore ?? 0) * 10_000),
      clvBps: clampInt32(book.clvBps ?? 0),
      churnHazardBps: clampBps((book.churnHazard ?? 0) * 10_000),
      delaySeconds: Math.max(0, Math.trunc(book.delaySeconds ?? 0)),
      wagerLimitCents: Math.max(0, (book.wagerLimitUsd ?? 0) * 100),
      keyTouchMask: metrics.keyTouchMask ?? 0,
      archetypeCode: archetypeCodeOf(metrics.archetype),
    });
  }

  public appendRow(row: CustomerProfileSoARow): number {
    const customerId = row.customerId.trim();
    if (customerId === "") {
      throw new Error("CustomerProfileSoA: customerId is required");
    }
    if (this.length >= this.capacity) {
      throw new Error("CustomerProfileSoA: capacity overflow");
    }
    this.hashLogin(customerId);
    if (this.findHash() !== -1) {
      throw new Error(`CustomerProfileSoA: duplicate customer "${customerId}"`);
    }

    const rowIndex = this.length++;
    const wordSlot = rowIndex << 1;
    this.loginKey32Words[wordSlot] = this.hashScratch[0]!;
    this.loginKey32Words[wordSlot + 1] = this.hashScratch[1]!;
    this.ticketCount[rowIndex] = Math.max(0, Math.trunc(row.ticketCount ?? 0));
    this.keyNumberBuyRatioBps[rowIndex] = clampBps(
      row.keyNumberBuyRatioBps ?? 0,
    );
    this.onKeySpreadCount[rowIndex] = Math.max(
      0,
      Math.trunc(row.onKeySpreadCount ?? 0),
    );
    this.totalSpreadCount[rowIndex] = Math.max(
      0,
      Math.trunc(row.totalSpreadCount ?? 0),
    );
    this.avgPriceVsCloseCents[rowIndex] = clampInt32(
      row.avgPriceVsCloseCents ?? 0,
    );
    this.sharpScoreBps[rowIndex] = clampBps(row.sharpScoreBps ?? 0);
    this.clvBps[rowIndex] = clampInt32(row.clvBps ?? 0);
    this.churnHazardBps[rowIndex] = clampBps(row.churnHazardBps ?? 0);
    this.delaySeconds[rowIndex] = Math.max(
      0,
      Math.min(65_535, Math.trunc(row.delaySeconds ?? 0)),
    );
    this.wagerLimitCents[rowIndex] = Math.max(
      0,
      Number.isFinite(row.wagerLimitCents) ? row.wagerLimitCents! : 0,
    );
    this.keyTouchMask[rowIndex] = (row.keyTouchMask ?? 0) & KEY_TOUCH_ALL;
    this.archetypeCode[rowIndex] = Math.max(
      0,
      Math.min(255, Math.trunc(row.archetypeCode ?? 0)),
    );

    this.insertIndex(rowIndex);
    return rowIndex;
  }

  /** Raw login key words for output/provenance; no string is retained. */
  public customerKey32(row: number): number {
    this.assertRow(row);
    return this.loginKey32Words[row << 1]!;
  }

  public find(customerId: string): number {
    const trimmed = customerId.trim();
    if (trimmed === "") return -1;
    this.hashLogin(trimmed);
    return this.findHash();
  }

  private assertRow(row: number): void {
    if (!Number.isInteger(row) || row < 0 || row >= this.length) {
      throw new RangeError(`CustomerProfileSoA row out of range: ${row}`);
    }
  }

  /** Case-insensitive FNV-1a/Murmur mix, written into `hashScratch` without a string copy. */
  private hashLogin(raw: string): void {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < raw.length; i += 1) {
      let code = raw.charCodeAt(i);
      if (code >= 97 && code <= 122) code -= 32;
      h1 = Math.imul(h1 ^ code, 0x01000193);
      h2 = Math.imul(h2 ^ code, 0x85ebca6b);
    }
    this.hashScratch[0] = h1 >>> 0 || 1;
    this.hashScratch[1] = h2 >>> 0 || 1;
  }

  private findHash(): number {
    const h1 = this.hashScratch[0]!;
    const h2 = this.hashScratch[1]!;
    let slot = h1 & this.indexMask;
    for (let probe = 0; probe <= this.indexMask; probe += 1) {
      const stored = this.indexSlots[slot]!;
      if (stored === 0) return -1;
      const row = stored - 1;
      const wordSlot = row << 1;
      if (
        this.loginKey32Words[wordSlot] === h1 &&
        this.loginKey32Words[wordSlot + 1] === h2
      ) {
        return row;
      }
      slot = (slot + 1) & this.indexMask;
    }
    return -1;
  }

  private insertIndex(row: number): void {
    let slot = this.hashScratch[0]! & this.indexMask;
    while (this.indexSlots[slot] !== 0) {
      slot = (slot + 1) & this.indexMask;
    }
    this.indexSlots[slot] = row + 1;
  }
}

/** Fixed-capacity ticket timestamp/key-number stream. No per-ticket objects or collections. */
export class TicketStreamSoA {
  public readonly capacity: number;
  public length = 0;

  public readonly customerRow: Uint32Array;
  public readonly placedAtMs: Float64Array;
  public readonly keyNumber: Uint8Array;
  public readonly eventKey32: Uint32Array;
  public readonly marketKey32: Uint32Array;
  public readonly sideCode: Uint8Array;
  public readonly lineHundredths: Int32Array;
  public readonly ticketKey32: Uint32Array;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(
        "TicketStreamSoA capacity must be a positive integer",
      );
    }
    this.capacity = capacity;
    this.customerRow = new Uint32Array(capacity);
    this.placedAtMs = new Float64Array(capacity);
    this.keyNumber = new Uint8Array(capacity);
    this.eventKey32 = new Uint32Array(capacity);
    this.marketKey32 = new Uint32Array(capacity);
    this.sideCode = new Uint8Array(capacity);
    this.lineHundredths = new Int32Array(capacity);
    this.ticketKey32 = new Uint32Array(capacity);
  }

  public append(
    customerRow: number,
    placedAtEpochMs: number,
    keyNumber: number,
    eventKey32: number,
    marketKey32: number,
    sideCode: number,
    lineHundredths: number,
    ticketKey32: number,
  ): number {
    if (!Number.isInteger(customerRow) || customerRow < 0) {
      throw new RangeError(`ticket customerRow out of range: ${customerRow}`);
    }
    if (!Number.isFinite(placedAtEpochMs) || placedAtEpochMs <= 0) {
      throw new RangeError("ticket placedAtEpochMs must be > 0");
    }
    if (keyNumber !== 0 && keyNumberBit(keyNumber) === 0) {
      throw new RangeError(
        `ticket keyNumber must be 0/3/7/10/14/21: ${keyNumber}`,
      );
    }
    if (!Number.isInteger(eventKey32) || eventKey32 <= 0) {
      throw new RangeError("ticket eventKey32 must be a positive integer");
    }
    if (!Number.isInteger(marketKey32) || marketKey32 < 0) {
      throw new RangeError("ticket marketKey32 must be a non-negative integer");
    }
    if (!Number.isInteger(sideCode) || sideCode < 0 || sideCode > 2) {
      throw new RangeError(`ticket sideCode out of range: ${sideCode}`);
    }
    if (!Number.isInteger(ticketKey32) || ticketKey32 <= 0) {
      throw new RangeError("ticket key32 must be a positive integer");
    }
    if (this.length >= this.capacity) {
      throw new Error("TicketStreamSoA: capacity overflow");
    }
    const index = this.length++;
    this.customerRow[index] = customerRow;
    this.placedAtMs[index] = placedAtEpochMs;
    this.keyNumber[index] = keyNumber;
    this.eventKey32[index] = eventKey32 >>> 0;
    this.marketKey32[index] = marketKey32 >>> 0;
    this.sideCode[index] = sideCode;
    this.lineHundredths[index] = clampInt32(lineHundredths);
    this.ticketKey32[index] = ticketKey32 >>> 0;
    return index;
  }

  public reset(): void {
    this.length = 0;
  }
}

/**
 * Ticket timestamps + key-number coordinates. All columns are fixed-capacity typed arrays.
 */
export class SyndicateRingSimilarityArena {
  public readonly profile: CustomerProfileSoA;
  public readonly ticketCapacity: number;
  public readonly tickets: TicketStreamSoA;
  public readonly options: Readonly<ResolvedSyndicateRingOptions>;
  private readonly ticketOrder: Uint32Array;

  public get ticketLength(): number {
    return this.tickets.length;
  }

  private readonly edgeSlots: number;
  private readonly edgeMask: number;
  private readonly edgeRowA: Uint32Array;
  private readonly edgeRowB: Uint32Array;
  private readonly edgeCount: Uint32Array;
  private readonly edgeSameEvent: Uint32Array;
  private readonly edgeSameSide: Uint32Array;
  private readonly edgeLagSumMs: Float64Array;
  private readonly edgeKeyTouch: Uint32Array;
  private readonly edgeScoreBps: Uint32Array;

  private readonly topK: number;
  private readonly topSlots: Uint32Array;
  private readonly topScores: Uint32Array;
  public topCount = 0;
  public edgeTruncated = false;

  private readonly parent: Int32Array;
  private readonly unionSize: Uint32Array;
  private readonly ringIdByCustomer: Uint32Array;
  private readonly ringMembers: Uint32Array;
  private readonly ringScoreBps: Float64Array;
  public ringCount = 0;

  private readonly edgeView: MutableSyndicateRingEdge = {
    customerRowA: 0,
    customerRowB: 0,
    scoreBps: 0,
    coOccurrences: 0,
    sameEventCount: 0,
    sameSideCount: 0,
    avgLagMs: 0,
    profileScoreBps: 0,
    keyScoreBps: 0,
    temporalScoreBps: 0,
    keyTouchMask: 0,
  };
  private readonly ringView: MutableSyndicateRingComponent = {
    ringId: 0,
    memberCount: 0,
    totalEdgeScoreBps: 0,
  };

  constructor(
    maxCustomers: number,
    ticketCapacity: number,
    options: SyndicateRingOptions = {},
    edgeCapacity?: number,
  ) {
    this.profile = new CustomerProfileSoA(maxCustomers);
    if (!Number.isInteger(ticketCapacity) || ticketCapacity <= 0) {
      throw new RangeError("ticketCapacity must be a positive integer");
    }
    this.ticketCapacity = ticketCapacity;
    this.options = resolveOptions(options);
    this.topK = this.options.topK;

    this.tickets = new TicketStreamSoA(ticketCapacity);
    this.ticketOrder = new Uint32Array(ticketCapacity);

    const requestedEdges = edgeCapacity ?? Math.max(64, maxCustomers * 16);
    this.edgeSlots = nextPowerOfTwo(requestedEdges);
    this.edgeMask = this.edgeSlots - 1;
    this.edgeRowA = new Uint32Array(this.edgeSlots);
    this.edgeRowB = new Uint32Array(this.edgeSlots);
    this.edgeCount = new Uint32Array(this.edgeSlots);
    this.edgeSameEvent = new Uint32Array(this.edgeSlots);
    this.edgeSameSide = new Uint32Array(this.edgeSlots);
    this.edgeLagSumMs = new Float64Array(this.edgeSlots);
    this.edgeKeyTouch = new Uint32Array(this.edgeSlots);
    this.edgeScoreBps = new Uint32Array(this.edgeSlots);

    this.topSlots = new Uint32Array(this.topK);
    this.topScores = new Uint32Array(this.topK);

    this.parent = new Int32Array(maxCustomers);
    this.unionSize = new Uint32Array(maxCustomers);
    this.ringIdByCustomer = new Uint32Array(maxCustomers);
    this.ringMembers = new Uint32Array(maxCustomers + 1);
    this.ringScoreBps = new Float64Array(maxCustomers + 1);
  }

  public appendTicket(
    customerRow: number,
    placedAtEpochMs: number,
    keyNumber: number,
    eventKey32: number,
    marketKey32: number,
    sideCode: number,
    lineHundredths: number,
    ticketKey32: number,
  ): number {
    if (
      !Number.isInteger(customerRow) ||
      customerRow < 0 ||
      customerRow >= this.profile.length
    ) {
      throw new RangeError(`ticket customerRow out of range: ${customerRow}`);
    }
    return this.tickets.append(
      customerRow,
      placedAtEpochMs,
      keyNumber,
      eventKey32,
      marketKey32,
      sideCode,
      lineHundredths,
      ticketKey32,
    );
  }

  /**
   * Score all customer pairs that co-occur on the same event/market/key number within the window.
   * Returns the number of top-K edges; call `edgeAt(i)` for each.
   */
  public score(): number {
    this.topCount = 0;
    this.edgeTruncated = false;
    this.edgeRowA.fill(0);
    this.edgeRowB.fill(0);
    this.edgeCount.fill(0);
    this.edgeSameEvent.fill(0);
    this.edgeSameSide.fill(0);
    this.edgeLagSumMs.fill(0);
    this.edgeKeyTouch.fill(0);
    this.edgeScoreBps.fill(0);
    this.topSlots.fill(0);
    this.topScores.fill(0);

    const totalTickets = this.tickets.length;
    for (let i = 0; i < totalTickets; i += 1) this.ticketOrder[i] = i;
    this.sortTicketOrder(totalTickets);

    const windowMs = this.options.windowMs;
    for (let i = 0; i < totalTickets; i += 1) {
      const a = this.ticketOrder[i]!;
      const timeA = this.tickets.placedAtMs[a]!;
      const customerA = this.tickets.customerRow[a]!;
      const keyA = this.tickets.keyNumber[a]!;
      if (keyA === 0) continue;
      const eventA = this.tickets.eventKey32[a]!;
      const marketA = this.tickets.marketKey32[a]!;
      const sideA = this.tickets.sideCode[a]!;
      const keyBit = keyNumberBit(keyA);

      for (let j = i + 1; j < totalTickets; j += 1) {
        const b = this.ticketOrder[j]!;
        const timeB = this.tickets.placedAtMs[b]!;
        if (timeB - timeA > windowMs) break;
        const customerB = this.tickets.customerRow[b]!;
        if (customerB === customerA) continue;
        if (this.tickets.keyNumber[b] !== keyA) continue;
        const sameEvent = this.tickets.eventKey32[b] === eventA;
        if (this.options.requireSameEvent && !sameEvent) continue;
        if (
          this.options.requireSameMarket &&
          this.tickets.marketKey32[b] !== marketA
        ) {
          continue;
        }
        const sameSide = this.tickets.sideCode[b] === sideA;
        if (this.options.requireSameSide && !sameSide) continue;
        this.accumulateEdge(
          customerA,
          customerB,
          timeB - timeA,
          sameEvent,
          sameSide,
          keyBit,
        );
      }
    }

    const minCount = this.options.minCoOccurrences;
    const minSameEvent = this.options.minSameEventOccurrences;
    for (let slot = 0; slot < this.edgeSlots; slot += 1) {
      const count = this.edgeCount[slot]!;
      if (count === 0 || count < minCount) continue;
      if (this.edgeSameEvent[slot]! < minSameEvent) continue;
      const rowA = this.edgeRowA[slot]! - 1;
      const rowB = this.edgeRowB[slot]! - 1;
      const profileScore = this.profileSimilarity(rowA, rowB);
      if (profileScore < this.options.minProfileSimilarity) continue;
      const keyScore = this.keySimilarity(rowA, rowB);
      const temporalScore = this.temporalSimilarity(
        rowA,
        rowB,
        count,
        this.edgeLagSumMs[slot]!,
      );
      const total =
        (temporalScore * this.options.temporalWeight +
          keyScore * this.options.keyWeight +
          profileScore * this.options.profileWeight) /
        this.options.weightSum;
      if (total < this.options.minScore) continue;
      const scoreBps = Math.round(clamp01(total) * 10_000);
      this.edgeScoreBps[slot] = scoreBps;
      this.insertTop(slot, scoreBps);
    }
    return this.topCount;
  }

  /** Reused view; copy immediately if retaining. */
  public edgeAt(index: number): SyndicateRingEdge {
    if (!Number.isInteger(index) || index < 0 || index >= this.topCount) {
      throw new RangeError(`edgeAt index out of range: ${index}`);
    }
    const slot = this.topSlots[index]!;
    const count = this.edgeCount[slot]!;
    this.edgeView.customerRowA = this.edgeRowA[slot]! - 1;
    this.edgeView.customerRowB = this.edgeRowB[slot]! - 1;
    this.edgeView.scoreBps = this.edgeScoreBps[slot]!;
    this.edgeView.coOccurrences = count;
    this.edgeView.sameEventCount = this.edgeSameEvent[slot]!;
    this.edgeView.sameSideCount = this.edgeSameSide[slot]!;
    this.edgeView.avgLagMs = count > 0 ? this.edgeLagSumMs[slot]! / count : 0;
    this.edgeView.profileScoreBps = Math.round(
      this.profileSimilarity(
        this.edgeView.customerRowA,
        this.edgeView.customerRowB,
      ) * 10_000,
    );
    this.edgeView.keyScoreBps = Math.round(
      this.keySimilarity(
        this.edgeView.customerRowA,
        this.edgeView.customerRowB,
      ) * 10_000,
    );
    this.edgeView.temporalScoreBps = Math.round(
      this.temporalSimilarity(
        this.edgeView.customerRowA,
        this.edgeView.customerRowB,
        count,
        this.edgeLagSumMs[slot]!,
      ) * 10_000,
    );
    this.edgeView.keyTouchMask = this.edgeKeyTouch[slot]!;
    return this.edgeView;
  }

  /**
   * Union-find over scored edges. A component is a ring when it has at least `minMembers` customers.
   * Returns the ring count; use `ringIdOf`, `ringSizeOf`, `ringScoreBpsOf`, or `readRing`.
   */
  public detectRings(minMembers = 3, minScoreBps = 0): number {
    const n = this.profile.length;
    for (let i = 0; i < n; i += 1) {
      this.parent[i] = i;
      this.unionSize[i] = 1;
      this.ringIdByCustomer[i] = 0;
    }
    this.ringMembers.fill(0);
    this.ringScoreBps.fill(0);
    this.ringCount = 0;

    for (let slot = 0; slot < this.edgeSlots; slot += 1) {
      if (this.edgeCount[slot] === 0) continue;
      if (this.edgeScoreBps[slot]! < minScoreBps) continue;
      this.unionRows(this.edgeRowA[slot]! - 1, this.edgeRowB[slot]! - 1);
    }

    for (let row = 0; row < n; row += 1) {
      if (this.findRoot(row) !== row) continue;
      if (this.unionSize[row]! < minMembers) continue;
      this.ringCount += 1;
      this.ringIdByCustomer[row] = this.ringCount;
      this.ringMembers[this.ringCount] = this.unionSize[row]!;
    }
    for (let row = 0; row < n; row += 1) {
      const root = this.findRoot(row);
      if (root !== row && this.ringIdByCustomer[root] !== 0) {
        this.ringIdByCustomer[row] = this.ringIdByCustomer[root]!;
      }
    }
    for (let slot = 0; slot < this.edgeSlots; slot += 1) {
      if (this.edgeCount[slot] === 0) continue;
      if (this.edgeScoreBps[slot]! < minScoreBps) continue;
      const root = this.findRoot(this.edgeRowA[slot]! - 1);
      const ringId = this.ringIdByCustomer[root]!;
      if (ringId !== 0) {
        this.ringScoreBps[ringId] =
          this.ringScoreBps[ringId]! + this.edgeScoreBps[slot]!;
      }
    }
    return this.ringCount;
  }

  public ringIdOf(customerRow: number): number {
    if (
      !Number.isInteger(customerRow) ||
      customerRow < 0 ||
      customerRow >= this.profile.length
    ) {
      return 0;
    }
    return this.ringIdByCustomer[customerRow]!;
  }

  public ringSizeOf(ringId: number): number {
    if (!Number.isInteger(ringId) || ringId < 1 || ringId > this.ringCount) {
      return 0;
    }
    return this.ringMembers[ringId]!;
  }

  public ringScoreBpsOf(ringId: number): number {
    if (!Number.isInteger(ringId) || ringId < 1 || ringId > this.ringCount) {
      return 0;
    }
    return Math.round(this.ringScoreBps[ringId]!);
  }

  /** Reused view; `index` is 0-based, `ringId` is 1-based. */
  public readRing(index: number): SyndicateRingComponent {
    if (!Number.isInteger(index) || index < 0 || index >= this.ringCount) {
      throw new RangeError(`readRing index out of range: ${index}`);
    }
    const ringId = index + 1;
    this.ringView.ringId = ringId;
    this.ringView.memberCount = this.ringMembers[ringId]!;
    this.ringView.totalEdgeScoreBps = Math.round(this.ringScoreBps[ringId]!);
    return this.ringView;
  }

  private accumulateEdge(
    customerA: number,
    customerB: number,
    lagMs: number,
    sameEvent: boolean,
    sameSide: boolean,
    keyBit: number,
  ): void {
    const lo = customerA < customerB ? customerA : customerB;
    const hi = customerA < customerB ? customerB : customerA;
    let slot =
      (Math.imul(lo + 1, 0x9e3779b1) ^ Math.imul(hi + 1, 0x85ebca6b)) &
      this.edgeMask;
    for (let probe = 0; probe <= this.edgeMask; probe += 1) {
      const storedA = this.edgeRowA[slot]!;
      if (storedA === 0) {
        this.edgeRowA[slot] = lo + 1;
        this.edgeRowB[slot] = hi + 1;
        this.edgeCount[slot] = 1;
        this.edgeSameEvent[slot] = sameEvent ? 1 : 0;
        this.edgeSameSide[slot] = sameSide ? 1 : 0;
        this.edgeLagSumMs[slot] = lagMs;
        this.edgeKeyTouch[slot] = keyBit;
        return;
      }
      if (storedA === lo + 1 && this.edgeRowB[slot] === hi + 1) {
        this.edgeCount[slot] = this.edgeCount[slot]! + 1;
        if (sameEvent) {
          this.edgeSameEvent[slot] = this.edgeSameEvent[slot]! + 1;
        }
        if (sameSide) {
          this.edgeSameSide[slot] = this.edgeSameSide[slot]! + 1;
        }
        this.edgeLagSumMs[slot] = this.edgeLagSumMs[slot]! + lagMs;
        this.edgeKeyTouch[slot] = this.edgeKeyTouch[slot]! | keyBit;
        return;
      }
      slot = (slot + 1) & this.edgeMask;
    }
    this.edgeTruncated = true;
  }

  private profileSimilarity(rowA: number, rowB: number): number {
    const ratio =
      1 -
      Math.min(
        1,
        Math.abs(
          this.profile.keyNumberBuyRatioBps[rowA]! -
            this.profile.keyNumberBuyRatioBps[rowB]!,
        ) / 10_000,
      );
    const rateA = this.onKeyRate(rowA);
    const rateB = this.onKeyRate(rowB);
    const onKey = 1 - Math.min(1, Math.abs(rateA - rateB));
    const price =
      1 -
      Math.min(
        1,
        Math.abs(
          this.profile.avgPriceVsCloseCents[rowA]! -
            this.profile.avgPriceVsCloseCents[rowB]!,
        ) / this.options.priceDeltaScaleCents,
      );
    const sharp =
      1 -
      Math.min(
        1,
        Math.abs(
          this.profile.sharpScoreBps[rowA]! - this.profile.sharpScoreBps[rowB]!,
        ) / 10_000,
      );
    const clv =
      1 -
      Math.min(
        1,
        Math.abs(this.profile.clvBps[rowA]! - this.profile.clvBps[rowB]!) /
          2_000,
      );
    const churn =
      1 -
      Math.min(
        1,
        Math.abs(
          this.profile.churnHazardBps[rowA]! -
            this.profile.churnHazardBps[rowB]!,
        ) / 10_000,
      );
    const touchA = this.profile.keyTouchMask[rowA]!;
    const touchB = this.profile.keyTouchMask[rowB]!;
    const union = touchA | touchB;
    const touch =
      union === 0 ? 0 : popcount32(touchA & touchB) / popcount32(union);
    const archetypeA = this.profile.archetypeCode[rowA]!;
    const archetypeB = this.profile.archetypeCode[rowB]!;
    const archetype =
      archetypeA !== ARCHETYPE_UNKNOWN && archetypeA === archetypeB ? 1 : 0;

    return clamp01(
      ratio * 0.3 +
        onKey * 0.15 +
        price * 0.15 +
        sharp * 0.1 +
        clv * 0.1 +
        churn * 0.05 +
        touch * 0.1 +
        archetype * 0.05,
    );
  }

  private onKeyRate(row: number): number {
    const total = this.profile.totalSpreadCount[row]!;
    return total > 0 ? this.profile.onKeySpreadCount[row]! / total : 0;
  }

  private keySimilarity(rowA: number, rowB: number): number {
    const touchA = this.profile.keyTouchMask[rowA]!;
    const touchB = this.profile.keyTouchMask[rowB]!;
    const union = touchA | touchB;
    const jaccard =
      union === 0 ? 0 : popcount32(touchA & touchB) / popcount32(union);
    // Every accumulated edge already matched the key number; overlap adds confidence.
    return clamp01(0.6 + 0.4 * jaccard);
  }

  private temporalSimilarity(
    rowA: number,
    rowB: number,
    coOccurrences: number,
    lagSumMs: number,
  ): number {
    const minTickets = Math.min(
      this.profile.ticketCount[rowA]!,
      this.profile.ticketCount[rowB]!,
    );
    const coRate = minTickets > 0 ? Math.min(1, coOccurrences / minTickets) : 0;
    const avgLag =
      coOccurrences > 0 ? lagSumMs / coOccurrences : this.options.windowMs;
    const tightness = 1 - Math.min(1, avgLag / this.options.windowMs);
    return clamp01(coRate * 0.65 + tightness * 0.35);
  }

  private insertTop(slot: number, scoreBps: number): void {
    if (this.topCount < this.topK) {
      let position = this.topCount;
      while (position > 0 && this.topScores[position - 1]! < scoreBps) {
        this.topScores[position] = this.topScores[position - 1]!;
        this.topSlots[position] = this.topSlots[position - 1]!;
        position -= 1;
      }
      this.topScores[position] = scoreBps;
      this.topSlots[position] = slot;
      this.topCount += 1;
      return;
    }
    if (scoreBps <= this.topScores[this.topK - 1]!) return;
    let position = this.topK - 1;
    while (position > 0 && this.topScores[position - 1]! < scoreBps) {
      this.topScores[position] = this.topScores[position - 1]!;
      this.topSlots[position] = this.topSlots[position - 1]!;
      position -= 1;
    }
    this.topScores[position] = scoreBps;
    this.topSlots[position] = slot;
  }

  private findRoot(row: number): number {
    let root = row;
    while (this.parent[root] !== root) root = this.parent[root]!;
    let cursor = row;
    while (this.parent[cursor] !== root) {
      const next = this.parent[cursor]!;
      this.parent[cursor] = root;
      cursor = next;
    }
    return root;
  }

  private unionRows(a: number, b: number): void {
    let rootA = this.findRoot(a);
    let rootB = this.findRoot(b);
    if (rootA === rootB) return;
    if (this.unionSize[rootA]! < this.unionSize[rootB]!) {
      const swap = rootA;
      rootA = rootB;
      rootB = swap;
    }
    this.parent[rootB] = rootA;
    this.unionSize[rootA] = this.unionSize[rootA]! + this.unionSize[rootB]!;
  }

  private siftDown(
    order: Uint32Array,
    times: Float64Array,
    start: number,
    end: number,
  ): void {
    let root = start;
    while (root * 2 + 1 < end) {
      let child = root * 2 + 1;
      if (
        child + 1 < end &&
        times[order[child + 1]!]! > times[order[child]!]!
      ) {
        child += 1;
      }
      if (times[order[root]!]! >= times[order[child]!]!) return;
      const swap = order[root]!;
      order[root] = order[child]!;
      order[child] = swap;
      root = child;
    }
  }

  /** In-place heapsort of ticket indices by placedAt; no scratch array or comparator closure. */
  private sortTicketOrder(count: number): void {
    const order = this.ticketOrder;
    const times = this.tickets.placedAtMs;
    for (let start = (count - 2) >> 1; start >= 0; start -= 1) {
      this.siftDown(order, times, start, count);
    }
    for (let end = count - 1; end > 0; end -= 1) {
      const swap = order[0]!;
      order[0] = order[end]!;
      order[end] = swap;
      this.siftDown(order, times, 0, end);
    }
  }
}
