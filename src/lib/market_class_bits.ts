/**
 * @file src/lib/market_class_bits.ts
 * @description Orthogonal 8-bit `MarketClassMask8` classification and `[gslive.profile]`
 * policy matching, cleanly decoupled from upstream transport/bridge channels (`gs.*`).
 */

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

const FLAG_BITS: ReadonlyArray<readonly [number, MarketClassFlagName]> = [
  [MKT_LIVE_IN_PLAY, "MKT_LIVE_IN_PLAY"],
  [MKT_BETBUILDER_SGP, "MKT_BETBUILDER_SGP"],
  [MKT_CROSS_GAME_PARLAY, "MKT_CROSS_GAME_PARLAY"],
  [MKT_PLAYER_PROP, "MKT_PLAYER_PROP"],
  [MKT_MICRO_MARKET, "MKT_MICRO_MARKET"],
  [MKT_NO_SHARP_ORACLE, "MKT_NO_SHARP_ORACLE"],
];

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
