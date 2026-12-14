/**
 * @file wager_leg_sport_resolver.ts
 * @description SINGLE WRITER for wager-leg sport resolution.
 *
 * resolveLegSport() is the only production function allowed to consult the PPM catalog for
 * sport. It is called from exactly two places:
 *   (a) ingestWagerLegSport() in wager_leg_sport_store.ts (ticket-write hook), and
 *   (b) backfillWagerLegSports() in wager_leg_sport_store.ts (re-runnable backfill).
 *
 * Precedence (rank 1 highest):
 *   1. explicitSportId (reserved operator/MCP slot; not persisted/sourced yet) — wins; a differing
 *      catalog value produces reason conflict and a structured log/metric, not a rejection.
 *   2. PPM catalog sport id for the catalog event id, via the injected/active lookup.
 *   3. persisted sport_id — what readers consume (written by this resolver via the store).
 *   4. Ticket/leg sport text — advisory only; this module never reads sport/sportText.
 *
 * Fail-closed table:
 *   explicit agrees with catalog -> explicit value | explicit | ok
 *   explicit disagrees with catalog -> explicit value | explicit | conflict
 *   no explicit + catalog hit -> catalog value | catalog | ok
 *   no explicit + catalog miss -> null | unresolved | catalog_miss
 *   no explicit + no event_id -> null | unresolved | no_event_id
 *   resolution error -> null | unresolved | error
 *   explicit present but not a valid canonical sport id -> null | unresolved | explicit_missing
 *
 * NULL sport_id is the single unresolved signal. unresolved/conflict emit structured warn
 * lines and observer metrics; no existing ops metric sink was found in this repo, so logs are
 * console.warn(JSON.stringify(record)) by default (inject logger/metrics in tests/backfill).
 */
import {
  isResolvedSportId,
  type SportResolutionReason,
  type SportSource,
} from "./leg_sport_consts.ts";
import {
  callSportCatalogLookup,
  lookupPpmCatalogSportId,
  type SportCatalogLookup,
} from "./wager_leg_sport_catalog.ts";

export interface WagerLegSportInput {
  readonly ticketKey?: string | undefined;
  readonly legIdx?: number | undefined;
  /** Catalog event id (e.g. PPM 210861191 / 197769761); absent -> no_event_id. */
  readonly eventId?: string | number | null | undefined;
  /** Reserved explicit operator/MCP sport field (canonical SPORT_NFL=2 / SPORT_NBA=3). */
  readonly explicitSportId?: number | null | undefined;
  /** Advisory only — NEVER read or used by the resolver. Retained for audit. */
  readonly sport?: string | null | undefined;
  /** Advisory only — NEVER read or used by the resolver. Retained for audit. */
  readonly sportText?: string | null | undefined;
}

export interface LegSportConflict {
  readonly explicitSportId: number;
  readonly catalogSportId: number;
}

export interface LegSportResolution {
  readonly sportId: number | null;
  readonly source: SportSource;
  readonly reason: SportResolutionReason;
  readonly eventId: string | null;
  readonly conflict?: LegSportConflict | undefined;
}

export type SportResolutionLogger = (record: Record<string, unknown>) => void;

export interface SportResolutionObserver {
  observe(resolution: LegSportResolution): void;
}

export interface ResolveLegSportOptions {
  /** Catalog lookup; defaults to the configured active catalog (lookupPpmCatalogSportId). */
  readonly catalog?: SportCatalogLookup | undefined;
  /** Structured logger; null disables logging. Defaults to console.warn(JSON). */
  readonly logger?: SportResolutionLogger | null | undefined;
  /** Optional metrics accumulator (e.g. SportResolutionMetricsAccumulator). */
  readonly metrics?: SportResolutionObserver | null | undefined;
}

export interface SportResolutionMetricsSnapshot {
  readonly attempted: number;
  readonly resolved: number;
  readonly unresolved: number;
  readonly conflicts: number;
  readonly catalogHits: number;
  readonly explicitWins: number;
  readonly byReason: Readonly<Record<SportResolutionReason, number>>;
  readonly unresolvedRate: number;
  readonly conflictRate: number;
}

/** Aggregate resolver outcomes for the backfill/ingest hooks. */
export class SportResolutionMetricsAccumulator implements SportResolutionObserver {
  private attempted = 0;
  private conflicts = 0;
  private catalogHits = 0;
  private explicitWins = 0;
  private readonly byReason: Record<SportResolutionReason, number> = {
    ok: 0,
    catalog_miss: 0,
    no_event_id: 0,
    conflict: 0,
    explicit_missing: 0,
    error: 0,
  };

  observe(resolution: LegSportResolution): void {
    this.attempted++;
    this.byReason[resolution.reason]++;
    if (resolution.reason === "conflict") this.conflicts++;
    if (resolution.source === "catalog") this.catalogHits++;
    if (resolution.source === "explicit") this.explicitWins++;
  }

  snapshot(): SportResolutionMetricsSnapshot {
    let resolved = 0;
    for (const reason of [
      "ok",
      "conflict",
    ] as const satisfies readonly SportResolutionReason[]) {
      resolved += this.byReason[reason];
    }
    const unresolved = this.attempted - resolved;
    return {
      attempted: this.attempted,
      resolved,
      unresolved,
      conflicts: this.conflicts,
      catalogHits: this.catalogHits,
      explicitWins: this.explicitWins,
      byReason: { ...this.byReason },
      unresolvedRate: this.attempted === 0 ? 0 : unresolved / this.attempted,
      conflictRate: this.attempted === 0 ? 0 : this.conflicts / this.attempted,
    };
  }
}

function defaultResolutionLogger(record: Record<string, unknown>): void {
  console.warn(JSON.stringify(record));
}

export function normalizeCatalogEventId(
  value: string | number | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? String(value) : null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Resolve one wager leg's canonical sport id. Pure except for the catalog call, structured log
 * (unresolved/conflict only by default) and optional metrics observer. See module header.
 */
export function resolveLegSport(
  leg: WagerLegSportInput,
  options: ResolveLegSportOptions = {},
): LegSportResolution {
  const eventId = normalizeCatalogEventId(leg.eventId);
  const rawExplicit = leg.explicitSportId;
  const hasExplicit = rawExplicit !== null && rawExplicit !== undefined;

  let result: LegSportResolution;
  if (hasExplicit) {
    if (typeof rawExplicit !== "number" || !isResolvedSportId(rawExplicit)) {
      result = {
        sportId: null,
        source: "unresolved",
        reason: "explicit_missing",
        eventId,
      };
      emitResolutionLog(leg, result, options);
      options.metrics?.observe(result);
      return result;
    }
    let catalogSport: number | null | undefined = undefined;
    try {
      if (eventId !== null) {
        catalogSport =
          options.catalog === undefined
            ? lookupPpmCatalogSportId(eventId)
            : callSportCatalogLookup(options.catalog, eventId);
      }
    } catch {
      catalogSport = undefined; // explicit still wins; catalog only used for conflict detection
    }
    if (
      typeof catalogSport === "number" &&
      Number.isInteger(catalogSport) &&
      catalogSport !== rawExplicit
    ) {
      result = {
        sportId: rawExplicit,
        source: "explicit",
        reason: "conflict",
        eventId,
        conflict: {
          explicitSportId: rawExplicit,
          catalogSportId: catalogSport,
        },
      };
    } else {
      result = {
        sportId: rawExplicit,
        source: "explicit",
        reason: "ok",
        eventId,
      };
    }
  } else if (eventId === null) {
    result = {
      sportId: null,
      source: "unresolved",
      reason: "no_event_id",
      eventId: null,
    };
  } else {
    try {
      const catalogSport =
        options.catalog === undefined
          ? lookupPpmCatalogSportId(eventId)
          : callSportCatalogLookup(options.catalog, eventId);
      if (catalogSport === null || catalogSport === undefined) {
        result = {
          sportId: null,
          source: "unresolved",
          reason: "catalog_miss",
          eventId,
        };
      } else if (
        typeof catalogSport !== "number" ||
        !isResolvedSportId(catalogSport)
      ) {
        result = {
          sportId: null,
          source: "unresolved",
          reason: "error",
          eventId,
        };
      } else {
        result = {
          sportId: catalogSport,
          source: "catalog",
          reason: "ok",
          eventId,
        };
      }
    } catch (error) {
      result = {
        sportId: null,
        source: "unresolved",
        reason: "error",
        eventId,
      };
      emitResolutionLog(leg, result, options, {
        error: error instanceof Error ? error.message : String(error),
      });
      options.metrics?.observe(result);
      return result;
    }
  }

  if (result.source === "unresolved" || result.reason === "conflict") {
    emitResolutionLog(leg, result, options);
  }
  options.metrics?.observe(result);
  return result;
}

function emitResolutionLog(
  leg: WagerLegSportInput,
  result: LegSportResolution,
  options: ResolveLegSportOptions,
  extra: Record<string, unknown> = {},
): void {
  if (options.logger === null) return;
  const logger = options.logger ?? defaultResolutionLogger;
  logger({
    event: "wager_leg_sport_resolution",
    level: result.reason === "conflict" ? "warn" : "warn",
    ticketKey: leg.ticketKey ?? null,
    legIdx: leg.legIdx ?? null,
    eventId: result.eventId,
    sportId: result.sportId,
    source: result.source,
    reason: result.reason,
    ...(result.conflict === undefined ? {} : { conflict: result.conflict }),
    ...extra,
  });
}
