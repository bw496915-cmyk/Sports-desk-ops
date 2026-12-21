/**
 * @file lib/customer_index.ts
 * @description Lookup index for customer records, backed by SQLite through `Bun.SQL`.
 *
 * The records come from several places with different trust levels, so `source` is part of the key:
 * the same id can be a demo-book row and an artifact row, and collapsing them would make a synthetic
 * id look live. Nothing here authenticates against the portal; it answers "what do we know locally".
 */

import {
  type Row,
  numberColumn,
  parseRows,
  stringColumn,
} from "./row_parse.ts";

export interface CustomerRecord {
  readonly id: string;
  readonly source: CustomerSource;
  readonly agent: string;
  readonly name: string;
  readonly updatedAt: string;
}

/**
 * Where a record came from.
 *
 * `artifact` and `demo-book` are demo cohorts; `fixture` is synthetic test data. A live portal id
 * only appears as `capture` once a capture actually retains it.
 */
export type CustomerSource =
  "live" | "artifact" | "demo-book" | "fixture" | "capture" | "dod6-spine";

export const CUSTOMER_SOURCES = [
  "live",
  "artifact",
  "demo-book",
  "fixture",
  "capture",
  "dod6-spine",
] as const satisfies readonly CustomerSource[];

const CUSTOMER_SOURCE_SET: ReadonlySet<string> = new Set(CUSTOMER_SOURCES);

/** Boundary guard for untyped input (CLI flags, stored rows) claiming to be a source. */
export function isCustomerSource(value: string): value is CustomerSource {
  return CUSTOMER_SOURCE_SET.has(value);
}

export const LIVE_SOURCES: ReadonlySet<CustomerSource> =
  new Set<CustomerSource>(["live", "capture"]);

export type CustomerDatabase = InstanceType<typeof Bun.SQL>;

function customerSource(value: string): CustomerSource {
  if (!isCustomerSource(value))
    throw new Error(`unknown customer source "${value}"`);
  return value;
}

/** Default page size for interactive lookup. */
export const DEFAULT_CUSTOMER_LIMIT = 20;
/** Hard page ceiling: listing past this is a bulk export, not an interactive lookup. */
export const MAX_CUSTOMER_LIMIT = 500;

/**
 * Clamp a caller-supplied page size into [1, MAX_CUSTOMER_LIMIT].
 * Non-finite input (NaN from `Number("abc")`, Infinity) falls back to the default.
 */
export function normalizeCustomerLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit))
    return DEFAULT_CUSTOMER_LIMIT;
  return Math.min(MAX_CUSTOMER_LIMIT, Math.max(1, Math.trunc(limit)));
}

/**
 * Escape a literal substring for a SQLite `LIKE ... ESCAPE '\'` pattern, so `%`, `_` and `\`
 * in user text match themselves instead of acting as wildcards.
 */
export function escapeLikeSubstring(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function agentLikePattern(agentContains: string | undefined): string | null {
  const needle = agentContains?.trim() ?? "";
  return needle === "" ? null : `%${escapeLikeSubstring(needle)}%`;
}

export interface CustomerQueryOptions {
  /** Case-insensitive (ASCII) substring filter on `agent`, applied in SQL. */
  readonly agentContains?: string;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS customers (
     id TEXT NOT NULL,
     source TEXT NOT NULL,
     agent TEXT NOT NULL DEFAULT '',
     name TEXT NOT NULL DEFAULT '',
     updated_at TEXT NOT NULL,
     PRIMARY KEY (id, source)
   )`,
  `CREATE INDEX IF NOT EXISTS customers_agent ON customers(agent)`,
];

export function openCustomerIndex(url = "sqlite://:memory:"): CustomerDatabase {
  return new Bun.SQL(url);
}

export async function ensureCustomerSchema(
  db: CustomerDatabase,
): Promise<void> {
  for (const statement of SCHEMA) await db.unsafe(statement);
}

export async function upsertCustomers(
  db: CustomerDatabase,
  records: readonly CustomerRecord[],
): Promise<number> {
  // An empty id is a missing key, not a lookup key: skip it rather than indexing "".
  const writable = records.filter((record) => record.id.trim() !== "");
  if (writable.length === 0) return 0;
  // One transaction per batch: a crash mid-index leaves the previous index, not half of one.
  await db.begin(async (tx) => {
    for (const record of writable) {
      await tx`
        INSERT INTO customers (id, source, agent, name, updated_at)
        VALUES (${record.id}, ${record.source}, ${record.agent}, ${record.name}, ${record.updatedAt})
        ON CONFLICT(id, source) DO UPDATE SET
          agent = excluded.agent,
          name = excluded.name,
          updated_at = excluded.updated_at
      `;
    }
  });
  return writable.length;
}

function toRecord(row: Row): CustomerRecord {
  return {
    id: stringColumn(row, "id"),
    source: customerSource(stringColumn(row, "source")),
    agent: stringColumn(row, "agent"),
    name: stringColumn(row, "name"),
    updatedAt: stringColumn(row, "updated_at"),
  };
}

export async function listCustomers(
  db: CustomerDatabase,
  options: {
    limit?: number;
    source?: CustomerSource;
    agentContains?: string;
  } = {},
): Promise<CustomerRecord[]> {
  const limit = normalizeCustomerLimit(options.limit);
  const sourceFilter = options.source ?? null;
  const agentPattern = agentLikePattern(options.agentContains);
  const rows = await db`
    SELECT id, source, agent, name, updated_at FROM customers
    WHERE (${sourceFilter} IS NULL OR source = ${sourceFilter})
      AND (${agentPattern} IS NULL OR agent LIKE ${agentPattern} ESCAPE '\\')
    ORDER BY source, id LIMIT ${limit}
  `;
  return parseRows(rows, toRecord);
}

export async function findCustomer(
  db: CustomerDatabase,
  id: string,
  options: CustomerQueryOptions = {},
): Promise<CustomerRecord[]> {
  const agentPattern = agentLikePattern(options.agentContains);
  const rows = await db`
    SELECT id, source, agent, name, updated_at FROM customers
    WHERE id = ${id}
      AND (${agentPattern} IS NULL OR agent LIKE ${agentPattern} ESCAPE '\\')
    ORDER BY source
  `;
  return parseRows(rows, toRecord);
}

/**
 * Substring match on id, agent or name; intended for interactive lookup, not bulk export.
 * The query is literal text: `%`, `_` and `\` never act as LIKE wildcards, and an
 * empty/whitespace query matches nothing instead of dumping the whole index.
 */
export async function searchCustomers(
  db: CustomerDatabase,
  query: string,
  limit = DEFAULT_CUSTOMER_LIMIT,
  options: CustomerQueryOptions = {},
): Promise<CustomerRecord[]> {
  if (query.trim() === "") return [];
  const pattern = `%${escapeLikeSubstring(query)}%`;
  const agentPattern = agentLikePattern(options.agentContains);
  const rows = await db`
    SELECT id, source, agent, name, updated_at FROM customers
    WHERE (id LIKE ${pattern} ESCAPE '\\' OR agent LIKE ${pattern} ESCAPE '\\' OR name LIKE ${pattern} ESCAPE '\\')
      AND (${agentPattern} IS NULL OR agent LIKE ${agentPattern} ESCAPE '\\')
    ORDER BY source, id LIMIT ${normalizeCustomerLimit(limit)}
  `;
  return parseRows(rows, toRecord);
}

export async function countBySource(
  db: CustomerDatabase,
): Promise<Array<{ source: string; count: number }>> {
  const rows = await db`
    SELECT source, COUNT(*) AS count FROM customers GROUP BY source ORDER BY source
  `;
  return parseRows(rows, (row) => ({
    source: stringColumn(row, "source"),
    count: numberColumn(row, "count"),
  }));
}

export interface CustomerStats {
  readonly records: number;
  readonly distinctCustomerIds: number;
  readonly distinctAgents: number;
  readonly liveRecords: number;
  readonly bySource: ReadonlyArray<{ source: string; count: number }>;
}

/** Index coverage aggregates, computed in SQL so callers never load every row to count them. */
export async function customerStats(
  db: CustomerDatabase,
): Promise<CustomerStats> {
  const rows = await db`
    SELECT COUNT(*) AS records,
           COUNT(DISTINCT upper(id)) AS distinct_ids,
           COUNT(DISTINCT CASE WHEN agent <> '' THEN upper(agent) END) AS distinct_agents
    FROM customers
  `;
  const [totals] = parseRows(rows, (row) => ({
    records: numberColumn(row, "records"),
    distinctCustomerIds: numberColumn(row, "distinct_ids"),
    distinctAgents: numberColumn(row, "distinct_agents"),
  }));
  const bySource = await countBySource(db);
  let liveRecords = 0;
  for (const row of bySource) {
    if (isCustomerSource(row.source) && LIVE_SOURCES.has(row.source))
      liveRecords += row.count;
  }
  return {
    records: totals?.records ?? 0,
    distinctCustomerIds: totals?.distinctCustomerIds ?? 0,
    distinctAgents: totals?.distinctAgents ?? 0,
    liveRecords,
    bySource,
  };
}
