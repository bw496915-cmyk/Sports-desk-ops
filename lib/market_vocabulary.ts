/**
 * @file lib/market_vocabulary.ts
 * @description Canonical `MarketKind` and `Period` vocabulary plus pure, compile-time-exhaustive
 * mapping functions from every existing market and period vocabulary across the repository.
 *
 * Additive bridge only: no existing consumer behavior is modified.
 */

import type {
  MarketCode as ShadowPricingMarketCode,
  PeriodCode as ShadowPricingPeriodCode,
} from "@sportsdesk-ops/contracts/shadow-pricing";
import type {
  MarketKind as PatternMaskMarketKind,
  Period as PatternMaskPeriod,
} from "../src/pricing/resolvePatternMask.ts";
import type { PpmMarketKind } from "../workers/ppm-live-ticks/src/spandora_wire.ts";
import type { ParsedMarket } from "./bet_market_parse.ts";
import type { ComboMarketKind } from "./canonical_combo_index.ts";
import type { F402ReportWagerTypeCode } from "./combo_identity.ts";
import type { WagerLeg } from "./f402_analyze_ingest.ts";
import type { MarketKey as GameAdminMarketKey } from "./game_admin_board.ts";
import type {
  CanonicalPeriod as LegTaxonomyPeriod,
  MarketKind as LegTaxonomyMarketKind,
} from "./leg_taxonomy.ts";
import type { NormalizedObservationTicket } from "./signatures/types.ts";

export const CANONICAL_MARKET_KINDS = [
  "spread",
  "total",
  "moneyline",
  "team_total",
  "player_prop",
  "prop",
  "teaser",
  "combo",
  "other",
] as const;

export type MarketKind = (typeof CANONICAL_MARKET_KINDS)[number];

export const CANONICAL_PERIODS = [
  "game",
  "1h",
  "2h",
  "1q",
  "2q",
  "3q",
  "4q",
  "1p",
  "2p",
  "3p",
  "reg",
  "f5",
  "inning",
  "set",
  "round",
  "live",
  "unknown",
] as const;

export type Period = (typeof CANONICAL_PERIODS)[number];

const LEG_TAXONOMY_MARKET_MAP = {
  spread: "spread",
  total: "total",
  moneyline: "moneyline",
  team_total: "team_total",
  player_prop: "player_prop",
  prop: "prop",
  teaser: "teaser",
  unknown: "other",
} as const satisfies Record<LegTaxonomyMarketKind, MarketKind>;

const LEG_TAXONOMY_PERIOD_MAP = {
  game: "game",
  "1h": "1h",
  "2h": "2h",
  "1q": "1q",
  "2q": "2q",
  "3q": "3q",
  "4q": "4q",
  live: "live",
} as const satisfies Record<LegTaxonomyPeriod, Period>;

const SHADOW_PRICING_MARKET_MAP = {
  spread: "spread",
  total: "total",
  moneyline: "moneyline",
  team_total: "team_total",
  player_prop: "player_prop",
  other: "other",
} as const satisfies Record<ShadowPricingMarketCode, MarketKind>;

const SHADOW_PRICING_PERIOD_MAP = {
  game: "game",
  "1h": "1h",
  "2h": "2h",
  "1q": "1q",
  "2q": "2q",
  "3q": "3q",
  "4q": "4q",
  p1: "1p",
  p2: "2p",
  p3: "3p",
  reg: "reg",
  f5: "f5",
  inning: "inning",
  set: "set",
  round: "round",
} as const satisfies Record<ShadowPricingPeriodCode, Period>;

const REGISTRY_MARKET_MAP = {
  moneyline: "moneyline",
  spread: "spread",
  total: "total",
  team_total: "team_total",
  player_prop: "player_prop",
  prop: "prop",
  combo: "combo",
} as const satisfies Record<string, MarketKind>;

const REGISTRY_PERIOD_MAP = {
  game: "game",
  match: "game",
  "1h": "1h",
  "2h": "2h",
  "1q": "1q",
  "2q": "2q",
  "3q": "3q",
  "4q": "4q",
  "1p": "1p",
  "2p": "2p",
  "3p": "3p",
  round: "round",
} as const satisfies Record<string, Period>;

const BET_MARKET_PARSE_MAP = {
  moneyline: "moneyline",
  spread: "spread",
  total: "total",
  team_total: "team_total",
  player_prop: "player_prop",
  prop: "prop",
  other: "other",
} as const satisfies Record<ParsedMarket["marketType"], MarketKind>;

const SIGNATURE_MARKET_MAP = {
  spread: "spread",
  total: "total",
  moneyline: "moneyline",
  other: "other",
} as const satisfies Record<
  NormalizedObservationTicket["marketKind"],
  MarketKind
>;

const GAME_ADMIN_MARKET_MAP = {
  spread: "spread",
  money: "moneyline",
  total: "total",
  teamTotal: "team_total",
} as const satisfies Record<GameAdminMarketKey, MarketKind>;

const ANALYZE_INGEST_LINE_TYPE_MAP = {
  spread: "spread",
  total: "total",
  money: "moneyline",
  other: "other",
} as const satisfies Record<WagerLeg["lineType"], MarketKind>;

const COMBO_MARKET_MAP = {
  spread: "spread",
  moneyline: "moneyline",
  total_over: "total",
  total_under: "total",
  prop: "prop",
  unknown: "other",
} as const satisfies Record<ComboMarketKind, MarketKind>;

const F402_WAGER_TYPE_CODE_MAP = {
  S: "spread",
  M: "moneyline",
  C: "other",
  T: "teaser",
  L: "total",
  E: "team_total",
  I: "combo",
  P: "combo",
  G: "other",
  A: "other",
} as const satisfies Record<F402ReportWagerTypeCode, MarketKind>;

const PPM_MARKET_MAP = {
  SPREAD: "spread",
  TOTAL: "total",
  TEAM_TOTAL: "team_total",
  MONEYLINE: "moneyline",
  OTHER: "other",
} as const satisfies Record<PpmMarketKind, MarketKind>;

const PATTERN_MASK_MARKET_MAP = {
  0: "spread",
  1: "total",
  2: "team_total",
} as const satisfies Record<PatternMaskMarketKind, MarketKind>;

const PATTERN_MASK_PERIOD_MAP = {
  0: "1q",
  1: "2q",
  2: "3q",
  3: "4q",
  4: "1h",
  5: "2h",
  6: "game",
} as const satisfies Record<PatternMaskPeriod, Period>;

/**
 * Pure, exhaustive vocabulary translators from each existing market/period taxonomy
 * into canonical `MarketKind` and `Period`.
 */
export class MarketVocabulary {
  private constructor() {}

  static fromLegTaxonomyMarketKind(kind: LegTaxonomyMarketKind): MarketKind {
    return LEG_TAXONOMY_MARKET_MAP[kind];
  }

  static fromLegTaxonomyPeriod(period: LegTaxonomyPeriod): Period {
    return LEG_TAXONOMY_PERIOD_MAP[period];
  }

  static fromShadowPricingMarketCode(
    code: ShadowPricingMarketCode,
  ): MarketKind {
    return SHADOW_PRICING_MARKET_MAP[code];
  }

  static fromShadowPricingPeriodCode(code: ShadowPricingPeriodCode): Period {
    return SHADOW_PRICING_PERIOD_MAP[code];
  }

  static fromRegistryMarketId(id: string): MarketKind | null {
    const key = id.trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(REGISTRY_MARKET_MAP, key)
      ? REGISTRY_MARKET_MAP[key as keyof typeof REGISTRY_MARKET_MAP]
      : null;
  }

  static fromRegistryPeriodToken(token: string): Period | null {
    const key = token.trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(REGISTRY_PERIOD_MAP, key)
      ? REGISTRY_PERIOD_MAP[key as keyof typeof REGISTRY_PERIOD_MAP]
      : null;
  }

  static fromBetMarketParseType(
    marketType: ParsedMarket["marketType"],
  ): MarketKind {
    return BET_MARKET_PARSE_MAP[marketType];
  }

  static fromSignatureMarketKind(
    kind: NormalizedObservationTicket["marketKind"],
  ): MarketKind {
    return SIGNATURE_MARKET_MAP[kind];
  }

  static fromGameAdminMarketKey(key: GameAdminMarketKey): MarketKind {
    return GAME_ADMIN_MARKET_MAP[key];
  }

  static fromAnalyzeIngestLineType(lineType: WagerLeg["lineType"]): MarketKind {
    return ANALYZE_INGEST_LINE_TYPE_MAP[lineType];
  }

  static fromComboMarketKind(kind: ComboMarketKind): MarketKind {
    return COMBO_MARKET_MAP[kind];
  }

  static fromF402WagerTypeCode(code: F402ReportWagerTypeCode): MarketKind {
    return F402_WAGER_TYPE_CODE_MAP[code];
  }

  static fromPpmMarketKind(kind: PpmMarketKind): MarketKind {
    return PPM_MARKET_MAP[kind];
  }

  static fromPatternMaskMarketKind(kind: PatternMaskMarketKind): MarketKind {
    return PATTERN_MASK_MARKET_MAP[kind];
  }

  static fromPatternMaskPeriod(period: PatternMaskPeriod): Period {
    return PATTERN_MASK_PERIOD_MAP[period];
  }
}
