/**
 * @file scripts/batch_rank_all_players.ts
 * @description Batched streaming aggregator and ranking engine across the 30-day wager corpus.
 *
 * Implements chunked 50,000-line stream processing to adhere to repository data-handling
 * budgets, avoid event-loop blocking, and maintain signal honesty.
 *
 * Usage:
 *   bun run scripts/batch_rank_all_players.ts [--batch 50000] [--out data/player_rankings_30d.json]
 *
 * Options:
 *   --batch <n>      Rows per stream batch (default 50000; clamped to 1000–250000)
 *   --input <path>   Override the 30-day corpus JSONL path
 *   --out <path>     Output ranking JSON path (default data/player_rankings_30d.json)
 *   --limit <n>      Process at most N lines (useful for smoke tests)
 *   --print-top <n>  Print the top N ranked players to the console (default 20)
 *   --inspect-player <id>  Print one ranked record (Bun.inspect) and exit
 *   --strict         Fail fast on the first malformed corpus line
 *   -h, --help       Show this help
 */

import { createReadStream, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import {
  F402_BETS_JSONL_OPERATOR_DEFAULT,
  resolveF402BetsJsonlPath,
} from "../lib/f402_bets_corpus_path.ts";
import {
  contentStamp,
  formatRecord,
  newRunId,
  padEndWidth,
  resolveCorpus,
  startTimer,
  yieldTick,
} from "../lib/ranking/bun_runtime.ts";
import {
  CliUsageError,
  cliStatus,
  parseCli as parseSharedCli,
  requireLimit,
} from "../lib/cli/parse.ts";
import { loadAppConfig, sourceRefPath } from "../lib/config/index.ts";
import {
  PROD_LOAD_CONTEXT,
  STRICT_LOAD_CONTEXT,
  createDiagnosticHandler,
  exitCodeForWarnings,
  type DiagnosticHandler,
  type LoadContext,
  type LoadDiagnostic,
} from "../lib/errors/policy.ts";
import { wrapEnvelope } from "../lib/output/envelope.ts";
import {
  createDod6V54LifetimeReader,
  type Dod6V54LifetimeReader,
} from "../lib/dod6_v54_lifetime_reader.ts";
import { parseBuyPointsFromDesc } from "../lib/f402_figure_date_enricher.ts";
import { wagerAgentKeyOf } from "../lib/identity/agent_key.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_BATCH_SIZE = 50_000;
const MIN_BATCH_SIZE = 1_000;
const MAX_BATCH_SIZE = 250_000;

/** Reservoir-sample cap per customer; keeps per-player memory bounded. */
const STAKES_SAMPLE_CAP = 256;

/** LRU capacity for fully-ranked corpus results. */
const RANKING_CACHE_MAX = 4;

/** Emit progress every N source lines. */
const PROGRESS_EVERY_LINES = 250_000;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

/** Football key-number spread detector (2.5, 3, 3.5, 6.5, 7, 7.5, 10, 14, 21). */
const FOOTBALL_KEY_NUMBER_SPREAD_RE =
  /(?:^|\s)[+-]?(?:2\.5|2½|3|3\.5|3½|6\.5|6½|7|7\.5|7½|10|14|21)(?:\s|$)/;

const SPORT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:nfl|football|ncaaf|cfb)\b/i, "football"],
  [/\b(?:nba|basketball|ncaab|cbb)\b/i, "basketball"],
  [/\b(?:mlb|baseball)\b/i, "baseball"],
  [/\b(?:nhl|hockey)\b/i, "hockey"],
  [/\b(?:soccer|mls|uefa|fifa|premier\s+league)\b/i, "soccer"],
  [/\b(?:tennis|atp|wta)\b/i, "tennis"],
  [/\b(?:golf|pga)\b/i, "golf"],
  [/\b(?:mma|ufc|boxing)\b/i, "fighting"],
  [/\b(?:nascar|formula\s*1|f1|motogp)\b/i, "motorsport"],
];

const SCORE_WEIGHTS = {
  logHandle: 2,
  avgStake: 5,
  consistency: 3,
  volume: 4,
  alertPenalty: 0.1,
} as const;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface RawBetRow {
  Login?: string;
  CustomerID?: string;
  AgentID?: string;
  AgentLogin?: string;
  AmountWagered?: number;
  ToWinAmount?: number;
  InsertDateTime?: string;
  WagerType?: string;
  TicketWriter?: string;
  ShortDesc?: string;
}

export interface CustomerAccumulator {
  login: string;
  agentId: string;
  /** Canonical Login-first agent-tree bucket key (AgentID and Login can differ). */
  agentKey?: string;
  masterAgent: string;
  wagerCount: number;
  handleCents: number;
  toWinCents: number;
  alertCount: number;
  blockedCount: number;
  /** Reservoir sample of stake sizes (in cents). */
  stakesSample: number[];
  types: Record<string, number>;
  sports: Record<string, number>;
  minDate: string;
  maxDate: string;
  keyNumberBuysCount?: number;
  halfPointBuysCount?: number;
  seatIds?: Set<string>;
  /** Exact max stake in cents — the reservoir sample max is only an estimate. */
  maxStakeCents?: number;
  /**
   * Per-agent attribution candidates keyed by wager agent key ("" =
   * unattributed). A login seen under several agents attributes to the
   * candidate with the most handle, not the first row's agent.
   */
  agentCandidates?: Map<
    string,
    {
      agentId: string;
      agentKey: string;
      masterAgent: string;
      handleCents: number;
    }
  >;
}

export interface PlayerRankingRecord {
  rank: number;
  customerId: string;
  agentId: string;
  /** Canonical Login-first agent-tree bucket key (not the raw AgentID). */
  agentKey?: string;
  masterAgent: string;
  totalWagers: number;
  handleUsd: number;
  avgStakeUsd: number;
  medianStakeUsd: number;
  maxStakeUsd: number;
  toWinUsd: number;
  stakeGini: number;
  alertRatePct: number;
  dominantSport: string;
  dominantBetType: string;
  compositeScore: number;
  tier: "TIER_1" | "TIER_2" | "TIER_3" | "TIER_4" | "TIER_5";
  tierLabel: string;
  recommendedLimitUsd: number;
  recommendedDelaySeconds: number;
  recommendedLineShadeCents: number;
  shadowCopyRatio: number;
  autoExecute: false;
  scoreComponents?: {
    readonly alert: number;
    readonly clv: number;
    readonly volume: number;
    readonly sizing: number;
    readonly timing: number;
    readonly combo: number;
  };
  keyNumberBuys30d?: number;
  halfPointBuys30d?: number;
  halfPointBuyRatePct?: number;
  seatCount?: number;
  /** True only for the top customer of a >=80%-concentrated, >=$500k-handle agent group. */
  isProxyConduit?: boolean;
  isKeyNumberBuyer?: boolean;
  isHalfPointHookBuyer?: boolean;
  isMultiSeatCluster?: boolean;
  lastWagerAt?: string;
  clvBps?: number | null;
  clvLegs?: number;
  dodSharpScore?: number | null;
  lifetimeNetUsd?: number | null;
  sharpCandidateGatePassed?: boolean;
}

export interface MasterAgentRollup {
  masterAgent: string;
  totalHandleUsd: number;
  totalWagers: number;
  subAgentCount: number;
  customerCount: number;
}

export interface SubAgentRollup {
  agentId: string;
  agentKey: string;
  masterAgent: string;
  totalHandleUsd: number;
  totalWagers: number;
  customerCount: number;
  topCustomer: string;
  topCustomerHandleUsd: number;
  topCustomerConcentrationPct: number;
  isProxyConduit: boolean;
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
  generatedAt?: string;
  generatedAtIso: string;
  runId?: string;
  inputPath?: string;
  batchSize?: number;
  /** Observed corpus window (min/max InsertDateTime date), "": no dated rows. */
  windowStart: string;
  windowEnd: string;
  totalWagersScanned: number;
  totalPlayers?: number;
  totalWagers?: number;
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
  rankedPlayers?: PlayerRankingRecord[];
}

function rollupSubAgents(
  players: readonly PlayerRankingRecord[],
): SubAgentRollup[] {
  const groups = new Map<
    string,
    {
      agentKey: string;
      totalHandleUsd: number;
      totalWagers: number;
      customers: Map<string, number>;
      masterByHandle: Array<{ masterAgent: string; handleUsd: number }>;
    }
  >();
  for (const p of players) {
    const agentKey =
      (p.agentKey ?? p.agentId).trim().toUpperCase() || "UNKNOWN";
    let g = groups.get(agentKey);
    if (g === undefined) {
      g = {
        agentKey,
        totalHandleUsd: 0,
        totalWagers: 0,
        customers: new Map(),
        masterByHandle: [],
      };
      groups.set(agentKey, g);
    }
    g.totalHandleUsd += p.handleUsd;
    g.totalWagers += p.totalWagers;
    g.masterByHandle.push({
      masterAgent: p.masterAgent.trim() || "UNKNOWN",
      handleUsd: p.handleUsd,
    });
    g.customers.set(
      p.customerId,
      (g.customers.get(p.customerId) ?? 0) + p.handleUsd,
    );
  }
  const out: SubAgentRollup[] = [];
  for (const g of groups.values()) {
    let topCustomer = "NONE";
    let topCustomerHandleUsd = 0;
    for (const [customerId, handleUsd] of g.customers) {
      if (handleUsd > topCustomerHandleUsd) {
        topCustomerHandleUsd = handleUsd;
        topCustomer = customerId;
      }
    }
    const pct =
      g.totalHandleUsd > 0
        ? Number(((topCustomerHandleUsd / g.totalHandleUsd) * 100).toFixed(1))
        : 0;
    out.push({
      agentId: g.agentKey,
      agentKey: g.agentKey,
      masterAgent:
        g.masterByHandle.sort((a, b) => b.handleUsd - a.handleUsd)[0]
          ?.masterAgent ?? "UNKNOWN",
      totalHandleUsd: g.totalHandleUsd,
      totalWagers: g.totalWagers,
      customerCount: g.customers.size,
      topCustomer,
      topCustomerHandleUsd,
      topCustomerConcentrationPct: pct,
      isProxyConduit: pct >= 80.0 && g.totalHandleUsd >= 500_000,
    });
  }
  return out.sort((a, b) => b.totalHandleUsd - a.totalHandleUsd);
}

function rollupMasters(
  players: readonly PlayerRankingRecord[],
): MasterAgentRollup[] {
  const groups = new Map<
    string,
    {
      masterAgent: string;
      totalHandleUsd: number;
      totalWagers: number;
      subAgents: Set<string>;
      customers: Set<string>;
    }
  >();
  for (const p of players) {
    const masterAgent = p.masterAgent.trim() || "UNKNOWN";
    let g = groups.get(masterAgent);
    if (g === undefined) {
      g = {
        masterAgent,
        totalHandleUsd: 0,
        totalWagers: 0,
        subAgents: new Set(),
        customers: new Set(),
      };
      groups.set(masterAgent, g);
    }
    g.totalHandleUsd += p.handleUsd;
    g.totalWagers += p.totalWagers;
    g.subAgents.add(
      (p.agentKey ?? p.agentId).trim().toUpperCase() || "UNKNOWN",
    );
    g.customers.add(p.customerId);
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

interface CachedBatchedRanking {
  readonly baseResult: Omit<BatchedRankingResult, "rankedPlayers">;
  readonly allRankedPlayers: readonly PlayerRankingRecord[];
  readonly playerById: ReadonlyMap<string, PlayerRankingRecord>;
}

// ---------------------------------------------------------------------------
// Process-local caches
// ---------------------------------------------------------------------------

/** LRU map; insertion order == recency order after `cacheGet` touches. */
const batchedRankingCache = new Map<string, CachedBatchedRanking>();
const inflightRankings = new Map<string, Promise<CachedBatchedRanking>>();

let cachedDod6Entry: {
  readonly stamp: string;
  readonly reader: Dod6V54LifetimeReader | null;
} | null = null;

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

/** Cheap (stat-only) change stamp for a file, or "missing". */
function fileStatStamp(path: string): string {
  try {
    const st = statSync(path);
    return `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    // ignore: stat failure reads as missing file
    return "missing";
  }
}

export function resetBatchedRankingCache(): void {
  batchedRankingCache.clear();
  inflightRankings.clear();
  cachedDod6Entry = null;
}

function cacheGet(key: string): CachedBatchedRanking | undefined {
  const hit = batchedRankingCache.get(key);
  if (hit === undefined) return undefined;
  // Refresh LRU position.
  batchedRankingCache.delete(key);
  batchedRankingCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, value: CachedBatchedRanking): void {
  batchedRankingCache.set(key, value);
  while (batchedRankingCache.size > RANKING_CACHE_MAX) {
    const oldest = batchedRankingCache.keys().next().value;
    if (oldest === undefined) break;
    batchedRankingCache.delete(oldest);
  }
}

/**
 * Non-blocking O(cache-size) lookup against already-computed 30d rankings
 * (never scans disk cold). Entries are searched newest-first: the cache is
 * LRU-ordered (hits refresh position), so the most recently computed/touched
 * window wins instead of returning a stale-window record. There is
 * deliberately no corpus filter: with several corpora cached, the newest
 * entry containing the player wins regardless of source file.
 */
export function peekCachedRankedPlayer(
  customerId: string,
): PlayerRankingRecord | null {
  const norm = customerId.trim().toUpperCase();
  if (!norm) return null;
  const canonical = norm.replace(/_\d+$/, "");
  for (const cached of [...batchedRankingCache.values()].reverse()) {
    const exact = cached.playerById.get(norm);
    if (exact) return exact;
    if (canonical && canonical !== norm) {
      const fallback = cached.playerById.get(canonical);
      if (fallback) return fallback;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Memory-pressure handler (Bun 1.4 native event; safe no-op elsewhere)
// ---------------------------------------------------------------------------

const memoryPressureHandler = (level: string): void => {
  batchedRankingCache.clear();
  console.warn(
    `[batch_rank] host memory pressure (${level}); compacting ${RANKING_CACHE_MAX}-slot ranking cache.`,
  );
};

interface ProcessLike {
  on?: (event: string, listener: (level: string) => void) => unknown;
}

if (typeof process !== "undefined") {
  const proc = process as unknown as ProcessLike;
  if (typeof proc.on === "function") {
    try {
      proc.on("memoryPressure", memoryPressureHandler);
    } catch {
      // ignore: runtime does not expose memoryPressure event
      // Runtime does not expose the event; ignore.
    }
  }
}

// ---------------------------------------------------------------------------
// Dod6 lifetime reader cache
// ---------------------------------------------------------------------------

export async function getCachedDod6Reader(
  dodbinPath = resolve(
    SCRIPT_DIR,
    "../data/sportsdesk_unified_baseline_v54.dodbin",
  ),
): Promise<Dod6V54LifetimeReader | null> {
  const stamp = fileStatStamp(dodbinPath);
  if (cachedDod6Entry !== null && cachedDod6Entry.stamp === stamp) {
    return cachedDod6Entry.reader;
  }
  if (stamp === "missing") {
    cachedDod6Entry = { stamp, reader: null };
    return null;
  }
  try {
    const reader = await createDod6V54LifetimeReader(dodbinPath);
    cachedDod6Entry = { stamp, reader };
    return reader;
  } catch (err) {
    console.warn(
      `[batch_rank] failed to open Dod6 lifetime reader: ${(err as Error).message}`,
    );
    cachedDod6Entry = { stamp, reader: null };
    return null;
  }
}

// ---------------------------------------------------------------------------
// Streaming aggregation
// ---------------------------------------------------------------------------

interface AggregateOptions {
  inputPath: string;
  batchSize: number;
  limit?: number;
  /** ISO date (YYYY-MM-DD); rows with InsertDateTime before this are excluded. */
  windowCutoff?: string;
  resolveMaster: (agentId: string) => string;
  /** STRICT fails fast on the first malformed line; PROD collects diagnostics. */
  loadContext?: LoadContext;
  onDiagnostic?: DiagnosticHandler["onDiagnostic"];
}

async function aggregateCorpus(opts: AggregateOptions): Promise<{
  accumulators: Map<string, CustomerAccumulator>;
  totalLines: number;
}> {
  const accumulators = new Map<string, CustomerAccumulator>();
  const stream = createReadStream(opts.inputPath, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  let lineNumber = 0;
  let scanned = 0;
  let accepted = 0;
  let pending: RawBetRow[] = [];

  try {
    for await (const line of rl) {
      lineNumber++;
      if (!line.trim()) continue;

      let row: RawBetRow;
      try {
        row = JSON.parse(line) as RawBetRow;
      } catch {
        const diagnostic = {
          code: "batch_rank.malformed_json",
          message: `malformed JSON at line ${lineNumber}; skipping`,
        };
        if (opts.loadContext?.strict === true) {
          throw new Error(
            `[load][fatal] ${diagnostic.code}: ${diagnostic.message}`,
          );
        }
        (
          opts.onDiagnostic ??
          ((d: LoadDiagnostic) => cliStatus("batch_rank", d.message))
        )(diagnostic);
        continue;
      }

      scanned += 1;
      // The row limit counts in-window rows only, so a smoke run against a
      // corpus whose head predates the window still ranks players.
      if (
        opts.windowCutoff !== undefined &&
        (row.InsertDateTime ?? "").trim() < opts.windowCutoff
      )
        continue;
      accepted += 1;
      pending.push(row);

      if (pending.length >= opts.batchSize) {
        flushBatch(pending, accumulators, opts);
        pending = [];
        await yieldTick();
      }

      if (opts.limit !== undefined && accepted >= opts.limit) break;

      if (lineNumber % PROGRESS_EVERY_LINES === 0) {
        cliStatus(
          "batch_rank",
          `processed ${lineNumber} lines · ${accumulators.size} players`,
        );
      }
    }
    if (pending.length > 0) flushBatch(pending, accumulators, opts);
  } finally {
    rl.close();
    stream.destroy();
  }

  return { accumulators, totalLines: scanned };
}

function flushBatch(
  rows: readonly RawBetRow[],
  accumulators: Map<string, CustomerAccumulator>,
  opts: AggregateOptions,
): void {
  for (const row of rows) {
    const inserted = (row.InsertDateTime ?? "").trim();
    if (opts.windowCutoff !== undefined && inserted < opts.windowCutoff)
      continue;

    // Players are keyed by Login; CustomerID suffixes (_0, _1, …) are seats
    // of the same player, not separate players.
    const key = (row.Login || row.CustomerID || "").trim().toUpperCase();
    if (!key) continue;

    let acc = accumulators.get(key);
    if (!acc) {
      acc = createAccumulator(key, row, opts.resolveMaster);
      accumulators.set(key, acc);
    }

    // Corpus amounts are already in cents (5000 = $50.00); do not scale again.
    const stakeCents = rawCents(row.AmountWagered);
    const toWinCents = rawCents(row.ToWinAmount);
    acc.wagerCount += 1;
    acc.handleCents += stakeCents;
    acc.toWinCents += toWinCents;
    if (stakeCents > (acc.maxStakeCents ?? 0)) acc.maxStakeCents = stakeCents;

    const candidateKey = wagerAgentKeyOf(row) ?? "";
    let candidate = (acc.agentCandidates ??= new Map()).get(candidateKey);
    if (candidate === undefined) {
      const candidateAgentId = (row.AgentLogin || row.AgentID || "").trim();
      candidate = {
        agentId: candidateAgentId,
        agentKey: candidateKey,
        masterAgent: opts.resolveMaster(candidateAgentId),
        handleCents: 0,
      };
      (acc.agentCandidates ??= new Map()).set(candidateKey, candidate);
    }
    candidate.handleCents += stakeCents;

    // Alerts/blocked are TicketWriter states, never WagerType codes (S/M/P/L/…).
    const writer = row.TicketWriter ?? "";
    const isAlert = writer.includes("ALERT");
    const isBlocked = writer.includes("BLOCKED");
    if (isAlert) acc.alertCount += 1;
    if (isBlocked) acc.blockedCount += 1;

    const wagerType = (row.WagerType ?? "").trim().toUpperCase() || "UNKNOWN";
    acc.types[wagerType] = (acc.types[wagerType] ?? 0) + 1;

    const desc = row.ShortDesc ?? "";
    const sport = inferSport(desc);
    acc.sports[sport] = (acc.sports[sport] ?? 0) + 1;

    reservoirPush(
      acc.stakesSample,
      stakeCents,
      acc.wagerCount,
      STAKES_SAMPLE_CAP,
    );

    if (inserted) {
      if (!acc.minDate || inserted < acc.minDate) acc.minDate = inserted;
      if (!acc.maxDate || inserted > acc.maxDate) acc.maxDate = inserted;
    }

    // Alert/blocked duplicate rows carry no seat or buy evidence.
    if (!isAlert && !isBlocked) {
      const seatId = (row.CustomerID ?? "").trim().toUpperCase();
      if (seatId) (acc.seatIds ??= new Set()).add(seatId);
      try {
        const buyPoints = parseBuyPointsFromDesc(desc);
        if (buyPoints > 0) {
          if (buyPoints === 0.5)
            acc.halfPointBuysCount = (acc.halfPointBuysCount ?? 0) + 1;
          if (sport === "football" && FOOTBALL_KEY_NUMBER_SPREAD_RE.test(desc))
            acc.keyNumberBuysCount = (acc.keyNumberBuysCount ?? 0) + 1;
        }
      } catch {
        // ignore: enricher is best-effort; malformed ShortDesc must never abort the batch
        // Enricher is best-effort; a malformed ShortDesc must never abort the batch.
      }
    }
  }
}

function createAccumulator(
  key: string,
  row: RawBetRow,
  resolveMaster: (agentId: string) => string,
): CustomerAccumulator {
  const agentId = (row.AgentLogin || row.AgentID || "").trim();
  const agentKey = wagerAgentKeyOf(row) ?? "";
  return {
    login: key,
    agentId,
    agentKey,
    masterAgent: resolveMaster(agentId),
    wagerCount: 0,
    handleCents: 0,
    toWinCents: 0,
    alertCount: 0,
    blockedCount: 0,
    stakesSample: [],
    types: {},
    sports: {},
    minDate: "",
    maxDate: "",
    keyNumberBuysCount: 0,
    halfPointBuysCount: 0,
    seatIds: new Set(),
    maxStakeCents: 0,
    agentCandidates: new Map([
      [
        agentKey,
        {
          agentId,
          agentKey,
          masterAgent: resolveMaster(agentId),
          handleCents: 0,
        },
      ],
    ]),
  };
}

/** Reservoir sampling: O(1) memory, uniform sample over all seen stakes. */
function reservoirPush(
  sample: number[],
  value: number,
  seenCount: number,
  cap: number,
): void {
  if (sample.length < cap) {
    sample.push(value);
    return;
  }
  const j = Math.floor(Math.random() * seenCount);
  if (j < cap) sample[j] = value;
}

/** Corpus amounts are denominated in cents; this only coerces untrusted input. */
function rawCents(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function inferSport(description: string): string {
  for (const [pattern, sport] of SPORT_PATTERNS) {
    if (pattern.test(description)) return sport;
  }
  return "other";
}

// ---------------------------------------------------------------------------
// Statistics & ranking
// ---------------------------------------------------------------------------

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 0
    ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
    : (sorted[mid] ?? 0);
}

/** Gini coefficient over a sample; 0 = perfect equality, 1 = perfect inequality. */
function gini(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  let sum = 0;
  let weighted = 0;
  for (let i = 0; i < n; i++) {
    sum += sorted[i] ?? 0;
    weighted += (i + 1) * (sorted[i] ?? 0);
  }
  if (sum === 0) return 0;
  const raw = (2 * weighted) / (n * sum) - (n + 1) / n;
  return Math.max(0, Math.min(1, raw));
}

/** Exported alias for callers that score accumulators outside the ranking pass. */
export function computeGini(values: readonly number[]): number {
  return gini(values);
}

function topKey(record: Record<string, number>): string {
  let best = "unknown";
  let bestCount = -1;
  for (const [k, v] of Object.entries(record)) {
    if (v > bestCount) {
      best = k;
      bestCount = v;
    }
  }
  return best;
}

export interface CompositeScoreComponents {
  readonly alert: number;
  readonly clv: number;
  readonly volume: number;
  readonly sizing: number;
  readonly timing: number;
  readonly combo: number;
}

export function calculateCompositeScore(acc: CustomerAccumulator): {
  score: number;
  tier: "TIER_1" | "TIER_2" | "TIER_3" | "TIER_4" | "TIER_5";
  tierLabel: string;
  limitUsd: number;
  delaySec: number;
  shadeCents: number;
  shadowCopy: number;
  components: CompositeScoreComponents;
} {
  const gini = computeGini(acc.stakesSample);
  const alertRate = acc.wagerCount > 0 ? acc.alertCount / acc.wagerCount : 0;
  const parlayRatio =
    acc.wagerCount > 0 ? (acc.types["P"] ?? 0) / acc.wagerCount : 0;
  const liveRatio =
    acc.wagerCount > 0 ? (acc.types["L"] ?? 0) / acc.wagerCount : 0;

  // 1. CLV Edge / Alert Score (0.0 to 3.0 pts)
  const sClv = Math.min(3.0, alertRate * 4.0);

  // 2. Volume & Stake Weight (0.0 to 2.5 pts)
  const avgStake =
    acc.wagerCount > 0 ? acc.handleCents / 100 / acc.wagerCount : 0;
  const sStake = Math.min(2.5, Math.log10(Math.max(1, avgStake)) * 0.6);

  // 3. Stake Sizing Discipline / Low Gini (0.0 to 1.5 pts)
  const sGini = Math.max(0, 1.5 * (1.0 - gini));

  // 4. Timing & Market Selectivity (0.0 to 2.0 pts)
  const sTiming =
    (acc.blockedCount > 0 ? 1.0 : 0.0) + (liveRatio > 0.4 ? 1.0 : 0.5);

  // 5. Correlated Combination Risk (0.0 to 1.0 pts)
  const sCombo = parlayRatio > 0.2 ? 1.0 : parlayRatio * 5.0;

  const rawScore = sClv + sStake + sGini + sTiming + sCombo;
  const score = Number(Math.max(0.5, Math.min(10.0, rawScore)).toFixed(2));

  // Round component scores to 2dp while preserving exact integer-cents conservation against `score`.
  const r2 = (v: number) => Math.round(v * 100) / 100;
  let clv = r2(sClv);
  let volume = r2(sStake);
  let sizing = r2(sGini);
  let timing = r2(sTiming);
  let combo = r2(sCombo);
  const targetUnits = Math.round(score * 100);
  const deltaUnits =
    targetUnits - Math.round((clv + volume + sizing + timing + combo) * 100);
  if (deltaUnits !== 0) {
    const entries: Array<{
      key: "clv" | "volume" | "sizing" | "timing" | "combo";
      val: number;
      cap: number;
    }> = [
      { key: "clv", val: clv, cap: 3.0 },
      { key: "volume", val: volume, cap: 2.5 },
      { key: "sizing", val: sizing, cap: 1.5 },
      { key: "timing", val: timing, cap: 2.0 },
      { key: "combo", val: combo, cap: 1.0 },
    ];
    entries.sort((a, b) => b.val - a.val);
    const chosen = entries.find(
      (e) =>
        Math.round(e.val * 100) + deltaUnits >= 0 &&
        Math.round(e.val * 100) + deltaUnits <= Math.round(e.cap * 100),
    );
    if (chosen) {
      const next = (Math.round(chosen.val * 100) + deltaUnits) / 100;
      if (chosen.key === "clv") clv = next;
      else if (chosen.key === "volume") volume = next;
      else if (chosen.key === "sizing") sizing = next;
      else if (chosen.key === "timing") timing = next;
      else combo = next;
    }
  }
  const components: CompositeScoreComponents = {
    alert: clv,
    clv,
    volume,
    sizing,
    timing,
    combo,
  };

  if (score >= 8.8) {
    return {
      score,
      tier: "TIER_1",
      tierLabel: "Tier 1: Elite Originator",
      limitUsd: 250,
      delaySec: 3.0,
      shadeCents: 15,
      shadowCopy: 1.0,
      components,
    };
  } else if (score >= 8.0) {
    return {
      score,
      tier: "TIER_2",
      tierLabel: "Tier 2: Steam Syndicate",
      limitUsd: 500,
      delaySec: 2.0,
      shadeCents: 10,
      shadowCopy: 0.5,
      components,
    };
  } else if (score >= 7.0) {
    return {
      score,
      tier: "TIER_3",
      tierLabel: "Tier 3: Disciplined Sharp",
      limitUsd: 1000,
      delaySec: 1.0,
      shadeCents: 5,
      shadowCopy: 0.0,
      components,
    };
  } else if (score >= 5.5) {
    return {
      score,
      tier: "TIER_4",
      tierLabel: "Tier 4: Semi-Sharp / Mixed",
      limitUsd: 2500,
      delaySec: 0.0,
      shadeCents: 0,
      shadowCopy: 0.0,
      components,
    };
  } else {
    return {
      score,
      tier: "TIER_5",
      tierLabel: "Tier 5: Recreational / Retail",
      limitUsd: 5000,
      delaySec: 0.0,
      shadeCents: 0,
      shadowCopy: 0.0,
      components,
    };
  }
}

export function compositeScore(
  p: Omit<PlayerRankingRecord, "rank" | "compositeScore">,
): number {
  const logHandle = Math.log10(Math.max(1, p.handleUsd));
  const stakeTerm = Math.min(1, p.avgStakeUsd / 1_000) * SCORE_WEIGHTS.avgStake;
  const consistency =
    (1 - Math.min(1, p.stakeGini)) * SCORE_WEIGHTS.consistency;
  const volume = Math.min(1, p.totalWagers / 500) * SCORE_WEIGHTS.volume;
  const alertPenalty = p.alertRatePct * SCORE_WEIGHTS.alertPenalty;
  return (
    logHandle * SCORE_WEIGHTS.logHandle +
    stakeTerm +
    consistency +
    volume -
    alertPenalty
  );
}

function buildRankings(
  accumulators: Map<string, CustomerAccumulator>,
  dodReader: Dod6V54LifetimeReader | null,
): PlayerRankingRecord[] {
  const pre: Array<Omit<PlayerRankingRecord, "rank" | "compositeScore">> = [];

  for (const [customerId, acc] of accumulators) {
    if (acc.wagerCount === 0) continue;

    const stakesUsd = acc.stakesSample.map((c) => c / 100);
    const handleUsd = acc.handleCents / 100;
    const toWinUsd = acc.toWinCents / 100;
    // Exact max from every row seen; the reservoir sample max underestimates.
    const maxStakeUsd = (acc.maxStakeCents ?? 0) / 100;
    // Dominant agent by handle (first candidate wins ties by insertion order).
    let dominant = acc.agentCandidates?.values().next().value;
    for (const candidate of acc.agentCandidates?.values() ?? []) {
      if (
        dominant === undefined ||
        candidate.handleCents > dominant.handleCents
      )
        dominant = candidate;
    }
    const avgStakeUsd = handleUsd / acc.wagerCount;
    const alertRatePct = (acc.alertCount / acc.wagerCount) * 100;
    const calc = calculateCompositeScore(acc);

    let dodHit: ReturnType<Dod6V54LifetimeReader["lookup"]> = null;
    if (dodReader !== null) {
      dodHit = dodReader.lookup(customerId);
      if (dodHit === null) {
        const canonical = customerId.replace(/_\d+$/, "");
        if (canonical !== customerId) dodHit = dodReader.lookup(canonical);
      }
    }

    pre.push({
      customerId,
      agentId: dominant?.agentId ?? acc.agentId,
      agentKey: dominant?.agentKey ?? acc.agentKey ?? acc.agentId,
      masterAgent: dominant?.masterAgent ?? acc.masterAgent,
      totalWagers: acc.wagerCount,
      handleUsd,
      avgStakeUsd,
      medianStakeUsd: median(stakesUsd),
      maxStakeUsd,
      toWinUsd,
      stakeGini: gini(stakesUsd),
      alertRatePct,
      dominantSport: topKey(acc.sports),
      dominantBetType: topKey(acc.types),
      tier: calc.tier,
      tierLabel: calc.tierLabel,
      recommendedLimitUsd: calc.limitUsd,
      recommendedDelaySeconds: calc.delaySec,
      recommendedLineShadeCents: calc.shadeCents,
      shadowCopyRatio: calc.shadowCopy,
      autoExecute: false,
      scoreComponents: calc.components,
      keyNumberBuys30d: acc.keyNumberBuysCount ?? 0,
      halfPointBuys30d: acc.halfPointBuysCount ?? 0,
      halfPointBuyRatePct:
        acc.wagerCount > 0
          ? Math.round(
              ((acc.halfPointBuysCount ?? 0) / acc.wagerCount) * 1000,
            ) / 10
          : 0,
      seatCount: acc.seatIds?.size ?? 0,
      isKeyNumberBuyer: (acc.keyNumberBuysCount ?? 0) >= 3,
      isHalfPointHookBuyer:
        (acc.halfPointBuysCount ?? 0) >= 5 &&
        acc.wagerCount > 0 &&
        (acc.halfPointBuysCount ?? 0) / acc.wagerCount >= 0.05,
      isMultiSeatCluster: (acc.seatIds?.size ?? 0) >= 2,
      ...(acc.maxDate ? { lastWagerAt: acc.maxDate } : {}),
      ...(dodHit === null
        ? {}
        : {
            clvBps: dodHit.clvBps,
            clvLegs: dodHit.clvLegs,
            dodSharpScore: dodHit.sharpScore,
            lifetimeNetUsd: dodHit.lifetimeNetUsd,
            sharpCandidateGatePassed: dodHit.sharpCandidateGatePassed,
          }),
    });
  }

  const scored = pre.map((p) => ({
    ...p,
    compositeScore: compositeScore(p),
  }));

  scored.sort(
    (a, b) => b.compositeScore - a.compositeScore || b.handleUsd - a.handleUsd,
  );

  // Proxy-conduit flag: sole/top customer holding >=80% of an agent group's
  // handle with >= $500k group handle (same rule as the wrapper rollups).
  const handleByAgent = new Map<string, number>();
  const topByAgent = new Map<
    string,
    { customerId: string; handleUsd: number }
  >();
  for (const p of scored) {
    const key = p.agentId.trim() || "UNKNOWN";
    handleByAgent.set(key, (handleByAgent.get(key) ?? 0) + p.handleUsd);
    const top = topByAgent.get(key);
    if (top === undefined || p.handleUsd > top.handleUsd)
      topByAgent.set(key, { customerId: p.customerId, handleUsd: p.handleUsd });
  }
  for (const p of scored) {
    const key = p.agentId.trim() || "UNKNOWN";
    const total = handleByAgent.get(key) ?? 0;
    if (
      total >= 500_000 &&
      topByAgent.get(key)?.customerId === p.customerId &&
      (p.handleUsd / total) * 100 >= 80
    ) {
      p.isProxyConduit = true;
    }
  }

  return scored.map((p, i) => ({ ...p, rank: i + 1 }));
}

function buildBaseResult(
  inputPath: string,
  batchSize: number,
  ranked: readonly PlayerRankingRecord[],
  windowStart: string,
  windowEnd: string,
  totalWagersScanned: number,
  runId: string,
): Omit<BatchedRankingResult, "rankedPlayers"> {
  let totalWagers = 0;
  let totalHandleUsd = 0;
  let totalToWinUsd = 0;
  for (const r of ranked) {
    totalWagers += r.totalWagers;
    totalHandleUsd += r.handleUsd;
    totalToWinUsd += r.toWinUsd;
  }
  const generatedAt = new Date().toISOString();
  const topSubAgents = rollupSubAgents(ranked);
  let clvMeasuredCount = 0;
  let clvSum = 0;
  let positiveClvCount = 0;
  let poweredPositiveClvCount = 0;
  let eliteClv100BpsCount = 0;
  let profitablePositiveClvCount = 0;
  let keyNumberBuyersCount = 0;
  let halfPointHookBuyersCount = 0;
  let proxyConduitPlayersCount = 0;
  let multiSeatClustersCount = 0;
  let hookOrSyndicateCount = 0;
  for (const p of ranked) {
    const hasClv = typeof p.clvBps === "number" && Number.isFinite(p.clvBps);
    if (hasClv) {
      clvMeasuredCount++;
      clvSum += p.clvBps!;
      if (p.clvBps! > 0) {
        positiveClvCount++;
        if (p.sharpCandidateGatePassed === true) {
          poweredPositiveClvCount++;
          if (p.clvBps! >= 100) eliteClv100BpsCount++;
        }
        if (typeof p.lifetimeNetUsd === "number" && p.lifetimeNetUsd > 0) {
          profitablePositiveClvCount++;
        }
      }
    }
    if (p.isKeyNumberBuyer) keyNumberBuyersCount++;
    if (p.isHalfPointHookBuyer) halfPointHookBuyersCount++;
    if (p.isProxyConduit) proxyConduitPlayersCount++;
    if (p.isMultiSeatCluster) multiSeatClustersCount++;
    if (p.isHalfPointHookBuyer || p.isProxyConduit || p.isMultiSeatCluster) {
      hookOrSyndicateCount++;
    }
  }
  return {
    generatedAt,
    generatedAtIso: generatedAt,
    runId,
    inputPath,
    batchSize,
    windowStart,
    windowEnd,
    totalWagersScanned,
    totalPlayers: ranked.length,
    totalWagers,
    inWindowWagers: totalWagers,
    totalHandleUsd,
    totalToWinUsd,
    activeCustomerCount: ranked.length,
    activeSubAgentCount: topSubAgents.length,
    activeMasterAgentCount: new Set(ranked.map((r) => r.masterAgent)).size,
    conduitSubAgentCount: topSubAgents.filter((s) => s.isProxyConduit).length,
    topMasterAgents: rollupMasters(ranked),
    topSubAgents,
    topRankedPlayers: [...ranked],
    formulaCohorts: {
      activeAccounts: ranked.length,
      clvMeasuredCount,
      positiveClvCount,
      poweredPositiveClvCount,
      eliteClv100BpsCount,
      profitablePositiveClvCount,
      keyNumberBuyersCount,
      halfPointHookBuyersCount,
      proxyConduitPlayersCount,
      multiSeatClustersCount,
      hookOrSyndicateCount,
      meanClvBps:
        clvMeasuredCount > 0
          ? Math.round((clvSum / clvMeasuredCount) * 10) / 10
          : null,
    },
  };
}

function corpusWindow(accumulators: ReadonlyMap<string, CustomerAccumulator>): {
  windowStart: string;
  windowEnd: string;
} {
  let windowStart = "";
  let windowEnd = "";
  for (const acc of accumulators.values()) {
    const start = acc.minDate.slice(0, 10);
    const end = acc.maxDate.slice(0, 10);
    if (start !== "" && (windowStart === "" || start < windowStart))
      windowStart = start;
    if (end !== "" && (windowEnd === "" || end > windowEnd)) windowEnd = end;
  }
  return { windowStart, windowEnd };
}

// ---------------------------------------------------------------------------
// Orchestration with inflight dedup + LRU cache
// ---------------------------------------------------------------------------

/** Trailing-30d cutoff (America/New_York), matching the pre-slim engine. */
function defaultWindowCutoff(): string {
  const temporal = (
    globalThis as {
      Temporal?: {
        Now: {
          zonedDateTimeISO: (id: string) => {
            subtract: (d: { days: number }) => {
              toPlainDate: () => { toString: () => string };
            };
          };
        };
      };
    }
  ).Temporal;
  if (temporal !== undefined) {
    return temporal.Now.zonedDateTimeISO("America/New_York")
      .subtract({ days: 30 })
      .toPlainDate()
      .toString();
  }
  return new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
}

async function loadMasterResolver(
  treePath = resolve(SCRIPT_DIR, "../data/agent-tree.json"),
): Promise<(agentId: string) => string> {
  let nodes: Record<string, { p?: string | null }> = {};
  const treeFile = Bun.file(treePath);
  if (await treeFile.exists()) {
    try {
      const raw = (await treeFile.json()) as {
        nodes?: Record<string, { p?: string | null }>;
      };
      nodes = raw.nodes ?? {};
    } catch {
      nodes = {};
    }
  }
  return (agentId: string): string => {
    let curr = agentId.trim().toUpperCase().replace(/\.+$/, "");
    const seen = new Set<string>();
    let master = curr;
    while (curr !== "" && !seen.has(curr)) {
      seen.add(curr);
      const node = nodes[curr];
      if (node === undefined) break;
      master = curr;
      if (!node.p) break;
      curr = node.p.trim().toUpperCase().replace(/\.+$/, "");
    }
    return master;
  };
}

/**
 * Advance a string JSONL window. `read` stops at the record terminator; on a
 * parse error the poison line is dropped so the next chunk can make progress.
 */
export function advanceJsonlStringRemainder(
  text: string,
  result: { readonly read: number; readonly error: unknown },
): string {
  if (!result.error) return text.slice(result.read);
  let at = result.read;
  while (at < text.length && (text[at] === "\n" || text[at] === "\r")) {
    at += 1;
  }
  const end = text.indexOf("\n", at);
  return end < 0 ? text.slice(at) : text.slice(end + 1);
}

export async function runBatchedRanking(
  options: {
    corpusPath?: string;
    treePath?: string;
    batchSize?: number;
    windowCutoff?: string;
    limitPlayers?: number;
  } = {},
): Promise<BatchedRankingResult> {
  const cached = await getOrComputeRanking(
    options.corpusPath ?? resolveF402BetsJsonlPath(),
    options.batchSize ?? 50_000,
    undefined,
    {
      ...(options.windowCutoff === undefined
        ? {}
        : { windowCutoff: options.windowCutoff }),
      ...(options.treePath === undefined ? {} : { treePath: options.treePath }),
    },
  );
  return {
    ...cached.baseResult,
    rankedPlayers: [...cached.allRankedPlayers],
    topRankedPlayers: cached.allRankedPlayers.slice(
      0,
      options.limitPlayers ?? 100,
    ),
  };
}

export async function getOrComputeRanking(
  inputPath: string,
  batchSize: number,
  limit?: number,
  options?: {
    windowCutoff?: string;
    treePath?: string;
    loadContext?: LoadContext;
    onDiagnostic?: DiagnosticHandler["onDiagnostic"];
  },
): Promise<CachedBatchedRanking> {
  const resolved = resolve(inputPath);
  const stamp = await contentStamp(Bun.file(resolved));
  if (stamp === "missing") {
    throw new Error(`Bet corpus not found: ${resolved}`);
  }
  const windowCutoff = options?.windowCutoff ?? defaultWindowCutoff();
  const treePath =
    options?.treePath ?? resolve(SCRIPT_DIR, "../data/agent-tree.json");
  const treeStamp = fileStatStamp(treePath);

  const cacheKey = `${resolved}::${batchSize}::${limit ?? "all"}::${options?.loadContext?.name ?? "prod"}::${windowCutoff}::${treePath}::${treeStamp}::${stamp}`;
  const hit = cacheGet(cacheKey);
  if (hit) return hit;

  const existing = inflightRankings.get(cacheKey);
  if (existing) return existing;

  const task = (async (): Promise<CachedBatchedRanking> => {
    try {
      const resolveMaster = await loadMasterResolver(treePath);
      const { accumulators, totalLines } = await aggregateCorpus({
        inputPath: resolved,
        batchSize,
        windowCutoff,
        resolveMaster,
        ...(limit === undefined ? {} : { limit }),
        ...(options?.loadContext === undefined
          ? {}
          : { loadContext: options.loadContext }),
        ...(options?.onDiagnostic === undefined
          ? {}
          : { onDiagnostic: options.onDiagnostic }),
      });
      const dodReader = await getCachedDod6Reader();
      const ranked = buildRankings(accumulators, dodReader);
      const { windowStart, windowEnd } = corpusWindow(accumulators);

      const playerById = new Map<string, PlayerRankingRecord>();
      for (const p of ranked) playerById.set(p.customerId, p);

      const result: CachedBatchedRanking = {
        baseResult: buildBaseResult(
          resolved,
          batchSize,
          ranked,
          windowStart,
          windowEnd,
          totalLines,
          newRunId(),
        ),
        allRankedPlayers: ranked,
        playerById,
      };
      cacheSet(cacheKey, result);
      return result;
    } finally {
      inflightRankings.delete(cacheKey);
    }
  })();

  inflightRankings.set(cacheKey, task);
  return task;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

interface CliArgs {
  batch: number;
  out: string;
  input?: string;
  limit?: number;
  printTop: number;
  inspectPlayer?: string;
  strict: boolean;
  help: boolean;
}

function clampBatch(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_BATCH_SIZE;
  return Math.max(MIN_BATCH_SIZE, Math.min(MAX_BATCH_SIZE, Math.floor(v)));
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  try {
    const parsed = parseSharedCli(argv, {
      valueFlags: [
        "--batch",
        "--out",
        "--input",
        "--limit",
        "--print-top",
        "--inspect-player",
      ],
      booleanFlags: ["--strict"],
    });
    if (parsed.positionals.length > 0) {
      throw new CliUsageError(`unexpected argument "${parsed.positionals[0]}"`);
    }
    const limit = requireLimit(parsed);
    const printTopRaw = parsed.values.get("print-top");
    let printTop = 20;
    if (printTopRaw !== undefined) {
      if (!/^\d+$/.test(printTopRaw) || Number(printTopRaw) < 1) {
        throw new CliUsageError(
          `--print-top must be a positive whole number, got "${printTopRaw}"`,
        );
      }
      printTop = Number(printTopRaw);
    }
    const inspectRaw = parsed.values.get("inspect-player")?.trim();
    return {
      batch: clampBatch(
        Number(parsed.values.get("batch") ?? DEFAULT_BATCH_SIZE),
      ),
      out: resolve(
        parsed.values.get("out") ??
          resolve(SCRIPT_DIR, "../data/player_rankings_30d.json"),
      ),
      ...(parsed.values.has("input")
        ? { input: resolve(parsed.values.get("input")!) }
        : {}),
      ...(limit === undefined ? {} : { limit }),
      printTop,
      ...(inspectRaw === undefined || inspectRaw === ""
        ? {}
        : { inspectPlayer: inspectRaw }),
      strict: parsed.booleans.get("strict") === true,
      help: parsed.help,
    };
  } catch (error) {
    if (error instanceof CliUsageError) {
      process.stderr.write(`[batch_rank] ${error.message}\n`);
      process.exit(2);
    }
    throw error;
  }
}

function printHelp(): void {
  console.log(
    `Usage: bun run scripts/batch_rank_all_players.ts [options]

Options:
  --batch <n>      Rows per stream batch (default ${DEFAULT_BATCH_SIZE}; ${MIN_BATCH_SIZE}-${MAX_BATCH_SIZE})
  --input <path>   Override the 30-day corpus JSONL path
  --out <path>     Output ranking JSON path (default data/player_rankings_30d.json)
  --limit <n>      Process at most N lines (useful for smoke tests)
  --print-top <n>  Print the top N ranked players to the console (default 20)
  --inspect-player <id>  Print one ranked record (Bun.inspect) and exit
  --strict         Fail fast on the first malformed corpus line (STRICT load context)
  -h, --help       Show this help`,
  );
}

async function main(): Promise<void> {
  const args = parseCliArgs(Bun.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const inputPath = await resolveCorpus(
    args.input,
    dirname(F402_BETS_JSONL_OPERATOR_DEFAULT),
    resolveF402BetsJsonlPath,
  );
  const stop = startTimer();
  cliStatus(
    "batch_rank",
    `input=${inputPath} batch=${args.batch} limit=${args.limit ?? "all"}`,
  );

  const loadContext = args.strict ? STRICT_LOAD_CONTEXT : PROD_LOAD_CONTEXT;
  const diagnostics = createDiagnosticHandler();
  const result = await getOrComputeRanking(inputPath, args.batch, args.limit, {
    loadContext,
    onDiagnostic: diagnostics.onDiagnostic,
  });
  const elapsedMs = stop();

  const payload: BatchedRankingResult = {
    ...result.baseResult,
    rankedPlayers: [...result.allRankedPlayers],
  };

  const cfgRef = loadAppConfig().sources.betsCorpus;
  const sourceRef =
    sourceRefPath(cfgRef) === inputPath
      ? cfgRef
      : {
          kind: "local_exempt" as const,
          path: inputPath,
          reason: "resolver-selected corpus",
        };
  const enveloped = wrapEnvelope(payload, {
    runId: payload.runId ?? payload.generatedAtIso,
    generatedAt: payload.generatedAt ?? payload.generatedAtIso,
    dataWindowMaxAt: payload.windowEnd || null,
    sourceRef,
    inputStamp: await contentStamp(Bun.file(inputPath)),
    degradedReasons:
      payload.totalPlayers === 0
        ? [
            `no in-window players ranked (scanned ${payload.totalWagersScanned} rows)`,
          ]
        : [],
  });

  await mkdir(dirname(args.out), { recursive: true });
  await writeFile(args.out, JSON.stringify(enveloped, null, 2), "utf8");

  cliStatus(
    "batch_rank",
    `ranked ${payload.totalPlayers} players ` +
      `(${payload.totalWagers} wagers, $${payload.totalHandleUsd.toFixed(2)} handle) ` +
      `in ${elapsedMs.toFixed(1)}ms → ${args.out} (run ${payload.runId})`,
  );

  if (payload.totalPlayers === 0) {
    cliStatus(
      "batch_rank",
      `warning: no in-window players ranked ` +
        `(scanned ${payload.totalWagersScanned} rows, window ${payload.windowStart || "—"}..${payload.windowEnd || "—"}); ` +
        `corpus may be stale or all rows predate the 30d cutoff.`,
    );
    process.exitCode = 1;
    return;
  }

  if (diagnostics.warningCount() > 0) {
    process.exitCode = exitCodeForWarnings(diagnostics);
  }

  if (args.inspectPlayer !== undefined) {
    const wanted = args.inspectPlayer.trim().toUpperCase();
    const record =
      result.playerById.get(wanted) ??
      result.playerById.get(wanted.replace(/_\d+$/, ""));
    if (record === undefined) {
      cliStatus(
        "batch_rank",
        `inspect: player not found: ${args.inspectPlayer}`,
      );
      process.exitCode = 1;
    } else {
      console.log(formatRecord(record));
    }
    return;
  }

  for (const p of (payload.rankedPlayers ?? payload.topRankedPlayers).slice(
    0,
    args.printTop,
  )) {
    console.log(
      `  #${String(p.rank).padStart(3)} ${padEndWidth(p.customerId, 16)} ` +
        `handle=$${p.handleUsd.toFixed(2).padStart(10)} ` +
        `wagers=${String(p.totalWagers).padStart(6)} ` +
        `score=${p.compositeScore.toFixed(3)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

// `import.meta.main`, not a Bun.main path compare: in a compiled bundle every module's
// import.meta.path collapses to the bundle path, so a path compare fires on import.
if (import.meta.main) {
  main().catch((err) => {
    console.error("[batch_rank] fatal:", err);
    process.exitCode = 1;
  });
}
