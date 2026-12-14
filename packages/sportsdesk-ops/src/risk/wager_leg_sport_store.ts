/**
 * @file wager_leg_sport_store.ts
 * @description Persistence for resolved wager-leg sport: schema ensure, ingest hook and backfill.
 *
 * Only this file and its CLI call resolveLegSport() (the single catalog reader). The writer
 * persists four columns and never touches the existing sport TEXT column or payload_json.
 * NULL sport_id is the single unresolved signal. A row with non-NULL sport_id is skipped on
 * re-run (no sport_source / sport_resolved_at rewrite).
 *
 * NOTE: The live dashboard sportsdesk_wager_legs table observed on 2026-12-14 has no event_id
 * column; backfill accepts an optional eventIdLookup or an existing event_id/eventId/
 * catalog_event_id column. Rows without one fail closed as no_event_id. Until the ingest path
 * captures event ids, a real-DB backfill will be all no_event_id (unresolved), never text-based.
 */
import type { Database } from "bun:sqlite";
import {
  type SportResolutionReason,
  type SportSource,
} from "./leg_sport_consts.ts";
import {
  SportResolutionMetricsAccumulator,
  normalizeCatalogEventId,
  resolveLegSport,
  type LegSportResolution,
  type ResolveLegSportOptions,
  type SportResolutionLogger,
  type WagerLegSportInput,
} from "./wager_leg_sport_resolver.ts";
import type { SportCatalogLookup } from "./wager_leg_sport_catalog.ts";

const SPORT_COLUMN_DEFS = [
  { name: "sport_id", ddl: "sport_id INTEGER NULL" },
  {
    name: "sport_source",
    ddl: "sport_source TEXT NOT NULL DEFAULT 'unresolved'",
  },
  {
    name: "sport_resolution_reason",
    ddl: "sport_resolution_reason TEXT NULL",
  },
  { name: "sport_resolved_at", ddl: "sport_resolved_at TIMESTAMPTZ NULL" },
] as const;

const EVENT_ID_COLUMN_CANDIDATES = [
  "event_id",
  "eventId",
  "catalog_event_id",
] as const;

function tableColumns(db: Database): Set<string> {
  const rows = db.query("PRAGMA table_info('sportsdesk_wager_legs')").all() as {
    name?: unknown;
  }[];
  return new Set(rows.map((row) => String(row.name)));
}

/**
 * Add the four resolved-sport columns when missing (idempotent). SQLite has no
 * ADD COLUMN IF NOT EXISTS, so the migration SQL is mirrored here with PRAGMA detection.
 * Throws if the sportsdesk_wager_legs table does not exist.
 */
export function ensureWagerLegSportSchema(db: Database): readonly string[] {
  const columns = tableColumns(db);
  if (columns.size === 0) {
    throw new Error(
      "sportsdesk_wager_legs table not found; cannot add sport resolution columns",
    );
  }
  const added: string[] = [];
  for (const column of SPORT_COLUMN_DEFS) {
    if (columns.has(column.name)) continue;
    db.exec(`ALTER TABLE sportsdesk_wager_legs ADD COLUMN ${column.ddl}`);
    added.push(column.name);
  }
  return added;
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function asSportSource(value: unknown): SportSource {
  return value === "explicit" || value === "catalog" ? value : "unresolved";
}

function asResolutionReason(value: unknown): SportResolutionReason {
  switch (value) {
    case "ok":
    case "catalog_miss":
    case "no_event_id":
    case "conflict":
    case "explicit_missing":
    case "error":
      return value;
    default:
      return "error";
  }
}

export interface PersistedLegSportRow {
  readonly ticketKey: string;
  readonly legIdx: number;
  readonly sportId: number | null;
  readonly sportSource: SportSource;
  readonly sportResolutionReason: SportResolutionReason;
  readonly sportResolvedAt: string | null;
}

/** Reader helper: persisted sport fields for a ticket's legs (no catalog access). */
export function readPersistedLegSportRows(
  db: Database,
  ticketKey: string,
): readonly PersistedLegSportRow[] {
  const columns = tableColumns(db);
  if (!columns.has("sport_id")) return [];
  const rows = db
    .query(
      "SELECT ticket_key, leg_idx, sport_id, sport_source, sport_resolution_reason, sport_resolved_at " +
        "FROM sportsdesk_wager_legs WHERE ticket_key = ? ORDER BY leg_idx",
    )
    .all(ticketKey) as Record<string, unknown>[];
  return rows.map((row) => ({
    ticketKey: String(row.ticket_key),
    legIdx: Number(row.leg_idx),
    sportId: nullableNumber(row.sport_id),
    sportSource: asSportSource(row.sport_source),
    sportResolutionReason: asResolutionReason(row.sport_resolution_reason),
    sportResolvedAt:
      row.sport_resolved_at === null || row.sport_resolved_at === undefined
        ? null
        : String(row.sport_resolved_at),
  }));
}

export interface WagerLegSportBackfillOptions {
  /** Catalog lookup; omitted -> resolver's configured active catalog. */
  readonly catalog?: SportCatalogLookup | undefined;
  readonly ticketKey?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly logger?: SportResolutionLogger | null | undefined;
  readonly now?: (() => Date) | undefined;
  /** Supply an event id when the table has no event_id column (or to override it). */
  readonly eventIdLookup?:
    | ((row: Record<string, unknown>) => string | number | null | undefined)
    | undefined;
}

export interface WagerLegSportBackfillSummary {
  readonly scanned: number;
  readonly attempted: number;
  readonly skippedResolved: number;
  readonly resolved: number;
  readonly unresolved: number;
  readonly conflicts: number;
  readonly catalogHits: number;
  readonly explicitWins: number;
  readonly byReason: Readonly<Record<SportResolutionReason, number>>;
  readonly unresolvedRate: number;
  readonly conflictRate: number;
  readonly addedColumns: readonly string[];
  readonly dryRun: boolean;
  readonly ticketKey: string | null;
}

function defaultSummaryLogger(record: Record<string, unknown>): void {
  console.warn(JSON.stringify(record));
}

function writeResolution(
  db: Database,
  ticketKey: string,
  legIdx: number,
  resolution: LegSportResolution,
  resolvedAtIso: string | null,
): void {
  db.query(
    "UPDATE sportsdesk_wager_legs SET sport_id = ?, sport_source = ?, " +
      "sport_resolution_reason = ?, sport_resolved_at = ? " +
      "WHERE ticket_key = ? AND leg_idx = ?",
  ).run(
    resolution.sportId,
    resolution.source,
    resolution.reason,
    resolution.sportId === null ? null : resolvedAtIso,
    ticketKey,
    legIdx,
  );
}

/**
 * Re-runnable, idempotent backfill. Resolved rows (sport_id IS NOT NULL) are skipped and
 * never rewritten; unresolved rows are retried and updated. Event ids come from an
 * eventIdLookup override, else from an existing event_id/eventId/catalog_event_id column,
 * else absent -> no_event_id (fail closed; never text fallback).
 */
export function backfillWagerLegSports(
  db: Database,
  options: WagerLegSportBackfillOptions = {},
): WagerLegSportBackfillSummary {
  const addedColumns = ensureWagerLegSportSchema(db);
  const columns = tableColumns(db);
  const eventIdColumn = EVENT_ID_COLUMN_CANDIDATES.find((name) =>
    columns.has(name),
  );
  const selected = [
    "ticket_key",
    "leg_idx",
    "sport",
    "rotation",
    "game_date",
    "leg_start_at",
    "market",
    "selection",
    "line",
    "odds",
    "sport_id",
    "sport_source",
    "sport_resolution_reason",
    "sport_resolved_at",
    ...(eventIdColumn === undefined ? [] : [eventIdColumn]),
  ];
  const where = options.ticketKey === undefined ? "" : "WHERE ticket_key = ?";
  const sql =
    "SELECT " +
    selected.join(", ") +
    " FROM sportsdesk_wager_legs " +
    where +
    " ORDER BY ticket_key, leg_idx";
  const rows = (
    options.ticketKey === undefined
      ? db.query(sql).all()
      : db.query(sql).all(options.ticketKey)
  ) as Record<string, unknown>[];

  const metrics = new SportResolutionMetricsAccumulator();
  const now = options.now ?? (() => new Date());
  let scanned = 0;
  let attempted = 0;
  let skippedResolved = 0;

  for (const row of rows) {
    scanned++;
    if (nullableNumber(row.sport_id) !== null) {
      skippedResolved++;
      continue;
    }
    attempted++;
    const ticketKey = String(row.ticket_key);
    const legIdx = Number(row.leg_idx);
    let eventId: string | number | null | undefined = undefined;
    if (options.eventIdLookup !== undefined) {
      eventId = options.eventIdLookup(row);
    } else if (eventIdColumn !== undefined) {
      eventId = row[eventIdColumn] as string | number | null | undefined;
    }
    const resolution = resolveLegSport(
      {
        ticketKey,
        legIdx,
        eventId,
        // Advisory fields only; the resolver never reads sport text.
        sport: row.sport as string | null | undefined,
      },
      {
        catalog: options.catalog,
        logger: options.logger,
        metrics,
      },
    );
    if (!options.dryRun) {
      writeResolution(
        db,
        ticketKey,
        legIdx,
        resolution,
        resolution.sportId === null ? null : now().toISOString(),
      );
    }
  }

  const snapshot = metrics.snapshot();
  const summary: WagerLegSportBackfillSummary = {
    scanned,
    attempted,
    skippedResolved,
    resolved: snapshot.resolved,
    unresolved: snapshot.unresolved,
    conflicts: snapshot.conflicts,
    catalogHits: snapshot.catalogHits,
    explicitWins: snapshot.explicitWins,
    byReason: snapshot.byReason,
    unresolvedRate: snapshot.unresolvedRate,
    conflictRate: snapshot.conflictRate,
    addedColumns,
    dryRun: options.dryRun === true,
    ticketKey: options.ticketKey ?? null,
  };
  if (options.logger !== null) {
    const logger = options.logger ?? defaultSummaryLogger;
    logger({
      event: "wager_leg_sport_backfill",
      level: summary.unresolved > 0 || summary.conflicts > 0 ? "warn" : "info",
      ...summary,
    });
  }
  return summary;
}

export interface IngestWagerLegSportInput extends WagerLegSportInput {
  readonly ticketKey: string;
  readonly legIdx: number;
}

export interface IngestWagerLegSportResult {
  readonly resolution: LegSportResolution;
  readonly persisted: boolean;
  readonly skippedResolved: boolean;
  readonly addedColumns: readonly string[];
}

/**
 * Ingest / ticket-write hook: resolve one already-written leg row's sport and persist the four
 * columns. Never writes the audit sport TEXT or payload_json. If the row is already resolved
 * (sport_id IS NOT NULL) it is skipped without re-resolving or rewriting sport_source.
 * Callers must supply the catalog event id when known; absent -> no_event_id (fail closed).
 */
export function ingestWagerLegSport(
  db: Database,
  leg: IngestWagerLegSportInput,
  options: ResolveLegSportOptions & {
    readonly now?: (() => Date) | undefined;
  } = {},
): IngestWagerLegSportResult {
  const addedColumns = ensureWagerLegSportSchema(db);
  const existing = db
    .query(
      "SELECT sport_id, sport_source, sport_resolution_reason FROM sportsdesk_wager_legs " +
        "WHERE ticket_key = ? AND leg_idx = ?",
    )
    .get(leg.ticketKey, leg.legIdx) as Record<string, unknown> | null;
  if (existing === null) {
    throw new Error(
      `wager leg row not found for ingest: ${leg.ticketKey}#${leg.legIdx}`,
    );
  }
  const existingSportId = nullableNumber(existing.sport_id);
  if (existingSportId !== null) {
    return {
      resolution: {
        sportId: existingSportId,
        source: asSportSource(existing.sport_source),
        reason: asResolutionReason(existing.sport_resolution_reason),
        eventId: normalizeCatalogEventId(leg.eventId),
      },
      persisted: false,
      skippedResolved: true,
      addedColumns,
    };
  }
  const now = options.now ?? (() => new Date());
  const resolution = resolveLegSport(leg, options);
  writeResolution(
    db,
    leg.ticketKey,
    leg.legIdx,
    resolution,
    resolution.sportId === null ? null : now().toISOString(),
  );
  return {
    resolution,
    persisted: true,
    skippedResolved: false,
    addedColumns,
  };
}

/** Convenience runtime ensure for callers that only need to inspect persisted fields. */
export function hasWagerLegSportColumns(db: Database): boolean {
  const columns = tableColumns(db);
  return SPORT_COLUMN_DEFS.every((column) => columns.has(column.name));
}

/** Type guard for tests / readers that receive an unknown persisted row field. */
export function isPersistedSportId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** Re-exported for CLI/backfill consumers; catalog lookups stay out of readers. */
export type { SportCatalogLookup };
