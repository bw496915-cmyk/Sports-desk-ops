/**
 * @file halftime_xsport_class_mask.ts
 * @description Versioned, fail-closed derivation of the rule's market-class mask — READER ONLY.
 *
 * Readers consume persisted sportsdesk_wager_legs.sport_id (written by resolveLegSport via the
 * ingest hook / backfill). This module has NO catalog import and never calls the PPM catalog;
 * resolveLegSport() is the single catalog writer. sportsdesk_wager_legs.sport TEXT is never read
 * here (it is known wrong: leg 2 says BASKETBALL for an NFL leg).
 *
 *   liveInPlay      = every leg has a persisted canonical sport_id, event started at/before
 *                     placement, and a live tick for that event was observed at/before placement.
 *   crossGameParlay = parlay ticket (wagerTypeCode P or betType Parlay), all legs sport-resolved,
 *                     >= 2 distinct persisted sport IDs, and (when every leg carries a valid
 *                     eventId) >= 2 distinct event IDs.
 *   mask            = (liveInPlay ? MKT_LIVE_IN_PLAY : 0) | (crossGameParlay ? MKT_CROSS_GAME_PARLAY : 0)
 *
 * Fail-closed: sport_id NULL (or not a canonical SPORT_NFL=2 / SPORT_NBA=3) -> unresolved_sport,
 * mask 0, verdict degraded. The persisted sport_resolution_reason is carried through in
 * legResolutionReasons so the ledger can distinguish DEGRADED (catalog_miss / no_event_id /
 * error / explicit_missing) from CLEAN NEGATIVE (resolved, but not a live cross-game parlay).
 *
 * Reading from a persisted row is supported via snake_case aliases (sport_id,
 * sport_resolution_reason, sport_source, event_id) as well as the canonical camelCase fields.
 */
import {
  MKT_CROSS_GAME_PARLAY,
  MKT_LIVE_IN_PLAY,
  MKT_REQUIRED_LIVE_XGAME,
} from "./halftime_xsport_parlay_rule.ts";
import {
  SPORT_NBA,
  SPORT_NFL,
  type ResolvedSportId,
} from "./leg_sport_consts.ts";

export const CLASS_MASK_DERIVATION_VERSION =
  "halftime_xsport.class_mask.v1" as const;

export interface HalftimeClassMaskLeg {
  /** Persisted sportsdesk_wager_legs.sport_id; NULL/unresolved -> unresolved_sport. */
  readonly sportId?: number | null | undefined;
  /** Raw persisted column alias for sport_id. */
  readonly sport_id?: number | null | undefined;
  /** Persisted sport_resolution_reason carried for degraded vs clean-negative classification. */
  readonly sportResolutionReason?: string | null | undefined;
  /** Raw persisted column alias for sport_resolution_reason. */
  readonly sport_resolution_reason?: string | null | undefined;
  /** Persisted sport_source; audit only, never used to resolve or reclassify. */
  readonly sportSource?: string | null | undefined;
  /** Raw persisted column alias for sport_source. */
  readonly sport_source?: string | null | undefined;
  /** Optional event id; when every leg has a valid one, distinct-event check applies. */
  readonly eventId?: number | string | null | undefined;
  /** Raw persisted event-id alias. */
  readonly event_id?: number | string | null | undefined;
  /** Event start time, Unix seconds (tick/catalog evidence; catalog is not called here). */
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
  | "unresolved_sport"
  | "live_not_started"
  | "live_no_tick_at_placement"
  | "parlay_type_missing"
  | "cross_game_needs_two_events"
  | "cross_game_needs_two_sports";

export type HalftimeClassMaskVerdict =
  "eligible" | "clean_negative" | "degraded";

export interface HalftimeClassMaskDerivation {
  readonly version: typeof CLASS_MASK_DERIVATION_VERSION;
  readonly mask: number;
  readonly liveInPlay: boolean;
  readonly crossGameParlay: boolean;
  /** Every leg has a persisted canonical sport_id. NULL sport_id is the single unresolved signal. */
  readonly resolved: boolean;
  readonly degraded: boolean;
  readonly verdict: HalftimeClassMaskVerdict;
  readonly reasons: readonly HalftimeClassMaskReason[];
  /** Persisted resolution reasons per leg, e.g. ["ok", "catalog_miss"]. */
  readonly legResolutionReasons: readonly (string | null)[];
  readonly unresolvedSportCount: number;
}

function readSportId(leg: HalftimeClassMaskLeg): number | null | undefined {
  return leg.sportId !== undefined ? leg.sportId : leg.sport_id;
}

function readSportReason(leg: HalftimeClassMaskLeg): string | null {
  const value =
    leg.sportResolutionReason !== undefined
      ? leg.sportResolutionReason
      : leg.sport_resolution_reason;
  return value === null || value === undefined ? null : String(value);
}

function readEventId(leg: HalftimeClassMaskLeg): string | null {
  const value = leg.eventId !== undefined ? leg.eventId : leg.event_id;
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === "" ? null : text;
}

function isPositiveInteger(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** Shared canonical codes from leg_sport_consts.ts (SPORT_NFL=2, SPORT_NBA=3). */
function isPersistedCanonicalSportId(
  value: number | null | undefined,
): value is ResolvedSportId {
  return value === SPORT_NFL || value === SPORT_NBA;
}

/**
 * Derive the market-class mask from persisted sport ids + placement-time evidence.
 * Pure; never imports or calls the catalog. See module header for the contract.
 */
export function deriveHalftimeMarketClassMask(
  input: HalftimeClassMaskInput,
): HalftimeClassMaskDerivation {
  const reasons: HalftimeClassMaskReason[] = [];
  const legResolutionReasons = input.legs.map(readSportReason);
  if (!Number.isFinite(input.placedAtMs) || input.placedAtMs <= 0) {
    reasons.push("invalid_placement");
    return {
      version: CLASS_MASK_DERIVATION_VERSION,
      mask: 0,
      liveInPlay: false,
      crossGameParlay: false,
      resolved: false,
      degraded: true,
      verdict: "degraded",
      reasons,
      legResolutionReasons,
      unresolvedSportCount: input.legs.length,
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
      degraded: true,
      verdict: "degraded",
      reasons,
      legResolutionReasons,
      unresolvedSportCount: 0,
    };
  }

  let allStarted = true;
  let allLiveTicks = true;
  let allEventIdsProvided = true;
  let unresolvedSportCount = 0;
  const sportIds = new Set<number>();
  const eventIds = new Set<string>();
  for (const leg of input.legs) {
    const sportId = readSportId(leg);
    if (!isPositiveInteger(sportId) || !isPersistedCanonicalSportId(sportId)) {
      unresolvedSportCount++;
      continue;
    }
    sportIds.add(sportId);
    if (!isPositiveInteger(leg.eventStartUnixSec)) {
      allStarted = false;
    } else if (leg.eventStartUnixSec * 1000 > input.placedAtMs) {
      allStarted = false;
    }
    if (!leg.liveTickObservedAtPlacement) {
      allLiveTicks = false;
    }
    const eventId = readEventId(leg);
    if (eventId === null) {
      allEventIdsProvided = false;
    } else {
      eventIds.add(eventId);
    }
  }
  const resolved = unresolvedSportCount === 0;
  if (!resolved) {
    reasons.push("unresolved_sport");
  }
  if (!allStarted) reasons.push("live_not_started");
  if (!allLiveTicks) reasons.push("live_no_tick_at_placement");
  const liveInPlay = resolved && allStarted && allLiveTicks;

  const wagerTypeCode = (input.wagerTypeCode ?? "").trim().toUpperCase();
  const betType = (input.betType ?? "").trim().toLowerCase();
  const isParlay = wagerTypeCode === "P" || betType === "parlay";
  if (!isParlay) reasons.push("parlay_type_missing");

  let crossGameParlay = false;
  if (resolved) {
    if (sportIds.size < 2) {
      reasons.push("cross_game_needs_two_sports");
    }
    if (allEventIdsProvided && eventIds.size < 2) {
      reasons.push("cross_game_needs_two_events");
    }
    crossGameParlay =
      isParlay &&
      sportIds.size >= 2 &&
      (!allEventIdsProvided || eventIds.size >= 2);
  }

  const mask =
    (liveInPlay ? MKT_LIVE_IN_PLAY : 0) |
    (crossGameParlay ? MKT_CROSS_GAME_PARLAY : 0);
  const verdict: HalftimeClassMaskVerdict = !resolved
    ? "degraded"
    : mask === MKT_REQUIRED_LIVE_XGAME
      ? "eligible"
      : "clean_negative";
  return {
    version: CLASS_MASK_DERIVATION_VERSION,
    mask,
    liveInPlay,
    crossGameParlay,
    resolved,
    degraded: !resolved,
    verdict,
    reasons,
    legResolutionReasons,
    unresolvedSportCount,
  };
}

/**
 * Convenience helper to convert a persisted sportsdesk_wager_legs row (snake_case) into the
 * reader input. Purely mechanical; no resolution, no catalog, no text fallback.
 */
export function classMaskLegFromPersistedRow(
  row: {
    readonly sport_id?: number | null;
    readonly sport_resolution_reason?: string | null;
    readonly sport_source?: string | null;
    readonly event_id?: string | number | null;
  },
  evidence: {
    readonly eventStartUnixSec: number | null;
    readonly liveTickObservedAtPlacement: boolean;
  },
): HalftimeClassMaskLeg {
  return {
    sportId: row.sport_id,
    sportResolutionReason: row.sport_resolution_reason ?? null,
    sportSource: row.sport_source ?? null,
    eventId: row.event_id ?? null,
    eventStartUnixSec: evidence.eventStartUnixSec,
    liveTickObservedAtPlacement: evidence.liveTickObservedAtPlacement,
  };
}
