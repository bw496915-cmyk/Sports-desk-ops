/**
 * @file src/lib/market_class_bits.ts
 * @description Orthogonal 8-bit `MarketClassMask8`, 2D branded domain profile primitives
 * (`DomainProfileCode<D>`, `DomainProfileNumber<D>`, `DomainProfileBitIdx<D>`,
 * `PackedProfileHandle32<D>`), O(1) `Math.clz32` bit-slice priority resolution, and
 * TypedArray-backed `[f402.profile]` / `[gslive.profile]` compilation.
 */

import type { Brand } from "../../lib/brand.ts";

/** Width-derived 1-bit positions packed into `MarketClassMask8` (`Uint8Array` column). */
export const MKT_LIVE_BIT = 0 as const;
export const MKT_BETBUILDER_BIT = 1 as const;
export const MKT_PARLAY_BIT = 2 as const;
export const MKT_PLAYER_PROP_BIT = 3 as const;
export const MKT_MICRO_MARKET_BIT = 4 as const;
export const MKT_NO_SHARP_ORACLE_BIT = 5 as const;

/** 0x01: In-play execution state (`isLive === true` or `WagerType === "G"`). */
export const MKT_LIVE_IN_PLAY = 1 << MKT_LIVE_BIT;
/** 0x02: Multi-leg same-game BetBuilder / SGP (`canonicalLegs > 1 && distinctEventCount === 1`). */
export const MKT_BETBUILDER_SGP = 1 << MKT_BETBUILDER_BIT;
/** 0x04: Multi-leg cross-game parlay or round-robin (`canonicalLegs > 1 && distinctEventCount > 1`). */
export const MKT_CROSS_GAME_PARLAY = 1 << MKT_PARLAY_BIT;
/** 0x08: Player single/combo stat proposition (NBA/NFL/NHL/MLB). */
export const MKT_PLAYER_PROP = 1 << MKT_PLAYER_PROP_BIT;
/** 0x10: Niche micro-market (throw-ins, tackles, corners, cards, next-event). */
export const MKT_MICRO_MARKET = 1 << MKT_MICRO_MARKET_BIT;
/** 0x20: Zero Pinnacle XML snapshots and zero PPM ticks matched for sharp oracle pricing. */
export const MKT_NO_SHARP_ORACLE = 1 << MKT_NO_SHARP_ORACLE_BIT;

export type MarketClassFlagName =
  | "MKT_LIVE_IN_PLAY"
  | "MKT_BETBUILDER_SGP"
  | "MKT_CROSS_GAME_PARLAY"
  | "MKT_PLAYER_PROP"
  | "MKT_MICRO_MARKET"
  | "MKT_NO_SHARP_ORACLE";

export type ProfileDomain = "F402" | "GSLIVE";

export const PROFILE_DOMAIN_CODE_NONE = 0 as const;
export const PROFILE_DOMAIN_CODE_F402 = 1 as const;
export const PROFILE_DOMAIN_CODE_GSLIVE = 2 as const;

export const F402_PROFILE_NUM_MIN = 101 as const;
export const F402_PROFILE_NUM_MAX = 199 as const;
export const GSLIVE_PROFILE_NUM_MIN = 201 as const;
export const GSLIVE_PROFILE_NUM_MAX = 299 as const;
export const PROFILE_BIT_IDX_MAX = 31 as const;
export const PROFILE_TABLE_MAX_RULES = 32 as const;

/** Width-derived bit layout for `PackedProfileHandle32<D>`: domain2 | matched1 | delay3 | bitIdx5 | num16 */
export const PROFILE_HANDLE_NUM_BITS = 16 as const;
export const PROFILE_HANDLE_BIT_IDX_BITS = 5 as const;
export const PROFILE_HANDLE_DELAY_BITS = 3 as const;
export const PROFILE_HANDLE_MATCHED_BITS = 1 as const;
export const PROFILE_HANDLE_DOMAIN_BITS = 2 as const;

export const PROFILE_HANDLE_NUM_SHIFT = 0 as const;
export const PROFILE_HANDLE_BIT_IDX_SHIFT = (PROFILE_HANDLE_NUM_SHIFT +
  PROFILE_HANDLE_NUM_BITS) as 16;
export const PROFILE_HANDLE_DELAY_SHIFT = (PROFILE_HANDLE_BIT_IDX_SHIFT +
  PROFILE_HANDLE_BIT_IDX_BITS) as 21;
export const PROFILE_HANDLE_MATCHED_SHIFT = (PROFILE_HANDLE_DELAY_SHIFT +
  PROFILE_HANDLE_DELAY_BITS) as 24;
export const PROFILE_HANDLE_DOMAIN_SHIFT = (PROFILE_HANDLE_MATCHED_SHIFT +
  PROFILE_HANDLE_MATCHED_BITS) as 25;

export const PROFILE_HANDLE_NUM_MASK = ((1 << PROFILE_HANDLE_NUM_BITS) -
  1) as 0xffff;
export const PROFILE_HANDLE_BIT_IDX_MASK = ((1 << PROFILE_HANDLE_BIT_IDX_BITS) -
  1) as 0x1f;
export const PROFILE_HANDLE_DELAY_MASK = ((1 << PROFILE_HANDLE_DELAY_BITS) -
  1) as 0x07;
export const PROFILE_HANDLE_MATCHED_MASK = ((1 << PROFILE_HANDLE_MATCHED_BITS) -
  1) as 0x01;
export const PROFILE_HANDLE_DOMAIN_MASK = ((1 << PROFILE_HANDLE_DOMAIN_BITS) -
  1) as 0x03;

export type F402ProfileCategory = "REC" | "SENTINEL" | "SHARP" | "CORE";
export type GsliveProfileCategory =
  "INPLAY" | "MICRO" | "BETBUILDER" | "STANDARD";

export type DomainProfileCategory<D extends ProfileDomain> = D extends "F402"
  ? F402ProfileCategory
  : D extends "GSLIVE"
    ? GsliveProfileCategory
    : never;

export type DomainProfileCodeLiteral<D extends ProfileDomain> =
  `${D}_${DomainProfileCategory<D>}_${string}`;

/** Symbolic TOML/UI profile code constrained to its owning domain and allowed category prefix. */
export type DomainProfileCode<D extends ProfileDomain> = Brand<
  DomainProfileCodeLiteral<D>,
  `DomainProfileCode:${D}`
>;

/** Immutable external numeric identifier (`101..199` for F402, `201..299` for GSLIVE), stored in `Uint16Array`. */
export type DomainProfileNumber<D extends ProfileDomain> = Brand<
  number,
  `DomainProfileNumber:${D}`
>;

/** Priority-ordered 5-bit slot (`0..31`) where slot `k` maps to `0x8000_0000 >>> k` for `Math.clz32`. */
export type DomainProfileBitIdx<D extends ProfileDomain> = Brand<
  number,
  `DomainProfileBitIdx:${D}`
>;

/** Packed 32-bit hot-path cell (`domain2 | matched1 | delay3 | bitIdx5 | num16`) stored in `Uint32Array`. */
export type PackedProfileHandle32<D extends ProfileDomain> = Brand<
  number,
  `PackedProfileHandle32:${D}`
>;

export type GsliveProfileId = number;
export type GsliveChannelName = "GSLIVE" | "GSBUILDER";
export type GsliveProfileCode =
  | "GSLIVE_INPLAY_SHARP"
  | "GSLIVE_MICRO_MARKET_SNIPER"
  | "GSLIVE_BETBUILDER_SGP"
  | "GSLIVE_STANDARD_PLAYER_PROP";

export interface GsliveProfileRule {
  readonly id: GsliveProfileId;
  readonly code: GsliveProfileCode | string;
  readonly priority: number;
  readonly channel_allow: readonly string[];
  readonly required_market_mask: number;
  readonly forbidden_market_mask: number;
  readonly min_tickets: number;
  readonly min_clv_bps: number;
  readonly delay_tier: number;
  readonly max_to_win_cents: number;
  readonly action_flags: readonly string[];
}

export interface GsliveProfileMatchInput {
  readonly channel: string;
  readonly marketClassMask: number;
  readonly ticketCount?: number;
  readonly avgClvBps?: number | null;
}

export interface RawDomainProfileRule {
  readonly id: number;
  readonly code: string;
  readonly priority: number;
  readonly channel_allow: readonly string[];
  readonly required_market_mask: number;
  readonly forbidden_market_mask: number;
  readonly min_tickets: number;
  readonly min_clv_bps: number;
  readonly delay_tier: number;
  readonly max_to_win_cents: number;
  readonly action_flags: readonly string[];
}

export interface DomainProfileRule<D extends ProfileDomain> {
  readonly domain: D;
  readonly profileNumber: DomainProfileNumber<D>;
  readonly code: DomainProfileCode<D>;
  readonly bitIdx: DomainProfileBitIdx<D>;
  readonly priority: number;
  readonly channelAllow: readonly string[];
  readonly requiredMarketMask: number;
  readonly forbiddenMarketMask: number;
  readonly minTickets: number;
  readonly minClvBps: number;
  readonly delayTier: number;
  readonly maxToWinCents: number;
  readonly actionFlags: readonly string[];
}

export interface DomainProfileMatchInput {
  readonly channel: string;
  readonly marketClassMask: number;
  readonly ticketCount?: number;
  readonly avgClvBps?: number | null;
}

export interface UnpackedProfileHandle32<D extends ProfileDomain> {
  readonly domainCode2: number;
  readonly domain: D | ProfileDomain | null;
  readonly matched: boolean;
  readonly delayTier: number;
  readonly bitIdx: DomainProfileBitIdx<D>;
  readonly profileNumber: DomainProfileNumber<D> | 0;
}

export class ProfileDomainError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProfileDomainError";
    this.code = code;
  }
}

const F402_CATEGORY_SET = new Set<string>(["REC", "SENTINEL", "SHARP", "CORE"]);
const GSLIVE_CATEGORY_SET = new Set<string>([
  "INPLAY",
  "MICRO",
  "BETBUILDER",
  "STANDARD",
]);
const CODE_SLUG_RE = /^[A-Z0-9]+(?:_[A-Z0-9]+)*$/;

const FLAG_BITS: ReadonlyArray<readonly [number, MarketClassFlagName]> = [
  [MKT_LIVE_IN_PLAY, "MKT_LIVE_IN_PLAY"],
  [MKT_BETBUILDER_SGP, "MKT_BETBUILDER_SGP"],
  [MKT_CROSS_GAME_PARLAY, "MKT_CROSS_GAME_PARLAY"],
  [MKT_PLAYER_PROP, "MKT_PLAYER_PROP"],
  [MKT_MICRO_MARKET, "MKT_MICRO_MARKET"],
  [MKT_NO_SHARP_ORACLE, "MKT_NO_SHARP_ORACLE"],
];

export function domainToCode2(domain: ProfileDomain): 1 | 2 {
  return domain === "F402"
    ? PROFILE_DOMAIN_CODE_F402
    : PROFILE_DOMAIN_CODE_GSLIVE;
}

export function code2ToDomain(code2: number): ProfileDomain | null {
  if (code2 === PROFILE_DOMAIN_CODE_F402) return "F402";
  if (code2 === PROFILE_DOMAIN_CODE_GSLIVE) return "GSLIVE";
  return null;
}

/** Parses and brands `${D}_${Category}_${Slug}`, rejecting cross-domain prefixes or unknown categories. */
export function parseDomainProfileCode<D extends ProfileDomain>(
  domain: D,
  raw: string,
): DomainProfileCode<D> {
  const trimmed = raw.trim();
  const firstSep = trimmed.indexOf("_");
  if (firstSep <= 0) {
    throw new ProfileDomainError(
      "ERR_PROFILE_CODE_FORMAT",
      `Profile code "${raw}" missing domain prefix for domain=${domain}`,
    );
  }
  const prefix = trimmed.slice(0, firstSep);
  if (prefix !== domain) {
    throw new ProfileDomainError(
      "ERR_PROFILE_CROSS_DOMAIN_CODE",
      `Profile code "${raw}" has prefix "${prefix}", expected "${domain}"`,
    );
  }

  const rest = trimmed.slice(firstSep + 1);
  const secondSep = rest.indexOf("_");
  if (secondSep <= 0) {
    throw new ProfileDomainError(
      "ERR_PROFILE_CODE_CATEGORY",
      `Profile code "${raw}" missing category_${"slug"} structure for domain=${domain}`,
    );
  }
  const category = rest.slice(0, secondSep);
  const slug = rest.slice(secondSep + 1);
  const allowedCategories =
    domain === "F402" ? F402_CATEGORY_SET : GSLIVE_CATEGORY_SET;
  if (!allowedCategories.has(category)) {
    throw new ProfileDomainError(
      "ERR_PROFILE_INVALID_CATEGORY",
      `Invalid category "${category}" for domain=${domain} in profile code "${raw}"`,
    );
  }
  if (!CODE_SLUG_RE.test(slug)) {
    throw new ProfileDomainError(
      "ERR_PROFILE_INVALID_SLUG",
      `Invalid slug "${slug}" in profile code "${raw}" (must match /^[A-Z0-9]+(?:_[A-Z0-9]+)*$/)`,
    );
  }
  return trimmed as DomainProfileCode<D>;
}

/** Compile-time literal gate + runtime validation for domain-branded symbolic profile codes. */
export function brandDomainProfileCode<D extends ProfileDomain>(
  domain: D,
  code: DomainProfileCodeLiteral<D>,
): DomainProfileCode<D> {
  return parseDomainProfileCode(domain, code);
}

/** Parses and brands disjoint external numeric profile IDs (`101..199` for F402, `201..299` for GSLIVE). */
export function parseDomainProfileNumber<D extends ProfileDomain>(
  domain: D,
  raw: number,
): DomainProfileNumber<D> {
  if (!Number.isInteger(raw)) {
    throw new ProfileDomainError(
      "ERR_PROFILE_NUMBER_NON_INTEGER",
      `Profile number must be an integer for domain=${domain}, got ${String(raw)}`,
    );
  }
  const min = domain === "F402" ? F402_PROFILE_NUM_MIN : GSLIVE_PROFILE_NUM_MIN;
  const max = domain === "F402" ? F402_PROFILE_NUM_MAX : GSLIVE_PROFILE_NUM_MAX;
  if (raw < min || raw > max) {
    throw new ProfileDomainError(
      "ERR_PROFILE_NUMBER_OUT_OF_RANGE",
      `Profile number ${raw} out of disjoint range [${min}..${max}] for domain=${domain}`,
    );
  }
  return raw as DomainProfileNumber<D>;
}

/** Parses and brands a 5-bit priority slot index (`0..31`). */
export function parseDomainProfileBitIdx<D extends ProfileDomain>(
  domain: D,
  raw: number,
): DomainProfileBitIdx<D> {
  if (!Number.isInteger(raw) || raw < 0 || raw > PROFILE_BIT_IDX_MAX) {
    throw new ProfileDomainError(
      "ERR_PROFILE_BIT_IDX_RANGE",
      `Bit-slice index ${String(raw)} out of uint5 range [0..${PROFILE_BIT_IDX_MAX}] for domain=${domain}`,
    );
  }
  return raw as DomainProfileBitIdx<D>;
}

/** Maps bit index `0..31` to its MSB-first 32-bit mask `(0x8000_0000 >>> bitIdx) >>> 0`. */
export function profileBitMask32<D extends ProfileDomain>(
  bitIdx: DomainProfileBitIdx<D>,
): number {
  return (0x8000_0000 >>> bitIdx) >>> 0;
}

/** Resolves the highest-priority matched slot (`0..31`) in O(1) using `Math.clz32`. */
export function resolveHighestPriorityBitIdx<D extends ProfileDomain>(
  _domain: D,
  matchedMask32: number,
): DomainProfileBitIdx<D> | null {
  const unsigned = matchedMask32 >>> 0;
  if (unsigned === 0) return null;
  return Math.clz32(unsigned) as DomainProfileBitIdx<D>;
}

/** Packs `domain2 | matched1 | delay3 | bitIdx5 | num16` into an unsigned 32-bit `PackedProfileHandle32<D>`. */
export function packProfileHandle32<D extends ProfileDomain>(
  domain: D,
  matched: boolean,
  delayTier: number,
  bitIdx: DomainProfileBitIdx<D>,
  profileNumber: DomainProfileNumber<D>,
): PackedProfileHandle32<D> {
  if (
    !Number.isInteger(delayTier) ||
    delayTier < 0 ||
    delayTier > PROFILE_HANDLE_DELAY_MASK
  ) {
    throw new ProfileDomainError(
      "ERR_PROFILE_DELAY_TIER_RANGE",
      `delayTier ${String(delayTier)} exceeds 3-bit range [0..${PROFILE_HANDLE_DELAY_MASK}]`,
    );
  }
  const domainCode2 = domainToCode2(domain);
  const packed =
    ((domainCode2 & PROFILE_HANDLE_DOMAIN_MASK) <<
      PROFILE_HANDLE_DOMAIN_SHIFT) |
    ((matched ? 1 : 0) << PROFILE_HANDLE_MATCHED_SHIFT) |
    ((delayTier & PROFILE_HANDLE_DELAY_MASK) << PROFILE_HANDLE_DELAY_SHIFT) |
    ((bitIdx & PROFILE_HANDLE_BIT_IDX_MASK) << PROFILE_HANDLE_BIT_IDX_SHIFT) |
    (profileNumber & PROFILE_HANDLE_NUM_MASK);
  return (packed >>> 0) as PackedProfileHandle32<D>;
}

/** Packs an unmatched `PackedProfileHandle32<D>` carrying domain tag `domainCode2` and `matched=0`. */
export function packUnmatchedProfileHandle32<D extends ProfileDomain>(
  domain: D,
): PackedProfileHandle32<D> {
  const domainCode2 = domainToCode2(domain);
  const packed =
    (domainCode2 & PROFILE_HANDLE_DOMAIN_MASK) << PROFILE_HANDLE_DOMAIN_SHIFT;
  return (packed >>> 0) as PackedProfileHandle32<D>;
}

export function handleDomainCode2<D extends ProfileDomain>(
  handle: PackedProfileHandle32<D>,
): number {
  return (handle >>> PROFILE_HANDLE_DOMAIN_SHIFT) & PROFILE_HANDLE_DOMAIN_MASK;
}

export function handleIsMatched<D extends ProfileDomain>(
  handle: PackedProfileHandle32<D>,
): boolean {
  return (
    ((handle >>> PROFILE_HANDLE_MATCHED_SHIFT) &
      PROFILE_HANDLE_MATCHED_MASK) ===
    1
  );
}

export function handleDelayTier3<D extends ProfileDomain>(
  handle: PackedProfileHandle32<D>,
): number {
  return (handle >>> PROFILE_HANDLE_DELAY_SHIFT) & PROFILE_HANDLE_DELAY_MASK;
}

export function handleBitIdx5<D extends ProfileDomain>(
  handle: PackedProfileHandle32<D>,
): DomainProfileBitIdx<D> {
  return ((handle >>> PROFILE_HANDLE_BIT_IDX_SHIFT) &
    PROFILE_HANDLE_BIT_IDX_MASK) as DomainProfileBitIdx<D>;
}

export function handleProfileNumber16<D extends ProfileDomain>(
  handle: PackedProfileHandle32<D>,
): DomainProfileNumber<D> | 0 {
  const num = (handle >>> PROFILE_HANDLE_NUM_SHIFT) & PROFILE_HANDLE_NUM_MASK;
  return num === 0 ? 0 : (num as DomainProfileNumber<D>);
}

export function unpackProfileHandle32<D extends ProfileDomain>(
  handle: PackedProfileHandle32<D>,
): UnpackedProfileHandle32<D> {
  const domainCode2 = handleDomainCode2(handle);
  return {
    domainCode2,
    domain: code2ToDomain(domainCode2),
    matched: handleIsMatched(handle),
    delayTier: handleDelayTier3(handle),
    bitIdx: handleBitIdx5(handle),
    profileNumber: handleProfileNumber16(handle),
  };
}

/**
 * TypedArray-backed priority-ordered domain profile table (`<= 32` rules).
 * `bitIdx` (`0..ruleCount-1`) reflects priority sort order while `profileNumber`
 * retains the immutable TOML/registry external ID (`101..199` / `201..299`).
 */
export class CompiledDomainProfileTable<D extends ProfileDomain> {
  public readonly domain: D;
  public readonly ruleCount: number;
  public readonly rules: readonly DomainProfileRule<D>[];
  public readonly profileNumbers: Uint16Array;
  public readonly requiredMasks: Uint8Array;
  public readonly forbiddenMasks: Uint8Array;
  public readonly delayTiers: Uint8Array;
  public readonly minTickets: Uint16Array;
  public readonly minClvBps: Int16Array;
  public readonly maxToWinCents: Uint32Array;
  public readonly handles32: Uint32Array;
  private readonly channelsUpper: ReadonlyArray<readonly string[]>;
  private readonly unmatchedHandle: PackedProfileHandle32<D>;

  constructor(domain: D, sortedRules: readonly DomainProfileRule<D>[]) {
    this.domain = domain;
    this.ruleCount = sortedRules.length;
    this.rules = sortedRules;
    this.profileNumbers = new Uint16Array(sortedRules.length);
    this.requiredMasks = new Uint8Array(sortedRules.length);
    this.forbiddenMasks = new Uint8Array(sortedRules.length);
    this.delayTiers = new Uint8Array(sortedRules.length);
    this.minTickets = new Uint16Array(sortedRules.length);
    this.minClvBps = new Int16Array(sortedRules.length);
    this.maxToWinCents = new Uint32Array(sortedRules.length);
    this.handles32 = new Uint32Array(sortedRules.length);
    this.channelsUpper = sortedRules.map((rule) =>
      rule.channelAllow.map((ch) => ch.trim().toUpperCase()),
    );
    this.unmatchedHandle = packUnmatchedProfileHandle32(domain);

    for (let i = 0; i < sortedRules.length; i++) {
      const rule = sortedRules[i];
      if (!rule) continue;
      this.profileNumbers[i] = rule.profileNumber;
      this.requiredMasks[i] = rule.requiredMarketMask & 0xff;
      this.forbiddenMasks[i] = rule.forbiddenMarketMask & 0xff;
      this.delayTiers[i] = rule.delayTier & PROFILE_HANDLE_DELAY_MASK;
      this.minTickets[i] = Math.min(
        0xffff,
        Math.max(0, Math.trunc(rule.minTickets)),
      );
      this.minClvBps[i] = Math.max(
        -32768,
        Math.min(32767, Math.trunc(rule.minClvBps)),
      );
      this.maxToWinCents[i] = Math.max(0, Math.trunc(rule.maxToWinCents)) >>> 0;
      this.handles32[i] = packProfileHandle32(
        domain,
        true,
        rule.delayTier,
        rule.bitIdx,
        rule.profileNumber,
      );
    }
  }

  /** Returns a 32-bit MSB-first bitmask of every matched slot (`bit 31 = slot 0`) without allocation. */
  public matchMask32(input: DomainProfileMatchInput): number {
    const channelUpper = input.channel.trim().toUpperCase();
    const byteMask = input.marketClassMask & 0xff;
    const hasTicketCount = input.ticketCount !== undefined;
    const ticketCount = input.ticketCount ?? 0;
    const hasClv = input.avgClvBps !== undefined && input.avgClvBps !== null;
    const avgClv = input.avgClvBps ?? 0;

    let mask32 = 0;
    for (let i = 0; i < this.ruleCount; i++) {
      const req = this.requiredMasks[i] ?? 0;
      const forbid = this.forbiddenMasks[i] ?? 0;
      if ((byteMask & req) !== req || (byteMask & forbid) !== 0) continue;
      if (hasTicketCount && ticketCount < (this.minTickets[i] ?? 0)) continue;
      if (hasClv && avgClv < (this.minClvBps[i] ?? 0)) continue;

      const allowed = this.channelsUpper[i];
      if (!allowed) continue;
      let channelMatched = false;
      for (let j = 0; j < allowed.length; j++) {
        if (allowed[j] === channelUpper) {
          channelMatched = true;
          break;
        }
      }
      if (!channelMatched) continue;

      mask32 = (mask32 | (0x8000_0000 >>> i)) >>> 0;
    }
    return mask32 >>> 0;
  }

  /** Evaluates rules and returns the highest-priority `PackedProfileHandle32<D>` via `Math.clz32`. */
  public matchHandle32(
    input: DomainProfileMatchInput,
  ): PackedProfileHandle32<D> {
    const mask32 = this.matchMask32(input);
    const bitIdx = resolveHighestPriorityBitIdx(this.domain, mask32);
    if (bitIdx === null) return this.unmatchedHandle;
    const packed = this.handles32[bitIdx];
    return packed === undefined
      ? this.unmatchedHandle
      : (packed as PackedProfileHandle32<D>);
  }

  /** Looks up the compiled rule metadata for a validated `DomainProfileBitIdx<D>`. */
  public ruleAtBitIdx(
    bitIdx: DomainProfileBitIdx<D>,
  ): DomainProfileRule<D> | null {
    return this.rules[bitIdx] ?? null;
  }
}

/** Validates, domain-brands, sorts by ascending priority, and compiles `rawRules` into a 32-slot table. */
export function compileDomainProfileTable<D extends ProfileDomain>(
  domain: D,
  rawRules: readonly RawDomainProfileRule[],
): CompiledDomainProfileTable<D> {
  if (rawRules.length > PROFILE_TABLE_MAX_RULES) {
    throw new ProfileDomainError(
      "ERR_PROFILE_TABLE_CAPACITY",
      `Domain "${domain}" profile table supports at most ${PROFILE_TABLE_MAX_RULES} rules, got ${rawRules.length}`,
    );
  }

  const seenNumbers = new Set<number>();
  const seenCodes = new Set<string>();
  const validated = rawRules.map((raw) => {
    const profileNumber = parseDomainProfileNumber(domain, raw.id);
    const code = parseDomainProfileCode(domain, raw.code);
    if (seenNumbers.has(profileNumber)) {
      throw new ProfileDomainError(
        "ERR_PROFILE_DUPLICATE_NUMBER",
        `Duplicate profile number ${profileNumber} in domain=${domain}`,
      );
    }
    if (seenCodes.has(code)) {
      throw new ProfileDomainError(
        "ERR_PROFILE_DUPLICATE_CODE",
        `Duplicate profile code "${code}" in domain=${domain}`,
      );
    }
    seenNumbers.add(profileNumber);
    seenCodes.add(code);
    return { raw, profileNumber, code };
  });

  validated.sort(
    (a, b) =>
      a.raw.priority - b.raw.priority || a.profileNumber - b.profileNumber,
  );

  const compiledRules: DomainProfileRule<D>[] = validated.map((entry, idx) => ({
    domain,
    profileNumber: entry.profileNumber,
    code: entry.code,
    bitIdx: parseDomainProfileBitIdx(domain, idx),
    priority: entry.raw.priority,
    channelAllow: entry.raw.channel_allow,
    requiredMarketMask: entry.raw.required_market_mask,
    forbiddenMarketMask: entry.raw.forbidden_market_mask,
    minTickets: entry.raw.min_tickets,
    minClvBps: entry.raw.min_clv_bps,
    delayTier: entry.raw.delay_tier,
    maxToWinCents: entry.raw.max_to_win_cents,
    actionFlags: entry.raw.action_flags,
  }));

  return new CompiledDomainProfileTable(domain, compiledRules);
}

/**
 * Derives an 8-bit `MarketClassMask8` orthogonal to transport/bridge routing channels (`gs.*`).
 */
export function deriveMarketClassMask8(
  isLiveInPlay: boolean,
  canonicalLegs: number,
  distinctEventCount: number,
  isPlayerProp: boolean,
  isMicroMarket: boolean,
  hasSharpOracle: boolean,
): number {
  let mask = 0;
  if (isLiveInPlay) mask |= MKT_LIVE_IN_PLAY;
  if (canonicalLegs > 1) {
    mask |=
      distinctEventCount === 1 ? MKT_BETBUILDER_SGP : MKT_CROSS_GAME_PARLAY;
  }
  if (isPlayerProp) mask |= MKT_PLAYER_PROP;
  if (isMicroMarket) mask |= MKT_MICRO_MARKET;
  if (!hasSharpOracle) mask |= MKT_NO_SHARP_ORACLE;
  return mask & 0xff;
}

/**
 * Tests whether `mask` satisfies `requiredMask` and has zero overlap with `forbiddenMask`.
 */
export function matchesMarketClassMask(
  mask: number,
  requiredMask: number,
  forbiddenMask = 0,
): boolean {
  const byteMask = mask & 0xff;
  return (
    (byteMask & requiredMask) === requiredMask &&
    (byteMask & forbiddenMask) === 0
  );
}

/** Formats an 8-bit `MarketClassMask8` value as lowercase two-digit hex (`0x00`..`0xff`). */
export function formatMarketClassMaskHex(mask: number): string {
  return `0x${(mask & 0xff).toString(16).padStart(2, "0")}`;
}

/** Decodes set flag names in canonical LSB-to-MSB order. */
export function decodeMarketClassMaskFlags(
  mask: number,
): readonly MarketClassFlagName[] {
  const byteMask = mask & 0xff;
  const flags: MarketClassFlagName[] = [];
  for (let i = 0; i < FLAG_BITS.length; i++) {
    const pair = FLAG_BITS[i];
    if (pair && (byteMask & pair[0]) === pair[0]) {
      flags.push(pair[1]);
    }
  }
  return flags;
}

/**
 * Matches an observation (ticket or slice) against priority-ordered `[gslive.profile]` rules.
 * Evaluates ascending `priority` and returns the highest-priority rule whose channel and
 * `MarketClassMask8` predicates (plus optional volume/CLV thresholds) hold.
 */
export function matchGsliveProfileRule(
  rules: readonly GsliveProfileRule[],
  input: GsliveProfileMatchInput,
): GsliveProfileRule | null {
  const channelUpper = input.channel.trim().toUpperCase();
  const sorted = [...rules].sort((a, b) => a.priority - b.priority);

  for (let i = 0; i < sorted.length; i++) {
    const rule = sorted[i];
    if (!rule) continue;
    if (!rule.channel_allow.some((ch) => ch.toUpperCase() === channelUpper)) {
      continue;
    }
    if (
      !matchesMarketClassMask(
        input.marketClassMask,
        rule.required_market_mask,
        rule.forbidden_market_mask,
      )
    ) {
      continue;
    }
    if (
      input.ticketCount !== undefined &&
      input.ticketCount < rule.min_tickets
    ) {
      continue;
    }
    if (
      input.avgClvBps !== undefined &&
      input.avgClvBps !== null &&
      input.avgClvBps < rule.min_clv_bps
    ) {
      continue;
    }
    return rule;
  }

  return null;
}
