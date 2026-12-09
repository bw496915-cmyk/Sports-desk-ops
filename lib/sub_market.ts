/**
 * @file lib/sub_market.ts
 * @description Canonical `SubMarket` classification derived purely from existing wager/market
 * fields (`marketType`, `period`/`periodLabel`, `isAltLine`, `isAltSpreadRotation`,
 * `rotationNumber`, `buyPoints`, `wagerType`, `playerName`, `description`).
 *
 * Pure classification only — intentionally not wired into scoring, grading, detectors,
 * or report outputs yet. See `docs/decisions/linking-markets-styles.md` for open design choices
 * (alt-line representation and 9000–9099 rotation handling) before wiring callers.
 */

import type { ParsedMarket } from "./bet_market_parse.ts";

export const CANONICAL_SUB_MARKETS = [
  "alt_line",
  "team_total",
  "player_prop",
  "game_prop",
  "period_line",
  "main_line",
] as const;

export type SubMarket = (typeof CANONICAL_SUB_MARKETS)[number];

export interface SubMarketFields {
  /** Existing market type token (`spread`, `total`, `moneyline`, `team_total`, `player_prop`, `prop`, ...). */
  readonly marketType?: string | null;
  /** Structured period token (`game`, `1h`, `2h`, `1q`, `1p`, `f5`, ...) or numeric period index (`0` = game, `1..6` = derivative). */
  readonly period?: string | number | null;
  /** Human-readable period label (`"Game"`, `"1st Half"`, `"2nd Quarter"`, `"3rd Period"`, ...). */
  readonly periodLabel?: string | null;
  /** Existing alt-line flag (e.g. `ParsedMarket.isAltLine`). */
  readonly isAltLine?: boolean | null;
  /** Existing alt-spread rotation flag (e.g. `combo_identity.extractF402RotationNumber().isAltSpreadRotation`). */
  readonly isAltSpreadRotation?: boolean | null;
  /** Raw DGS rotation number (5000–5999 = alt spread/total; 1000–3999 = 1H/2H/quarter/period derivative). */
  readonly rotationNumber?: number | null;
  /** Half-points / points purchased (`> 0` implies bought / alternate line). */
  readonly buyPoints?: number | null;
  /** F402 wager type code (`"E"` = Team Total). */
  readonly wagerType?: string | null;
  /** Extracted player name when present (`ParsedMarket.playerName`). */
  readonly playerName?: string | null;
  /** Optional raw description fallback when structured fields do not distinguish sub-market. */
  readonly description?: string | null;
}

export interface SubMarketClassification {
  readonly subMarket: SubMarket;
  /** Short machine-readable tag explaining which field triggered the classification. */
  readonly reason: string;
}

const FULL_GAME_PERIOD_TOKENS = new Set([
  "",
  "0",
  "game",
  "fg",
  "full",
  "full_game",
  "full game",
  "match",
  "match (including ot)",
  "reg",
  "regulation",
  "live",
  "unknown",
]);

const EXPLICIT_PERIOD_REGEX =
  /\b(?:1h|2h|1q|2q|3q|4q|1p|2p|3p|f5|1s|2s|3s|1st\s+half|2nd\s+half|first\s+half|second\s+half|1st\s+quarter|2nd\s+quarter|3rd\s+quarter|4th\s+quarter|1st\s+period|2nd\s+period|3rd\s+period|1st\s+inning|first\s+5|first\s+five|1st\s+5|1st\s+set|2nd\s+set|3rd\s+set|inning|quarter|half|period|round\s+\d)\b/i;

const PLAYER_PROP_DESC_REGEX =
  /\b(?:player\s+prop|total\s+player|anytime\s+(?:td|touchdown|goal)\s+scorer)\b/i;

const TEAM_TOTAL_DESC_REGEX = /\bteam\s+total\b/i;

const GAME_PROP_DESC_REGEX =
  /\b(?:game\s+prop|first\s+(?:score|basket|td|touchdown|goal)|both\s+teams\s+to\s+score|race\s+to\s+\d+|winning\s+margin|exact\s+score)\b/i;

const ALT_LINE_DESC_REGEX =
  /\b(?:alt(?:ernate)?\s*(?:line|spread|total)|buying|selling)\b/i;

function normToken(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function isSubPeriodToken(period: string | number | null | undefined): boolean {
  if (period === null || period === undefined) return false;
  if (typeof period === "number") {
    return Number.isFinite(period) && Math.trunc(period) > 0;
  }
  const normalized = normToken(period);
  if (FULL_GAME_PERIOD_TOKENS.has(normalized)) return false;
  if (EXPLICIT_PERIOD_REGEX.test(normalized)) return true;
  // Handle canonical short period tokens from shadow-pricing/market_vocabulary (`p1`, `p2`, `p3`, `set`, `round`)
  return (
    normalized === "p1" ||
    normalized === "p2" ||
    normalized === "p3" ||
    normalized === "set" ||
    normalized === "round"
  );
}

function isAltRotation(rotationNumber: number | null | undefined): boolean {
  if (
    rotationNumber === null ||
    rotationNumber === undefined ||
    !Number.isFinite(rotationNumber)
  ) {
    return false;
  }
  const rot = Math.trunc(rotationNumber);
  return rot >= 5000 && rot < 6000;
}

function isDerivativePeriodRotation(
  rotationNumber: number | null | undefined,
): boolean {
  if (
    rotationNumber === null ||
    rotationNumber === undefined ||
    !Number.isFinite(rotationNumber)
  ) {
    return false;
  }
  const rot = Math.trunc(rotationNumber);
  return rot >= 1000 && rot < 4000;
}

/**
 * Pure, deterministic `SubMarket` classifier with explicit precedence:
 * 1. `player_prop` (marketType / playerName / player-prop description)
 * 2. `team_total`  (marketType / F402 WagerType `"E"` / team-total description)
 * 3. `game_prop`   (marketType `"prop"`/`"game_prop"` / game-prop description)
 * 4. `alt_line`    (`isAltLine` / `isAltSpreadRotation` / DGS `5000..5999` / `buyPoints > 0` / alt marketType or description)
 * 5. `period_line` (non-full-game `period` or `periodLabel`, or DGS `1000..3999` derivative period rotation)
 * 6. `main_line`   (full-game main market fallback)
 */
export class SubMarketClassifier {
  private constructor() {}

  static classifyWithReason(fields: SubMarketFields): SubMarketClassification {
    const marketType = normToken(fields.marketType);
    const wagerType = (fields.wagerType ?? "").trim().toUpperCase();
    const playerName = (fields.playerName ?? "").trim();
    const description = (fields.description ?? "").trim();

    // 1. Player props
    if (marketType === "player_prop" || marketType === "player prop") {
      return { subMarket: "player_prop", reason: "marketType:player_prop" };
    }
    if (playerName !== "") {
      return { subMarket: "player_prop", reason: "playerName:present" };
    }
    if (description !== "" && PLAYER_PROP_DESC_REGEX.test(description)) {
      return { subMarket: "player_prop", reason: "description:player_prop" };
    }

    // 2. Team totals
    if (
      marketType === "team_total" ||
      marketType === "team total" ||
      marketType === "teamtotal"
    ) {
      return { subMarket: "team_total", reason: "marketType:team_total" };
    }
    if (wagerType === "E") {
      return { subMarket: "team_total", reason: "wagerType:E" };
    }
    if (description !== "" && TEAM_TOTAL_DESC_REGEX.test(description)) {
      return { subMarket: "team_total", reason: "description:team_total" };
    }

    // 3. Game props (non-player props)
    if (marketType === "prop" || marketType === "game_prop") {
      return { subMarket: "game_prop", reason: `marketType:${marketType}` };
    }
    if (description !== "" && GAME_PROP_DESC_REGEX.test(description)) {
      return { subMarket: "game_prop", reason: "description:game_prop" };
    }

    // 4. Alt lines (explicit flag, rotation 5000–5999, point buying, or alt market/description)
    if (fields.isAltLine === true) {
      return { subMarket: "alt_line", reason: "flag:isAltLine" };
    }
    if (fields.isAltSpreadRotation === true) {
      return { subMarket: "alt_line", reason: "flag:isAltSpreadRotation" };
    }
    if (isAltRotation(fields.rotationNumber)) {
      return { subMarket: "alt_line", reason: "rotation:5000_series" };
    }
    if (
      fields.buyPoints !== null &&
      fields.buyPoints !== undefined &&
      Number.isFinite(fields.buyPoints) &&
      fields.buyPoints > 0
    ) {
      return { subMarket: "alt_line", reason: "buyPoints:positive" };
    }
    if (
      marketType === "alt_line" ||
      marketType === "alt_spread" ||
      marketType === "alt_total" ||
      marketType.startsWith("alt_")
    ) {
      return { subMarket: "alt_line", reason: `marketType:${marketType}` };
    }
    if (description !== "" && ALT_LINE_DESC_REGEX.test(description)) {
      return { subMarket: "alt_line", reason: "description:alt_line" };
    }

    // 5. Period lines (1H, 2H, quarters, hockey periods, F5, innings, sets, rounds)
    if (isSubPeriodToken(fields.period)) {
      return { subMarket: "period_line", reason: "period:sub_period" };
    }
    if (isSubPeriodToken(fields.periodLabel)) {
      return { subMarket: "period_line", reason: "periodLabel:sub_period" };
    }
    if (isDerivativePeriodRotation(fields.rotationNumber)) {
      return { subMarket: "period_line", reason: "rotation:period_derivative" };
    }

    // 6. Full-game main line
    return { subMarket: "main_line", reason: "default:main_line" };
  }

  static classify(fields: SubMarketFields): SubMarket {
    return SubMarketClassifier.classifyWithReason(fields).subMarket;
  }

  static fromParsedMarket(
    parsed: ParsedMarket,
    extra: Pick<
      SubMarketFields,
      | "buyPoints"
      | "wagerType"
      | "isAltSpreadRotation"
      | "description"
      | "period"
    > = {},
  ): SubMarketClassification {
    return SubMarketClassifier.classifyWithReason({
      marketType: parsed.marketType,
      periodLabel: parsed.periodLabel,
      isAltLine: parsed.isAltLine,
      rotationNumber: parsed.rotationNumber,
      playerName: parsed.playerName,
      ...extra,
    });
  }
}

/** Pure convenience wrapper for `SubMarketClassifier.classify`. */
export function classifySubMarket(fields: SubMarketFields): SubMarket {
  return SubMarketClassifier.classify(fields);
}
