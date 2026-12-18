/**
 * @file src/lib/profile_types.ts
 * @description 2D domain-branded profile primitives (`DomainProfileCode<D>`, `DomainProfileNumber<D>`,
 * `DomainProfileBitIdx<D>`, `DomainMask32<D>`, `PackedProfileHandle32<D>`), zero-allocation UTF-8
 * byte-span lookup table (`ProfileCodeByteTable<D>`), and TOML manifest contracts.
 */

import type { Brand } from "../../lib/brand.ts";

export type ProfileDomainTag = "F402" | "GSLIVE" | "PM";

export type F402CategoryTag = "REC" | "SENTINEL" | "SHARP" | "CORE";
export type GsliveCategoryTag = "INPLAY" | "MICRO" | "BETBUILDER" | "STANDARD";
export type PmCategoryTag = "ARB" | "MAKER" | "HEDGE" | "SENTINEL";

export type DomainCategoryTag<D extends ProfileDomainTag> = D extends "F402"
  ? F402CategoryTag
  : D extends "GSLIVE"
    ? GsliveCategoryTag
    : D extends "PM"
      ? PmCategoryTag
      : never;

export type DomainProfileCodeLiteral<D extends ProfileDomainTag> =
  `${D}_${DomainCategoryTag<D>}_${string}`;

/** Symbolic TOML/UI profile code constrained to its owning domain and allowed category prefix. */
export type DomainProfileCode<D extends ProfileDomainTag> = Brand<
  DomainProfileCodeLiteral<D>,
  `DomainProfileCode:${D}`
>;

/** Immutable external numeric identifier (`F402: 100..199`, `GSLIVE: 200..299`, `PM: 300..399`). */
export type DomainProfileNumber<D extends ProfileDomainTag> = Brand<
  number,
  `DomainProfileNumber:${D}`
>;

/** Bit position `0..31` inside a domain's 32-bit LUT (`31 - priorityRank`, MSB = rank 0). */
export type DomainProfileBitIdx<D extends ProfileDomainTag> = Brand<
  number,
  `DomainProfileBitIdx:${D}`
>;

/** 32-bit bit-sliced match mask constrained to domain `D`. */
export type DomainMask32<D extends ProfileDomainTag> = Brand<
  number,
  `DomainMask32:${D}`
>;

/** Packed 32/32-bit hot-path handle (`matched1 | domain2 | delay3 | bitIdx5 | cat5 | num16`). */
export type PackedProfileHandle32<D extends ProfileDomainTag> = Brand<
  number,
  `PackedProfileHandle32:${D}`
>;

export type F402ProfileHandle32 = PackedProfileHandle32<"F402">;
export type GSLiveProfileHandle32 = PackedProfileHandle32<"GSLIVE">;
export type PmProfileHandle32 = PackedProfileHandle32<"PM">;

export interface DomainUint32Column<H extends number> extends Uint32Array {
  [index: number]: H;
}

/** Bottom-branded unmatched sentinel handle assignable to `PackedProfileHandle32<D>` without casts. */
export const UNMATCHED_PROFILE_HANDLE = 0 as PackedProfileHandle32<never>;

/** Width-derived 32/32-bit handle layout: matched1 | domain2 | delay3 | bitIdx5 | cat5 | num16 */
export const HANDLE32_NUM_BITS = 16 as const;
export const HANDLE32_CAT_BITS = 5 as const;
export const HANDLE32_BIT_IDX_BITS = 5 as const;
export const HANDLE32_DELAY_BITS = 3 as const;
export const HANDLE32_DOMAIN_BITS = 2 as const;
export const HANDLE32_MATCHED_BITS = 1 as const;

export const HANDLE32_NUM_SHIFT = 0 as const;
export const HANDLE32_CAT_SHIFT = (HANDLE32_NUM_SHIFT +
  HANDLE32_NUM_BITS) as 16;
export const HANDLE32_BIT_IDX_SHIFT = (HANDLE32_CAT_SHIFT +
  HANDLE32_CAT_BITS) as 21;
export const HANDLE32_DELAY_SHIFT = (HANDLE32_BIT_IDX_SHIFT +
  HANDLE32_BIT_IDX_BITS) as 26;
export const HANDLE32_DOMAIN_SHIFT = (HANDLE32_DELAY_SHIFT +
  HANDLE32_DELAY_BITS) as 29;
export const HANDLE32_MATCHED_SHIFT = (HANDLE32_DOMAIN_SHIFT +
  HANDLE32_DOMAIN_BITS) as 31;

export const HANDLE32_NUM_MASK = ((1 << HANDLE32_NUM_BITS) - 1) as 0xffff;
export const HANDLE32_CAT_MASK = ((1 << HANDLE32_CAT_BITS) - 1) as 0x1f;
export const HANDLE32_BIT_IDX_MASK = ((1 << HANDLE32_BIT_IDX_BITS) - 1) as 0x1f;
export const HANDLE32_DELAY_MASK = ((1 << HANDLE32_DELAY_BITS) - 1) as 0x07;
export const HANDLE32_DOMAIN_MASK = ((1 << HANDLE32_DOMAIN_BITS) - 1) as 0x03;
export const HANDLE32_MATCHED_MASK = 1 as const;

export const PROFILE_DOMAIN_NUM_BOUNDS: Record<
  ProfileDomainTag,
  readonly [min: number, max: number]
> = {
  F402: [100, 199],
  GSLIVE: [200, 299],
  PM: [300, 399],
};

export interface DomainProfileRuleToml<
  D extends ProfileDomainTag = ProfileDomainTag,
> {
  readonly id?: number;
  readonly profile_number: number;
  readonly code: DomainProfileCodeLiteral<D> | string;
  readonly priority: number;
  readonly channel_allow: readonly string[];
  readonly required_market_mask: number;
  readonly forbidden_market_mask: number;
  readonly required_flags_mask?: number;
  readonly stat_cat_allow?: readonly string[];
  readonly prop_scope_allow?: readonly string[];
  readonly oracle_tier_allow?: readonly string[];
  readonly partner_id?: number;
  readonly min_tickets: number;
  readonly min_clv_bps: number;
  readonly max_target_win_cv_permille?: number;
  readonly delay_tier: number;
  readonly max_to_win_cents: number;
  readonly action_flags: readonly string[];
}

export interface DomainProfileManifestToml {
  readonly meta: {
    readonly schema_version: number;
    readonly max_profiles_per_domain: number;
  };
  readonly f402: {
    readonly profile: readonly DomainProfileRuleToml<"F402">[];
  };
  readonly gslive: {
    readonly profile: readonly DomainProfileRuleToml<"GSLIVE">[];
  };
  readonly pm?: {
    readonly profile: readonly DomainProfileRuleToml<"PM">[];
  };
}

export interface UnpackedProfileHandle<D extends ProfileDomainTag> {
  readonly matched: boolean;
  readonly domainCode2: number;
  readonly domain: D | ProfileDomainTag | null;
  readonly delayTier: number;
  readonly bitIdx: DomainProfileBitIdx<D>;
  readonly categoryCode5: number;
  readonly profileNumber: DomainProfileNumber<D> | 0;
}

export class ProfileDomainFaultError extends Error {
  public readonly faultCode: string;

  constructor(faultCode: string, detail: string) {
    super(`${faultCode}:${detail}`);
    this.name = "ProfileDomainFaultError";
    this.faultCode = faultCode;
  }
}

const DOMAIN_TAG_TO_CODE2: Record<ProfileDomainTag, 1 | 2 | 3> = {
  F402: 1,
  GSLIVE: 2,
  PM: 3,
};

const CODE2_TO_DOMAIN_TAG: Readonly<Record<number, ProfileDomainTag>> = {
  1: "F402",
  2: "GSLIVE",
  3: "PM",
};

const CATEGORY_CODE5_BY_DOMAIN: Record<
  ProfileDomainTag,
  Readonly<Record<string, number>>
> = {
  F402: {
    REC: 1,
    SENTINEL: 2,
    SHARP: 3,
    CORE: 4,
  },
  GSLIVE: {
    INPLAY: 5,
    MICRO: 6,
    BETBUILDER: 7,
    STANDARD: 8,
  },
  PM: {
    ARB: 9,
    MAKER: 10,
    HEDGE: 11,
    SENTINEL: 12,
  },
};

const CODE_SLUG_RE = /^[A-Z0-9]+(?:_[A-Z0-9]+)*$/;
const TEXT_ENCODER = new TextEncoder();

export function domainTagToCode2(domain: ProfileDomainTag): 1 | 2 | 3 {
  return DOMAIN_TAG_TO_CODE2[domain];
}

export function code2ToDomainTag(code2: number): ProfileDomainTag | null {
  return CODE2_TO_DOMAIN_TAG[code2] ?? null;
}

/**
 * Validates and brands `<DOMAIN>_<CATEGORY>_<SLUG>` and returns its 5-bit category code (`1..12`).
 * Rejects cross-domain prefixes (`ERR_PROFILE_DOMAIN_LEAK`) and unknown categories.
 */
export function parseDomainProfileCode<D extends ProfileDomainTag>(
  domain: D,
  raw: string,
): { readonly code: DomainProfileCode<D>; readonly categoryCode5: number } {
  const trimmed = raw.trim();
  const firstSep = trimmed.indexOf("_");
  if (firstSep <= 0) {
    throw new ProfileDomainFaultError(
      "ERR_PROFILE_DOMAIN_LEAK",
      `domain=${domain}:code=${raw}`,
    );
  }

  const prefix = trimmed.slice(0, firstSep);
  if (prefix !== domain) {
    throw new ProfileDomainFaultError(
      "ERR_PROFILE_DOMAIN_LEAK",
      `expected=${domain}:prefix=${prefix}:code=${raw}`,
    );
  }

  const rest = trimmed.slice(firstSep + 1);
  const secondSep = rest.indexOf("_");
  if (secondSep <= 0) {
    throw new ProfileDomainFaultError(
      "ERR_PROFILE_INVALID_CATEGORY",
      `domain=${domain}:code=${raw}`,
    );
  }

  const category = rest.slice(0, secondSep);
  const slug = rest.slice(secondSep + 1);
  const categoryCode5 = CATEGORY_CODE5_BY_DOMAIN[domain][category];
  if (categoryCode5 === undefined) {
    throw new ProfileDomainFaultError(
      "ERR_PROFILE_INVALID_CATEGORY",
      `domain=${domain}:category=${category}:code=${raw}`,
    );
  }
  if (!CODE_SLUG_RE.test(slug)) {
    throw new ProfileDomainFaultError(
      "ERR_PROFILE_INVALID_SLUG",
      `domain=${domain}:slug=${slug}:code=${raw}`,
    );
  }

  return {
    code: trimmed as DomainProfileCode<D>,
    categoryCode5,
  };
}

/** Validates and brands a disjoint domain profile number (`100..199`, `200..299`, `300..399`). */
export function brandProfileNumber<D extends ProfileDomainTag>(
  domain: D,
  raw: number,
): DomainProfileNumber<D> {
  const [min, max] = PROFILE_DOMAIN_NUM_BOUNDS[domain];
  if (!Number.isInteger(raw) || raw < min || raw > max) {
    throw new ProfileDomainFaultError(
      "ERR_PROFILE_NUMBER_DOMAIN_BOUNDS",
      `domain=${domain}:num=${String(raw)}:expected=${min}..${max}`,
    );
  }
  return raw as DomainProfileNumber<D>;
}

/** Validates and brands a 5-bit priority slot index (`0..31`). */
export function brandProfileBitIdx<D extends ProfileDomainTag>(
  domain: D,
  raw: number,
): DomainProfileBitIdx<D> {
  if (!Number.isInteger(raw) || raw < 0 || raw > HANDLE32_BIT_IDX_MASK) {
    throw new ProfileDomainFaultError(
      "ERR_PROFILE_BIT_IDX_BOUNDS",
      `domain=${domain}:bitIdx=${String(raw)}`,
    );
  }
  return raw as DomainProfileBitIdx<D>;
}

/** Brands a 32-bit candidate mask for domain `D`. */
export function brandDomainMask32<D extends ProfileDomainTag>(
  _domain: D,
  raw: number,
): DomainMask32<D> {
  return (raw >>> 0) as DomainMask32<D>;
}

/** Allocates a domain-handle typed `Uint32Array` column. */
export function createDomainUint32Column<H extends number>(
  length: number,
): DomainUint32Column<H> {
  return new Uint32Array(length) as DomainUint32Column<H>;
}

/**
 * Packs a 32/32-bit hot-path handle:
 * `matched1[31] | domain2[30:29] | delay3[28:26] | bitIdx5[25:21] | cat5[20:16] | num16[15:0]`.
 */
export function packProfileHandle32<D extends ProfileDomainTag>(
  domain: D,
  profileNumber: DomainProfileNumber<D>,
  categoryCode5: number,
  bitIdx: DomainProfileBitIdx<D>,
  delayTier: number,
  matched: boolean,
): PackedProfileHandle32<D> {
  if (
    !Number.isInteger(categoryCode5) ||
    categoryCode5 < 0 ||
    categoryCode5 > HANDLE32_CAT_MASK
  ) {
    throw new ProfileDomainFaultError(
      "ERR_PROFILE_CATEGORY_BITS",
      `domain=${domain}:cat5=${String(categoryCode5)}`,
    );
  }
  if (
    !Number.isInteger(delayTier) ||
    delayTier < 0 ||
    delayTier > HANDLE32_DELAY_MASK
  ) {
    throw new ProfileDomainFaultError(
      "ERR_PROFILE_DELAY_TIER_BOUNDS",
      `domain=${domain}:delayTier=${String(delayTier)}`,
    );
  }

  const domainCode2 = DOMAIN_TAG_TO_CODE2[domain];
  const matchedBit = matched ? 0x8000_0000 : 0;
  const packed =
    (matchedBit |
      ((domainCode2 & HANDLE32_DOMAIN_MASK) << HANDLE32_DOMAIN_SHIFT) |
      ((delayTier & HANDLE32_DELAY_MASK) << HANDLE32_DELAY_SHIFT) |
      ((bitIdx & HANDLE32_BIT_IDX_MASK) << HANDLE32_BIT_IDX_SHIFT) |
      ((categoryCode5 & HANDLE32_CAT_MASK) << HANDLE32_CAT_SHIFT) |
      (profileNumber & HANDLE32_NUM_MASK)) >>>
    0;
  return packed as PackedProfileHandle32<D>;
}

/** Tests bit 31 (`matched1`) in 1 signed comparison: `(handle | 0) < 0`. */
export function isMatchedProfileHandle32(handle: number): boolean {
  return (handle | 0) < 0;
}

export function handleDomain2<D extends ProfileDomainTag>(
  handle: PackedProfileHandle32<D>,
): number {
  return (handle >>> HANDLE32_DOMAIN_SHIFT) & HANDLE32_DOMAIN_MASK;
}

export function handleDelay3<D extends ProfileDomainTag>(
  handle: PackedProfileHandle32<D>,
): number {
  return (handle >>> HANDLE32_DELAY_SHIFT) & HANDLE32_DELAY_MASK;
}

export function handleBitIdx5<D extends ProfileDomainTag>(
  handle: PackedProfileHandle32<D>,
): DomainProfileBitIdx<D> {
  return ((handle >>> HANDLE32_BIT_IDX_SHIFT) &
    HANDLE32_BIT_IDX_MASK) as DomainProfileBitIdx<D>;
}

export function handleCategory5<D extends ProfileDomainTag>(
  handle: PackedProfileHandle32<D>,
): number {
  return (handle >>> HANDLE32_CAT_SHIFT) & HANDLE32_CAT_MASK;
}

export function handleProfileNumber16<D extends ProfileDomainTag>(
  handle: PackedProfileHandle32<D>,
): DomainProfileNumber<D> | 0 {
  const num = (handle >>> HANDLE32_NUM_SHIFT) & HANDLE32_NUM_MASK;
  return num === 0 ? 0 : (num as DomainProfileNumber<D>);
}

export function unpackProfileHandle32<D extends ProfileDomainTag>(
  handle: PackedProfileHandle32<D>,
): UnpackedProfileHandle<D> {
  const domainCode2 = handleDomain2(handle);
  return {
    matched: isMatchedProfileHandle32(handle),
    domainCode2,
    domain: code2ToDomainTag(domainCode2),
    delayTier: handleDelay3(handle),
    bitIdx: handleBitIdx5(handle),
    categoryCode5: handleCategory5(handle),
    profileNumber: handleProfileNumber16(handle),
  };
}

function hashUtf8Slice(
  buf: Uint8Array,
  offset: number,
  length: number,
): number {
  let h = 0x811c_9dc5;
  for (let i = 0; i < length; i++) {
    h ^= buf[offset + i] ?? 0;
    h = Math.imul(h, 0x0100_0193);
  }
  return h >>> 0;
}

function hashAsciiString(value: string): number {
  let h = 0x811c_9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x0100_0193);
  }
  return h >>> 0;
}

function nextPowerOfTwo(minCap: number): number {
  let cap = 8;
  while (cap < minCap) {
    cap <<= 1;
  }
  return cap;
}

/**
 * Zero-allocation UTF-8 byte-span lookup table mapping symbolic `DomainProfileCode<D>` strings
 * directly to pre-packed `PackedProfileHandle32<D>` values.
 */
export class ProfileCodeByteTable<D extends ProfileDomainTag> {
  public readonly entryCount: number;
  private readonly slab: Uint8Array;
  private readonly slotMask: number;
  private readonly slotOffsets: Uint16Array;
  private readonly slotLengths: Uint8Array;
  private readonly slotHandles: Uint32Array;
  private readonly codesByBitIdx: Array<DomainProfileCode<D> | null>;

  constructor(
    entries: ReadonlyArray<
      readonly [DomainProfileCode<D>, PackedProfileHandle32<D>]
    >,
  ) {
    this.entryCount = entries.length;
    this.codesByBitIdx = Array.from(
      { length: 32 },
      (): DomainProfileCode<D> | null => null,
    );

    const encodedList: Uint8Array[] = [];
    let totalBytes = 0;
    for (let i = 0; i < entries.length; i++) {
      const pair = entries[i];
      if (!pair) continue;
      const bytes = TEXT_ENCODER.encode(pair[0]);
      encodedList.push(bytes);
      totalBytes += bytes.byteLength;
      const bitIdx =
        (pair[1] >>> HANDLE32_BIT_IDX_SHIFT) & HANDLE32_BIT_IDX_MASK;
      this.codesByBitIdx[bitIdx] = pair[0];
    }

    this.slab = new Uint8Array(totalBytes);
    const slotCap = nextPowerOfTwo(Math.max(4, entries.length * 2));
    this.slotMask = slotCap - 1;
    this.slotOffsets = new Uint16Array(slotCap);
    this.slotLengths = new Uint8Array(slotCap);
    this.slotHandles = new Uint32Array(slotCap);

    let cursor = 0;
    for (let i = 0; i < entries.length; i++) {
      const pair = entries[i];
      const bytes = encodedList[i];
      if (!pair || !bytes) continue;
      const offset = cursor;
      this.slab.set(bytes, offset);
      cursor += bytes.byteLength;

      let slot = hashUtf8Slice(bytes, 0, bytes.byteLength) & this.slotMask;
      while ((this.slotLengths[slot] ?? 0) !== 0) {
        slot = (slot + 1) & this.slotMask;
      }
      this.slotOffsets[slot] = offset;
      this.slotLengths[slot] = bytes.byteLength;
      this.slotHandles[slot] = pair[1];
    }
  }

  /** Zero-allocation lookup from a raw UTF-8 byte buffer slice (`[offset, offset + length)`). */
  public lookupUtf8Slice(
    buf: Uint8Array,
    offset: number,
    length: number,
  ): PackedProfileHandle32<D> {
    if (length <= 0 || offset < 0 || offset + length > buf.byteLength) {
      return UNMATCHED_PROFILE_HANDLE;
    }
    let slot = hashUtf8Slice(buf, offset, length) & this.slotMask;
    for (let probe = 0; probe <= this.slotMask; probe++) {
      const slotLen = this.slotLengths[slot] ?? 0;
      if (slotLen === 0) return UNMATCHED_PROFILE_HANDLE;
      if (slotLen === length) {
        const slabOffset = this.slotOffsets[slot] ?? 0;
        let equal = true;
        for (let i = 0; i < length; i++) {
          if (this.slab[slabOffset + i] !== buf[offset + i]) {
            equal = false;
            break;
          }
        }
        if (equal) {
          const handle = this.slotHandles[slot];
          return handle === undefined
            ? UNMATCHED_PROFILE_HANDLE
            : (handle as PackedProfileHandle32<D>);
        }
      }
      slot = (slot + 1) & this.slotMask;
    }
    return UNMATCHED_PROFILE_HANDLE;
  }

  /** Zero-allocation lookup from an in-memory string (ASCII-fast path). */
  public lookupString(rawCode: string): PackedProfileHandle32<D> {
    const length = rawCode.length;
    if (length === 0 || length > 255) return UNMATCHED_PROFILE_HANDLE;
    let slot = hashAsciiString(rawCode) & this.slotMask;
    for (let probe = 0; probe <= this.slotMask; probe++) {
      const slotLen = this.slotLengths[slot] ?? 0;
      if (slotLen === 0) return UNMATCHED_PROFILE_HANDLE;
      if (slotLen === length) {
        const slabOffset = this.slotOffsets[slot] ?? 0;
        let equal = true;
        for (let i = 0; i < length; i++) {
          if (this.slab[slabOffset + i] !== rawCode.charCodeAt(i)) {
            equal = false;
            break;
          }
        }
        if (equal) {
          const handle = this.slotHandles[slot];
          return handle === undefined
            ? UNMATCHED_PROFILE_HANDLE
            : (handle as PackedProfileHandle32<D>);
        }
      }
      slot = (slot + 1) & this.slotMask;
    }
    return UNMATCHED_PROFILE_HANDLE;
  }

  public codeForBitIdx(
    bitIdx: DomainProfileBitIdx<D>,
  ): DomainProfileCode<D> | null {
    return this.codesByBitIdx[bitIdx] ?? null;
  }
}
