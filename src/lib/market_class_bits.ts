/**
 * @file src/lib/market_class_bits.ts
 * @description What the bet IS, as bits — orthogonal to which bridge carried it.
 *
 * `gs.*` (GSLIVE / GSBUILDER channel) is the vendor and transport layer: it says
 * which engine carried the ticket and which token surface it came from. It says
 * nothing reliable about the bet: AF12 carried 27 GSBUILDER tickets, of which 26
 * were single-leg PREGAME props and one was a multi-leg BetBuilder. Treating the
 * channel as the classification is what forced MULTI / legs=2 onto 772170644
 * (Fenerbahçe throw-ins) merely because GSBUILDER and "&" appeared together.
 *
 * So a ticket is classified on this mask, and a profile matches on it:
 *   - timing:        MKT_LIVE_IN_PLAY
 *   - leg topology:  MKT_BETBUILDER_SGP vs MKT_CROSS_GAME_PARLAY
 *   - stat shape:    MKT_PLAYER_PROP vs MKT_MICRO_MARKET
 *   - evidence:      MKT_NO_SHARP_ORACLE
 *
 * A ticket can set several at once (Live + BetBuilder + Player Prop), which is why
 * this is a bitmask and not an enum.
 */

export const MKT_LIVE_BIT = 0 as const;
export const MKT_BETBUILDER_BIT = 1 as const;
export const MKT_PARLAY_BIT = 2 as const;
export const MKT_PLAYER_PROP_BIT = 3 as const;
export const MKT_MICRO_MARKET_BIT = 4 as const;
export const MKT_NO_SHARP_ORACLE_BIT = 5 as const;

export const MKT_LIVE_IN_PLAY = 1 << MKT_LIVE_BIT; // 0x01 in-play / WagerType "G"
export const MKT_BETBUILDER_SGP = 1 << MKT_BETBUILDER_BIT; // 0x02 legs > 1, one event
export const MKT_CROSS_GAME_PARLAY = 1 << MKT_PARLAY_BIT; // 0x04 legs > 1, many events
export const MKT_PLAYER_PROP = 1 << MKT_PLAYER_PROP_BIT; // 0x08 player stat market
export const MKT_MICRO_MARKET = 1 << MKT_MICRO_MARKET_BIT; // 0x10 throw-ins, corners, cards…
export const MKT_NO_SHARP_ORACLE = 1 << MKT_NO_SHARP_ORACLE_BIT; // 0x20 no Pinnacle, no PPM

export type MarketClassMask8 = number;

/** Every bit this module defines; a profile mask outside it is a build error. */
export const MARKET_CLASS_MASK_ALL =
  MKT_LIVE_IN_PLAY |
  MKT_BETBUILDER_SGP |
  MKT_CROSS_GAME_PARLAY |
  MKT_PLAYER_PROP |
  MKT_MICRO_MARKET |
  MKT_NO_SHARP_ORACLE;

export const MARKET_CLASS_BIT_NAMES: Readonly<Record<number, string>> = {
  [MKT_LIVE_IN_PLAY]: "MKT_LIVE_IN_PLAY",
  [MKT_BETBUILDER_SGP]: "MKT_BETBUILDER_SGP",
  [MKT_CROSS_GAME_PARLAY]: "MKT_CROSS_GAME_PARLAY",
  [MKT_PLAYER_PROP]: "MKT_PLAYER_PROP",
  [MKT_MICRO_MARKET]: "MKT_MICRO_MARKET",
  [MKT_NO_SHARP_ORACLE]: "MKT_NO_SHARP_ORACLE",
};

/**
 * The only place a ticket's bits are decided. Inputs are facts the ticket already
 * carries (state, canonical leg count, distinct events, market shape, oracle
 * coverage); no input is the channel name.
 */
export function deriveMarketClassMask8(
  isLiveInPlay: boolean,
  canonicalLegs: number,
  distinctEventCount: number,
  isPlayerProp: boolean,
  isMicroMarket: boolean,
  hasSharpOracle: boolean,
): MarketClassMask8 {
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
