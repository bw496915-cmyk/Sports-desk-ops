/**
 * @file src/lib/market_code_resolver.ts
 * @description Zero-allocation 32-bit market header resolver for Partner 118 (GSLIVE / GSBUILDER)
 * and Fantasy402 headers: width-derived bit packing, whitespace-invariant FNV-1a byte hashing,
 * disambiguated PPM catalog LUT lookup, core picker aliases, and unmapped-header quarantine.
 */

export const RES_PPM_ID_BITS = 16 as const;
export const RES_STAT_BITS = 8 as const;
export const RES_KIND_BITS = 4 as const;
export const RES_DOMAIN_BITS = 2 as const;
export const RES_STATUS_BITS = 2 as const;

export const RES_PPM_ID_SHIFT = 0 as const;
export const RES_STAT_SHIFT = RES_PPM_ID_SHIFT + RES_PPM_ID_BITS; // 16
export const RES_KIND_SHIFT = RES_STAT_SHIFT + RES_STAT_BITS; // 24
export const RES_DOMAIN_SHIFT = RES_KIND_SHIFT + RES_KIND_BITS; // 28
export const RES_STATUS_SHIFT = RES_DOMAIN_SHIFT + RES_DOMAIN_BITS; // 30

export const RES_PPM_ID_MASK = (1 << RES_PPM_ID_BITS) - 1; // 0xffff
export const RES_STAT_MASK = (1 << RES_STAT_BITS) - 1; // 0xff
export const RES_KIND_MASK = (1 << RES_KIND_BITS) - 1; // 0x0f
export const RES_DOMAIN_MASK = (1 << RES_DOMAIN_BITS) - 1; // 0x03
export const RES_STATUS_MASK = (1 << RES_STATUS_BITS) - 1; // 0x03

export const STATUS_UNMAPPED_UNKNOWN = 0 as const;
export const STATUS_SENTINEL_EMPTY = 1 as const;
export const STATUS_PATTERN_NORMALIZED = 2 as const;
export const STATUS_EXACT_CATALOG = 3 as const;

export const KIND_UNKNOWN = 0 as const;
export const KIND_SPREAD = 1 as const;
export const KIND_MONEYLINE = 2 as const;
export const KIND_TOTAL = 3 as const;
export const KIND_TEAM_TOTAL = 4 as const;
export const KIND_PARLAY = 5 as const;
export const KIND_TEASER = 6 as const;
export const KIND_LIVE_INPLAY = 7 as const;
export const KIND_PLAYER_PROP = 8 as const;
export const KIND_MICRO_MARKET = 9 as const;
export const KIND_CONTEST_PROP = 10 as const;

export const DOMAIN_UNKNOWN = 0 as const;
export const DOMAIN_FANTASY_402 = 1 as const;
export const DOMAIN_PARTNER_118 = 2 as const;
export const DOMAIN_PM = 3 as const;

const FNV1A_OFFSET_32 = 0x811c9dc5 as const;
const FNV1A_PRIME_32 = 0x01000193 as const;
const ASCII_UPPER_A = 0x41 as const;
const ASCII_UPPER_Z = 0x5a as const;
const ASCII_CASE_FOLD = 0x20 as const;
const ASCII_SPACE = 0x20 as const;

const TEAM_TOTAL_SUFFIX = " team total" as const;

export interface MarketLutEntry {
  readonly ppmId: number;
  readonly kind4: number;
  readonly statCat8: number;
  readonly isPlayerProp?: boolean | undefined;
  readonly isOutright?: boolean | undefined;
}

export interface PpmCatalogLutInput {
  readonly id: number;
  readonly shortName: string;
  readonly name: string;
  readonly kind4: number;
  readonly statCat8: number;
  readonly isPlayerProp?: boolean | undefined;
  readonly isOutright?: boolean | undefined;
  readonly isDestroyed?: boolean | undefined;
}

export interface MarketResolutionContext {
  readonly domain2: number;
  readonly isSentinelBlocked: boolean;
  readonly channel: string;
  readonly rawWagerType: string;
  readonly isFirstLeg: boolean;
  readonly riskCents: bigint;
  readonly isPlayerProp?: boolean | undefined;
}

export interface MarketResolutionLut {
  readonly generalByHash: ReadonlyMap<number, MarketLutEntry>;
  readonly playerPropByHash: ReadonlyMap<number, MarketLutEntry>;
}

export function packMarketResolution32(
  status2: number,
  domain2: number,
  kind4: number,
  statCat8: number,
  ppmMarketId16: number,
): number {
  return (
    (((status2 & RES_STATUS_MASK) << RES_STATUS_SHIFT) |
      ((domain2 & RES_DOMAIN_MASK) << RES_DOMAIN_SHIFT) |
      ((kind4 & RES_KIND_MASK) << RES_KIND_SHIFT) |
      ((statCat8 & RES_STAT_MASK) << RES_STAT_SHIFT) |
      (ppmMarketId16 & RES_PPM_ID_MASK)) >>>
    0
  );
}

export function unpackResolutionStatus(word32: number): number {
  return (word32 >>> RES_STATUS_SHIFT) & RES_STATUS_MASK;
}

export function unpackResolutionDomain(word32: number): number {
  return (word32 >>> RES_DOMAIN_SHIFT) & RES_DOMAIN_MASK;
}

export function unpackResolutionKind(word32: number): number {
  return (word32 >>> RES_KIND_SHIFT) & RES_KIND_MASK;
}

export function unpackResolutionStatCat(word32: number): number {
  return (word32 >>> RES_STAT_SHIFT) & RES_STAT_MASK;
}

export function unpackResolutionPpmId(word32: number): number {
  return (word32 >>> RES_PPM_ID_SHIFT) & RES_PPM_ID_MASK;
}

/**
 * Case-folded, leading/trailing-trimmed, whitespace-collapsed FNV-1a 32-bit hash over UTF-8 bytes (`0B` allocation).
 */
export function hashNormalizedLabelBytes(
  buf: Uint8Array,
  start: number,
  end: number,
): number {
  let left = start;
  let right = end;
  while (left < right && (buf[left] ?? 0) <= ASCII_SPACE) left++;
  while (right > left && (buf[right - 1] ?? 0) <= ASCII_SPACE) right--;

  let h: number = FNV1A_OFFSET_32;
  let prevSpace = true;

  for (let i = left; i < right; i++) {
    let b = buf[i] ?? 0;
    if (b <= ASCII_SPACE) {
      if (!prevSpace) {
        h ^= ASCII_SPACE;
        h = Math.imul(h, FNV1A_PRIME_32);
        prevSpace = true;
      }
      continue;
    }
    prevSpace = false;
    if (b >= ASCII_UPPER_A && b <= ASCII_UPPER_Z) {
      b |= ASCII_CASE_FOLD;
    }
    h ^= b;
    h = Math.imul(h, FNV1A_PRIME_32);
  }

  return h >>> 0 || 1;
}

/**
 * Hashes a string using `scratchBuf` (`0B` fast path) and falls back cleanly on buffer overflow
 * so long headers are never silently prefix-truncated.
 */
export function hashNormalizedLabelString(
  label: string,
  scratchBuf: Uint8Array,
  encoder: TextEncoder,
): number {
  const { read, written } = encoder.encodeInto(label, scratchBuf);
  if (read === label.length) {
    return hashNormalizedLabelBytes(scratchBuf, 0, written);
  }
  const fullBytes = encoder.encode(label);
  return hashNormalizedLabelBytes(fullBytes, 0, fullBytes.byteLength);
}

const CORE_PICKER_ALIASES: ReadonlyArray<readonly [string, MarketLutEntry]> = [
  ["winner (2 way)", { ppmId: 3, kind4: KIND_MONEYLINE, statCat8: 0 }],
  ["winner (3 way)", { ppmId: 1, kind4: KIND_MONEYLINE, statCat8: 0 }],
  ["game winner", { ppmId: 3, kind4: KIND_MONEYLINE, statCat8: 0 }],
  ["money line", { ppmId: 3, kind4: KIND_MONEYLINE, statCat8: 0 }],
  ["point spread", { ppmId: 6, kind4: KIND_SPREAD, statCat8: 0 }],
  ["game spread", { ppmId: 6, kind4: KIND_SPREAD, statCat8: 0 }],
  ["set spread", { ppmId: 71, kind4: KIND_SPREAD, statCat8: 0 }],
  ["total", { ppmId: 5, kind4: KIND_TOTAL, statCat8: 0 }],
];

/**
 * Builds disambiguated general + player-prop FNV-1a lookup tables from PPM catalog rows
 * and Fantasy402/GSLIVE core picker aliases, skipping `isDestroyed` tombstones.
 */
export function buildMarketResolutionLut(
  entries: readonly PpmCatalogLutInput[],
  scratchBuf: Uint8Array = new Uint8Array(512),
  encoder: TextEncoder = new TextEncoder(),
): MarketResolutionLut {
  const general = new Map<number, MarketLutEntry>();
  const playerProp = new Map<number, MarketLutEntry>();

  for (const [alias, target] of CORE_PICKER_ALIASES) {
    const h = hashNormalizedLabelString(alias, scratchBuf, encoder);
    general.set(h, target);
  }

  for (let i = 0; i < entries.length; i++) {
    const row = entries[i];
    if (!row || row.isDestroyed) continue;

    const lutEntry: MarketLutEntry = {
      ppmId: row.id,
      kind4: row.kind4,
      statCat8: row.statCat8,
      isPlayerProp: row.isPlayerProp,
      isOutright: row.isOutright,
    };

    const nameHash = hashNormalizedLabelString(row.name, scratchBuf, encoder);
    const shortHash = hashNormalizedLabelString(
      row.shortName,
      scratchBuf,
      encoder,
    );

    if (row.isPlayerProp) {
      if (!playerProp.has(nameHash)) playerProp.set(nameHash, lutEntry);
      if (!playerProp.has(shortHash)) playerProp.set(shortHash, lutEntry);
    } else if (!row.isOutright) {
      if (!general.has(nameHash)) general.set(nameHash, lutEntry);
      if (!general.has(shortHash)) general.set(shortHash, lutEntry);
    } else {
      // Outrights fill general only if no non-outright market owns that label
      if (!general.has(nameHash)) general.set(nameHash, lutEntry);
      if (!general.has(shortHash)) general.set(shortHash, lutEntry);
    }
  }

  return { generalByHash: general, playerPropByHash: playerProp };
}

export interface UnknownMarketBucket {
  readonly labelHash32: number;
  readonly sampleChannel: string;
  readonly sampleRawWagerType: string;
  readonly sampleHeader: string;
  ticketCount: number;
  legCount: number;
  riskCents: bigint;
}

/**
 * Collects every unmapped or undefined market header encountered during ingest
 * so operators see exact ticket/stake impact rather than silent `"unknown"` buckets.
 */
export class UnknownMarketCollector {
  private readonly buckets = new Map<number, UnknownMarketBucket>();

  record(
    labelHash32: number,
    channel: string,
    rawWagerType: string,
    headerSlice: string,
    isFirstLegOfTicket: boolean,
    riskCents: bigint,
  ): void {
    let entry = this.buckets.get(labelHash32);
    if (entry === undefined) {
      entry = {
        labelHash32,
        sampleChannel: channel,
        sampleRawWagerType: rawWagerType,
        sampleHeader: headerSlice.slice(0, 96),
        ticketCount: 0,
        legCount: 0,
        riskCents: 0n,
      };
      this.buckets.set(labelHash32, entry);
    }
    entry.legCount += 1;
    if (isFirstLegOfTicket) {
      entry.ticketCount += 1;
      entry.riskCents += riskCents;
    }
  }

  rankedReport(): UnknownMarketBucket[] {
    return [...this.buckets.values()].sort((a, b) => {
      if (b.ticketCount !== a.ticketCount) {
        return b.ticketCount - a.ticketCount;
      }
      if (b.riskCents > a.riskCents) return 1;
      if (b.riskCents < a.riskCents) return -1;
      return a.labelHash32 - b.labelHash32;
    });
  }
}

/**
 * Resolves a GSLIVE / GSBUILDER market header (`Sport - Event / Period / <Header> / Selection`)
 * against the compiled PPM catalog LUT, falling back to structural suffix rules
 * (e.g. `"Green Bay Packers team total"`) and recording misses in `unknowns`.
 */
export function resolveGsLiveHeaderCode32(
  header: string,
  lut: MarketResolutionLut,
  scratchBuf: Uint8Array,
  encoder: TextEncoder,
  unknowns: UnknownMarketCollector,
  ctx: MarketResolutionContext,
): number {
  const trimmed = header.trim();
  if (ctx.isSentinelBlocked || trimmed.length === 0) {
    return packMarketResolution32(
      STATUS_SENTINEL_EMPTY,
      ctx.domain2,
      KIND_UNKNOWN,
      0,
      0,
    );
  }

  const hash32 = hashNormalizedLabelString(trimmed, scratchBuf, encoder);

  // 1. Disambiguated exact lookup: player-prop context checks playerPropByHash first
  // so e.g. "Total Assists" resolves to 78 (PL_TOTAL_ASSISTS) vs 387 (TOTAL_ASSISTS),
  // and "Total Goals" on a player prop doesn't misroute to 2251 (TOTAL_GOALS_OUTRIGHT).
  if (ctx.isPlayerProp) {
    const propHit = lut.playerPropByHash.get(hash32);
    if (propHit !== undefined) {
      return packMarketResolution32(
        STATUS_EXACT_CATALOG,
        ctx.domain2,
        propHit.kind4,
        propHit.statCat8,
        propHit.ppmId,
      );
    }
  }

  const exact = lut.generalByHash.get(hash32);
  if (exact !== undefined && !(ctx.isPlayerProp && exact.isOutright)) {
    return packMarketResolution32(
      STATUS_EXACT_CATALOG,
      ctx.domain2,
      exact.kind4,
      exact.statCat8,
      exact.ppmId,
    );
  }

  // 2. Pattern normalization for team-embedded headers ("<Team> team total")
  const lower = trimmed.toLowerCase();
  if (
    lower.endsWith(TEAM_TOTAL_SUFFIX) &&
    lower.length > TEAM_TOTAL_SUFFIX.length
  ) {
    return packMarketResolution32(
      STATUS_PATTERN_NORMALIZED,
      ctx.domain2,
      KIND_TEAM_TOTAL,
      0,
      0,
    );
  }

  // 3. Unmapped / newly added upstream market -> quarantine into UnknownMarketCollector
  unknowns.record(
    hash32,
    ctx.channel,
    ctx.rawWagerType,
    trimmed,
    ctx.isFirstLeg,
    ctx.riskCents,
  );
  return packMarketResolution32(
    STATUS_UNMAPPED_UNKNOWN,
    ctx.domain2,
    KIND_UNKNOWN,
    0,
    0,
  );
}
