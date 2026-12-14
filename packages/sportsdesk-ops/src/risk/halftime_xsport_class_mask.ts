/**
 * @file halftime_xsport_class_mask.ts
 * @description Versioned, fail-closed derivation of the rule's market-class mask.
 *
 * No local artifact carries an explicit market-class field for ticket 772750714-1:
 * the ticket payload/sqlite columns, PPM catalog, and the (stale) desk-mcp snapshot do not
 * expose marketClass/market_class/MKT_*. MCP may expose one; until then this module turns the
 * earlier implicit assumption into an auditable contract:
 *
 *   liveInPlay      = every leg is catalog-resolved, event started at/before placement, and a
 *                     live tick for that event was observed at/before placement.
 *   crossGameParlay = parlay ticket (wagerTypeCode "P" or betType "Parlay") with >= 2 distinct
 *                     catalog event IDs (sports distinctness is enforced separately by the rule).
 *   mask            = (liveInPlay ? MKT_LIVE_IN_PLAY : 0) | (crossGameParlay ? MKT_CROSS_GAME_PARLAY : 0)
 *
 * Fail-closed rules:
 *  - Any leg missing/unresolvable eventId, sportId, eventStartUnixSec, or a live-tick
 *    observation makes liveInPlay false; an unresolved leg also makes crossGameParlay false.
 *  - A catalog miss never guesses from the ticket's `structuredLegs[].sport` text — that field is
 *    known wrong for this ticket (leg 1 says BASKETBALL but the catalog says Football, sport_id 3).
 *  - The rule separately requires BOTH bits (MKT_REQUIRED_LIVE_XGAME); a partial mask still
 *    makes evaluateCrossSportHalftimeTicket return 0, so derivation failures fail closed.
 *
 * Known failure modes / limits:
 *  - `liveTickObservedAtPlacement` is an input: it must be derived from actual tick evidence
 *    (e.g. last tick <= placedAt within the feed freshness window), not from `in_play` flags
 *    in a latest snapshot (the catalog's in_play is post-game false here).
 *  - If the selection -> event mapping is wrong, the wrong catalog start/sport rows flow through
 *    (the catalog IDs used here came from matching both team names; see the evidence note).
 *  - Same-game parlays, single-leg tickets, pre-game tickets, or stale feeds produce a partial/
 *    zero mask and are rejected by the rule rather than silently treated as live cross-game.
 *  - If an MCP response exposes an explicit market-class field, prefer it and retire this
 *    derivation for that source (keep the version string for audit).
 */
import {
  MKT_CROSS_GAME_PARLAY,
  MKT_LIVE_IN_PLAY,
} from "./halftime_xsport_parlay_rule.ts";

export const CLASS_MASK_DERIVATION_VERSION =
  "halftime_xsport.class_mask.v1" as const;

export interface HalftimeClassMaskLeg {
  /** Catalog event id resolved from the selection/team name; null/undefined = unresolved. */
  readonly eventId: number | null | undefined;
  /** Catalog sport_id (2=Basketball, 3=Football here); never the ticket's sport text. */
  readonly sportId: number | null | undefined;
  /** Catalog event start time, Unix seconds. */
  readonly eventStartUnixSec: number | null | undefined;
  /** True only when a live tick for this event was observed at/before ticket placement. */
  readonly liveTickObservedAtPlacement: boolean;
}

export interface HalftimeClassMaskInput {
  readonly placedAtMs: number;
  readonly wagerTypeCode: string | null | undefined;
  readonly betType: string | null | undefined;
  readonly legs: readonly HalftimeClassMaskLeg[];
}

export type HalftimeClassMaskReason =
  | "invalid_placement"
  | "no_legs"
  | "leg_unresolved_catalog_miss"
  | "live_not_started"
  | "live_no_tick_at_placement"
  | "parlay_type_missing"
  | "cross_game_needs_two_events";

export interface HalftimeClassMaskDerivation {
  readonly version: typeof CLASS_MASK_DERIVATION_VERSION;
  readonly mask: number;
  readonly liveInPlay: boolean;
  readonly crossGameParlay: boolean;
  readonly resolved: boolean;
  readonly reasons: readonly HalftimeClassMaskReason[];
}

function isPositiveInteger(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/**
 * Derive the market-class mask from catalog-resolved legs and placement-time evidence.
 * Pure and fail-closed; see the module header for the contract and known failure modes.
 */
export function deriveHalftimeMarketClassMask(
  input: HalftimeClassMaskInput,
): HalftimeClassMaskDerivation {
  const reasons: HalftimeClassMaskReason[] = [];
  if (!Number.isFinite(input.placedAtMs) || input.placedAtMs <= 0) {
    reasons.push("invalid_placement");
    return {
      version: CLASS_MASK_DERIVATION_VERSION,
      mask: 0,
      liveInPlay: false,
      crossGameParlay: false,
      resolved: false,
      reasons,
    };
  }
  if (input.legs.length === 0) {
    reasons.push("no_legs");
    return {
      version: CLASS_MASK_DERIVATION_VERSION,
      mask: 0,
      liveInPlay: false,
      crossGameParlay: false,
      resolved: false,
      reasons,
    };
  }

  let resolved = true;
  let allStarted = true;
  let allLiveTicks = true;
  const eventIds = new Set<number>();
  for (const leg of input.legs) {
    if (
      !isPositiveInteger(leg.eventId) ||
      !isPositiveInteger(leg.sportId) ||
      !isPositiveInteger(leg.eventStartUnixSec)
    ) {
      resolved = false;
      continue;
    }
    eventIds.add(leg.eventId);
    if (leg.eventStartUnixSec * 1000 > input.placedAtMs) {
      allStarted = false;
    }
    if (!leg.liveTickObservedAtPlacement) {
      allLiveTicks = false;
    }
  }
  if (!resolved) {
    reasons.push("leg_unresolved_catalog_miss");
  }
  if (!allStarted) {
    reasons.push("live_not_started");
  }
  if (!allLiveTicks) {
    reasons.push("live_no_tick_at_placement");
  }
  const liveInPlay = resolved && allStarted && allLiveTicks;

  const wagerTypeCode = (input.wagerTypeCode ?? "").trim().toUpperCase();
  const betType = (input.betType ?? "").trim().toLowerCase();
  const isParlay = wagerTypeCode === "P" || betType === "parlay";
  if (!isParlay) {
    reasons.push("parlay_type_missing");
  }
  if (resolved && eventIds.size < 2) {
    reasons.push("cross_game_needs_two_events");
  }
  const crossGameParlay = isParlay && resolved && eventIds.size >= 2;

  const mask =
    (liveInPlay ? MKT_LIVE_IN_PLAY : 0) |
    (crossGameParlay ? MKT_CROSS_GAME_PARLAY : 0);
  return {
    version: CLASS_MASK_DERIVATION_VERSION,
    mask,
    liveInPlay,
    crossGameParlay,
    resolved,
    reasons,
  };
}
