/**
 * @file leg_sport_consts.ts
 * @description Shared canonical sport codes and resolution vocabulary for wager-leg sport.
 *
 * Canonical task contract: SPORT_NFL = 2, SPORT_NBA = 3. These are persisted in
 * sportsdesk_wager_legs.sport_id and are the ONLY codes readers compare.
 *
 * Upstream note: the live R2 PPM catalog observed on 2026-12-14 numbers raw sport ids
 * Basketball=2 and Football=3. The PPM catalog adapter (wager_leg_sport_catalog.ts) maps by
 * sport NAME to these canonical codes; raw upstream ids must never be written to sport_id
 * directly. See the hydration evidence note for the raw catalog rows.
 */

export const SPORT_NFL = 2 as const;
export const SPORT_NBA = 3 as const;

export type ResolvedSportId = typeof SPORT_NFL | typeof SPORT_NBA;
export const RESOLVED_SPORT_IDS: readonly ResolvedSportId[] = [
  SPORT_NFL,
  SPORT_NBA,
];

export function isResolvedSportId(
  value: number | null | undefined,
): value is ResolvedSportId {
  return value === SPORT_NFL || value === SPORT_NBA;
}

export type SportSource = "explicit" | "catalog" | "unresolved";
export type SportResolutionReason =
  | "ok"
  | "catalog_miss"
  | "no_event_id"
  | "conflict"
  | "explicit_missing"
  | "error";

export const SPORT_SOURCES: readonly SportSource[] = [
  "explicit",
  "catalog",
  "unresolved",
];
export const SPORT_RESOLUTION_REASONS: readonly SportResolutionReason[] = [
  "ok",
  "catalog_miss",
  "no_event_id",
  "conflict",
  "explicit_missing",
  "error",
];

/** Column names added by schema/migrations/20261214_wager_leg_sport_resolution.sql. */
export const WAGER_LEG_SPORT_COLUMN_NAMES = [
  "sport_id",
  "sport_source",
  "sport_resolution_reason",
  "sport_resolved_at",
] as const;

export const WAGER_LEG_SPORT_MIGRATION_FILE =
  "schema/migrations/20261214_wager_leg_sport_resolution.sql" as const;
