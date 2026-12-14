import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  SPORT_NBA,
  SPORT_NFL,
  isResolvedSportId,
} from "../packages/sportsdesk-ops/src/risk/leg_sport_consts.ts";
import {
  createMapSportCatalogLookup,
  createPpmCatalogSportLookup,
  resetSportCatalogCallCount,
  getSportCatalogCallCount,
} from "../packages/sportsdesk-ops/src/risk/wager_leg_sport_catalog.ts";
import {
  SportResolutionMetricsAccumulator,
  resolveLegSport,
  type SportResolutionLogger,
} from "../packages/sportsdesk-ops/src/risk/wager_leg_sport_resolver.ts";
import {
  backfillWagerLegSports,
  ensureWagerLegSportSchema,
  ingestWagerLegSport,
  readPersistedLegSportRows,
} from "../packages/sportsdesk-ops/src/risk/wager_leg_sport_store.ts";

const TICKET = "772750714-1";
const NBA_EVENT = "210861191";
const NFL_EVENT = "197769761";
const CATALOG = {
  [NBA_EVENT]: SPORT_NBA,
  [NFL_EVENT]: SPORT_NFL,
} as const;
const FIXED_NOW = new Date("2026-12-14T16:00:00.000Z");
const LATER_NOW = new Date("2026-12-14T17:00:00.000Z");

// Fixture table mirrors sportsdesk_wager_legs (no sport_id columns yet); withEventId adds the
// catalog event id some ingest/backfill sources carry. Existing sport text is intentionally
// known-wrong for leg 2 (BASKETBALL for the NFL leg).
function createLegacyDb(withEventId = true): Database {
  const db = new Database(":memory:");
  db.exec(
    "CREATE TABLE sportsdesk_wager_legs (" +
      "ticket_key TEXT NOT NULL, leg_idx INTEGER NOT NULL, sport TEXT NOT NULL DEFAULT '', " +
      "rotation TEXT NOT NULL DEFAULT '', game_date TEXT NOT NULL DEFAULT '', " +
      "leg_start_at TEXT NOT NULL DEFAULT '', market TEXT NOT NULL DEFAULT '', " +
      "selection TEXT NOT NULL DEFAULT '', line TEXT NOT NULL DEFAULT '', odds TEXT NOT NULL DEFAULT '', " +
      (withEventId ? "event_id TEXT NULL, " : "") +
      "PRIMARY KEY (ticket_key, leg_idx))",
  );
  return db;
}

function insertLeg(
  db: Database,
  withEventId: boolean,
  opts: {
    legIdx: number;
    sport: string;
    eventId?: string | number | null | undefined;
    selection?: string;
  },
): void {
  const columns = [
    "ticket_key",
    "leg_idx",
    "sport",
    "game_date",
    "leg_start_at",
    "market",
    "selection",
    "line",
    "odds",
    ...(withEventId ? ["event_id"] : []),
  ];
  const values: (string | number | null)[] = [
    TICKET,
    opts.legIdx,
    opts.sport,
    "2026-12-13",
    "2026-12-14T02:52:11.810Z",
    "Parlay",
    opts.selection ?? "selection-" + opts.legIdx,
    "",
    "",
    ...(withEventId ? [opts.eventId ?? null] : []),
  ];
  const placeholders = columns.map(() => "?").join(", ");
  db.query(
    "INSERT INTO sportsdesk_wager_legs (" +
      columns.join(", ") +
      ") VALUES (" +
      placeholders +
      ")",
  ).run(...values);
}

function seedBothLegs(db: Database, withEventId = true): void {
  insertLeg(db, withEventId, {
    legIdx: 0,
    sport: "BASKETBALL",
    eventId: withEventId ? NBA_EVENT : undefined,
  });
  // Known bug: NFL leg's ticket text says BASKETBALL (must never be used to resolve).
  insertLeg(db, withEventId, {
    legIdx: 1,
    sport: "BASKETBALL",
    eventId: withEventId ? NFL_EVENT : undefined,
  });
}

function row(db: Database, legIdx: number): Record<string, unknown> {
  return db
    .query(
      "SELECT sport, sport_id, sport_source, sport_resolution_reason, sport_resolved_at " +
        "FROM sportsdesk_wager_legs WHERE ticket_key = ? AND leg_idx = ?",
    )
    .get(TICKET, legIdx) as Record<string, unknown>;
}

function collectLogs(): {
  logger: SportResolutionLogger;
  records: Record<string, unknown>[];
} {
  const records: Record<string, unknown>[] = [];
  return {
    logger: (record) => records.push(record),
    records,
  };
}

describe("wager_leg_sport_resolver", () => {
  test("case 1: known bug — leg2 text BASKETBALL + NFL event resolves NFL(2) from catalog", () => {
    const db = createLegacyDb();
    seedBothLegs(db);
    const { logger, records } = collectLogs();
    const metrics = new SportResolutionMetricsAccumulator();

    const nfl = ingestWagerLegSport(
      db,
      { ticketKey: TICKET, legIdx: 1, eventId: NFL_EVENT },
      {
        catalog: createMapSportCatalogLookup(CATALOG),
        logger,
        metrics,
        now: () => FIXED_NOW,
      },
    );
    const nba = ingestWagerLegSport(
      db,
      { ticketKey: TICKET, legIdx: 0, eventId: NBA_EVENT },
      {
        catalog: createMapSportCatalogLookup(CATALOG),
        logger,
        metrics,
        now: () => FIXED_NOW,
      },
    );

    expect(nfl.resolution).toEqual({
      sportId: SPORT_NFL,
      source: "catalog",
      reason: "ok",
      eventId: NFL_EVENT,
    });
    expect(SPORT_NFL).toBe(2);
    expect(SPORT_NBA).toBe(3);
    expect(nba.resolution.sportId).toBe(SPORT_NBA);

    const nflRow = row(db, 1);
    expect(nflRow.sport_id).toBe(2);
    expect(nflRow.sport_source).toBe("catalog");
    expect(nflRow.sport_resolution_reason).toBe("ok");
    expect(nflRow.sport_resolved_at).toBe(FIXED_NOW.toISOString());
    // Text is retained for audit and was NEVER used/overwritten.
    expect(nflRow.sport).toBe("BASKETBALL");

    const persisted = readPersistedLegSportRows(db, TICKET);
    expect(persisted.map((leg) => leg.sportId)).toEqual([SPORT_NBA, SPORT_NFL]);
    // Cross-game can only arise from the two persisted sport IDs, not the identical text.
    expect(new Set(persisted.map((leg) => leg.sportId)).size).toBe(2);
    expect(
      records.filter((r) => r.event === "wager_leg_sport_resolution"),
    ).toHaveLength(0);
    expect(metrics.snapshot()).toMatchObject({
      attempted: 2,
      resolved: 2,
      unresolved: 0,
      conflicts: 0,
      catalogHits: 2,
      unresolvedRate: 0,
      conflictRate: 0,
    });
  });

  test("case 2: agreement — leg2 text FOOTBALL, catalog NFL -> unchanged sport_id=2/catalog", () => {
    const db = createLegacyDb();
    insertLeg(db, true, { legIdx: 1, sport: "FOOTBALL", eventId: NFL_EVENT });
    const result = ingestWagerLegSport(
      db,
      { ticketKey: TICKET, legIdx: 1, eventId: NFL_EVENT },
      {
        catalog: createMapSportCatalogLookup(CATALOG),
        logger: null,
        now: () => FIXED_NOW,
      },
    );
    expect(result.resolution).toEqual({
      sportId: SPORT_NFL,
      source: "catalog",
      reason: "ok",
      eventId: NFL_EVENT,
    });
    expect(row(db, 1)).toMatchObject({
      sport: "FOOTBALL",
      sport_id: 2,
      sport_source: "catalog",
      sport_resolution_reason: "ok",
    });
  });

  test("case 3: catalog miss — NULL/unresolved(catalog_miss), text not used", () => {
    const db = createLegacyDb();
    insertLeg(db, true, { legIdx: 1, sport: "BASKETBALL", eventId: "999999" });
    const { logger, records } = collectLogs();
    const metrics = new SportResolutionMetricsAccumulator();
    const result = ingestWagerLegSport(
      db,
      { ticketKey: TICKET, legIdx: 1, eventId: "999999" },
      {
        catalog: createMapSportCatalogLookup(CATALOG),
        logger,
        metrics,
        now: () => FIXED_NOW,
      },
    );
    expect(result.resolution).toEqual({
      sportId: null,
      source: "unresolved",
      reason: "catalog_miss",
      eventId: "999999",
    });
    expect(row(db, 1)).toEqual({
      sport: "BASKETBALL",
      sport_id: null,
      sport_source: "unresolved",
      sport_resolution_reason: "catalog_miss",
      sport_resolved_at: null,
    });
    expect(
      records.some(
        (r) =>
          r.event === "wager_leg_sport_resolution" &&
          r.reason === "catalog_miss" &&
          r.sportId === null,
      ),
    ).toBe(true);
    expect(metrics.snapshot()).toMatchObject({
      attempted: 1,
      unresolved: 1,
      unresolvedRate: 1,
      byReason: { catalog_miss: 1 },
    });
  });

  test("case 4: no event id — NULL/unresolved(no_event_id), never falls back to text", () => {
    const db = createLegacyDb();
    insertLeg(db, true, { legIdx: 1, sport: "BASKETBALL", eventId: null });
    const { logger, records } = collectLogs();
    const result = ingestWagerLegSport(
      db,
      { ticketKey: TICKET, legIdx: 1, eventId: null },
      {
        catalog: createMapSportCatalogLookup(CATALOG),
        logger,
        now: () => FIXED_NOW,
      },
    );
    expect(result.resolution).toEqual({
      sportId: null,
      source: "unresolved",
      reason: "no_event_id",
      eventId: null,
    });
    expect(row(db, 1)).toMatchObject({
      sport: "BASKETBALL",
      sport_id: null,
      sport_source: "unresolved",
      sport_resolution_reason: "no_event_id",
      sport_resolved_at: null,
    });
    expect(records.some((r) => r.reason === "no_event_id")).toBe(true);
  });

  test("case 5: explicit field wins and agrees with catalog -> explicit/ok", () => {
    const db = createLegacyDb();
    seedBothLegs(db);
    const { logger, records } = collectLogs();
    const result = ingestWagerLegSport(
      db,
      {
        ticketKey: TICKET,
        legIdx: 1,
        eventId: NFL_EVENT,
        explicitSportId: SPORT_NFL,
      },
      {
        catalog: createMapSportCatalogLookup(CATALOG),
        logger,
        now: () => FIXED_NOW,
      },
    );
    expect(result.resolution).toEqual({
      sportId: 2,
      source: "explicit",
      reason: "ok",
      eventId: NFL_EVENT,
    });
    expect(row(db, 1)).toMatchObject({
      sport_id: 2,
      sport_source: "explicit",
      sport_resolution_reason: "ok",
    });
    expect(records).toHaveLength(0);
  });

  test("case 6: explicit conflict — explicit NFL(2) beats catalog NBA(3), reason conflict + log", () => {
    const db = createLegacyDb();
    seedBothLegs(db);
    const { logger, records } = collectLogs();
    const metrics = new SportResolutionMetricsAccumulator();
    const result = ingestWagerLegSport(
      db,
      {
        ticketKey: TICKET,
        legIdx: 1,
        eventId: NBA_EVENT, // catalog says NBA (3) for this event
        explicitSportId: SPORT_NFL, // explicit says NFL (2) -> conflict, explicit wins
      },
      {
        catalog: createMapSportCatalogLookup(CATALOG),
        logger,
        metrics,
        now: () => FIXED_NOW,
      },
    );
    expect(result.resolution).toEqual({
      sportId: SPORT_NFL,
      source: "explicit",
      reason: "conflict",
      eventId: NBA_EVENT,
      conflict: { explicitSportId: SPORT_NFL, catalogSportId: SPORT_NBA },
    });
    expect(row(db, 1)).toMatchObject({
      sport_id: 2,
      sport_source: "explicit",
      sport_resolution_reason: "conflict",
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: "wager_leg_sport_resolution",
      reason: "conflict",
      source: "explicit",
      sportId: 2,
      conflict: { explicitSportId: 2, catalogSportId: 3 },
    });
    expect(metrics.snapshot()).toMatchObject({
      attempted: 1,
      resolved: 1,
      conflicts: 1,
      conflictRate: 1,
      unresolvedRate: 0,
    });
  });

  test("case 7: idempotent re-resolve — second run skips and does not rewrite sport_source", () => {
    const db = createLegacyDb();
    seedBothLegs(db);
    const catalog = createMapSportCatalogLookup(CATALOG);
    const first = backfillWagerLegSports(db, {
      catalog,
      logger: null,
      now: () => FIXED_NOW,
    });
    expect(first).toMatchObject({
      scanned: 2,
      attempted: 2,
      resolved: 2,
      skippedResolved: 0,
      unresolved: 0,
    });
    const before = {
      leg0: row(db, 0),
      leg1: row(db, 1),
    };
    expect(before.leg0.sport_source).toBe("catalog");
    expect(before.leg1.sport_source).toBe("catalog");

    const second = backfillWagerLegSports(db, {
      catalog,
      logger: null,
      now: () => LATER_NOW,
    });
    expect(second).toMatchObject({
      scanned: 2,
      attempted: 0,
      skippedResolved: 2,
      resolved: 0,
      unresolved: 0,
    });
    expect(row(db, 0)).toEqual(before.leg0);
    expect(row(db, 1)).toEqual(before.leg1);
    expect(row(db, 1).sport_resolved_at).toBe(FIXED_NOW.toISOString());

    // Ingest hook is likewise idempotent once resolved (no resolver rewrite).
    const again = ingestWagerLegSport(
      db,
      { ticketKey: TICKET, legIdx: 1, eventId: NBA_EVENT },
      { catalog, logger: null, now: () => LATER_NOW },
    );
    expect(again.persisted).toBe(false);
    expect(again.skippedResolved).toBe(true);
    expect(again.resolution).toMatchObject({
      sportId: SPORT_NFL,
      source: "catalog",
      reason: "ok",
    });
    expect(row(db, 1)).toEqual(before.leg1);
  });

  test("case 8: backfill hit — legacy rows fill from catalog; wrong text not touched", () => {
    const db = createLegacyDb();
    seedBothLegs(db);
    const summary = backfillWagerLegSports(db, {
      catalog: createMapSportCatalogLookup(CATALOG),
      logger: null,
      now: () => FIXED_NOW,
    });
    expect(summary).toMatchObject({
      scanned: 2,
      attempted: 2,
      skippedResolved: 0,
      resolved: 2,
      unresolved: 0,
      conflicts: 0,
      unresolvedRate: 0,
      conflictRate: 0,
    });
    expect(summary.addedColumns).toEqual([
      "sport_id",
      "sport_source",
      "sport_resolution_reason",
      "sport_resolved_at",
    ]);
    expect(row(db, 0)).toMatchObject({
      sport: "BASKETBALL",
      sport_id: SPORT_NBA,
      sport_source: "catalog",
      sport_resolution_reason: "ok",
    });
    expect(row(db, 1)).toMatchObject({
      sport: "BASKETBALL", // still wrong text, retained for audit
      sport_id: SPORT_NFL,
      sport_source: "catalog",
      sport_resolution_reason: "ok",
    });
    const persisted = readPersistedLegSportRows(db, TICKET);
    expect(persisted.map((leg) => leg.sportId)).toEqual([SPORT_NBA, SPORT_NFL]);
    expect(new Set(persisted.map((leg) => leg.sportId)).size).toBe(2);
    expect(
      persistLegSportIdsAreCanonical(persisted.map((leg) => leg.sportId)),
    ).toBe(true);
  });

  test("case 9: backfill miss — legacy row stays NULL/unresolved, no text fallback", () => {
    const db = createLegacyDb();
    insertLeg(db, true, { legIdx: 1, sport: "BASKETBALL", eventId: "999999" });
    const summary = backfillWagerLegSports(db, {
      catalog: createMapSportCatalogLookup(CATALOG),
      logger: null,
      now: () => FIXED_NOW,
    });
    expect(summary).toMatchObject({
      scanned: 1,
      attempted: 1,
      resolved: 0,
      unresolved: 1,
      unresolvedRate: 1,
    });
    expect(row(db, 1)).toEqual({
      sport: "BASKETBALL",
      sport_id: null,
      sport_source: "unresolved",
      sport_resolution_reason: "catalog_miss",
      sport_resolved_at: null,
    });
  });

  test("catalog snapshot adapter maps raw PPM ids by sport name to canonical SPORT_NFL/NBA", () => {
    // Live R2 PPM snapshot: raw sport_id 2 = Basketball, 3 = Football; canonical task constants
    // are SPORT_NFL=2 / SPORT_NBA=3, so the names must drive the mapping.
    const lookup = createPpmCatalogSportLookup({
      sports: [
        { sport_id: 2, name: "Basketball" },
        { sport_id: 3, name: "Football" },
      ],
      events: [
        { event_id: 210861191, sport_id: 2 },
        { event_id: 197769761, sport_id: 3 },
        { event_id: 999, sport_id: 99 },
      ],
    });
    expect(lookup(NBA_EVENT)).toBe(SPORT_NBA);
    expect(lookup(NFL_EVENT)).toBe(SPORT_NFL);
    expect(lookup("999")).toBeNull();
    expect(lookup("missing")).toBeNull();
    const db = createLegacyDb();
    seedBothLegs(db);
    const summary = backfillWagerLegSports(db, {
      catalog: createPpmCatalogSportLookup({
        sports: [
          { sport_id: 2, name: "Basketball" },
          { sport_id: 3, name: "Football" },
        ],
        events: [
          { event_id: 210861191, sport_id: 2 },
          { event_id: 197769761, sport_id: 3 },
        ],
      }),
      logger: null,
      now: () => FIXED_NOW,
    });
    expect(summary.resolved).toBe(2);
    expect(row(db, 0).sport_id).toBe(SPORT_NBA);
    expect(row(db, 1).sport_id).toBe(SPORT_NFL);
  });

  test("backfill without an event_id column uses eventIdLookup; absent fails no_event_id", () => {
    const noColumnDb = createLegacyDb(false);
    insertLeg(noColumnDb, false, { legIdx: 0, sport: "BASKETBALL" });
    insertLeg(noColumnDb, false, { legIdx: 1, sport: "BASKETBALL" });
    const lookupEvents: Record<string, string> = {
      [TICKET + ":0"]: NBA_EVENT,
      [TICKET + ":1"]: NFL_EVENT,
    };
    const summary = backfillWagerLegSports(noColumnDb, {
      catalog: createMapSportCatalogLookup(CATALOG),
      logger: null,
      now: () => FIXED_NOW,
      eventIdLookup: (r) =>
        lookupEvents[String(r.ticket_key) + ":" + String(r.leg_idx)],
    });
    expect(summary).toMatchObject({ scanned: 2, attempted: 2, resolved: 2 });
    expect(row(noColumnDb, 1).sport_id).toBe(SPORT_NFL);

    const missingDb = createLegacyDb(false);
    insertLeg(missingDb, false, { legIdx: 1, sport: "BASKETBALL" });
    const miss = backfillWagerLegSports(missingDb, {
      catalog: createMapSportCatalogLookup(CATALOG),
      logger: null,
      now: () => FIXED_NOW,
    });
    expect(miss).toMatchObject({ attempted: 1, unresolved: 1 });
    expect(miss.byReason.no_event_id).toBe(1);
    expect(row(missingDb, 1)).toMatchObject({
      sport_id: null,
      sport_source: "unresolved",
      sport_resolution_reason: "no_event_id",
    });
  });

  test("resolution error is fail-closed (error + structured log)", () => {
    const { logger, records } = collectLogs();
    const result = resolveLegSport(
      { ticketKey: TICKET, legIdx: 1, eventId: NFL_EVENT, sport: "BASKETBALL" },
      {
        catalog: () => {
          throw new Error("catalog offline");
        },
        logger,
      },
    );
    expect(result).toEqual({
      sportId: null,
      source: "unresolved",
      reason: "error",
      eventId: NFL_EVENT,
    });
    expect(
      records.some(
        (r) => r.reason === "error" && r.error === "catalog offline",
      ),
    ).toBe(true);
  });

  test("schema ensure is idempotent and preserves legacy columns/text", () => {
    const db = createLegacyDb();
    seedBothLegs(db);
    const first = ensureWagerLegSportSchema(db);
    expect(first).toEqual([
      "sport_id",
      "sport_source",
      "sport_resolution_reason",
      "sport_resolved_at",
    ]);
    expect(ensureWagerLegSportSchema(db)).toEqual([]);
    expect(row(db, 1)).toMatchObject({
      sport: "BASKETBALL",
      sport_id: null,
      sport_source: "unresolved",
      sport_resolution_reason: null,
      sport_resolved_at: null,
    });
  });

  test("reader/catalog call counter: resolution uses the catalog; reset works", () => {
    resetSportCatalogCallCount();
    const result = resolveLegSport(
      { ticketKey: TICKET, legIdx: 1, eventId: NFL_EVENT },
      { catalog: createMapSportCatalogLookup(CATALOG), logger: null },
    );
    expect(result.sportId).toBe(SPORT_NFL);
    expect(getSportCatalogCallCount()).toBe(1);
    expect(isResolvedSportId(result.sportId)).toBe(true);
    // Direct resolution without a catalog/active mapping fails closed as catalog_miss.
    const noCatalog = resolveLegSport(
      { ticketKey: TICKET, legIdx: 1, eventId: NFL_EVENT },
      { catalog: () => null, logger: null },
    );
    expect(noCatalog.sportId).toBeNull();
    expect(noCatalog.reason).toBe("catalog_miss");
  });

  test("explicit invalid value fails closed as explicit_missing (no text fallback)", () => {
    const result = resolveLegSport(
      {
        ticketKey: TICKET,
        legIdx: 1,
        eventId: NFL_EVENT,
        explicitSportId: 99,
        sport: "FOOTBALL",
      },
      { catalog: createMapSportCatalogLookup(CATALOG), logger: null },
    );
    expect(result).toEqual({
      sportId: null,
      source: "unresolved",
      reason: "explicit_missing",
      eventId: NFL_EVENT,
    });
  });
});

function persistLegSportIdsAreCanonical(
  ids: readonly (number | null)[],
): boolean {
  return ids.length > 0 && ids.every((id) => isResolvedSportId(id));
}
