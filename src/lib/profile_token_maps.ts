/**
 * @file src/lib/profile_token_maps.ts
 * @description Fixed-width integer LUT token mappings for `[f402.profile]`, `[gslive.profile]`,
 * and `[pm.profile]` bit-sliced predicate tables.
 */

export const CHANNEL_BIT_MAP: Readonly<Record<string, number>> = {
  Internet: 0,
  ALERT: 1,
  BLOCKED: 2,
  GATEWAY: 3,
  CSLEVEL2: 4,
  GSBUILDER: 5,
  GSLIVE: 6,
};

export const STAT_CAT_BIT_MAP: Readonly<Record<string, number>> = {
  CORE: 0,
  THROW_INS: 1,
  TACKLES: 2,
  CORNERS: 3,
  CARDS: 4,
  PLAYER_POINTS: 5,
  PLAYER_COMBO: 6,
  PLAYER_TD: 7,
  PLAYER_SOG: 8,
  PLAYER_GOALS: 9,
  ARB_CONTRACT: 10,
};

export const PROP_SCOPE_BIT_MAP: Readonly<Record<string, number>> = {
  GAME: 0,
  TEAM: 1,
  MATCH: 2,
  PLAYER: 3,
  MULTI_LEG: 4,
  SENTINEL: 5,
  EXCHANGE: 6,
};

export const ORACLE_TIER_BIT_MAP: Readonly<Record<string, number>> = {
  NONE: 0,
  DERIVED_CLOSE: 1,
  PPM_TICK: 2,
  PINNACLE_XML: 3,
};
