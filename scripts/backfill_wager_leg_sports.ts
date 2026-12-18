#!/usr/bin/env bun
/**
 * @file scripts/backfill_wager_leg_sports.ts
 * @description Re-runnable, idempotent backfill of sportsdesk_wager_legs.sport_id.
 *
 * Resolves only through resolveLegSport() (same single writer as the ingest hook); never
 * reads sport text. Event ids come from an existing event_id column (if the table has one)
 * or --event-ids JSON map; absent -> no_event_id (fail closed). Rows with non-NULL sport_id
 * are skipped without rewriting sport_source/sport_resolved_at.
 *
 * Usage:
 *   bun run scripts/backfill_wager_leg_sports.ts --db data/sportsdesk.sqlite \
 *     --catalog /path/to/ppm-catalog.json [--ticket-key 772750714-1] [--dry-run] [--json] \
 *     [--event-ids /path/to/event-ids.json]
 *
 * The PPM catalog JSON may be a full ppm-catalog snapshot (sports names + events) or a plain
 * {event_id: canonical_sport_id} map. Canonical codes: SPORT_NFL=2, SPORT_NBA=3.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  createMapSportCatalogLookup,
  createPpmCatalogSportLookup,
  type SportCatalogLookup,
} from "../packages/sportsdesk-ops/src/risk/wager_leg_sport_catalog.ts";
import {
  backfillWagerLegSports,
  type WagerLegSportBackfillOptions,
} from "../packages/sportsdesk-ops/src/risk/wager_leg_sport_store.ts";

function fail(message: string): never {
  console.error("backfill_wager_leg_sports: " + message);
  process.exit(2);
}

function loadCatalog(path: string): SportCatalogLookup {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(
      "cannot read --catalog JSON " +
        JSON.stringify(path) +
        ": " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("--catalog must be a JSON object (PPM snapshot or event->sport map)");
  }
  const record = parsed as Record<string, unknown>;
  if (Array.isArray(record.events)) {
    return createPpmCatalogSportLookup(record as never);
  }
  const rawMap =
    record.events !== null &&
    typeof record.events === "object" &&
    !Array.isArray(record.events)
      ? (record.events as Record<string, unknown>)
      : (record as Record<string, unknown>);
  const map: Record<string, number> = {};
  for (const [key, value] of Object.entries(rawMap)) {
    if (typeof value === "number" && Number.isInteger(value)) map[key] = value;
  }
  if (Object.keys(map).length === 0) {
    fail("--catalog has no events[] snapshot and no numeric event->sport map");
  }
  return createMapSportCatalogLookup(map);
}

function loadEventIdMap(path: string): Record<string, string | number> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(
      "cannot read --event-ids JSON: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("--event-ids must be a JSON object keyed by ticket_key:leg_idx");
  }
  return parsed as Record<string, string | number>;
}

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    db: { type: "string" },
    catalog: { type: "string" },
    "ticket-key": { type: "string" },
    "event-ids": { type: "string" },
    "dry-run": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: true,
  allowPositionals: false,
});

if (values.help || values.db === undefined || values.catalog === undefined) {
  console.log(
    "usage: bun run scripts/backfill_wager_leg_sports.ts --db <sportsdesk.sqlite> " +
      "--catalog <ppm-catalog.json|event-map.json> [--ticket-key <key>] " +
      "[--event-ids <ticket_key:leg_idx -> event_id json>] [--dry-run] [--json]",
  );
  process.exit(values.help ? 0 : 2);
}

const catalog = loadCatalog(values.catalog);
const eventIdMap =
  values["event-ids"] === undefined
    ? null
    : loadEventIdMap(values["event-ids"]);

const db = new Database(values.db);
try {
  const options: WagerLegSportBackfillOptions = {
    catalog,
    ticketKey: values["ticket-key"],
    dryRun: values["dry-run"],
    // In --json mode keep stdout machine-clean; summary carries unresolved/conflict rates.
    logger: values.json
      ? null
      : (record) => console.error(JSON.stringify(record)),
    ...(eventIdMap === null
      ? {}
      : {
          eventIdLookup: (row: Record<string, unknown>) =>
            eventIdMap[String(row.ticket_key) + ":" + String(row.leg_idx)],
        }),
  };
  const summary = backfillWagerLegSports(db, options);
  if (values.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      "wager leg sport backfill: scanned=" +
        summary.scanned +
        " attempted=" +
        summary.attempted +
        " resolved=" +
        summary.resolved +
        " unresolved=" +
        summary.unresolved +
        " skippedResolved=" +
        summary.skippedResolved +
        " conflicts=" +
        summary.conflicts +
        " unresolvedRate=" +
        summary.unresolvedRate.toFixed(4) +
        " conflictRate=" +
        summary.conflictRate.toFixed(4) +
        (summary.dryRun ? " (dry-run)" : ""),
    );
  }
} finally {
  db.close();
}
