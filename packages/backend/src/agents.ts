/**
 * @file packages/backend/src/agents.ts
 * @description Sub-agent hierarchy, 30d conduit rollup, and customer/wager lookup service (`/api/agent/:id`).
 */

import { resolve } from "node:path";
import type {
  AgentDetailApiResponse,
  WagerTier,
} from "@sportsdesk-ops/contracts";
import { BoundedStampCache } from "./cache.ts";
import {
  tryAgentKeyOf,
  wagerAgentKeyOf,
} from "../../../lib/identity/agent_key.ts";
import {
  buildAgentTree,
  readAgentTreeFile,
  rootAgentKeyOf,
  type AgentTree,
} from "../../../lib/agent_tree.ts";
import type { LoadDiagnostic } from "../../../lib/errors/policy.ts";

export interface AgentConduitSummaryInput {
  readonly agentId: string;
  readonly masterAgent?: string | null | undefined;
  readonly handleUsd: number;
  readonly wagers: number;
  readonly customers?: number | undefined;
  readonly topCustomer?: string | null | undefined;
  readonly concentrationPct?: number | undefined;
  readonly isProxyConduit?: boolean | undefined;
}

export interface AgentCustomerInput {
  readonly id: string;
  readonly agentId: string;
  readonly tier: string;
  /** Null = unmeasured by every available source; renderers must not show a fabricated 0. */
  readonly score: number | null;
  readonly recommendedLimitUsd: number | null;
  readonly holdPct: number | null;
}

/** Minimal ranked-player measurement the customer derivation can consume. */
export interface AgentRankedCustomerHit {
  readonly tierLabel?: string | undefined;
  readonly compositeScore?: number | undefined;
  readonly recommendedLimitUsd?: number | undefined;
}

const AGENT_WAGER_TIER_RANK: Readonly<Record<string, number>> = {
  CRITICAL: 4,
  STEAM: 3,
  LATENCY: 2,
  RECREATIONAL: 1,
};

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const WAGER_TIERS: ReadonlySet<string> = new Set([
  "ORIGINATOR_HIGH_RISK",
  "STEAM_MOVE",
  "LATENCY_ARB",
  "BASELINE",
  "CRITICAL",
  "STEAM",
  "LATENCY",
  "RECREATIONAL",
]);

/** Validate a wire alert tier against the contract union; unknown values degrade to RECREATIONAL. */
function wagerTierOf(value: unknown): WagerTier {
  const tier = String(value ?? "RECREATIONAL")
    .trim()
    .toUpperCase();
  return WAGER_TIERS.has(tier) ? (tier as WagerTier) : "RECREATIONAL";
}

/**
 * Derive per-agent customers from projected live-wager rows: a customer belongs to an
 * agent when a feed row says so. Tier is the highest alert tier observed for that
 * pairing (or the rankings label when measured); score/limit come from the rankings
 * hit when present. `holdPct` stays null — an open-wager feed carries no outcome
 * measurement, and a fabricated 0 would read as a measured break-even.
 */
export function deriveAgentCustomers(
  wagers: readonly Record<string, unknown>[],
  rankedLookup?: (customerId: string) => AgentRankedCustomerHit | null,
): AgentCustomerInput[] {
  const byKey = new Map<
    string,
    { id: string; agentId: string; tier: string; rank: number }
  >();
  for (const wager of wagers) {
    const id = String(wager.customerId ?? wager.CustomerID ?? "").trim();
    const agentKey = wagerAgentKeyOf(wager);
    if (id === "" || agentKey === null) continue;
    const agentId = agentKey;
    const tier =
      String(wager.alertTier ?? "RECREATIONAL")
        .trim()
        .toUpperCase() || "RECREATIONAL";
    const rank = AGENT_WAGER_TIER_RANK[tier] ?? 0;
    const key = `${agentId.toUpperCase()}\u0000${id.toUpperCase()}`;
    const existing = byKey.get(key);
    if (existing === undefined || rank > existing.rank)
      byKey.set(key, { id, agentId, tier, rank });
  }
  return [...byKey.values()].map((customer) => {
    const ranked = rankedLookup?.(customer.id) ?? null;
    const rankedTier = ranked?.tierLabel?.trim() ?? "";
    return {
      id: customer.id,
      agentId: customer.agentId,
      tier: rankedTier === "" ? customer.tier : rankedTier,
      score: finiteOrNull(ranked?.compositeScore),
      recommendedLimitUsd: finiteOrNull(ranked?.recommendedLimitUsd),
      holdPct: null,
    };
  });
}

export interface AgentDetailServiceOptions {
  readonly cwd?: string | undefined;
  readonly agentTreePath?: string | undefined;
  readonly getConduits?:
    (() => Promise<readonly AgentConduitSummaryInput[]>) | undefined;
  readonly getCustomers?:
    | (() =>
        Promise<readonly AgentCustomerInput[]> | readonly AgentCustomerInput[])
    | undefined;
  readonly getRecentWagers?:
    (() => Promise<ReadonlyArray<Record<string, unknown>>>) | undefined;
  /** Receives agent-tree load diagnostics (schema, cycles, missing parents) when wired. */
  readonly onDiagnostic?: ((diagnostic: LoadDiagnostic) => void) | undefined;
}

/** Hard bound on the tree file the detail loader will read (~85× the committed 94 KB tree). */
const MAX_AGENT_TREE_BYTES = 8 * 1024 * 1024;

export function createAgentDetailService(
  options: AgentDetailServiceOptions = {},
) {
  const cwd = options.cwd ?? process.cwd();
  const agentTreePath =
    options.agentTreePath ?? resolve(cwd, "data/agent-tree.json");
  const treeCache = new BoundedStampCache<AgentTree>(4);

  // A diagnostic sink failure must never break a detail response: the
  // handler is observability, not part of the request path.
  const emitDiagnostic = (diagnostic: LoadDiagnostic): void => {
    try {
      options.onDiagnostic?.(diagnostic);
    } catch {
      // ignore: diagnostic sink failure contained; tree fallback below still applies
      // sink failure contained; the tree fallback below still applies
    }
  };

  async function loadAgentTree(): Promise<AgentTree | null> {
    const file = Bun.file(agentTreePath);
    const st = await file.stat().catch(() => null);
    if (st === null) {
      emitDiagnostic({
        code: "agent_tree.missing",
        message: `agent tree not found (${agentTreePath}); treating tree as unavailable`,
      });
      return null;
    }
    if (st.size > MAX_AGENT_TREE_BYTES) {
      emitDiagnostic({
        code: "agent_tree.too_large",
        message: `agent tree exceeds ${MAX_AGENT_TREE_BYTES} bytes (${st.size} bytes, ${agentTreePath}); treating tree as unavailable`,
      });
      return null;
    }

    try {
      // Single read: the bytes hashed for the cache stamp are the bytes
      // parsed, so a rewrite mid-load cannot cache one tree under the
      // other's stamp. Content-hash (not mtime+size) so a same-size,
      // mtime-preserved rewrite still invalidates.
      const bytes = await file.bytes();
      const stamp = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      const hit = treeCache.getIfFresh(agentTreePath, stamp);
      if (hit !== undefined) return hit;

      const raw: unknown = JSON.parse(new TextDecoder().decode(bytes));
      const treeFile = readAgentTreeFile(raw);
      if (treeFile === null) {
        emitDiagnostic({
          code: "agent_tree.schema_unsupported",
          message: `agent tree schemaVersion is not 1 (${agentTreePath}); treating tree as unavailable`,
        });
        return null;
      }
      const { tree: built, problems } = buildAgentTree(
        treeFile,
        options.onDiagnostic === undefined
          ? undefined
          : { onDiagnostic: emitDiagnostic },
      );
      if (problems.cycles.length > 0) {
        emitDiagnostic({
          code: "agent_tree.cycles",
          message: `${problems.cycles.length} parent cycle(s) in agent tree: ${problems.cycles.map((cycle) => cycle.join("->")).join("; ")}`,
        });
      }
      if (problems.missingParents.length > 0) {
        emitDiagnostic({
          code: "agent_tree.missing_parents",
          message: `${problems.missingParents.length} missing parent(s) in agent tree: ${problems.missingParents.join(", ")}`,
        });
      }
      treeCache.set(agentTreePath, stamp, built);
      return built;
    } catch (error) {
      emitDiagnostic({
        code: "agent_tree.unreadable",
        message: `agent tree unreadable (${agentTreePath}): ${error instanceof Error ? error.message : String(error)}`,
      });
      // signal-honesty: intentional-agent-tree-optional-fallback
      console.warn(
        "[backend:agents] failed to read agent tree:",
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }
  }

  async function getAgentDetail(
    rawId: string,
  ): Promise<AgentDetailApiResponse> {
    const agentKey = tryAgentKeyOf({ AgentID: rawId });
    const agentId = String(agentKey ?? rawId.trim().toUpperCase());
    const observedAt = new Date().toISOString();

    const [tree, conduits, customers, wagers] = await Promise.all([
      loadAgentTree(),
      options.getConduits
        ? options.getConduits().catch(() => [])
        : Promise.resolve([] as readonly AgentConduitSummaryInput[]),
      options.getCustomers
        ? Promise.resolve(options.getCustomers()).catch(() => [])
        : Promise.resolve([] as readonly AgentCustomerInput[]),
      options.getRecentWagers
        ? options.getRecentWagers().catch(() => [])
        : Promise.resolve([] as ReadonlyArray<Record<string, unknown>>),
    ]);

    const node = agentKey === null ? undefined : tree?.nodes.get(agentKey);
    const childAgents = (node?.children ?? []).map(String);

    const matchedConduit = conduits.find(
      (c) => c.agentId.trim().toUpperCase() === agentId,
    );
    const matchedCustomers = customers
      .filter((c) => c.agentId.trim().toUpperCase() === agentId)
      .sort((a, b) => {
        const diff =
          (b.score ?? Number.NEGATIVE_INFINITY) -
          (a.score ?? Number.NEGATIVE_INFINITY);
        return Number.isNaN(diff) ? 0 : diff;
      })
      .map((c) => ({
        id: c.id,
        tier: c.tier,
        score: c.score,
        recommendedLimitUsd: c.recommendedLimitUsd,
        holdPct: c.holdPct,
      }));

    const matchedWagers = wagers
      .filter((w) => wagerAgentKeyOf(w) === agentId)
      .slice(0, 50)
      .map((w) => ({
        ticketId: String(w.ticketId ?? w.WagerNumber ?? "—"),
        customerId: String(w.customerId ?? w.CustomerID ?? "—"),
        sport: String(w.sport ?? "MULTI"),
        betType: String(w.betType ?? "Straight"),
        selection: String(w.selection ?? w.lineDisplay ?? "—"),
        riskUsd: Number(w.riskUsd ?? w.AmountWagered ?? 0) || 0,
        toWinUsd: Number(w.toWinUsd ?? w.ToWinAmount ?? 0) || 0,
        writer: String(w.ticketWriter ?? w.TicketWriter ?? "Internet").trim(),
        alertTier: wagerTierOf(w.alertTier),
        timestamp: String(w.timestamp ?? w.InsertDateTime ?? "—"),
      }));

    const masterAgent =
      (tree === null ? null : rootAgentKeyOf(tree, agentId)) ??
      (typeof matchedConduit?.masterAgent === "string" &&
      matchedConduit.masterAgent.trim() !== ""
        ? matchedConduit.masterAgent.trim().toUpperCase()
        : null);

    const found =
      node !== undefined ||
      childAgents.length > 0 ||
      matchedConduit !== undefined ||
      matchedCustomers.length > 0 ||
      matchedWagers.length > 0;

    return {
      schemaVersion: 1,
      agentId,
      found,
      masterAgent,
      level: node?.level ?? null,
      agentType: node?.agentType ?? null,
      childAgents,
      conduit30d: matchedConduit
        ? {
            handleUsd: matchedConduit.handleUsd,
            wagers: matchedConduit.wagers,
            customers: matchedConduit.customers ?? matchedCustomers.length,
            topCustomer: matchedConduit.topCustomer ?? null,
            concentrationPct: matchedConduit.concentrationPct ?? 0,
            isProxyConduit: Boolean(matchedConduit.isProxyConduit),
          }
        : null,
      customers: matchedCustomers,
      recentWagers: matchedWagers,
      observedAt,
      autoExecute: false,
    };
  }

  return {
    getAgentDetail,
    clearCache: () => treeCache.clear(),
  };
}
