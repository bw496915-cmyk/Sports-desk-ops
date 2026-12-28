/**
 * Flatten portal hierarchy → `agents` SQLite table (manager boot).
 */

import type { Database } from "bun:sqlite";

import {
  GENERAL_CORE_SQL_COLUMNS,
  GENERAL_RATE_COLUMNS,
  GeneralRowSchema,
  type GeneralAgentId,
  type GeneralAgentLevel,
  type GeneralAgentLogin,
  type GeneralAgentType,
  type GeneralCommissionRate,
  type GeneralRateSqlColumn,
  type GeneralSeqNumber,
  type GeneralSqlRateRecord,
} from "./f402_list_agents_by_agent.ts";
import {
  runBaseHeriarchyParserWithAgentMap,
  type PortalHierarchyParserContext,
} from "./f402_portal_hierarchy_parser.ts";
import type { PortalGeneralRow } from "./f402_portal_hierarchy_oracle.ts";
import {
  openSportsdeskSqlite,
  preparePersistent,
  sqlInt,
} from "./sportsdesk_sqlite.ts";

export interface FlatAgentRow extends GeneralSqlRateRecord {
  readonly agent_id: GeneralAgentId;
  readonly login: GeneralAgentLogin;
  readonly level: GeneralAgentLevel;
  readonly agent_type: GeneralAgentType;
  readonly seq_number: GeneralSeqNumber | null;
  readonly parent_id: GeneralAgentId | null;
}

/** Ordered SQLite column names for the 14 persisted commission / product rates. */
export const AGENT_RATE_SQL_COLUMNS: readonly GeneralRateSqlColumn[] =
  GENERAL_RATE_COLUMNS.map((col) => col.sqlColumn);

/** Ordered SQLite column list covering core columns + all 14 rate columns. */
export const AGENTS_ALL_SQL_COLUMNS: readonly string[] = [
  ...GENERAL_CORE_SQL_COLUMNS,
  ...AGENT_RATE_SQL_COLUMNS,
];

export const AGENTS_SELECT_COLUMNS_SQL = AGENTS_ALL_SQL_COLUMNS.join(", ");

const RATE_COLUMNS_DDL = AGENT_RATE_SQL_COLUMNS.map(
  (col) => `    ${col} REAL NOT NULL DEFAULT 0`,
).join(",\n");

export const AGENTS_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS agents (
    agent_id TEXT PRIMARY KEY,
    login TEXT NOT NULL,
    level INTEGER NOT NULL,
    agent_type TEXT NOT NULL,
    seq_number INTEGER,
    parent_id TEXT,
${RATE_COLUMNS_DDL}
  );
  CREATE INDEX IF NOT EXISTS idx_agents_parent ON agents(parent_id);
  CREATE INDEX IF NOT EXISTS idx_agents_level ON agents(level);
`;

/** Depth-first agent tree via recursive CTE (UI-ready ordering). */
export const AGENT_TREE_RECURSIVE_SQL = `
WITH RECURSIVE agent_tree(
  agent_id, login, level, agent_type, seq_number, parent_id, depth
) AS (
  SELECT agent_id, login, level, agent_type, seq_number, parent_id, 1
  FROM agents
  WHERE level = 1
  UNION ALL
  SELECT a.agent_id, a.login, a.level, a.agent_type, a.seq_number, a.parent_id, t.depth + 1
  FROM agents a
  JOIN agent_tree t ON a.parent_id = t.agent_id
)
SELECT * FROM agent_tree ORDER BY depth, seq_number, agent_id;
`;

function sqlRatesFromRecord(
  raw: Readonly<Record<string, unknown>>,
): GeneralSqlRateRecord {
  const out = {} as Record<GeneralRateSqlColumn, GeneralCommissionRate>;
  for (const col of GENERAL_RATE_COLUMNS) {
    out[col.sqlColumn] = GeneralRowSchema.parseRate(
      raw[col.wireKey],
      col.wireKey,
    );
  }
  return out;
}

function isNestedAgentNode(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "AgentID" in value &&
    "Level" in value
  );
}

function walkNestedAgentNode(
  node: Record<string, unknown>,
  parentId: GeneralAgentId | null,
  out: FlatAgentRow[],
): void {
  const agentId = GeneralRowSchema.parseAgentId(String(node.AgentID));
  const loginRaw = node.Login;
  const login =
    loginRaw === undefined ||
    loginRaw === null ||
    String(loginRaw).trim() === ""
      ? GeneralRowSchema.parseAgentLogin(agentId)
      : GeneralRowSchema.parseAgentLogin(String(loginRaw));
  const level = GeneralRowSchema.parseLevel(node.Level);
  const agentType = GeneralRowSchema.parseAgentType(node.AgentType);
  const seqRaw = node.SeqNumber;
  const seq_number =
    seqRaw === undefined || seqRaw === null
      ? null
      : GeneralRowSchema.parseSeqNumber(seqRaw);
  const sqlRates = sqlRatesFromRecord(node);

  out.push({
    agent_id: agentId,
    login,
    level,
    agent_type: agentType,
    seq_number,
    parent_id: parentId,
    ...sqlRates,
  });

  for (const value of Object.values(node)) {
    if (isNestedAgentNode(value)) {
      walkNestedAgentNode(value, agentId, out);
    }
  }
}

/**
 * Walk `normalizeNested(runBaseHeriarchyParser(…))` (nested map, not `children[]`).
 * Dedupes by `agent_id` (first parent wins). Prefer {@link flatAgentsFromPortalParse}
 * when GENERAL rows are available — trie-shaped trees can revisit nodes on multiple paths.
 */
export function flattenNormalizedHierarchyTree(tree: unknown): FlatAgentRow[] {
  const raw: FlatAgentRow[] = [];
  if (!isNestedAgentNode(tree) && typeof tree === "object" && tree !== null) {
    for (const value of Object.values(tree as Record<string, unknown>)) {
      if (isNestedAgentNode(value)) {
        walkNestedAgentNode(value, null, raw);
      }
    }
  } else if (isNestedAgentNode(tree)) {
    walkNestedAgentNode(tree, null, raw);
  }
  const byId = new Map<GeneralAgentId, FlatAgentRow>();
  for (const row of raw) {
    if (!byId.has(row.agent_id)) {
      byId.set(row.agent_id, row);
    }
  }
  return [...byId.values()];
}

export function flatAgentsFromPortalParse(
  general: readonly PortalGeneralRow[],
  ctx: PortalHierarchyParserContext,
): FlatAgentRow[] {
  const { agentMap } = runBaseHeriarchyParserWithAgentMap(general, ctx);
  const rows: FlatAgentRow[] = [];
  for (const row of general) {
    const agentId = GeneralRowSchema.parseAgentId(String(row.AgentID));
    const entry = agentMap[agentId.toUpperCase()];
    if (entry === undefined) {
      // Parser port matches pinned baseHeriarchy (levels 1–12 only).
      continue;
    }
    const loginRaw = row.Login;
    const login =
      loginRaw.trim() === ""
        ? GeneralRowSchema.parseAgentLogin(agentId)
        : GeneralRowSchema.parseAgentLogin(loginRaw);
    const level = GeneralRowSchema.parseLevel(row.Level);
    const seqRaw = row.SeqNumber;
    const sqlRates = GeneralRowSchema.ratesToSqlColumns(
      GeneralRowSchema.parseRatesStrict(row),
    );
    rows.push({
      agent_id: agentId,
      login,
      level,
      agent_type: GeneralRowSchema.parseAgentType(row.AgentType),
      seq_number:
        seqRaw === undefined || seqRaw === null
          ? null
          : GeneralRowSchema.parseSeqNumber(seqRaw),
      parent_id:
        level === 1
          ? null
          : GeneralRowSchema.parseAgentId(String(entry.Master), "Master"),
      ...sqlRates,
    });
  }
  return rows;
}

/**
 * Build a SELECT column list containing core columns plus only the rate columns
 * present in `agents`, allowing read-only queries against unmigrated legacy DBs.
 */
export function selectAgentsColumnsSql(db: Database): string {
  const existingCols = new Set(
    (
      db.query("PRAGMA table_info(agents)").all() as { readonly name: string }[]
    ).map((col) => col.name),
  );
  if (existingCols.size === 0) {
    return AGENTS_SELECT_COLUMNS_SQL;
  }
  const cols: string[] = [...GENERAL_CORE_SQL_COLUMNS];
  for (const col of AGENT_RATE_SQL_COLUMNS) {
    if (existingCols.has(col)) {
      cols.push(col);
    }
  }
  return cols.join(", ");
}

export function ensureAgentsSchema(db: Database): void {
  db.exec(AGENTS_TABLE_DDL);
  const existingCols = new Set(
    (
      db.query("PRAGMA table_info(agents)").all() as { readonly name: string }[]
    ).map((col) => col.name),
  );
  for (const col of AGENT_RATE_SQL_COLUMNS) {
    if (!existingCols.has(col)) {
      db.exec(`ALTER TABLE agents ADD COLUMN ${col} REAL NOT NULL DEFAULT 0;`);
    }
  }
}

export function ingestFlatAgentsWithTiming(
  db: Database,
  rows: readonly FlatAgentRow[],
): { readonly rowCount: number; readonly ingestMs: number } {
  ensureAgentsSchema(db);
  const placeholders = AGENTS_ALL_SQL_COLUMNS.map(() => "?").join(", ");
  const insert = preparePersistent(
    db,
    `
    INSERT OR REPLACE INTO agents
    (${AGENTS_SELECT_COLUMNS_SQL})
    VALUES (${placeholders})
  `,
  );
  const insertAll = db.transaction((batch: readonly FlatAgentRow[]) => {
    for (const row of batch) {
      const values: (string | number | null)[] = [
        row.agent_id,
        row.login,
        row.level,
        row.agent_type,
        row.seq_number,
        row.parent_id,
      ];
      for (const col of AGENT_RATE_SQL_COLUMNS) {
        values.push(row[col]);
      }
      insert.run(...values);
    }
  });
  const t0 = Bun.nanoseconds();
  try {
    insertAll(rows);
  } finally {
    insert.finalize();
  }
  const ingestMs = (Bun.nanoseconds() - t0) / 1_000_000;
  const countRow = db.query("SELECT count(*) AS c FROM agents").get() as {
    c: number | bigint;
  };
  return { rowCount: sqlInt(countRow.c), ingestMs };
}

export function countAgentTreeCteRows(db: Database): number {
  const rows = db.query(AGENT_TREE_RECURSIVE_SQL).all();
  return rows.length;
}

export interface IngestAgentsResult {
  readonly rowCount: number;
  readonly ingestMs: number;
  readonly cteRowCount: number;
}

export function ingestFlatAgentRowsToSqlite(
  rows: readonly FlatAgentRow[],
  dbPath: string,
): IngestAgentsResult {
  const db = openSportsdeskSqlite(dbPath);
  try {
    const { rowCount, ingestMs } = ingestFlatAgentsWithTiming(db, rows);
    const cteRowCount = countAgentTreeCteRows(db);
    return { rowCount, ingestMs, cteRowCount };
  } finally {
    db.close();
  }
}

export function ingestNormalizedTreeToSqlite(
  tree: unknown,
  dbPath: string,
): IngestAgentsResult {
  const flat = flattenNormalizedHierarchyTree(tree);
  return ingestFlatAgentRowsToSqlite(flat, dbPath);
}

export function ingestGeneralToSqlite(
  general: readonly PortalGeneralRow[],
  ctx: PortalHierarchyParserContext,
  dbPath: string,
): IngestAgentsResult {
  const flat = flatAgentsFromPortalParse(general, ctx);
  return ingestFlatAgentRowsToSqlite(flat, dbPath);
}
