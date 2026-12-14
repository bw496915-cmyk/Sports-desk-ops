/**
 * @file src/lib/taxonomy_code_registry.ts
 * @description Unified, searchable registry across SportsDesk taxonomy families, sports,
 * subSports, periods, markets, `MarketClassMask8` bitmask flags, domain profile codes,
 * bridge/channel routing tokens, stat/scope/oracle LUT tokens, and optional F402 catalog subSports.
 */

import { fileURLToPath } from "node:url";
import { loadFantasy402SportCatalogFromFile } from "../../catalog/fantasy402_sport_catalog.ts";
import {
  MARKET_CODES,
  MARKET_LABELS,
  PERIOD_CODES,
  PERIOD_DEFAULT_LABELS,
  PERIOD_PORTAL_NUMBERS,
  SPORT_CODES,
  SPORT_LABELS,
  SUBSPORT_TAXONOMY_CATALOG,
} from "../../lib/market_taxonomy_catalog.ts";

export type TaxonomyCodeKind =
  | "taxonomy_family"
  | "sport"
  | "subsport"
  | "period"
  | "market"
  | "market_bit"
  | "profile"
  | "channel"
  | "stat_token"
  | "p118_market_topic"
  | "p118_market_code"
  | "f402_subsport";

export type BridgeDomainFilter = "PARTNER_118" | "FANTASY_402" | "PM";
export type PpmCatalogScope = "both" | "prematch" | "live";

export const VALID_TAXONOMY_KINDS: readonly TaxonomyCodeKind[] = [
  "taxonomy_family",
  "sport",
  "subsport",
  "period",
  "market",
  "market_bit",
  "profile",
  "channel",
  "stat_token",
  "p118_market_topic",
  "p118_market_code",
  "f402_subsport",
];

export const VALID_BRIDGE_DOMAINS: readonly BridgeDomainFilter[] = [
  "PARTNER_118",
  "FANTASY_402",
  "PM",
];

export const VALID_PPM_SCOPES: readonly PpmCatalogScope[] = [
  "both",
  "prematch",
  "live",
];

export interface TaxonomyCodeEntry {
  readonly code: string;
  readonly kind: TaxonomyCodeKind;
  readonly label: string;
  readonly sport: string | null;
  readonly category: string | null;
  readonly bridges: readonly BridgeDomainFilter[];
  readonly channels: readonly string[];
  readonly marketMask: number | null;
  readonly marketMaskHex: string | null;
  readonly profileCode: string | null;
  readonly profileNumber: number | null;
  readonly numericCode: number | null;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly source: string;
  readonly marketIds?: readonly number[] | undefined;
  readonly marketIdTotalCount?: number | undefined;
  readonly marketIdSpan?: readonly [number, number] | undefined;
  readonly marketIdCoverage?: "exact" | "summary_partial" | undefined;
  readonly ppmCatalogScope?: PpmCatalogScope | undefined;
  readonly ppmMarketClass?: string | undefined;
}

export interface TaxonomySearchFilters {
  readonly query?: string | undefined;
  readonly kinds?: readonly TaxonomyCodeKind[] | undefined;
  readonly sport?: string | undefined;
  readonly bridge?: BridgeDomainFilter | undefined;
  readonly channel?: string | undefined;
  readonly category?: string | undefined;
  readonly mask?: number | undefined;
  readonly marketId?: number | undefined;
  readonly ppmScope?: PpmCatalogScope | undefined;
  readonly marketClass?: string | undefined;
  readonly profile?: string | undefined;
  readonly limit?: number | undefined;
  readonly includeF402Catalog?: boolean | undefined;
  readonly catalogPath?: string | undefined;
  readonly includePpmMap?: boolean | undefined;
  readonly ppmMapPath?: string | undefined;
}

export interface DecodedMarketBitFlag {
  readonly bit: number;
  readonly hex: string;
  readonly code: string;
  readonly summary: string;
}

export interface MarketMaskDecodeReport {
  readonly mask: number;
  readonly hex: string;
  readonly flags: readonly DecodedMarketBitFlag[];
  readonly matchingProfiles: readonly TaxonomyCodeEntry[];
  readonly matchingFamilies: readonly TaxonomyCodeEntry[];
}

export class TaxonomyCliError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "TaxonomyCliError";
    this.code = code;
  }
}

const DEFAULT_F402_CATALOG_PATH = fileURLToPath(
  new URL(
    "../../tests/fixtures/fantasy402-sport-catalog-2026-10-21.json",
    import.meta.url,
  ),
);

const DEFAULT_PPM_MAP_PATH = fileURLToPath(
  new URL(
    "../../tests/fixtures/ppm-market-map-2026-12-13.jsonl",
    import.meta.url,
  ),
);

function formatMaskHex(mask: number | null): string | null {
  if (mask === null) return null;
  const byteVal = mask & 0xff;
  return byteVal < 0x10
    ? `0x0${byteVal.toString(16)}`
    : `0x${byteVal.toString(16)}`;
}

/** Normalizes user search text by lowercasing and stripping hyphens, underscores, slashes, and spaces. */
export function normalizeSearchToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s\-_/]+/g, "");
}

/** Parses `0x30` hex or `48` decimal mask values within `0..255`. */
export function parseMaskValue(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_INVALID_MASK",
      'Mask cannot be empty; expected hex (e.g. "0x30") or integer (0..255). Example: sportsdesk-taxonomy list --mask 0x30',
    );
  }
  const value = trimmed.startsWith("0x")
    ? Number.parseInt(trimmed.slice(2), 16)
    : Number(trimmed);
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_INVALID_MASK",
      `Invalid mask "${raw}"; expected hex (0x00..0xff) or integer (0..255). Example: sportsdesk-taxonomy list --mask 0x30`,
    );
  }
  return value;
}

/** Parses a positive integer Partner 118 / Ganchrow market type ID. */
export function parseMarketIdValue(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_INVALID_MARKET_ID",
      `Invalid market ID "${raw}"; expected positive integer. Example: sportsdesk-taxonomy list --market-id 345`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_INVALID_MARKET_ID",
      `Invalid market ID "${raw}"; expected positive integer. Example: sportsdesk-taxonomy list --market-id 345`,
    );
  }
  return value;
}

/** Parses PPM catalog scope flags (`both` | `prematch` | `live` | `b` | `p` | `l`). */
export function parsePpmScopeValue(raw: string): PpmCatalogScope {
  const lower = raw.trim().toLowerCase();
  if (lower === "b" || lower === "both") return "both";
  if (lower === "p" || lower === "prematch") return "prematch";
  if (lower === "l" || lower === "live") return "live";
  throw new TaxonomyCliError(
    "ERR_TAXONOMY_INVALID_PPM_SCOPE",
    `Unknown --ppm-scope "${raw}". Valid: both, prematch, live (or b, p, l). Example: sportsdesk-taxonomy list --ppm-scope live`,
  );
}

/** Expands comma-separated integer IDs and inclusive `a-b` / `a–b` ranges into sorted unique numbers. */
export function expandIdSpec(spec: string): number[] {
  const out = new Set<number>();
  for (const part of spec.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const rangeMatch = /^(\d+)\s*[-–]\s*(\d+)$/.exec(trimmed);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start > 0 && end >= start && end - start <= 1000) {
        for (let id = start; id <= end; id++) out.add(id);
      }
      continue;
    }
    const single = Number(trimmed);
    if (Number.isInteger(single) && single > 0) out.add(single);
  }
  return [...out].sort((a, b) => a - b);
}

const BRIDGE_MAP: Readonly<Record<string, readonly BridgeDomainFilter[]>> = {
  P118: ["PARTNER_118"],
  F402: ["FANTASY_402"],
  PM: ["PM"],
  BOTH: ["FANTASY_402", "PARTNER_118"],
};

const CHANNEL_SET_MAP: Readonly<Record<string, readonly string[]>> = {
  GS: ["GSBUILDER", "GSLIVE"],
  INET: ["INTERNET"],
  CORE: ["INTERNET", "GSLIVE"],
  MULTI: ["INTERNET", "GSBUILDER"],
  ALERT: ["ALERT"],
  BLOCKED: ["BLOCKED"],
  AB: ["ALERT", "BLOCKED"],
  GW: ["GATEWAY"],
};

const PROFILE_BY_NUM: Readonly<Record<string, string>> = {
  "101": "F402_REC_ROUND_ROBIN",
  "102": "F402_SENTINEL_MIRROR",
  "201": "GSLIVE_INPLAY_SHARP",
  "202": "GSLIVE_MICRO_MARKET_SNIPER",
  "203": "GSLIVE_BETBUILDER_SGP",
  "204": "GSLIVE_STANDARD_PLAYER_PROP",
  "301": "PM_ARB_GATEWAY_BRIDGE",
};

// Format: code|label|sport|category|bridgeKey|channelKey|maskHex|profileNum|aliasesCsv|summary
const FAMILY_ROWS: readonly string[] = [
  "SOCCER_TEAM_THROW_INS|Soccer / Team Throw-Ins|Soccer|TEAM_PROP|P118|GS|0x30|202|throwin,throwins,throw-in,throw-ins,team throw-ins,micro|Team total throw-ins niche soccer micro-market.",
  "SOCCER_MATCH_THROW_INS|Soccer / Match Throw-Ins|Soccer|MATCH_PROP|P118|GS|0x30|202|throwin,throwins,match throw-ins,total team throw-ins,micro|Full-match total throw-ins niche soccer micro-market.",
  "SOCCER_TEAM_TACKLES|Soccer / Team Tackles|Soccer|TEAM_PROP|P118|GS|0x30|202|tackle,tackles,team tackles,micro|Team total tackles niche soccer micro-market.",
  "SOCCER_MATCH_TACKLES|Soccer / Match Tackles|Soccer|MATCH_PROP|P118|GS|0x30|202|tackle,tackles,match tackles,total tackles,micro|Full-match total tackles niche soccer micro-market.",
  "SOCCER_CORNERS|Soccer / Corners|Soccer|TEAM_PROP|P118|GS|0x30|202|corner,corners,soccer corners,micro|Soccer team/match corner kick micro-market.",
  "SOCCER_CARDS|Soccer / Cards|Soccer|TEAM_PROP|P118|GS|0x30|202|card,cards,bookings,yellow cards,micro|Soccer booking points / total cards micro-market.",
  "SOCCER_SHOTS|Soccer / Shots|Soccer|PLAYER_PROP|P118|GS|0x30|202|shot,shots,shots on target,soccer shots|Soccer team or player shots on target micro-market.",
  "SOCCER_PLAYER_PROP|Soccer / Player Prop|Soccer|PLAYER_PROP|P118|GS|0x28|204|soccer prop,player prop|Standard soccer player proposition.",
  "BASKETBALL_PLAYER_POINTS|Basketball / Player Points|Basketball|PLAYER_PROP|P118|GS|0x28|204|points,player points,nba points,total points|NBA/NCAAB player total points single proposition.",
  "BASKETBALL_PLAYER_COMBO|Basketball / Player Combos|Basketball|PLAYER_PROP|P118|GS|0x28|204|combo,combos,pra,p+r,p+a,r+a,pts+reb+ast|Basketball composite player stats (PRA, P+R, P+A, R+A).",
  "BASKETBALL_PLAYER_REBOUNDS|Basketball / Player Rebounds|Basketball|PLAYER_PROP|P118|GS|0x28|204|rebounds,reb,player rebounds|Basketball player total rebounds proposition.",
  "BASKETBALL_PLAYER_ASSISTS|Basketball / Player Assists|Basketball|PLAYER_PROP|P118|GS|0x28|204|assists,ast,player assists|Basketball player total assists proposition.",
  "BASKETBALL_PLAYER_THREES|Basketball / Player Threes|Basketball|PLAYER_PROP|P118|GS|0x28|204|threes,3pm,3ptm,three pointers|Basketball player three-pointers made proposition.",
  "BASKETBALL_PLAYER_PROP|Basketball / Player Prop|Basketball|PLAYER_PROP|P118|GS|0x28|204|basketball prop,nba prop|Fallback single basketball player proposition.",
  "FOOTBALL_PLAYER_TOUCHDOWNS|Football / Player Touchdowns|Football|PLAYER_PROP|P118|GS|0x28|204|td,tds,touchdown,touchdowns,anytime td|NFL/CFB player anytime or total touchdowns prop.",
  "FOOTBALL_PLAYER_PASSING|Football / Player Passing|Football|PLAYER_PROP|P118|GS|0x28|204|passing,pass yards,pass attempts,completions|NFL/CFB quarterback passing stats proposition.",
  "FOOTBALL_PLAYER_RUSHING|Football / Player Rushing|Football|PLAYER_PROP|P118|GS|0x28|204|rushing,rush yards,carries|NFL/CFB player rushing stats proposition.",
  "FOOTBALL_PLAYER_RECEIVING|Football / Player Receiving|Football|PLAYER_PROP|P118|GS|0x28|204|receiving,receptions,rec yards|NFL/CFB player receiving stats proposition.",
  "FOOTBALL_ROUND_ROBIN|Football / Round Robin|Football|MULTI_LEG|F402|INET|0x04|101|round robin,roundrobin,rr,p.|Fantasy402 Internet cross-game NFL/CFB round robin.",
  "FOOTBALL_PLAYER_PROP|Football / Player Prop|Football|PLAYER_PROP|P118|GS|0x28|204|football prop,nfl prop|Fallback single football player proposition.",
  "HOCKEY_PLAYER_SOG|Hockey / Player SOG|Hockey|PLAYER_PROP|P118|GS|0x2a|203|sog,shots on goal,nhl sog,sog parlay|Hockey player SOG (single 0x28 or SGP parlay 0x2a).",
  "HOCKEY_PLAYER_GOALS|Hockey / Player Goals|Hockey|PLAYER_PROP|P118|GS|0x28|204|goals,anytime goal,nhl goals|Hockey anytime or total player goals proposition.",
  "HOCKEY_PLAYER_POINTS|Hockey / Player Points|Hockey|PLAYER_PROP|P118|GS|0x28|204|hockey points,nhl points|Hockey player points proposition.",
  "HOCKEY_PLAYER_SAVES|Hockey / Player Saves|Hockey|PLAYER_PROP|P118|GS|0x28|204|saves,goalie saves|Hockey goalie total saves proposition.",
  "HOCKEY_PLAYER_PROP|Hockey / Player Prop|Hockey|PLAYER_PROP|P118|GS|0x28|204|hockey prop,nhl prop|Fallback single hockey player proposition.",
  "BASEBALL_PLAYER_PROP|Baseball / Player Prop|Baseball|PLAYER_PROP|P118|GS|0x28|204|baseball prop,mlb prop|Single baseball player proposition.",
  "CORE_SPREAD|Core / Spread|All|CORE_LINE|BOTH|CORE|0x00||spread,handicap,pointspread|Core side / point-spread handicap market.",
  "CORE_TOTAL|Core / Total|All|CORE_LINE|BOTH|CORE|0x00||total,over-under,ou|Core game total (Over / Under) market.",
  "CORE_TEAM_TOTAL|Core / Team Total|All|CORE_LINE|BOTH|CORE|0x00||team total,team_total,tt|Derivative single-team total market.",
  "CORE_MONEYLINE|Core / Moneyline|All|CORE_LINE|BOTH|CORE|0x00||moneyline,ml,h2h|Core 2-way or 3-way moneyline winner market.",
  "CORE_ALT_LINE|Core / Alt Line|All|CORE_LINE|BOTH|CORE|0x00||alt line,alternate spread,5000+ rot|Alternate spread/total (+5000 rotation offset).",
  "MULTI_PARLAY|Multi / Parlay|All|MULTI_LEG|BOTH|MULTI|0x04|101|parlay,acca,multi|Cross-game or same-game multi-leg parlay fallback.",
  "MULTI_TEASER|Multi / Teaser|Football|MULTI_LEG|F402|INET|0x04|101|teaser,6pt teaser,wong|Multi-leg point-adjusted teaser wager.",
  "MULTI_ROUND_ROBIN|Multi / Round Robin|All|MULTI_LEG|F402|INET|0x04|101|round robin,roundrobin,rr|Cross-sport multi-ticket round robin combinatoric bet.",
  "SENTINEL_ALERT|Sentinel / ALERT|All|SENTINEL|F402|ALERT|0x00|102|alert,sentinel,$0 vol|$0-volume Fantasy402 ALERT sentinel.",
  "SENTINEL_BLOCKED|Sentinel / BLOCKED|All|SENTINEL|BOTH|BLOCKED|0x00|102|blocked,sentinel,rejected|$0-volume BLOCKED sentinel.",
];

// Format: code|bit|maskHex|label|aliasesCsv|summary
const MARKET_BIT_ROWS: readonly string[] = [
  "MKT_LIVE_IN_PLAY|0|0x01|Live In-Play Execution|0x01,bit0,live,inplay,wager_type_g|In-play execution state (isLive=true or WagerType='G').",
  "MKT_BETBUILDER_SGP|1|0x02|BetBuilder Same-Game Parlay|0x02,bit1,sgp,betbuilder,same game|canonicalLegs > 1 && distinctEventCount === 1.",
  "MKT_CROSS_GAME_PARLAY|2|0x04|Cross-Game Parlay / Round Robin|0x04,bit2,parlay,round robin,cross-game|canonicalLegs > 1 && distinctEventCount > 1.",
  "MKT_PLAYER_PROP|3|0x08|Player Proposition|0x08,bit3,prop,player prop|Player single or combo stat proposition.",
  "MKT_MICRO_MARKET|4|0x10|Niche Micro-Market|0x10,bit4,micro,throwins,throw-ins,tackles,corners,cards|Niche team/match prop (throw-ins, tackles, corners, cards).",
  "MKT_NO_SHARP_ORACLE|5|0x20|Zero Sharp Oracle Coverage|0x20,bit5,no oracle,unmatched,stale|0 Pinnacle XML snapshots and 0 PPM live ticks matched.",
];

// Format: code|label|sport|category|bridgeKey|channelKey|maskHex|profileNum|aliasesCsv|summary
const PROFILE_ROWS: readonly string[] = [
  "F402_REC_ROUND_ROBIN|F402 Cross-Game Round Robin|All|REC|F402|INET|0x04|101|101,f402,round robin,rr|F402 Internet cross-game parlay / round robin (delay tier 0).",
  "F402_SENTINEL_MIRROR|F402 Sentinel ALERT/BLOCKED Mirror|All|SENTINEL|BOTH|AB|0x00|102|102,sentinel,alert,blocked|Isolates $0-volume ALERT and BLOCKED sentinels.",
  "GSLIVE_INPLAY_SHARP|GSLive In-Play Sharp|All|INPLAY|P118|GS|0x01|201|201,inplay,live sharp,broadcast surge|Priority 5 · 12s delay (Tier 1) · requires 0x01.",
  "GSLIVE_MICRO_MARKET_SNIPER|GSLive Niche Micro-Market Sniper|Soccer|MICRO|P118|GS|0x30|202|202,0x30,throwins,throw-ins,tackles,corners,cards,sniper|Priority 10 · 12s delay · $150 cap · requires 0x30.",
  "GSLIVE_BETBUILDER_SGP|GSLive Same-Game BetBuilder SGP|All|BETBUILDER|P118|GS|0x02|203|203,0x02,0x2a,sgp,betbuilder,sog parlay|Priority 15 · 11s delay (Tier 2) · correlation tax.",
  "GSLIVE_STANDARD_PLAYER_PROP|GSLive Standard Player Prop|All|STANDARD|P118|GS|0x08|204|204,0x08,0x28,player prop,nba prop,nfl td|Priority 25 · 10s delay (Tier 3) · forbids SGP/micro.",
  "PM_ARB_GATEWAY_BRIDGE|Prediction Market Gateway Bridge|All|ARB|PM|GW|0x00|301|301,pm,gateway,prediction market|Prediction market Gateway arbitrage bridge cap.",
];

// Format: code|tokenId|bridge|label|aliasesCsv|summary
const CHANNEL_ROWS: readonly string[] = [
  "GSBUILDER|5|PARTNER_118|Partner 118 GSBuilder Channel|L22.N1402,p118,builder|Ganchrow prop/builder transport.",
  "GSLIVE|6|PARTNER_118|Partner 118 GSLive Channel|L23.N0412,p118|Ganchrow live/straight transport (500ms SLA).",
  "INTERNET|0|FANTASY_402|Fantasy402 Internet Channel|L18.N0204,f402|Primary Fantasy402 web/mobile sportsbook channel.",
  "ALERT|1|FANTASY_402|Fantasy402 ALERT Sentinel|L21.N0884,sentinel|$0-volume mirror/alert sentinel.",
  "BLOCKED|2|PARTNER_118|Blocked Reject Sentinel|L19.N0518,rejected,sentinel|$0-volume rejected/blocked bet sentinel.",
  "GATEWAY|3|PM|Gateway Bridge Channel|L20.N1105,exchange|External gateway bridge (F402 & PM).",
  "CSLEVEL2|4|FANTASY_402|CS Level 2 Desk Channel|L24.N2019,cs|Fantasy402 clerk / CS level-2 manual ticket writer.",
];

// Format: code|tokenId|group|sport|aliasesCsv|summary
const STAT_TOKEN_ROWS: readonly string[] = [
  "THROW_INS|1|STAT_CAT|Soccer|throwin,throwins,throw-in|Stat category LUT id=1 for soccer throw-ins.",
  "TACKLES|2|STAT_CAT|Soccer|tackle,tackles|Stat category LUT id=2 for soccer tackles.",
  "CORNERS|3|STAT_CAT|Soccer|corner,corners|Stat category LUT id=3 for soccer corners.",
  "CARDS|4|STAT_CAT|Soccer|card,cards,booking|Stat category LUT id=4 for soccer cards.",
  "PLAYER_POINTS|5|STAT_CAT|Basketball|points,pts|Stat category LUT id=5 for player points.",
  "PLAYER_COMBO|6|STAT_CAT|Basketball|pra,combos|Stat category LUT id=6 for player combo props.",
  "PLAYER_TD|7|STAT_CAT|Football|td,touchdowns|Stat category LUT id=7 for football touchdowns.",
  "PLAYER_SOG|8|STAT_CAT|Hockey|sog,shots on goal|Stat category LUT id=8 for hockey SOG.",
  "PLAYER_GOALS|9|STAT_CAT|Hockey|goals,anytime goal|Stat category LUT id=9 for player goals.",
  "ARB_CONTRACT|10|STAT_CAT||arb,pm|Stat category LUT id=10 for prediction market contracts.",
  "GAME|0|PROP_SCOPE||full game|Prop scope LUT id=0 (full game).",
  "TEAM|1|PROP_SCOPE||team prop,throwins,tackles|Prop scope LUT id=1 (single team total).",
  "MATCH|2|PROP_SCOPE||match prop,both teams|Prop scope LUT id=2 (combined match total).",
  "PLAYER|3|PROP_SCOPE||player|Prop scope LUT id=3 (individual player).",
  "MULTI_LEG|4|PROP_SCOPE||sgp,parlay|Prop scope LUT id=4 (multi-leg combination).",
  "NONE|0|ORACLE_TIER||unmatched,0x20|Oracle tier LUT id=0 (no sharp reference).",
  "DERIVED_CLOSE|1|ORACLE_TIER||book close|Oracle tier LUT id=1 (internal derived book close).",
  "PPM_TICK|2|ORACLE_TIER||pandora,ticks|Oracle tier LUT id=2 (live Ganchrow/PPM tick stream).",
  "PINNACLE_XML|3|ORACLE_TIER||pinnacle,xml|Oracle tier LUT id=3 (external Pinnacle XML snapshot).",
];

// Format: code|sport|topic|category|maskHex|profileNum|coverage|totalCount|span|idSpec|aliasesCsv|summary
// Note: `summary_partial` stores ONLY explicitly enumerated notable IDs in `idSpec`, never fabricated intermediates.
const P118_MARKET_TOPIC_ROWS: readonly string[] = [
  "P118_BASEBALL_HITS|Baseball|Hits|PLAYER_PROP|0x28|204|summary_partial|36|121-2964|2232,2233|hits,team hits,baseball hits|36 ids, 121-2964. Team lines are 2232 and 2233.",
  "P118_BASEBALL_HOME_RUNS|Baseball|Home runs|PLAYER_PROP|0x28|204|summary_partial|54|170-2811|883,884,885,886|home runs,hrs,hr,team home runs|54 ids, 170-2811. Match total 884, spread 883, team 885 and 886.",
  "P118_BASEBALL_WALKS|Baseball|Walks|PLAYER_PROP|0x28|204|exact|9|2362-2880|2362,2470,2629,2653,2658,2853,2878,2879,2880|walks,bb,bases on balls|9 exact ids across Baseball Walks (2362-2880).",
  "P118_BASKETBALL_ASSISTS|Basketball|Assists|PLAYER_PROP|0x28|204|summary_partial|49|78-2954|385,386|assists,ast,team assists|49 ids, 78-2954. Team lines are 386 and 385.",
  "P118_BASKETBALL_REBOUNDS|Basketball|Rebounds|PLAYER_PROP|0x28|204|summary_partial|48|83-2870|808,810,811,812|rebounds,reb,team rebounds|48 ids, 83-2870. Total 812, spread 808, team 810 and 811.",
  "P118_BASKETBALL_STEALS|Basketball|Steals|PLAYER_PROP|0x28|204|exact|19|82-2838|82,381,536,809,813-815,1124,1440-1447,1474,1555,2838|steals,stl,basketball steals|19 exact ids across Basketball Steals (82-2838).",
  "P118_BASKETBALL_THREES|Basketball|Threes|PLAYER_PROP|0x28|204|exact|14|537-2871|537,652,805-807,983,1373,1504,1744,2426,2427,2518,2519,2871|threes,3pm,3pt,three pointers|14 exact ids across Basketball Threes (537-2871).",
  "P118_CRICKET_OVERS|Cricket|Overs|MICRO|0x30|202|exact|20|23-58|23,24,28,29,34,35,40,42,45-50,53-58|overs,cricket overs|20 exact ids across Cricket Overs (23-58).",
  "P118_DARTS_180S|Darts|180s|MICRO|0x30|202|exact|4|541-544|541,542,543,544|180s,180,darts 180s|4 exact ids across Darts 180s (541-544).",
  "P118_ESPORTS_KILLS|Esports|Kills|MICRO|0x30|202|exact|7|104-110|104-110|kills,esports kills|7 exact ids across Esports Kills (104-110).",
  "P118_ESPORTS_OBJECTIVES|Esports|Objectives|MICRO|0x30|202|exact|4|598-601|598,599,600,601|objectives,esports objectives,dragons,towers|4 exact ids across Esports Objectives (598-601).",
  "P118_FOOTBALL_FIRST_DOWNS|Football|First downs|TEAM_PROP|0x30|202|exact|5|229-2020|229,602,1285,2019,2020|first downs,1st downs|5 exact ids across Football First downs (229-2020).",
  "P118_FOOTBALL_PASSING|Football|Passing|PLAYER_PROP|0x28|204|summary_partial|84|86-2970|2686,2687|passing,pass attempts,pass yards|84 ids, 86-2970. Team attempts are 2686 and 2687.",
  "P118_FOOTBALL_PUNTS|Football|Punts|TEAM_PROP|0x30|202|exact|22|221-2712|221,228,635,636,647,682,745,784,1218,1270,1291,2004,2005,2037,2039,2701,2704-2707,2711,2712|punts,football punts|22 exact ids across Football Punts (221-2712).",
  "P118_FOOTBALL_RECEIVING|Football|Receiving|PLAYER_PROP|0x28|204|summary_partial|94|88-2969|2968,2969|receiving,receptions,rec yards|94 ids, 88-2969. Team yards are 2968 and 2969.",
  "P118_FOOTBALL_RUSHING|Football|Rushing|PLAYER_PROP|0x28|204|summary_partial|92|89-2967|1261,1262,1263,1264,1265,1266|rushing,rush attempts,rush yards,rush tds|92 ids, 89-2967. Attempts 1261/1262, yards 1263/1264, touchdowns 1265/1266.",
  "P118_FOOTBALL_SACKS|Football|Sacks|TEAM_PROP|0x30|202|exact|24|222-2608|222,645,739-741,786,1068,1080,1278,1293,1294,1297,1328,1693,1703,2015,2016,2306,2369,2403,2404,2606-2608|sacks,qb sacks|24 exact ids across Football Sacks (222-2608).",
  "P118_FOOTBALL_SAFETIES|Football|Safeties|MICRO|0x30|202|exact|14|95-2849|95,292,300,699-702,845,1410,1451,1452,1458,2135,2849|safeties,safety|14 exact ids across Football Safeties (95-2849).",
  "P118_FOOTBALL_TOUCHDOWNS|Football|Touchdowns|PLAYER_PROP|0x28|204|summary_partial|68|65-2726|173,174|touchdowns,tds,td,team touchdowns|68 ids, 65-2726. Team totals are 173 and 174.",
  "P118_FOOTBALL_TURNOVERS|Football|Turnovers|TEAM_PROP|0x30|202|exact|8|318-2691|318,380,642,643,2000,2017,2690,2691|turnovers,interceptions,fumbles|8 exact ids across Football Turnovers (318-2691).",
  "P118_HOCKEY_FACEOFFS|Hockey|Faceoffs|MICRO|0x30|202|exact|3|1930-1932|1930,1931,1932|faceoffs,faceoff,opening faceoff|3 exact ids across Hockey Faceoffs (1930-1932).",
  "P118_HOCKEY_POWER_PLAY|Hockey|Power play|MICRO|0x30|202|exact|1|216-216|216|power play,powerplay,pp|Exact id 216 for Hockey Power play.",
  "P118_SOCCER_CARDS|Soccer|Cards|TEAM_PROP|0x30|202|exact|33|111-2950|111-116,152,360,365,366,577,594,975,1059,1193,1194,1214,1780-1782,2256,2257,2567,2568,2631,2769,2860,2924,2933,2945,2946,2948,2950|cards,bookings,yellow cards,red cards|33 exact ids across Soccer Cards (111-2950).",
  "P118_SOCCER_CORNERS|Soccer|Corners|TEAM_PROP|0x30|202|exact|17|101-2934|101,102,103,149,356,358,359,364,370,549,576,593,1192,2234,2255,2920,2934|corners,corner kicks,soccer corners|17 exact ids across Soccer Corners (101-2934).",
  "P118_SOCCER_FOULS|Soccer|Fouls|TEAM_PROP|0x30|202|exact|8|317-2824|317,1221,1224,1922,2452,2453,2810,2824|fouls,soccer fouls|8 exact ids across Soccer Fouls (317-2824).",
  "P118_SOCCER_FREE_KICKS|Soccer|Free kicks|TEAM_PROP|0x30|202|exact|2|361-2937|361,2937|free kicks,freekicks|2 exact ids across Soccer Free kicks (361, 2937).",
  "P118_SOCCER_GOAL_KICKS|Soccer|Goal kicks|TEAM_PROP|0x30|202|exact|6|362-2877|362,373,391,1223,2876,2877|goal kicks,goalkicks|6 exact ids across Soccer Goal kicks (362-2877).",
  "P118_SOCCER_GOALS|Soccer|Goals|MATCH_PROP|0x28|204|summary_partial|146|61-2944|1916-1919|goals,total goals,power-play,field-goal|146 ids, 61-2944. Power-play 1916-1919 and field-goal names match the word 'goal'.",
  "P118_SOCCER_OFFSIDES|Soccer|Offsides|TEAM_PROP|0x30|202|exact|7|344-2826|344,976,1225,2215,2692,2693,2826|offsides,offside|7 exact ids across Soccer Offsides (344-2826).",
  "P118_SOCCER_PENALTIES|Soccer|Penalties|MICRO|0x30|202|summary_partial|30|206-2922|2258,2259|penalties,penalty,converted penalty,missed penalty|30 ids, 206-2922. Converted 2258, missed 2259.",
  "P118_SOCCER_SHOTS|Soccer|Shots|TEAM_PROP|0x30|202|exact|26|193-2884|193,215,367,510,977,1260,1740,1970,2057-2059,2064,2205,2206,2208,2275,2276,2485-2487,2503-2505,2749,2865,2884|shots,soccer shots|26 exact ids across Soccer Shots (193-2884).",
  "P118_SOCCER_SHOTS_ON_TARGET|Soccer|Shots on target|TEAM_PROP|0x30|202|exact|7|207-1907|207,208,209,210,395,396,1907|shots on target,sot,shots on goal|7 exact ids across Soccer Shots on target (207-1907).",
  "P118_SOCCER_TACKLES|Soccer|Tackles|TEAM_PROP|0x30|202|exact|15|480-2972|480,483,1069,1072,1267,1268,1295,1318,1323,1865,2373,2377,2378,2971,2972|tackle,tackles,match tackles,team tackles|15 exact ids across Soccer Tackles (480-2972).",
  "P118_SOCCER_THROW_INS|Soccer|Throw-ins|TEAM_PROP|0x30|202|exact|8|345-1228|345,355,363,986,987,988,989,1228|throwin,throwins,throw-in,throw-ins|8 exact ids across Soccer Throw-ins (345-1228).",
  "P118_TENNIS_ACES|Tennis|Aces|MICRO|0x30|202|exact|3|440-442|440,441,442|aces,tennis aces|3 exact ids across Tennis Aces (440-442).",
  "P118_TENNIS_DOUBLE_FAULTS|Tennis|Double faults|MICRO|0x30|202|exact|3|443-445|443,444,445|double faults,df|3 exact ids across Tennis Double faults (443-445).",
];

/** Builds the deterministic in-memory code registry from SSOT definitions. */
export function buildBaseTaxonomyCodeRegistry(): TaxonomyCodeEntry[] {
  const entries: TaxonomyCodeEntry[] = [];

  for (const row of FAMILY_ROWS) {
    const [
      code = "",
      label = "",
      sport = "",
      category = "",
      bridgeKey = "BOTH",
      channelKey = "GS",
      maskHex = "0x00",
      profileNumStr = "",
      aliasesCsv = "",
      summary = "",
    ] = row.split("|");
    const marketMask = Number.parseInt(maskHex.slice(2), 16);
    const profileNumber = profileNumStr ? Number(profileNumStr) : null;
    entries.push({
      code,
      kind: "taxonomy_family",
      label,
      sport,
      category,
      bridges: BRIDGE_MAP[bridgeKey] ?? BRIDGE_MAP.BOTH ?? [],
      channels: CHANNEL_SET_MAP[channelKey] ?? [],
      marketMask,
      marketMaskHex: formatMaskHex(marketMask),
      profileCode: profileNumStr
        ? (PROFILE_BY_NUM[profileNumStr] ?? null)
        : null,
      profileNumber,
      numericCode: null,
      aliases: aliasesCsv ? aliasesCsv.split(",") : [],
      summary,
      source: "sportsdesk-customer-drilldown/src/types.ts",
    });
  }

  for (let i = 0; i < SPORT_CODES.length; i++) {
    const code = SPORT_CODES[i];
    if (!code) continue;
    const label = SPORT_LABELS[i] ?? code;
    entries.push({
      code,
      kind: "sport",
      label,
      sport: code,
      category: "SPORT",
      bridges: BRIDGE_MAP.BOTH ?? [],
      channels: ["INTERNET", "GSLIVE", "GSBUILDER"],
      marketMask: null,
      marketMaskHex: null,
      profileCode: null,
      profileNumber: null,
      numericCode: i,
      aliases: [code.toLowerCase(), label],
      summary: `Coarse SportCode index=${i} (${label}).`,
      source: "lib/market_taxonomy_catalog.ts#SPORT_CODES",
    });
  }

  for (let i = 0; i < SUBSPORT_TAXONOMY_CATALOG.length; i++) {
    const sub = SUBSPORT_TAXONOMY_CATALOG[i];
    if (!sub) continue;
    const validPeriodList = sub.validPeriods.map((p) => p.code).join(",");
    entries.push({
      code: sub.code,
      kind: "subsport",
      label: sub.label,
      sport: sub.sport,
      category: sub.pointBuyPolicy,
      bridges: sub.isLive ? (BRIDGE_MAP.P118 ?? []) : (BRIDGE_MAP.BOTH ?? []),
      channels: sub.isLive ? ["GSLIVE"] : ["INTERNET", "GSBUILDER"],
      marketMask: sub.isLive ? 0x01 : null,
      marketMaskHex: sub.isLive ? "0x01" : null,
      profileCode: null,
      profileNumber: null,
      numericCode: i,
      aliases: [sub.shortLabel, ...sub.validPeriods.map((p) => p.code)],
      summary: `${sub.sport} (${sub.pointBuyPolicy}) · periods: ${validPeriodList}.`,
      source: "lib/market_taxonomy_catalog.ts#SUBSPORT_TAXONOMY_CATALOG",
    });
  }

  for (let i = 0; i < PERIOD_CODES.length; i++) {
    const code = PERIOD_CODES[i];
    if (!code) continue;
    const label = PERIOD_DEFAULT_LABELS[i] ?? code;
    const portalPeriod = PERIOD_PORTAL_NUMBERS[i] ?? 0;
    entries.push({
      code,
      kind: "period",
      label,
      sport: null,
      category: `PORTAL_P${portalPeriod}`,
      bridges: BRIDGE_MAP.BOTH ?? [],
      channels: ["INTERNET", "GSLIVE", "GSBUILDER"],
      marketMask: null,
      marketMaskHex: null,
      profileCode: null,
      profileNumber: null,
      numericCode: portalPeriod,
      aliases: [`p${portalPeriod}`, label],
      summary: `${label} · portalPeriodNumber=${portalPeriod} · periodIdx=${i}.`,
      source: "lib/market_taxonomy_catalog.ts#PERIOD_CODES",
    });
  }

  for (let i = 0; i < MARKET_CODES.length; i++) {
    const code = MARKET_CODES[i];
    if (!code) continue;
    const label = MARKET_LABELS[i] ?? code;
    entries.push({
      code,
      kind: "market",
      label,
      sport: null,
      category: "MARKET_KIND",
      bridges: BRIDGE_MAP.BOTH ?? [],
      channels: ["INTERNET", "GSLIVE", "GSBUILDER"],
      marketMask: null,
      marketMaskHex: null,
      profileCode: null,
      profileNumber: null,
      numericCode: i,
      aliases: [label],
      summary: `Base MarketCode id=${i} (${label}).`,
      source: "lib/market_taxonomy_catalog.ts#MARKET_CODES",
    });
  }

  for (const row of MARKET_BIT_ROWS) {
    const [
      code = "",
      bitStr = "0",
      maskHex = "0x00",
      label = "",
      aliasesCsv = "",
      summary = "",
    ] = row.split("|");
    const mask = Number.parseInt(maskHex.slice(2), 16);
    entries.push({
      code,
      kind: "market_bit",
      label,
      sport: null,
      category: `BIT_${bitStr}`,
      bridges: BRIDGE_MAP.BOTH ?? [],
      channels: ["GSBUILDER", "GSLIVE", "INTERNET"],
      marketMask: mask,
      marketMaskHex: formatMaskHex(mask),
      profileCode: null,
      profileNumber: null,
      numericCode: mask,
      aliases: aliasesCsv ? aliasesCsv.split(",") : [],
      summary,
      source: "src/lib/market_class_bits.ts",
    });
  }

  for (const row of PROFILE_ROWS) {
    const [
      code = "",
      label = "",
      sport = "",
      category = "",
      bridgeKey = "P118",
      channelKey = "GS",
      maskHex = "0x00",
      profileNumStr = "0",
      aliasesCsv = "",
      summary = "",
    ] = row.split("|");
    const marketMask = Number.parseInt(maskHex.slice(2), 16);
    const profileNumber = Number(profileNumStr);
    entries.push({
      code,
      kind: "profile",
      label,
      sport,
      category,
      bridges: BRIDGE_MAP[bridgeKey] ?? [],
      channels: CHANNEL_SET_MAP[channelKey] ?? [],
      marketMask,
      marketMaskHex: formatMaskHex(marketMask),
      profileCode: code,
      profileNumber,
      numericCode: profileNumber,
      aliases: aliasesCsv ? aliasesCsv.split(",") : [],
      summary,
      source: `design/domain.profile.toml#${profileNumber}`,
    });
  }

  for (const row of CHANNEL_ROWS) {
    const [
      code = "",
      tokenIdStr = "0",
      bridgeRaw = "PARTNER_118",
      label = "",
      aliasesCsv = "",
      summary = "",
    ] = row.split("|");
    const bridge = bridgeRaw as BridgeDomainFilter;
    entries.push({
      code,
      kind: "channel",
      label,
      sport: null,
      category: bridge,
      bridges: [bridge],
      channels: [code],
      marketMask: null,
      marketMaskHex: null,
      profileCode: null,
      profileNumber: null,
      numericCode: Number(tokenIdStr),
      aliases: aliasesCsv ? aliasesCsv.split(",") : [],
      summary,
      source: "src/lib/profile_token_maps.ts#CHANNEL_BIT_MAP",
    });
  }

  for (const row of STAT_TOKEN_ROWS) {
    const [
      code = "",
      tokenIdStr = "0",
      group = "",
      sportRaw = "",
      aliasesCsv = "",
      summary = "",
    ] = row.split("|");
    entries.push({
      code,
      kind: "stat_token",
      label: `${group}: ${code}`,
      sport: sportRaw || null,
      category: group,
      bridges: BRIDGE_MAP.BOTH ?? [],
      channels: CHANNEL_SET_MAP.GS ?? [],
      marketMask: null,
      marketMaskHex: null,
      profileCode: null,
      profileNumber: null,
      numericCode: Number(tokenIdStr),
      aliases: aliasesCsv ? aliasesCsv.split(",") : [],
      summary,
      source: "src/lib/profile_token_maps.ts",
    });
  }

  for (const row of P118_MARKET_TOPIC_ROWS) {
    const [
      code = "",
      sport = "",
      topic = "",
      category = "",
      maskHex = "0x30",
      profileNumStr = "202",
      coverageRaw = "exact",
      totalCountStr = "0",
      spanRaw = "",
      idSpec = "",
      aliasesCsv = "",
      summary = "",
    ] = row.split("|");
    const marketIds = expandIdSpec(idSpec);
    const [spanMinRaw, spanMaxRaw] = spanRaw.split("-");
    const spanMin = Number(spanMinRaw);
    const spanMax = Number(spanMaxRaw);
    const marketMask = Number.parseInt(maskHex.slice(2), 16);
    const profileNumber = Number(profileNumStr);
    const coverage =
      coverageRaw === "summary_partial" ? "summary_partial" : "exact";
    const totalCount = Number(totalCountStr);
    entries.push({
      code,
      kind: "p118_market_topic",
      label: `${sport} / ${topic}`,
      sport,
      category,
      bridges: BRIDGE_MAP.P118 ?? [],
      channels: CHANNEL_SET_MAP.GS ?? [],
      marketMask,
      marketMaskHex: formatMaskHex(marketMask),
      profileCode: PROFILE_BY_NUM[profileNumStr] ?? null,
      profileNumber,
      numericCode: marketIds[0] ?? null,
      aliases: aliasesCsv ? aliasesCsv.split(",") : [],
      summary,
      source: "partner118-market-type-catalog",
      marketIds,
      marketIdTotalCount: Number.isInteger(totalCount)
        ? totalCount
        : marketIds.length,
      marketIdSpan:
        Number.isInteger(spanMin) && Number.isInteger(spanMax)
          ? [spanMin, spanMax]
          : undefined,
      marketIdCoverage: coverage,
    });
  }

  return entries;
}

/** Loads the captured Fantasy402 230-subSport catalog fixture as searchable `f402_subsport` entries. */
export async function loadF402CatalogEntries(
  catalogPath = DEFAULT_F402_CATALOG_PATH,
): Promise<TaxonomyCodeEntry[]> {
  let catalog;
  try {
    catalog = await loadFantasy402SportCatalogFromFile(catalogPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_CATALOG_READ",
      `Failed loading F402 catalog "${catalogPath}": ${msg}`,
    );
  }

  const out: TaxonomyCodeEntry[] = [];
  for (const sportEntry of catalog.sports) {
    const periodsSummary = sportEntry.periods
      .map((p) => `${p.name}(${p.number})`)
      .join(", ");
    for (const sub of sportEntry.subSports) {
      out.push({
        code: `${sportEntry.sport}/${sub.code}`,
        kind: "f402_subsport",
        label: sub.name || `${sportEntry.sport} / ${sub.code}`,
        sport: sportEntry.sport,
        category: "F402_CATALOG",
        bridges: BRIDGE_MAP.F402 ?? [],
        channels: ["INTERNET"],
        marketMask: null,
        marketMaskHex: null,
        profileCode: null,
        profileNumber: null,
        numericCode: null,
        aliases: [sub.code, sub.name, sportEntry.sport].filter(Boolean),
        summary: `F402 portal subSport · periods: ${periodsSummary || "none"}.`,
        source: catalogPath,
      });
    }
  }
  return out;
}

const PPM_SCOPE_LABELS: Readonly<Record<string, PpmCatalogScope>> = {
  b: "both",
  p: "prematch",
  l: "live",
};

function parsePpmMapTuples(rawText: string, mapPath: string): unknown[] {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_PPM_MAP_READ",
      `PPM market map "${mapPath}" is empty.`,
    );
  }

  const htmlMatch = trimmed.match(
    /<script[^>]*id=["']markets["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  if (htmlMatch?.[1]) {
    const parsedHtmlJson: unknown = JSON.parse(htmlMatch[1]);
    if (Array.isArray(parsedHtmlJson)) return parsedHtmlJson;
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_PPM_MAP_READ",
      `Embedded #markets payload in "${mapPath}" is not a JSON array.`,
    );
  }

  if (trimmed.startsWith("[")) {
    const parsedArr: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsedArr)) return parsedArr;
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_PPM_MAP_READ",
      `JSON array expected in "${mapPath}".`,
    );
  }

  if (trimmed.startsWith("{")) {
    const lines = trimmed.split(/\r?\n/);
    if (lines.length === 1) {
      const parsedObj: unknown = JSON.parse(trimmed);
      if (
        typeof parsedObj === "object" &&
        parsedObj !== null &&
        "markets" in parsedObj &&
        Array.isArray((parsedObj as { readonly markets: unknown }).markets)
      ) {
        return [...(parsedObj as { readonly markets: unknown[] }).markets];
      }
      throw new TaxonomyCliError(
        "ERR_TAXONOMY_PPM_MAP_READ",
        `Single-object JSON in "${mapPath}" must expose a "markets" array.`,
      );
    }
    const tuples: unknown[] = [];
    for (const line of lines) {
      const clean = line.trim();
      if (!clean) continue;
      const item: unknown = JSON.parse(clean);
      if (Array.isArray(item)) tuples.push(item);
    }
    if (tuples.length > 0) return tuples;
  }

  throw new TaxonomyCliError(
    "ERR_TAXONOMY_PPM_MAP_READ",
    `Unsupported or empty PPM market map format in "${mapPath}".`,
  );
}

/** Loads the captured Partner 118 / Ganchrow 2,821-row PPM market map (`.jsonl`, `.json`, or `.html`). */
export async function loadPpmMarketMapEntries(
  mapPath = DEFAULT_PPM_MAP_PATH,
): Promise<TaxonomyCodeEntry[]> {
  let tuples: unknown[];
  try {
    const rawText = await Bun.file(mapPath).text();
    tuples = parsePpmMapTuples(rawText, mapPath);
  } catch (err) {
    if (err instanceof TaxonomyCliError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_PPM_MAP_READ",
      `Failed loading PPM market map "${mapPath}": ${msg}`,
    );
  }

  const out: TaxonomyCodeEntry[] = [];
  for (const row of tuples) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const id = row[0];
    const wireCode = row[1];
    const catCode = row[2];
    const marketClass = row[3];
    const sport = row[4];
    const topic = row[5];
    if (
      typeof id !== "number" ||
      !Number.isInteger(id) ||
      typeof wireCode !== "string" ||
      typeof catCode !== "string" ||
      typeof marketClass !== "string" ||
      typeof sport !== "string" ||
      typeof topic !== "string"
    ) {
      continue;
    }
    const scope = PPM_SCOPE_LABELS[catCode] ?? "both";
    const channels =
      scope === "live"
        ? ["GSLIVE"]
        : scope === "prematch"
          ? ["GSBUILDER"]
          : (CHANNEL_SET_MAP.GS ?? ["GSBUILDER", "GSLIVE"]);
    out.push({
      code: wireCode,
      kind: "p118_market_code",
      label: topic,
      sport,
      category: marketClass,
      bridges: BRIDGE_MAP.P118 ?? [],
      channels,
      marketMask: null,
      marketMaskHex: null,
      profileCode: null,
      profileNumber: null,
      numericCode: id,
      aliases: [String(id), topic, marketClass],
      summary: `Partner 118 id=${id} (${wireCode}) · class=${marketClass} · catalog=${scope} · ${sport} / ${topic}.`,
      source: mapPath,
      marketIds: [id],
      marketIdTotalCount: 1,
      marketIdSpan: [id, id],
      marketIdCoverage: "exact",
      ppmCatalogScope: scope,
      ppmMarketClass: marketClass,
    });
  }
  return out;
}

/** Builds the registry, optionally hydrating the F402 catalog and/or Partner 118 PPM market map. */
export async function buildTaxonomyCodeRegistry(opts?: {
  readonly includeF402Catalog?: boolean | undefined;
  readonly catalogPath?: string | undefined;
  readonly includePpmMap?: boolean | undefined;
  readonly ppmMapPath?: string | undefined;
}): Promise<TaxonomyCodeEntry[]> {
  const entries = buildBaseTaxonomyCodeRegistry();
  if (opts?.includeF402Catalog || opts?.catalogPath) {
    const f402Entries = await loadF402CatalogEntries(opts.catalogPath);
    entries.push(...f402Entries);
  }
  if (opts?.includePpmMap || opts?.ppmMapPath) {
    const ppmEntries = await loadPpmMarketMapEntries(opts.ppmMapPath);
    entries.push(...ppmEntries);
  }
  return entries;
}

function scoreEntryQuery(entry: TaxonomyCodeEntry, queryRaw: string): number {
  const normQuery = normalizeSearchToken(queryRaw);
  const rawLower = queryRaw.trim().toLowerCase();
  if (normQuery.length === 0 && rawLower.length === 0) return 1;

  const normCode = normalizeSearchToken(entry.code);
  const codeLower = entry.code.toLowerCase();
  if (codeLower === rawLower || normCode === normQuery) return 1000;

  if (
    (entry.profileNumber !== null &&
      String(entry.profileNumber) === queryRaw.trim()) ||
    (entry.numericCode !== null &&
      String(entry.numericCode) === queryRaw.trim()) ||
    (entry.marketMaskHex !== null &&
      entry.marketMaskHex.toLowerCase() === rawLower) ||
    (/^\d+$/.test(queryRaw.trim()) &&
      entry.marketIds?.includes(Number(queryRaw.trim())) === true)
  ) {
    return 950;
  }

  for (const alias of entry.aliases) {
    const normAlias = normalizeSearchToken(alias);
    if (normAlias === normQuery || alias.toLowerCase() === rawLower) return 850;
  }

  if (normCode.startsWith(normQuery)) return 700;
  if (normalizeSearchToken(entry.label).includes(normQuery)) return 600;
  if (normCode.includes(normQuery)) return 550;

  for (const alias of entry.aliases) {
    if (normalizeSearchToken(alias).includes(normQuery)) return 500;
  }

  const hay = normalizeSearchToken(
    `${entry.code} ${entry.label} ${entry.sport ?? ""} ${entry.category ?? ""} ${entry.profileCode ?? ""} ${entry.summary}`,
  );
  return hay.includes(normQuery) ? 300 : 0;
}

/** Filters and ranks registry entries deterministically across structured fields and fuzzy query tokens. */
export function searchTaxonomyCodes(
  entries: readonly TaxonomyCodeEntry[],
  filters: TaxonomySearchFilters = {},
): TaxonomyCodeEntry[] {
  const kindsSet =
    filters.kinds && filters.kinds.length > 0 ? new Set(filters.kinds) : null;
  const sportNorm = filters.sport ? normalizeSearchToken(filters.sport) : null;
  const channelUpper = filters.channel
    ? filters.channel.trim().toUpperCase()
    : null;
  const categoryNorm = filters.category
    ? normalizeSearchToken(filters.category)
    : null;
  const marketClassNorm = filters.marketClass
    ? normalizeSearchToken(filters.marketClass)
    : null;
  const profileNorm = filters.profile
    ? normalizeSearchToken(filters.profile)
    : null;

  const scored: Array<{
    readonly entry: TaxonomyCodeEntry;
    readonly score: number;
  }> = [];

  for (const entry of entries) {
    if (kindsSet !== null && !kindsSet.has(entry.kind)) continue;
    if (filters.bridge && !entry.bridges.includes(filters.bridge)) continue;
    if (sportNorm !== null) {
      const entrySport = normalizeSearchToken(entry.sport ?? "");
      if (
        !entrySport ||
        (entrySport !== sportNorm && !entrySport.includes(sportNorm))
      )
        continue;
    }
    if (
      channelUpper !== null &&
      !entry.channels.some((c) => c.toUpperCase() === channelUpper)
    ) {
      continue;
    }
    if (
      categoryNorm !== null &&
      !normalizeSearchToken(entry.category ?? "").includes(categoryNorm)
    ) {
      continue;
    }
    if (filters.mask !== undefined) {
      if (entry.marketMask === null) continue;
      if (entry.kind === "market_bit") {
        if ((filters.mask & entry.marketMask) !== entry.marketMask) continue;
      } else if (filters.mask === 0) {
        if (entry.marketMask !== 0) continue;
      } else if (
        entry.marketMask !== filters.mask &&
        (filters.mask & entry.marketMask) === 0
      ) {
        continue;
      }
    }
    if (filters.marketId !== undefined) {
      if (entry.marketIds?.includes(filters.marketId) !== true) continue;
    }
    if (filters.ppmScope !== undefined) {
      if (entry.ppmCatalogScope !== filters.ppmScope) continue;
    }
    if (marketClassNorm !== null) {
      if (
        normalizeSearchToken(entry.ppmMarketClass ?? "") !== marketClassNorm
      ) {
        continue;
      }
    }
    if (profileNorm !== null) {
      const pCode = normalizeSearchToken(entry.profileCode ?? "");
      const pNum =
        entry.profileNumber !== null ? String(entry.profileNumber) : "";
      if (
        pCode !== profileNorm &&
        pNum !== profileNorm &&
        !pCode.includes(profileNorm)
      )
        continue;
    }

    const score = filters.query ? scoreEntryQuery(entry, filters.query) : 1;
    if (score > 0) scored.push({ entry, score });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.entry.kind.localeCompare(b.entry.kind) ||
      a.entry.code.localeCompare(b.entry.code),
  );

  const limited =
    filters.limit !== undefined && filters.limit > 0
      ? scored.slice(0, filters.limit)
      : scored;
  return limited.map((s) => s.entry);
}

/** Finds an exact code, numeric profile/portal ID, or hex mask, plus top fuzzy suggestions on miss. */
export function findExactTaxonomyCode(
  entries: readonly TaxonomyCodeEntry[],
  rawKey: string,
): {
  readonly match: TaxonomyCodeEntry | null;
  readonly suggestions: readonly TaxonomyCodeEntry[];
} {
  const trimmed = rawKey.trim();
  const normKey = normalizeSearchToken(trimmed);
  const lower = trimmed.toLowerCase();

  for (const entry of entries) {
    if (
      entry.code.toLowerCase() === lower ||
      normalizeSearchToken(entry.code) === normKey
    ) {
      return { match: entry, suggestions: [] };
    }
  }
  for (const entry of entries) {
    if (
      entry.kind === "profile" &&
      entry.profileNumber !== null &&
      String(entry.profileNumber) === trimmed
    ) {
      return { match: entry, suggestions: [] };
    }
  }
  for (const entry of entries) {
    if (
      (entry.kind === "profile" || entry.kind === "market_bit") &&
      entry.marketMaskHex?.toLowerCase() === lower
    ) {
      return { match: entry, suggestions: [] };
    }
  }
  if (/^\d+$/.test(trimmed)) {
    const marketId = Number(trimmed);
    for (const entry of entries) {
      if (entry.kind === "p118_market_code" && entry.numericCode === marketId) {
        return { match: entry, suggestions: [] };
      }
    }
    for (const entry of entries) {
      if (entry.marketIds?.includes(marketId) === true) {
        return { match: entry, suggestions: [] };
      }
    }
  }
  for (const entry of entries) {
    if (
      (entry.numericCode !== null && String(entry.numericCode) === trimmed) ||
      (entry.profileNumber !== null &&
        String(entry.profileNumber) === trimmed) ||
      entry.marketMaskHex?.toLowerCase() === lower
    ) {
      return { match: entry, suggestions: [] };
    }
  }

  return {
    match: null,
    suggestions: searchTaxonomyCodes(entries, { query: trimmed, limit: 5 }),
  };
}

/** Decodes a `MarketClassMask8` hex/integer into set bit flags, matching profiles, and taxonomy families. */
export function decodeMarketMaskDetails(
  entries: readonly TaxonomyCodeEntry[],
  rawMask: number | string,
): MarketMaskDecodeReport {
  const mask =
    typeof rawMask === "number"
      ? parseMaskValue(String(rawMask))
      : parseMaskValue(rawMask);
  const hex = formatMaskHex(mask) ?? "0x00";

  const bitEntries = entries.filter((e) => e.kind === "market_bit");
  const flags: DecodedMarketBitFlag[] = [];
  for (let bit = 0; bit < 8; bit++) {
    const bitVal = 1 << bit;
    if ((mask & bitVal) !== bitVal) continue;
    const found = bitEntries.find((e) => e.marketMask === bitVal);
    flags.push({
      bit,
      hex: formatMaskHex(bitVal) ?? "0x00",
      code: found?.code ?? `MKT_BIT_${bit}`,
      summary: found?.summary ?? `Bit ${bit} set.`,
    });
  }

  const matchingProfiles = entries.filter((e) => {
    if (e.kind !== "profile" || e.marketMask === null) return false;
    if (mask === 0) return e.marketMask === 0;
    return (
      e.marketMask !== 0 &&
      ((mask & e.marketMask) === e.marketMask || (mask & e.marketMask) !== 0)
    );
  });

  const matchingFamilies = entries.filter((e) => {
    if (e.kind !== "taxonomy_family" || e.marketMask === null) return false;
    if (mask === 0) return e.marketMask === 0;
    return (
      e.marketMask === mask ||
      (e.marketMask !== 0 && (mask & e.marketMask) === mask)
    );
  });

  return { mask, hex, flags, matchingProfiles, matchingFamilies };
}

export const PPM_MARKET_CLASS_HEX: Readonly<Record<string, string>> = {
  MAIN_LINES: "#1f4b3a",
  GAME_PROPS: "#8a5a12",
  SCORE_PROPS: "#1d4e89",
  PLAYER_PROPS: "#6b2d5b",
  OUTRIGHTS: "#6e675e",
  SGP: "#8c2f2f",
  PARLAY_SPECIALS: "#2f5d50",
};

export interface PpmClassColorSpec {
  readonly marketClass: string;
  readonly hex: string;
  readonly number: number;
  readonly ansi16m: string;
  readonly wcagContrastWhite: number;
  readonly wcagContrastBlack: number;
  readonly contrastText: "#FFFFFF" | "#000000";
}

function srgbChannelToLinear(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function wcagContrastRatio(l1: number, l2: number): number {
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

/** Resolves a PPM market class into hex, 24-bit integer, `ansi-16m` SGR sequence, and WCAG contrast text. */
export function resolvePpmClassColor(
  marketClass: string | null | undefined,
): PpmClassColorSpec | null {
  if (!marketClass) return null;
  const key = marketClass.trim().toUpperCase();
  const hex = PPM_MARKET_CLASS_HEX[key];
  if (!hex) return null;

  const num = Bun.color(hex, "number");
  const ansi16m = Bun.color(hex, "ansi-16m");
  const rgb = Bun.color(hex, "{rgb}");
  if (num === null || ansi16m === null || rgb === null) return null;

  const luminance =
    0.2126 * srgbChannelToLinear(rgb.r) +
    0.7152 * srgbChannelToLinear(rgb.g) +
    0.0722 * srgbChannelToLinear(rgb.b);
  const wcagContrastWhite = Number(wcagContrastRatio(luminance, 1).toFixed(2));
  const wcagContrastBlack = Number(wcagContrastRatio(luminance, 0).toFixed(2));
  return {
    marketClass: key,
    hex,
    number: num,
    ansi16m,
    wcagContrastWhite,
    wcagContrastBlack,
    contrastText:
      wcagContrastWhite >= wcagContrastBlack ? "#FFFFFF" : "#000000",
  };
}

function clipWidth(text: string, maxCols: number): string {
  const clean = Bun.stripANSI(text)
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
  if (Bun.stringWidth(clean) <= maxCols) return clean;
  let end = clean.length;
  while (end > 1 && Bun.stringWidth(`${clean.slice(0, end)}…`) > maxCols) end--;
  return `${clean.slice(0, Math.max(1, end))}…`;
}

function padCell(text: string, width: number, rightAlign = false): string {
  const pad = Math.max(0, width - Bun.stringWidth(text));
  return rightAlign ? `${" ".repeat(pad)}${text}` : `${text}${" ".repeat(pad)}`;
}

/** Formats matching taxonomy entries as a narrow 5-column GFM Markdown table (`<= 88` chars), optionally ANSI-colored. */
export function formatTaxonomyTable(
  entries: readonly TaxonomyCodeEntry[],
  opts?: { readonly color?: boolean | undefined },
): string {
  if (entries.length === 0) return "No matching taxonomy codes.";

  const useColor = opts?.color === true;
  const headers = ["Code", "Kind", "Domain/Sport", "Mask", "Label"] as const;
  const rows = entries.map((e) => {
    const scope =
      e.sport && e.sport !== "All" ? e.sport : (e.bridges[0] ?? "-");
    const maskOrId =
      e.marketMaskHex ?? (e.numericCode !== null ? String(e.numericCode) : "-");
    return [
      clipWidth(e.code, 25),
      clipWidth(e.kind, 17),
      clipWidth(scope, 11),
      clipWidth(maskOrId, 4),
      clipWidth(e.label, 13),
    ] as const;
  });

  const widths = headers.map((h, col) => {
    let w = Bun.stringWidth(h);
    for (const r of rows) {
      const cellW = Bun.stringWidth(r[col] ?? "");
      if (cellW > w) w = cellW;
    }
    return Math.max(3, w);
  });

  const headerLine = `| ${headers.map((h, i) => padCell(h, widths[i] ?? 3, i === 3)).join(" | ")} |`;
  const sepLine = `| ${widths
    .map((w, i) => {
      const dashCount = Math.max(1, w - 1);
      return i === 3
        ? `${"-".repeat(dashCount)}:`
        : `:${"-".repeat(dashCount)}`;
    })
    .join(" | ")} |`;
  const body = rows.map((r, rowIdx) => {
    const colorSpec = useColor
      ? resolvePpmClassColor(entries[rowIdx]?.ppmMarketClass)
      : null;
    return `| ${r
      .map((cell, i) => {
        const padded = padCell(cell, widths[i] ?? 3, i === 3);
        if (i === 0 && colorSpec !== null) {
          return `${colorSpec.ansi16m}${padded}\x1b[0m`;
        }
        return padded;
      })
      .join(" | ")} |`;
  });

  return [headerLine, sepLine, ...body].join("\n");
}
