/**
 * Hierarchy envelope → SQLite → Cytoscape export (GENERAL-only ingest path).
 */

import type { Database } from "bun:sqlite";

import {
  buildListAgentsReplayPlan,
  fetchListAgentsEnvelope,
  loadAccountInfoOwnerFixture,
  type AccountInfoOwnerFixture,
  type ListAgentsRequestFixture,
} from "./f402_hierarchy_replay.ts";
import {
  ingestManagerHierarchy,
  type ManagerHierarchyIngestResult,
} from "./f402_manager_hierarchy_ingest.ts";
import {
  GeneralRowSchema,
  type AgentTreeGeneralRates,
  type GeneralAgentId,
  type GeneralAgentLevel,
  type GeneralAgentLogin,
  type GeneralAgentType,
  type GeneralRateSqlColumn,
  type GeneralSeqNumber,
  type ListAgentsByAgentEnvelope,
} from "./f402_list_agents_by_agent.ts";
import type { PortalHierarchyParserContext } from "./f402_portal_hierarchy_parser.ts";
import {
  ensureAgentsSchema,
  selectAgentsColumnsSql,
} from "./f402_sqlite_agents_ingest.ts";
import type { F402ReplayTransport } from "./f402_replay_transport.ts";
import { openSportsdeskSqlite } from "./sportsdesk_sqlite.ts";
import {
  fetchWeeklyFigureByAgentLite,
  type StoredWeeklyFigureLite,
  type WeeklyFigureLiteRequest,
} from "./f402_weekly_figure_lite.ts";

export interface AgentGraphNodeData {
  readonly id: GeneralAgentId;
  readonly label: GeneralAgentLogin;
  readonly level: GeneralAgentLevel;
  readonly agentType: GeneralAgentType;
  readonly agentTypeLabel: string;
  readonly seqNumber: GeneralSeqNumber | null;
  readonly rates: AgentTreeGeneralRates;
  readonly metrics: unknown | null;
}

export interface AgentGraphEdgeData {
  readonly id: string;
  readonly source: GeneralAgentId;
  readonly target: GeneralAgentId;
}

export interface CytoscapeGraphExport {
  readonly nodes: readonly { readonly data: AgentGraphNodeData }[];
  readonly edges: readonly { readonly data: AgentGraphEdgeData }[];
  readonly weekly?: StoredWeeklyFigureLite;
}

interface AgentRow extends Partial<Record<GeneralRateSqlColumn, unknown>> {
  readonly agent_id: string;
  readonly login: string;
  readonly level: number | bigint;
  readonly agent_type: string;
  readonly parent_id: string | null;
  readonly seq_number: number | bigint | null;
}

export function cytoscapeGraphFromAgentsDb(
  db: Database,
  options?: { readonly weekly?: StoredWeeklyFigureLite | null },
): CytoscapeGraphExport {
  const selectSql = selectAgentsColumnsSql(db);
  const agents = db
    .query(`SELECT ${selectSql} FROM agents ORDER BY level, agent_id`)
    .all() as AgentRow[];
  const nodes = agents.map((a) => {
    const id = GeneralRowSchema.parseAgentId(a.agent_id, "agent_id");
    const label = GeneralRowSchema.parseAgentLogin(a.login, "login");
    const level = GeneralRowSchema.parseLevel(a.level, "level");
    const agentType = GeneralRowSchema.parseAgentType(a.agent_type);
    const seqNumber =
      a.seq_number === null
        ? null
        : GeneralRowSchema.parseSeqNumber(a.seq_number, "seq_number");
    return {
      data: {
        id,
        label,
        level,
        agentType,
        agentTypeLabel: GeneralRowSchema.describeAgentType(agentType),
        seqNumber,
        rates: GeneralRowSchema.ratesFromSqlRow(a),
        metrics: null,
      },
    };
  });
  const edges = agents
    .filter((a) => a.parent_id !== null && a.parent_id !== "")
    .map((a) => {
      const source = GeneralRowSchema.parseAgentId(a.parent_id, "parent_id");
      const target = GeneralRowSchema.parseAgentId(a.agent_id, "agent_id");
      return {
        data: {
          id: `${source}->${target}`,
          source,
          target,
        },
      };
    });
  return options?.weekly
    ? { nodes, edges, weekly: options.weekly }
    : { nodes, edges };
}

export async function fetchHierarchyEnvelopeForGraph(
  transport: F402ReplayTransport,
  account: AccountInfoOwnerFixture,
  bodyFixture?: ListAgentsRequestFixture,
): Promise<{
  readonly envelope: ListAgentsByAgentEnvelope;
  readonly envelopeText: string;
}> {
  const plan = buildListAgentsReplayPlan(account, {
    agentOwner: bodyFixture?.agentOwner ?? account.agentID,
    ...bodyFixture,
  });
  const { envelope, envelopeText } = await fetchListAgentsEnvelope(
    plan,
    transport,
  );
  return { envelope, envelopeText };
}

export interface BuildAgentGraphOptions {
  readonly dbPath: string;
  readonly parserContext: PortalHierarchyParserContext;
  readonly rootAgentId: string;
  readonly envelope?: Pick<ListAgentsByAgentEnvelope, "GENERAL">;
  readonly transport?: F402ReplayTransport;
  readonly account?: AccountInfoOwnerFixture;
  readonly bodyFixture?: ListAgentsRequestFixture;
  readonly fetchWeeklyForRoot?: boolean;
}

export interface BuildAgentGraphResult {
  readonly ingest: ManagerHierarchyIngestResult;
  readonly graph: CytoscapeGraphExport;
  readonly weeklyMetrics: StoredWeeklyFigureLite | null;
}

export async function buildAgentGraph(
  options: BuildAgentGraphOptions,
): Promise<BuildAgentGraphResult> {
  let envelope: Pick<ListAgentsByAgentEnvelope, "GENERAL">;
  if (options.envelope !== undefined) {
    envelope = options.envelope;
  } else if (options.transport !== undefined && options.account !== undefined) {
    const { envelope: full } = await fetchHierarchyEnvelopeForGraph(
      options.transport,
      options.account,
      options.bodyFixture,
    );
    envelope = { GENERAL: full.GENERAL };
  } else {
    throw new Error(
      "buildAgentGraph requires envelope or (transport + account)",
    );
  }

  const db = openSportsdeskSqlite(options.dbPath);
  try {
    ensureAgentsSchema(db);
    const ingest = ingestManagerHierarchy(db, envelope, options.parserContext);
    let weeklyMetrics: StoredWeeklyFigureLite | null = null;
    if (options.fetchWeeklyForRoot && options.transport !== undefined) {
      const weeklyReq: WeeklyFigureLiteRequest = {
        agentID: options.rootAgentId,
        agentOwner: options.rootAgentId,
      };
      const figure = await fetchWeeklyFigureByAgentLite(
        options.transport,
        weeklyReq,
      );
      weeklyMetrics = {
        agentId: options.rootAgentId,
        figure,
        fetchedAt: new Date().toISOString(),
      };
    }
    const graph = cytoscapeGraphFromAgentsDb(db, { weekly: weeklyMetrics });
    return { ingest, graph, weeklyMetrics };
  } finally {
    db.close();
  }
}

export async function loadAccountFixtureFromFile(
  path: string,
): Promise<AccountInfoOwnerFixture> {
  const raw = (await Bun.file(path).json()) as unknown;
  return loadAccountInfoOwnerFixture(raw);
}
