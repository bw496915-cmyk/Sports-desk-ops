/**
 * MarketClassMask8 — ticket-level market/execution classification, orthogonal
 * to the vendor/bridge layer (`gs.*` channels in design/tokens.toml).
 *
 * This is deliberately a *ticket-level* mask. It does not replace the three
 * existing leg/identity encodings, which answer different questions:
 *  - `design/tokens.toml [bitmasks.bet_legs]` (BitSet32): per-leg flags.
 *  - `LEG_FLAG_*` in src/lib/customer_pairwise_cross_ref.ts: per-leg flags.
 *  - portal key15 / CLV 2-bit market-kind codes: kind encoding inside
 *    composite identity keys.
 * MarketClassMask8 exists so profile rules can reason about what a ticket
 * *is* (live? betbuilder? player prop? micro-market? sharp-covered?)
 * regardless of which channel transported it — GSBUILDER tickets are
 * routinely single pregame props, and GSLIVE carries pregame straights.
 */

/** Width-derived 1-bit flags packed into MarketClassMask8 (Uint8 columns). */
export const MKT_LIVE_BIT = 0 as const;
export const MKT_BETBUILDER_BIT = 1 as const;
export const MKT_PARLAY_BIT = 2 as const;
export const MKT_PLAYER_PROP_BIT = 3 as const;
export const MKT_MICRO_MARKET_BIT = 4 as const;
export const MKT_NO_SHARP_ORACLE_BIT = 5 as const;

export const MKT_LIVE_IN_PLAY = 1 << MKT_LIVE_BIT; // 0x01: in-play (isLive / WagerType "G"), never channel name
export const MKT_BETBUILDER_SGP = 1 << MKT_BETBUILDER_BIT; // 0x02: canonicalLegs>1 && distinctEventCount===1
export const MKT_CROSS_GAME_PARLAY = 1 << MKT_PARLAY_BIT; // 0x04: canonicalLegs>1 && distinctEventCount>1
export const MKT_PLAYER_PROP = 1 << MKT_PLAYER_PROP_BIT; // 0x08: player single/combo stat
export const MKT_MICRO_MARKET = 1 << MKT_MICRO_MARKET_BIT; // 0x10: throw-ins, tackles, corners, cards, next-event
export const MKT_NO_SHARP_ORACLE = 1 << MKT_NO_SHARP_ORACLE_BIT; // 0x20: no sharp (PPM/Pinnacle) oracle ticks

/** All defined bits; bits 6–7 are reserved and must stay zero. */
export const MKT_KNOWN_MASK =
  MKT_LIVE_IN_PLAY |
  MKT_BETBUILDER_SGP |
  MKT_CROSS_GAME_PARLAY |
  MKT_PLAYER_PROP |
  MKT_MICRO_MARKET |
  MKT_NO_SHARP_ORACLE;

/**
 * Pure derivation from already-classified inputs. Callers supply:
 *  - `isLiveInPlay` from leg/ticket live signals (never from channel name)
 *  - `canonicalLegs` / `distinctEventCount` from composition analysis
 *    (e.g. lib/wager_composition.ts), never from channel
 *  - `isPlayerProp` / `isMicroMarket` from leg taxonomy classification
 *  - `hasSharpOracle` from sharp-tick presence (PPM coverage today)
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

/** Per-ticket profile eligibility: all required bits present, no forbidden bits. */
export function matchesMarketMask(
  mask: number,
  requiredMarketMask: number,
  forbiddenMarketMask: number,
): boolean {
  return (
    (mask & requiredMarketMask) === requiredMarketMask &&
    (mask & forbiddenMarketMask) === 0
  );
}
