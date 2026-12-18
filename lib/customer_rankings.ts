/**
 * Customer-book rankings DERIVED from `enriched_customers_full.json` at call time.
 *
 * WHY THIS EXISTS
 *
 * The CLI's `winners`, `losers` and `leaderboard` tables used to be literal arrays of demo
 * rows, so their numbers were fabricated and could never change. This module computes them
 * from the checked-in book instead: every customer count, volume, net and win rate below is a
 * function of the file. Nothing about how many customers or bets exist is written down here.
 *
 * HONESTY LIMITS, stated rather than hidden
 *
 * - The book carries `lifetime_*` rollups plus a SAMPLE of recent tickets per customer. The
 *   only windows it can answer are `7d` (`sports_7d_*`) and `lifetime`; `24h`/`48h`/`month`
 *   are refused instead of being silently mapped to a different window.
 * - `winPct` is computed over the sampled WIN/LOSS tickets only and is `null` when the sample
 *   has no decisive ticket; the CLI labels it as a sample.
 * - The "league"/"market" shown for a customer is the most frequent one in that sample.
 *
 * @module lib/customer_rankings
 */

import { resolve } from "node:path";
import { z } from "zod";
import { resolveF402BetsJsonlPath } from "./f402_bets_corpus_path.ts";
import {
  getOrComputeRanking,
  peekCachedRankedPlayer as peekSlimRankedPlayer,
  type PlayerRankingRecord as SlimPlayerRankingRecord,
} from "../scripts/batch_rank_all_players.ts";

export type { CustomerAccumulator } from "../scripts/batch_rank_all_players.ts";

const TicketSchema = z.object({
  league: z.string().optional(),
  market: z.string().optional(),
  result: z.string().optional(),
  risk_usd: z.number().optional(),
  net_usd: z.number().optional(),
  placed_at: z.string().optional(),
});

const CustomerSchema = z.object({
  customer_id: z.string(),
  agent_id: z.string(),
  master_agent: z.string().optional(),
  status: z.string().optional(),
  context_type: z.string().optional(),
  churn_mode: z.string().optional(),
  lifetime_volume_usd: z.number(),
  lifetime_net_usd: z.number(),
  sports_7d_volume_usd: z.number().optional(),
  sports_7d_net_usd: z.number().optional(),
  clv_bps: z.number().optional(),
  sharp_score: z.number().optional(),
  churn_hazard: z.number().optional(),
  recent_tickets: z.array(TicketSchema).optional(),
});

/** The book is validated once at the boundary; callers get typed rows or a loud error. */
export const CustomerBookSchema = z.array(CustomerSchema);

export type RankingWindow = "7d" | "lifetime";
export type RankingSort = "net" | "gross_hold" | "volume";
export type RankingDirection = "winners" | "losers";

export interface CustomerRankingRow {
  readonly rank: number;
  readonly customerId: string;
  readonly agentId: string;
  readonly league: string;
  readonly market: string;
  /** Sample size: `recent_tickets.length`, not a lifetime ticket count. */
  readonly tickets: number;
  readonly volumeUSD: number;
  readonly netUSD: number;
  /** Percent over sampled WIN/LOSS tickets; `null` when the sample has none. */
  readonly winPct: number | null;
  readonly grossHold: number;
  /** Derived context (context type, sample size, churn mode) — never an invented playbook. */
  readonly details: string;
}

const SUPPORTED_PERIODS = "7d, lifetime";

/**
 * Map a CLI period to the only window the book actually stores.
 *
 * @param {string} period
 * @returns {RankingWindow}
 * @throws RangeError when the period cannot be derived from the book
 */
export function periodWindow(period: string): RankingWindow {
  const normalized = period.trim().toLowerCase();
  if (normalized === "7d") return "7d";
  if (normalized === "lifetime" || normalized === "all") return "lifetime";
  throw new RangeError(
    `[PERIOD_UNAVAILABLE] ${JSON.stringify(period)} cannot be derived: ` +
      `the customer book stores a 7d window and lifetime rollups only. ` +
      `Supported: ${SUPPORTED_PERIODS}.`,
  );
}

/**
 * Load and validate the customer book.
 *
 * @returns {Promise<z.infer<typeof CustomerBookSchema>>}
 * @throws Error when the file is missing or fails validation (missing is not "no customers")
 */
export async function loadCustomerBook(): Promise<
  z.infer<typeof CustomerBookSchema>
> {
  const path = resolve(import.meta.dir, "..", "enriched_customers_full.json");
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new Error(
      `[CUSTOMER_BOOK_MISSING] ${path} does not exist. ` +
        "The book must be built before rankings can be derived; this is not an empty book.",
    );
  }
  const parsed = CustomerBookSchema.safeParse(await file.json());
  if (!parsed.success) {
    throw new Error(
      `[CUSTOMER_BOOK_INVALID] ${path} failed validation: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

type Ticket = z.infer<typeof TicketSchema>;

export interface TicketSample {
  readonly tickets: number;
  readonly results: Record<string, number>;
  readonly leagues: Record<string, number>;
  readonly riskUsd: number;
  readonly netUsd: number;
  /** Percent over sampled WIN/LOSS tickets; null when the sample has none. */
  readonly winPct: number | null;
  readonly firstPlacedAt: string | null;
  readonly lastPlacedAt: string | null;
}

/**
 * Aggregate the per-customer ticket SAMPLE. Callers must present this as a sample: the book
 * does not carry full ticket history, and the CLI labels those columns with `*`.
 *
 * @param {readonly Ticket[]} tickets
 * @returns {TicketSample}
 */
export function summarizeSample(tickets: readonly Ticket[]): TicketSample {
  const results = new Map<string, number>();
  const leagues = new Map<string, number>();
  let riskUsd = 0;
  let netUsd = 0;
  let wins = 0;
  let decisive = 0;
  let first: string | null = null;
  let last: string | null = null;
  for (const ticket of tickets) {
    const result = ticket.result ?? "UNKNOWN";
    results.set(result, (results.get(result) ?? 0) + 1);
    const league = ticket.league ?? "UNKNOWN";
    leagues.set(league, (leagues.get(league) ?? 0) + 1);
    if (typeof ticket.risk_usd === "number") riskUsd += ticket.risk_usd;
    if (typeof ticket.net_usd === "number") netUsd += ticket.net_usd;
    if (result === "WIN" || result === "LOSS") {
      decisive += 1;
      if (result === "WIN") wins += 1;
    }
    if (typeof ticket.placed_at === "string") {
      if (first === null || ticket.placed_at < first) first = ticket.placed_at;
      if (last === null || ticket.placed_at > last) last = ticket.placed_at;
    }
  }
  return {
    tickets: tickets.length,
    results: Object.fromEntries(results),
    leagues: Object.fromEntries(leagues),
    riskUsd,
    netUsd,
    winPct: decisive === 0 ? null : (wins / decisive) * 100,
    firstPlacedAt: first,
    lastPlacedAt: last,
  };
}

export interface CustomerLookup {
  readonly found: boolean;
  /** The id as provided (not normalised), so an error can name what was asked for. */
  readonly requested: string;
  readonly customerId: string | null;
  readonly totalCustomers: number;
  readonly record: z.infer<typeof CustomerSchema> | null;
  readonly sample: TicketSample | null;
}

/**
 * Look one customer up by id, case-insensitively.
 *
 * @param {string} customerId
 * @returns {Promise<CustomerLookup>}
 */
export async function lookupCustomer(
  customerId: string,
): Promise<CustomerLookup> {
  const wanted = customerId.trim().toUpperCase();
  const book = await loadCustomerBook();
  const record = book.find((row) => row.customer_id.toUpperCase() === wanted);
  if (record === undefined) {
    return {
      found: false,
      requested: customerId,
      customerId: null,
      totalCustomers: book.length,
      record: null,
      sample: null,
    };
  }
  return {
    found: true,
    requested: customerId,
    customerId: record.customer_id,
    totalCustomers: book.length,
    record,
    sample: summarizeSample(record.recent_tickets ?? []),
  };
}

export interface SharpAuditRow {
  readonly rank: number;
  readonly customerId: string;
  readonly agentId: string;
  readonly contextType: string;
  readonly clvBps: number | null;
  readonly sharpScore: number | null;
  readonly lifetimeVolumeUsd: number;
  readonly lifetimeNetUsd: number;
  readonly churnHazard: number | null;
  readonly sampleWinPct: number | null;
}

export interface SharpAudit {
  /** The sharp_score cutoff that was applied; echoed so a report is reproducible. */
  readonly threshold: number;
  readonly bookCustomers: number;
  readonly candidates: number;
  readonly rows: readonly SharpAuditRow[];
}

/**
 * Derived sharp audit: customers at or above a sharp-score cutoff, OR with positive CLV.
 * No scripted "playbooks" and no canned names — the candidate set is a function of the book.
 *
 * @param {{ minSharpScore?: number, limit?: number }} [options]
 * @returns {Promise<SharpAudit>}
 */
export async function buildSharpAudit(
  options: { minSharpScore?: number; limit?: number } = {},
): Promise<SharpAudit> {
  const threshold =
    typeof options.minSharpScore === "number" &&
    Number.isFinite(options.minSharpScore)
      ? options.minSharpScore
      : 70;
  const requestedLimit = options.limit;
  const limit =
    Number.isInteger(requestedLimit) && (requestedLimit ?? 0) > 0
      ? Math.min(requestedLimit ?? 10, 500)
      : 10;
  const book = await loadCustomerBook();
  const candidates = book.filter(
    (row) =>
      (row.sharp_score ?? Number.NEGATIVE_INFINITY) >= threshold ||
      (row.clv_bps ?? 0) > 0,
  );
  const rows = candidates
    .slice()
    .sort((left, right) => (right.sharp_score ?? 0) - (left.sharp_score ?? 0))
    .slice(0, limit)
    .map((row, index) => ({
      rank: index + 1,
      customerId: row.customer_id,
      agentId: row.agent_id,
      contextType: row.context_type ?? "UNKNOWN",
      clvBps: row.clv_bps ?? null,
      sharpScore: row.sharp_score ?? null,
      lifetimeVolumeUsd: row.lifetime_volume_usd,
      lifetimeNetUsd: row.lifetime_net_usd,
      churnHazard: row.churn_hazard ?? null,
      sampleWinPct: summarizeSample(row.recent_tickets ?? []).winPct,
    }));
  return {
    threshold,
    bookCustomers: book.length,
    candidates: candidates.length,
    rows,
  };
}

/**
 * The most frequent non-empty value in the sample, or "N/A" when there is none.
 *
 * @param {(string | undefined)[]} values
 * @returns {string}
 */
function dominantValue(values: (string | undefined)[]): string {
  const counts = new Map<string, number>();
  for (const value of values) {
    if (value === undefined || value === "") continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  let best = "N/A";
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Rank customers by the derived window.
 *
 * @param {{ direction: RankingDirection, period: string, sortBy: RankingSort, limit: number }} options
 * @returns {Promise<CustomerRankingRow[]>}
 */
export async function buildCustomerRanking(options: {
  direction: RankingDirection;
  period: string;
  sortBy: RankingSort;
  limit: number;
}): Promise<CustomerRankingRow[]> {
  const window = periodWindow(options.period);
  const book = await loadCustomerBook();
  const limit =
    Number.isInteger(options.limit) && options.limit > 0
      ? Math.min(options.limit, 500)
      : 10;
  const rows = book.map((entry) => {
    const tickets = entry.recent_tickets ?? [];
    const sample = summarizeSample(tickets);
    const netUSD =
      window === "7d" ? (entry.sports_7d_net_usd ?? 0) : entry.lifetime_net_usd;
    const volumeUSD =
      window === "7d"
        ? (entry.sports_7d_volume_usd ?? 0)
        : entry.lifetime_volume_usd;
    return {
      rank: 0,
      customerId: entry.customer_id,
      agentId: entry.agent_id,
      league: dominantValue(tickets.map((ticket) => ticket.league)),
      market: dominantValue(tickets.map((ticket) => ticket.market)),
      tickets: sample.tickets,
      volumeUSD,
      netUSD,
      winPct: sample.winPct,
      grossHold: Math.abs(netUSD),
      details:
        `${entry.context_type ?? "UNKNOWN"} • ${tickets.length} sampled ` +
        `ticket(s) • ${entry.churn_mode ?? "UNKNOWN"}`,
    };
  });
  const filtered = rows.filter((row) =>
    options.direction === "winners" ? row.netUSD > 0 : row.netUSD < 0,
  );
  const score = (row: CustomerRankingRow): number => {
    if (options.sortBy === "volume") return row.volumeUSD;
    if (options.sortBy === "gross_hold") return row.grossHold;
    return options.direction === "losers" ? -row.netUSD : row.netUSD;
  };
  return filtered
    .sort((left, right) => score(right) - score(left))
    .slice(0, limit)
    .map((row, index) => ({ ...row, rank: index + 1 }));
}

// ---------------------------------------------------------------------------
// 30d batched ranking wrapper over scripts/batch_rank_all_players.ts
//
// The slim engine returns ranked players with a composite score but no tier,
// rollups, or window metadata. This wrapper derives the legacy result shape
// (sub/master rollups, window, cohorts) from those records so desk consumers
// keep one stable contract. Tier bands are calibrated to the slim engine's
// score scale (log-handle dominated; typical scores run ~4-24).
// ---------------------------------------------------------------------------

export type PlayerRankingRecord = SlimPlayerRankingRecord & {
  readonly tier: "TIER_1" | "TIER_2" | "TIER_3" | "TIER_4" | "TIER_5";
  readonly tierLabel: string;
  readonly recommendedLimitUsd: number;
  readonly recommendedDelaySeconds: number;
  readonly recommendedLineShadeCents: number;
  readonly shadowCopyRatio: number;
  readonly isProxyConduit: boolean;
  readonly clvBps?: number | null;
  readonly clvLegs?: number;
  readonly dodSharpScore?: number | null;
  readonly lifetimeNetUsd?: number | null;
  readonly sharpCandidateGatePassed?: boolean;
  readonly scoreComponents?: {
    readonly alert: number;
    readonly volume: number;
    readonly sizing: number;
    readonly timing: number;
    readonly combo: number;
  };
  readonly isKeyNumberBuyer?: boolean;
  readonly isHalfPointHookBuyer?: boolean;
  readonly isMultiSeatCluster?: boolean;
  readonly autoExecute: false;
};

export {
  compositeScore,
  computeGini,
} from "../scripts/batch_rank_all_players.ts";

export interface SubAgentRollup {
  /** Canonical Login-first agentKey this bucket was grouped by. */
  agentKey: string;
  agentId: string;
  masterAgent: string;
  totalHandleUsd: number;
  totalWagers: number;
  customerCount: number;
  topCustomer: string;
  topCustomerHandleUsd: number;
  topCustomerConcentrationPct: number;
  isProxyConduit: boolean;
}

export interface MasterAgentRollup {
  masterAgent: string;
  totalHandleUsd: number;
  totalWagers: number;
  subAgentCount: number;
  customerCount: number;
}

export interface FormulaCohortSummary {
  readonly activeAccounts: number;
  readonly clvMeasuredCount: number;
  readonly positiveClvCount: number;
  readonly poweredPositiveClvCount: number;
  readonly eliteClv100BpsCount: number;
  readonly profitablePositiveClvCount: number;
  readonly keyNumberBuyersCount: number;
  readonly halfPointHookBuyersCount: number;
  readonly proxyConduitPlayersCount: number;
  readonly multiSeatClustersCount: number;
  readonly hookOrSyndicateCount: number;
  readonly meanClvBps: number | null;
}

export interface BatchedRankingResult {
  generatedAtIso: string;
  runId: string;
  windowStart: string;
  windowEnd: string;
  totalWagersScanned: number;
  inWindowWagers: number;
  totalHandleUsd: number;
  totalToWinUsd: number;
  activeCustomerCount: number;
  activeSubAgentCount: number;
  activeMasterAgentCount: number;
  conduitSubAgentCount: number;
  topMasterAgents: MasterAgentRollup[];
  topSubAgents: SubAgentRollup[];
  topRankedPlayers: PlayerRankingRecord[];
  formulaCohorts?: FormulaCohortSummary;
}

export interface CompositeScoreBand {
  tier: "TIER_1" | "TIER_2" | "TIER_3" | "TIER_4" | "TIER_5";
  tierLabel: string;
  limitUsd: number;
  delaySec: number;
  shadeCents: number;
  shadowCopy: number;
}

/** Display band for a slim-engine composite score (see scale note above). */
export function bandCompositeScore(score: number): CompositeScoreBand {
  if (score >= 20)
    return {
      tier: "TIER_1",
      tierLabel: "Tier 1: Elite Originator",
      limitUsd: 250,
      delaySec: 3,
      shadeCents: 15,
      shadowCopy: 1.0,
    };
  if (score >= 16)
    return {
      tier: "TIER_2",
      tierLabel: "Tier 2: Steam Syndicate",
      limitUsd: 500,
      delaySec: 2,
      shadeCents: 10,
      shadowCopy: 0.5,
    };
  if (score >= 12)
    return {
      tier: "TIER_3",
      tierLabel: "Tier 3: Disciplined Sharp",
      limitUsd: 1000,
      delaySec: 1,
      shadeCents: 5,
      shadowCopy: 0.0,
    };
  if (score >= 8)
    return {
      tier: "TIER_4",
      tierLabel: "Tier 4: Semi-Sharp / Mixed",
      limitUsd: 2500,
      delaySec: 0,
      shadeCents: 0,
      shadowCopy: 0.0,
    };
  return {
    tier: "TIER_5",
    tierLabel: "Tier 5: Recreational / Retail",
    limitUsd: 5000,
    delaySec: 0,
    shadeCents: 0,
    shadowCopy: 0.0,
  };
}

export function buildSubAgentRollups(
  players: readonly SlimPlayerRankingRecord[],
): SubAgentRollup[] {
  interface Group {
    agentKey: string;
    masterByHandle: Array<{ masterAgent: string; handleUsd: number }>;
    totalHandleUsd: number;
    totalWagers: number;
    customers: Map<string, number>;
  }
  const groups = new Map<string, Group>();
  for (const p of players) {
    // agent-tree buckets are Login-first. Never group by the raw AgentID: the portal
    // has aliases (AgentID JAKEMASTER / Login BLUEMASTER) and they are one agent.
    const agentKey =
      (p.agentKey ?? p.agentId).trim().toUpperCase() || "UNKNOWN";
    let group = groups.get(agentKey);
    if (group === undefined) {
      group = {
        agentKey,
        masterByHandle: [],
        totalHandleUsd: 0,
        totalWagers: 0,
        customers: new Map(),
      };
      groups.set(agentKey, group);
    }
    group.totalHandleUsd += p.handleUsd;
    group.totalWagers += p.totalWagers;
    group.masterByHandle.push({
      masterAgent: p.masterAgent.trim() || "UNKNOWN",
      handleUsd: p.handleUsd,
    });
    group.customers.set(
      p.customerId,
      (group.customers.get(p.customerId) ?? 0) + p.handleUsd,
    );
  }
  const rollups: SubAgentRollup[] = [];
  for (const group of groups.values()) {
    let topCustomer = "NONE";
    let topCustomerHandleUsd = 0;
    for (const [customerId, handleUsd] of group.customers) {
      if (handleUsd > topCustomerHandleUsd) {
        topCustomerHandleUsd = handleUsd;
        topCustomer = customerId;
      }
    }
    const topCustomerConcentrationPct =
      group.totalHandleUsd > 0
        ? Number(
            ((topCustomerHandleUsd / group.totalHandleUsd) * 100).toFixed(1),
          )
        : 0;
    const masterAgent =
      group.masterByHandle.sort((a, b) => b.handleUsd - a.handleUsd)[0]
        ?.masterAgent ?? "UNKNOWN";
    rollups.push({
      agentKey: group.agentKey,
      agentId: group.agentKey,
      masterAgent,
      totalHandleUsd: group.totalHandleUsd,
      totalWagers: group.totalWagers,
      customerCount: group.customers.size,
      topCustomer,
      topCustomerHandleUsd,
      topCustomerConcentrationPct,
      isProxyConduit:
        topCustomerConcentrationPct >= 80.0 && group.totalHandleUsd >= 500_000,
    });
  }
  return rollups.sort((a, b) => b.totalHandleUsd - a.totalHandleUsd);
}

export function buildMasterAgentRollups(
  players: readonly SlimPlayerRankingRecord[],
): MasterAgentRollup[] {
  interface Group {
    masterAgent: string;
    totalHandleUsd: number;
    totalWagers: number;
    subAgents: Set<string>;
    customers: Set<string>;
  }
  const groups = new Map<string, Group>();
  for (const p of players) {
    const masterAgent = p.masterAgent.trim() || "UNKNOWN";
    let group = groups.get(masterAgent);
    if (group === undefined) {
      group = {
        masterAgent,
        totalHandleUsd: 0,
        totalWagers: 0,
        subAgents: new Set(),
        customers: new Set(),
      };
      groups.set(masterAgent, group);
    }
    group.totalHandleUsd += p.handleUsd;
    group.totalWagers += p.totalWagers;
    group.subAgents.add(
      (p.agentKey ?? p.agentId).trim().toUpperCase() || "UNKNOWN",
    );
    group.customers.add(p.customerId);
  }
  return [...groups.values()]
    .map((g) => ({
      masterAgent: g.masterAgent,
      totalHandleUsd: g.totalHandleUsd,
      totalWagers: g.totalWagers,
      subAgentCount: g.subAgents.size,
      customerCount: g.customers.size,
    }))
    .sort((a, b) => b.totalHandleUsd - a.totalHandleUsd);
}

function enrichPlayer(
  player: SlimPlayerRankingRecord,
  isProxyConduit: boolean,
): PlayerRankingRecord {
  const band = bandCompositeScore(player.compositeScore);
  return {
    ...player,
    tier: band.tier,
    tierLabel: band.tierLabel,
    recommendedLimitUsd: band.limitUsd,
    recommendedDelaySeconds: band.delaySec,
    recommendedLineShadeCents: band.shadeCents,
    shadowCopyRatio: band.shadowCopy,
    isProxyConduit,
    autoExecute: false,
  };
}

/** Cohort counts over enriched records; CLV counts only measured (non-null) CLV. */
export function buildFormulaCohorts(
  players: readonly PlayerRankingRecord[],
): FormulaCohortSummary {
  let clvMeasuredCount = 0;
  let clvSum = 0;
  let positiveClvCount = 0;
  let poweredPositiveClvCount = 0;
  let eliteClv100BpsCount = 0;
  let profitablePositiveClvCount = 0;
  for (const p of players) {
    if (typeof p.clvBps === "number" && Number.isFinite(p.clvBps)) {
      clvMeasuredCount += 1;
      clvSum += p.clvBps;
      if (p.clvBps > 0) {
        positiveClvCount += 1;
        if (p.sharpCandidateGatePassed === true) {
          poweredPositiveClvCount += 1;
          if (p.clvBps >= 100) eliteClv100BpsCount += 1;
        }
        if (
          typeof p.lifetimeNetUsd === "number" &&
          Number.isFinite(p.lifetimeNetUsd) &&
          p.lifetimeNetUsd > 0
        )
          profitablePositiveClvCount += 1;
      }
    }
  }
  return {
    activeAccounts: players.length,
    clvMeasuredCount,
    positiveClvCount,
    poweredPositiveClvCount,
    eliteClv100BpsCount,
    profitablePositiveClvCount,
    keyNumberBuyersCount: players.filter((p) => p.isKeyNumberBuyer).length,
    halfPointHookBuyersCount: players.filter((p) => p.isHalfPointHookBuyer)
      .length,
    proxyConduitPlayersCount: players.filter((p) => p.isProxyConduit).length,
    multiSeatClustersCount: players.filter((p) => p.isMultiSeatCluster).length,
    hookOrSyndicateCount: players.filter(
      (p) => p.isHalfPointHookBuyer || p.isProxyConduit || p.isMultiSeatCluster,
    ).length,
    meanClvBps:
      clvMeasuredCount > 0
        ? Math.round((clvSum / clvMeasuredCount) * 10) / 10
        : null,
  };
}

export function peekCachedRankedPlayer(
  customerId: string,
): PlayerRankingRecord | null {
  const base = peekSlimRankedPlayer(customerId);
  // The slim engine now flags proxy conduits at ranking time; honor it.
  return base === null
    ? null
    : enrichPlayer(base, base.isProxyConduit === true);
}

export async function runBatchedRanking(
  options: {
    corpusPath?: string;
    batchSize?: number;
    limitPlayers?: number;
    windowCutoff?: string;
    treePath?: string;
  } = {},
): Promise<BatchedRankingResult> {
  const inputPath = options.corpusPath ?? resolveF402BetsJsonlPath();
  const base = await getOrComputeRanking(
    inputPath,
    options.batchSize ?? 50_000,
    undefined,
    {
      ...(options.windowCutoff === undefined
        ? {}
        : { windowCutoff: options.windowCutoff }),
      ...(options.treePath === undefined ? {} : { treePath: options.treePath }),
    },
  );
  const all = base.allRankedPlayers;
  const topSubAgents = buildSubAgentRollups(all);
  const topMasterAgents = buildMasterAgentRollups(all);
  const subByAgent = new Map(topSubAgents.map((s) => [s.agentKey, s]));
  const enriched = all.map((p) => {
    const sub = subByAgent.get(
      (p.agentKey ?? p.agentId).trim().toUpperCase() || "UNKNOWN",
    );
    return enrichPlayer(
      p,
      sub?.isProxyConduit === true && sub.topCustomer === p.customerId,
    );
  });
  const limitPlayers = options.limitPlayers ?? 100;
  return {
    generatedAtIso: base.baseResult.generatedAt,
    runId: base.baseResult.runId,
    windowStart: base.baseResult.windowStart,
    windowEnd: base.baseResult.windowEnd,
    totalWagersScanned: base.baseResult.totalWagersScanned,
    inWindowWagers: base.baseResult.totalWagers,
    totalHandleUsd: base.baseResult.totalHandleUsd,
    totalToWinUsd: all.reduce((sum, p) => sum + p.toWinUsd, 0),
    activeCustomerCount: all.length,
    activeSubAgentCount: topSubAgents.length,
    activeMasterAgentCount: topMasterAgents.length,
    conduitSubAgentCount: topSubAgents.filter((s) => s.isProxyConduit).length,
    topMasterAgents,
    topSubAgents,
    topRankedPlayers: enriched.slice(0, limitPlayers),
    formulaCohorts: buildFormulaCohorts(enriched),
  };
}
