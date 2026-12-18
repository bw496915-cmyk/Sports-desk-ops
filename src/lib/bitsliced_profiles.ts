/**
 * @file src/lib/bitsliced_profiles.ts
 * @description Branchless bit-sliced LUT schema and hot-path evaluator (`Math.clz32`-ready
 * `DomainMask32<D>`) across Fantasy402 (`1`), GSLIVE (`2`), and Prediction Market (`3`) domains.
 */

import {
  type DomainMask32,
  type ProfileDomainTag,
  brandDomainMask32,
} from "./profile_types.ts";

export const DOMAIN_NONE = 0 as const;
export const DOMAIN_FANTASY_402 = 1 as const;
export const DOMAIN_GSLIVE = 2 as const;
export const DOMAIN_PREDICTION_MARKET = 3 as const;
export const DOMAIN_COUNT = 4 as const;

export type ActiveDomainCode =
  | typeof DOMAIN_FANTASY_402
  | typeof DOMAIN_GSLIVE
  | typeof DOMAIN_PREDICTION_MARKET;

export const MAX_PROFILES_PER_DOMAIN = 32 as const;
export const CHANNEL_LUT_SIZE = 16 as const;
export const STAT_CAT_LUT_SIZE = 16 as const;
export const PROP_SCOPE_LUT_SIZE = 8 as const;
export const ORACLE_TIER_LUT_SIZE = 4 as const;
export const MKT_BITS_COUNT = 8 as const;
export const RISK_FLAG_BITS_COUNT = 16 as const;

const CHANNEL_SHIFT = 4 as const;
const STAT_SHIFT = 4 as const;
const SCOPE_SHIFT = 3 as const;
const ORACLE_SHIFT = 2 as const;
const MKT_SHIFT = 3 as const;
const FLAG_SHIFT = 4 as const;
const DOMAIN_SLOT_SHIFT = 5 as const;
const MSB_BIT_INDEX = 31 as const;
const DEFAULT_MAX_CV_PERMILLE = 65535 as const;

export interface BitSlicedDomainTables {
  readonly domainValidMask32: Uint32Array;
  readonly channelAllowLut32: Uint32Array;
  readonly statCatAllowLut32: Uint32Array;
  readonly propScopeAllowLut32: Uint32Array;
  readonly oracleTierAllowLut32: Uint32Array;
  readonly mktNotRequiredLut32: Uint32Array;
  readonly mktNotForbiddenLut32: Uint32Array;
  readonly flagNotRequiredLut32: Uint32Array;
  readonly profileNumberCol: Uint16Array;
  readonly partnerIdFilterCol: Uint16Array;
  readonly minTicketsCol: Uint16Array;
  readonly minClvBpsCol: Int16Array;
  readonly maxCvPermilleCol: Uint16Array;
  readonly delayTierCol: Uint8Array;
  readonly maxToWinCentsCol: Uint32Array;
}

export interface BitSlicedEvalInput {
  readonly channelId: number;
  readonly marketClassMask: number;
  readonly statCatId?: number;
  readonly propScopeId?: number;
  readonly oracleTierId?: number;
  readonly riskFlagsMask?: number;
  readonly partnerId?: number;
  readonly ticketCount?: number;
  readonly avgClvBps?: number | null;
  readonly targetWinCvPermille?: number | null;
}

/**
 * Evaluates all bit-sliced predicates with branchless bitwise `&` across the LUTs,
 * then prunes scalar threshold misses (`partner_id`, `min_tickets`, `min_clv_bps`,
 * `max_target_win_cv_permille`) in set-bit order without heap allocation.
 */
export function evaluateBitSlicedDomainMask32<D extends ProfileDomainTag>(
  domain: D,
  tables: BitSlicedDomainTables,
  domainCode: ActiveDomainCode,
  input: BitSlicedEvalInput,
): DomainMask32<D> {
  if (
    input.channelId < 0 ||
    input.channelId >= CHANNEL_LUT_SIZE ||
    (input.statCatId !== undefined &&
      (input.statCatId < 0 || input.statCatId >= STAT_CAT_LUT_SIZE)) ||
    (input.propScopeId !== undefined &&
      (input.propScopeId < 0 || input.propScopeId >= PROP_SCOPE_LUT_SIZE)) ||
    (input.oracleTierId !== undefined &&
      (input.oracleTierId < 0 || input.oracleTierId >= ORACLE_TIER_LUT_SIZE))
  ) {
    return brandDomainMask32(domain, 0);
  }

  let mask =
    ((tables.domainValidMask32[domainCode] ?? 0) &
      (tables.channelAllowLut32[
        (domainCode << CHANNEL_SHIFT) | input.channelId
      ] ?? 0)) >>>
    0;

  if (input.statCatId !== undefined) {
    mask =
      (mask &
        (tables.statCatAllowLut32[
          (domainCode << STAT_SHIFT) | input.statCatId
        ] ?? 0)) >>>
      0;
  }
  if (input.propScopeId !== undefined) {
    mask =
      (mask &
        (tables.propScopeAllowLut32[
          (domainCode << SCOPE_SHIFT) | input.propScopeId
        ] ?? 0)) >>>
      0;
  }
  if (input.oracleTierId !== undefined) {
    mask =
      (mask &
        (tables.oracleTierAllowLut32[
          (domainCode << ORACLE_SHIFT) | input.oracleTierId
        ] ?? 0)) >>>
      0;
  }

  const mktBase = domainCode << MKT_SHIFT;
  const byteMkt = input.marketClassMask & 0xff;
  for (let b = 0; b < MKT_BITS_COUNT; b++) {
    if (((byteMkt >>> b) & 1) === 0) {
      mask = (mask & (tables.mktNotRequiredLut32[mktBase + b] ?? 0)) >>> 0;
    } else {
      mask = (mask & (tables.mktNotForbiddenLut32[mktBase + b] ?? 0)) >>> 0;
    }
  }

  const flagBase = domainCode << FLAG_SHIFT;
  const riskFlags = (input.riskFlagsMask ?? 0) >>> 0;
  for (let f = 0; f < RISK_FLAG_BITS_COUNT; f++) {
    if (((riskFlags >>> f) & 1) === 0) {
      mask = (mask & (tables.flagNotRequiredLut32[flagBase + f] ?? 0)) >>> 0;
    }
  }

  if (mask === 0) {
    return brandDomainMask32(domain, 0);
  }

  // Scalar threshold filtering across remaining candidate bits
  const slotBase = domainCode << DOMAIN_SLOT_SHIFT;
  let remaining = mask;
  while (remaining !== 0) {
    const bitIdx = MSB_BIT_INDEX - Math.clz32(remaining);
    const bitMask = (1 << bitIdx) >>> 0;
    remaining = (remaining & ~bitMask) >>> 0;

    const slot = slotBase + bitIdx;
    const reqPartner = tables.partnerIdFilterCol[slot] ?? 0;
    if (
      reqPartner !== 0 &&
      input.partnerId !== undefined &&
      input.partnerId !== reqPartner
    ) {
      mask = (mask & ~bitMask) >>> 0;
      continue;
    }
    if (
      input.ticketCount !== undefined &&
      input.ticketCount < (tables.minTicketsCol[slot] ?? 0)
    ) {
      mask = (mask & ~bitMask) >>> 0;
      continue;
    }
    if (
      input.avgClvBps !== undefined &&
      input.avgClvBps !== null &&
      input.avgClvBps < (tables.minClvBpsCol[slot] ?? 0)
    ) {
      mask = (mask & ~bitMask) >>> 0;
      continue;
    }
    const maxCv = tables.maxCvPermilleCol[slot] ?? DEFAULT_MAX_CV_PERMILLE;
    if (
      maxCv !== DEFAULT_MAX_CV_PERMILLE &&
      input.targetWinCvPermille !== undefined &&
      input.targetWinCvPermille !== null &&
      input.targetWinCvPermille > maxCv
    ) {
      mask = (mask & ~bitMask) >>> 0;
    }
  }

  return brandDomainMask32(domain, mask);
}
