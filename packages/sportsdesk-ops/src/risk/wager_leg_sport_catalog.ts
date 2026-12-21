/**
 * @file wager_leg_sport_catalog.ts
 * @description PPM catalog -> canonical sport-code lookup used ONLY by resolveLegSport().
 *
 * This is the single place that knows how upstream catalog sport ids map to canonical
 * SPORT_NFL/SPORT_NBA. The live R2 PPM snapshot observed on 2026-12-14 has raw
 * Basketball=2 / Football=3 (opposite numeric order from the canonical task constants
 * SPORT_NFL=2 / SPORT_NBA=3), so the snapshot adapter maps by sport NAME. Fixtures may also
 * provide already-canonical ids without a sports list; those pass through only when they are
 * one of the canonical codes.
 *
 * Readers (class-mask, rule, ledger) must NEVER import or call this module.
 */
import {
  SPORT_NBA,
  SPORT_NFL,
  isResolvedSportId,
  type ResolvedSportId,
} from "./leg_sport_consts.ts";

export type SportCatalogLookup = (eventId: string) => number | null | undefined;

export interface PpmCatalogSportRow {
  readonly sport_id?: number | null;
  readonly name?: string | null;
}

export interface PpmCatalogEventRow {
  readonly event_id?: number | string | null;
  readonly sport_id?: number | null;
}

export interface PpmCatalogSnapshotLike {
  readonly sports?: readonly PpmCatalogSportRow[];
  readonly events?: readonly PpmCatalogEventRow[];
}

export function canonicalSportIdFromName(
  name: string | null | undefined,
): ResolvedSportId | null {
  const normalized = (name ?? "").trim().toLowerCase();
  if (normalized === "") return null;
  if (normalized.includes("basketball") || normalized === "nba") {
    return SPORT_NBA;
  }
  if (normalized.includes("football") || normalized === "nfl") {
    return SPORT_NFL;
  }
  return null;
}

/** Build a lookup from a simple event-id -> canonical sport-id map (tests/backfill sidecars). */
export function createMapSportCatalogLookup(
  entries: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): SportCatalogLookup {
  const map =
    entries instanceof Map
      ? new Map(entries)
      : new Map(Object.entries(entries));
  return (eventId: string): number | null => {
    const value = map.get(eventId);
    return value === undefined ? null : value;
  };
}

/**
 * Adapter for a PPM catalog snapshot with sports and events arrays.
 * Unknown sport names map to null (fail closed), never to a guessed sport.
 */
export function createPpmCatalogSportLookup(
  snapshot: PpmCatalogSnapshotLike,
): SportCatalogLookup {
  const canonicalByRawId = new Map<number, ResolvedSportId>();
  for (const sport of snapshot.sports ?? []) {
    const raw = sport.sport_id;
    if (typeof raw !== "number" || !Number.isInteger(raw)) continue;
    const byName = canonicalSportIdFromName(sport.name);
    if (byName !== null) {
      canonicalByRawId.set(raw, byName);
    } else if (
      (sport.name === null || sport.name === undefined) &&
      isResolvedSportId(raw)
    ) {
      // Canonical fixture without a sports list naming convention.
      canonicalByRawId.set(raw, raw);
    }
  }
  const eventSport = new Map<string, number | null>();
  for (const event of snapshot.events ?? []) {
    const rawEventId = event.event_id;
    if (rawEventId === null || rawEventId === undefined) continue;
    const key = String(rawEventId);
    const rawSport = event.sport_id;
    if (typeof rawSport !== "number" || !Number.isInteger(rawSport)) {
      eventSport.set(key, null);
      continue;
    }
    const mapped = canonicalByRawId.get(rawSport);
    if (mapped !== undefined) {
      eventSport.set(key, mapped);
    } else if (
      (snapshot.sports ?? []).length === 0 &&
      isResolvedSportId(rawSport)
    ) {
      eventSport.set(key, rawSport);
    } else {
      eventSport.set(key, null);
    }
  }
  return (eventId: string): number | null => eventSport.get(eventId) ?? null;
}

let activeCatalogLookup: SportCatalogLookup | null = null;
let sportCatalogCallCount = 0;

/** Configure the lookup used when resolveLegSport() is called without an explicit catalog. */
export function setActiveSportCatalogLookup(
  lookup: SportCatalogLookup | null,
): void {
  activeCatalogLookup = lookup;
}

export function getActiveSportCatalogLookup(): SportCatalogLookup | null {
  return activeCatalogLookup;
}

/** Test/diagnostic counter: increments once per actual catalog call. */
export function getSportCatalogCallCount(): number {
  return sportCatalogCallCount;
}

export function resetSportCatalogCallCount(): void {
  sportCatalogCallCount = 0;
}

/** The only function through which the catalog lookup is invoked. Called by resolveLegSport(). */
export function callSportCatalogLookup(
  lookup: SportCatalogLookup,
  eventId: string,
): number | null | undefined {
  sportCatalogCallCount++;
  return lookup(eventId);
}

/** Default lookup: the configured active catalog (returns null when none configured). */
export function lookupPpmCatalogSportId(
  eventId: string,
): number | null | undefined {
  if (activeCatalogLookup === null) return null;
  return callSportCatalogLookup(activeCatalogLookup, eventId);
}
