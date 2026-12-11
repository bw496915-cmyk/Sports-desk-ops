#!/usr/bin/env bun
/**
 * Publish the full customer roster + full wager stream into BookLedgerDO
 * (bookdeskops-mcp SQLite DO) via its authenticated upsert endpoint.
 *
 * Sources (this Mac, matching existing ingest streams):
 *  - Roster: Scratch/agent-feed/roster.projected.json (58,017 players;
 *    `login` is never read into a payload row) with customer-roster.json
 *    as fallback. Agent hierarchy: R2 agent-tree/latest.json when R2
 *    credentials resolve, else the local data/agent-tree.json mirror.
 *  - Enrichment: the customer-patterns snapshot builder (live captures +
 *    harvested profiles + screened book rows) for scores/CLV/styles/
 *    ring/subnets/top-* per customer.
 *  - Wagers: the full f402-bets.jsonl stream (the source the 300/250-row
 *    R2 JSON caps slice from) plus the pending capture
 *    (data/live-bets.json games). Deduped by wager id, live precedence.
 *
 * Zero raw PII: payloads are allowlist-built; amounts are wire cents in
 * the stream and converted to USD here; IPs travel only as clamped
 * subnets (patterns) — wager rows carry no login/agent-login fields.
 *
 * Usage:
 *   bun scripts/publish_book_ledger.ts [--dry-run] [--window-days=7]
 *   bun scripts/publish_book_ledger.ts --wagers-only --window-days=1   (incremental tick)
 *   bun scripts/publish_book_ledger.ts --full --window-days=7          (roster + backfill)
 * Wagers are windowed to the most recent N days of the stream (default 7;
 * 1 with --wagers-only); the full stream is 1.3M+ wagers since October.
 * Pending capture rows are always included. --wagers-only skips the roster
 * and pattern-snapshot loads entirely (tail-reads the stream), so a tick
 * only upserts recent wagers.
 * Token: env LEDGER_WRITE_TOKEN, else Bun.secrets
 * bookdeskops-mcp/LEDGER_WRITE_TOKEN. Never printed.
 */

import { resolve } from "node:path";

import { parseBetMarket } from "../lib/bet_market_parse.ts";
import { resolveF402BetsJsonlPath } from "../lib/f402_bets_corpus_path.ts";
import { normalizeCanonicalPeriod } from "../lib/leg_taxonomy.ts";
import { splitWireLegs } from "../lib/wager_composition.ts";
import { R2S3Client } from "../lib/r2_s3_client.ts";
import { getSecretBounded } from "../lib/secrets.ts";
import {
  buildCustomerPatternsSnapshot,
  clampIpSubnet,
  loadCustomerPatternSources,
  resolveMasterAgentId,
  type CustomerPatternsSnapshot,
  type GraphTreeNodes,
} from "./publish_customer_patterns.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const LEDGER_URL =
  process.env["BOOK_LEDGER_URL"]?.trim() ||
  "https://mcp.bookdeskops.com/_internal/ledger/upsert";
const BATCH_SIZE = 2000;

export interface LedgerCustomerRow {
  readonly customerId: string;
  readonly agentId: string | null;
  readonly masterAgentId: string | null;
  readonly venues: readonly string[];
  readonly styles: readonly string[];
  readonly sharpAxisScore: number | null;
  readonly volumeAxisScore: number | null;
  readonly clvBps: number | null;
  readonly betCount: number | null;
  readonly handleUsd: number | null;
  readonly netUsd: number | null;
  readonly holdPct: number | null;
  readonly liveSharePct: number | null;
  readonly topSports: readonly string[];
  readonly topSubSports: readonly string[];
  readonly topMarkets: readonly string[];
  readonly ringClusterId: string | null;
  readonly delaySec: number | null;
  readonly lastBetAt: string | null;
}

export interface LedgerWagerRow {
  readonly wagerId: string;
  readonly customerId: string | null;
  readonly agentId: string | null;
  readonly source: "live" | "pending";
  readonly sport: string | null;
  readonly subSport: string | null;
  readonly market: string | null;
  readonly description: string | null;
  readonly stakeUsd: number | null;
  readonly toWinUsd: number | null;
  readonly placedAt: string | null;
  readonly writer: string | null;
  readonly rotation: string | null;
  /** Canonical period token (GAME/1H/2H/1Q..4Q/1P..3P/F5/OT) or null. */
  readonly period: string | null;
  /** Signed line (spread) / total value; null for moneyline & multi-leg. */
  readonly line: number | null;
  /** American odds price; null when unparseable or multi-leg. */
  readonly price: number | null;
}

export interface LedgerCustomerSubnet {
  readonly customerId: string;
  readonly subnet: string;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

function normalizePlacedAt(value: string | null): string | null {
  if (value === null) return null;
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)
    ? `${value.slice(0, 10)}T${value.slice(11)}`
    : value;
}

export function sportOfWagerDescription(desc: string | null): string | null {
  if (desc === null) return null;
  const m = desc.match(
    /(Basketball|Football|Hockey|Soccer|Baseball|Tennis|MMA|Boxing|Golf)/i,
  );
  return m ? m[1]![0]!.toUpperCase() + m[1]!.slice(1).toLowerCase() : null;
}

/**
 * Normalize a parser period label to the ledger's uppercase canonical
 * tokens. Empty/indeterminate (incl. live/in-play without a known period
 * and tennis sets, which have no token in this vocabulary) → null.
 * Hockey periods and baseball F5 are handled before the shared
 * `normalizeCanonicalPeriod` (which defaults unknown labels to "game").
 */
export function normalizeWagerPeriod(
  label: string | null | undefined,
): string | null {
  if (label == null || label.trim() === "") return null;
  const s = label.trim().toLowerCase();
  if (/\bset\b/.test(s)) return null;
  if (/\bf5\b|first 5|5th inning/.test(s)) return "F5";
  if (/1st period|period 1/.test(s)) return "1P";
  if (/2nd period|period 2/.test(s)) return "2P";
  if (/3rd period|period 3/.test(s)) return "3P";
  if (/overtime|\bot\b/.test(s)) return "OT";
  const canonical = normalizeCanonicalPeriod(label);
  if (canonical === "live") return null;
  return canonical.toUpperCase();
}

/**
 * Extract {period, line, price} from a ticket description via the shared
 * entity-aware market parser. Multi-leg tickets (parlay type, >1 wire
 * leg, or >1 rotation token) return all-null: a single line/price would
 * misrepresent a combo ticket.
 */
export function parseTicketFields(
  descriptionRaw: string | null,
  wagerType: string | null,
  hints: { readonly period?: string | null } = {},
): {
  readonly period: string | null;
  readonly line: number | null;
  readonly price: number | null;
} {
  const NONE = { period: null, line: null, price: null } as const;
  if (descriptionRaw === null || descriptionRaw.trim() === "") return NONE;
  const legs = splitWireLegs(descriptionRaw);
  // Strip HTML entities first: "&#189;" would otherwise count as rotation #189.
  const rotations =
    descriptionRaw.replace(/&#x?[0-9a-f]+;/gi, " ").match(/#\d+/g) ?? [];
  const isParlayType = (wagerType ?? "").trim().toUpperCase() === "P";
  if (isParlayType || legs.length !== 1 || rotations.length > 1) return NONE;
  let parsed: ReturnType<typeof parseBetMarket>;
  try {
    parsed = parseBetMarket(legs[0] ?? descriptionRaw, {
      ...(hints.period ? { period: hints.period } : {}),
    });
  } catch {
    return NONE;
  }
  return {
    period: normalizeWagerPeriod(
      parsed.periodLabel !== "" ? parsed.periodLabel : (hints.period ?? null),
    ),
    line: parsed.marketType === "moneyline" ? null : parsed.line,
    price:
      parsed.americanOdds === null ? null : Math.round(parsed.americanOdds),
  };
}

function cleanDescription(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/&#x0D;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
  return cleaned === "" ? null : cleaned;
}

/** Map one raw f402-bets.jsonl / LIST row. Login fields are never copied. */
export function mapStreamWager(
  row: Record<string, unknown>,
): LedgerWagerRow | null {
  const wagerIdRaw = row["WagerNumber"] ?? row["wagerNumber"];
  const wagerId =
    typeof wagerIdRaw === "number" || typeof wagerIdRaw === "string"
      ? String(wagerIdRaw).trim()
      : "";
  if (wagerId === "") return null;
  const description = cleanDescription(row["ShortDesc"] ?? row["shortDesc"]);
  const ticketFields = parseTicketFields(
    str(row["ShortDesc"] ?? row["shortDesc"]),
    str(row["WagerType"] ?? row["wagerType"]),
  );
  const segments = (description ?? "")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const marketSegment = segments.length >= 3 ? segments[2]! : null;
  const cents = (v: unknown): number | null => {
    const n = num(v);
    return n === null ? null : Math.round(n) / 100;
  };
  return {
    wagerId,
    customerId: str(row["CustomerID"] ?? row["customerId"]),
    agentId: str(row["AgentID"] ?? row["agentId"]),
    source: "live",
    sport: sportOfWagerDescription(description),
    subSport:
      segments.length >= 2 &&
      segments[0] !== description &&
      segments[1]!.length <= 40
        ? segments[1]!
        : null,
    market:
      marketSegment !== null && marketSegment.length <= 40
        ? marketSegment
        : str(row["WagerType"] ?? row["wagerType"]),
    description,
    stakeUsd: cents(row["AmountWagered"] ?? row["amountWagered"]),
    toWinUsd: cents(row["ToWinAmount"] ?? row["toWinAmount"]),
    placedAt: normalizePlacedAt(
      str(row["InsertDateTime"] ?? row["insertedAt"]),
    ),
    writer: str(row["TicketWriter"] ?? row["ticketWriter"]),
    rotation: description?.match(/#\d+/)?.[0] ?? null,
    period: ticketFields.period,
    line: ticketFields.line,
    price: ticketFields.price,
  };
}

/** Map one pending-capture game row (data/live-bets.json shape). */
export function mapPendingWagerRow(
  row: Record<string, unknown>,
): LedgerWagerRow | null {
  const wagerIdRaw =
    row["wagerNumber"] ?? row["ticketNumber"] ?? row["WagerNumber"];
  const wagerId =
    typeof wagerIdRaw === "number" || typeof wagerIdRaw === "string"
      ? String(wagerIdRaw).trim()
      : "";
  if (wagerId === "") return null;
  const cents = (v: unknown): number | null => {
    const n = num(v);
    return n === null ? null : Math.round(n) / 100;
  };
  const usd = (v: unknown): number | null => num(v);
  const ticketFields = parseTicketFields(
    str(row["description"] ?? row["ShortDesc"]),
    str(row["wagerType"] ?? row["WagerType"]),
    { period: str(row["period"]) },
  );
  return {
    wagerId,
    customerId: str(
      row["customerID"] ?? row["customerId"] ?? row["CustomerID"],
    ),
    agentId: str(row["AgentID"] ?? row["agentId"]),
    source: "pending",
    sport: str(row["sport"]),
    subSport: str(row["subSport"]),
    market: str(row["wagerType"] ?? row["market"]),
    description: cleanDescription(row["description"] ?? row["ShortDesc"]),
    stakeUsd:
      usd(row["riskUsd"]) ?? cents(row["wagered"] ?? row["AmountWagered"]),
    toWinUsd: usd(row["toWinUsd"]) ?? cents(row["toWin"] ?? row["ToWinAmount"]),
    placedAt: normalizePlacedAt(str(row["acceptedAt"] ?? row["placed_at"])),
    writer: str(row["writer"] ?? row["TicketWriter"]),
    rotation: str(row["rotation"]),
    period: ticketFields.period,
    line: ticketFields.line,
    price: ticketFields.price,
  };
}

/** Dedupe by wager id; live rows win over pending duplicates. */
export function dedupeLedgerWagers(
  streamRows: readonly LedgerWagerRow[],
  pendingRows: readonly LedgerWagerRow[],
): LedgerWagerRow[] {
  const byId = new Map<string, LedgerWagerRow>();
  for (const w of pendingRows) byId.set(w.wagerId, w);
  for (const w of streamRows) byId.set(w.wagerId, w);
  return [...byId.values()];
}

export interface RosterEntry {
  readonly customerId: string;
  readonly agentId: string | null;
}

export function buildLedgerCustomers(opts: {
  readonly roster: readonly RosterEntry[];
  readonly snapshot: CustomerPatternsSnapshot;
  readonly treeNodes: GraphTreeNodes | null;
}): {
  readonly customers: LedgerCustomerRow[];
  readonly subnets: LedgerCustomerSubnet[];
} {
  const patternById = new Map(
    opts.snapshot.rows.map((r) => [r.customerId.toUpperCase(), r]),
  );
  const subnets: LedgerCustomerSubnet[] = [];
  const customers: LedgerCustomerRow[] = [];
  const seen = new Set<string>();

  for (const entry of opts.roster) {
    const id = entry.customerId.trim();
    if (id === "" || id.toUpperCase().startsWith("SYNTH")) continue;
    const key = id.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const pattern = patternById.get(key);
    const agentId = entry.agentId ?? pattern?.agentId ?? null;
    const master = resolveMasterAgentId(
      opts.treeNodes,
      agentId,
      pattern?.masterAgentId ?? null,
    );
    customers.push({
      customerId: id,
      agentId,
      masterAgentId: master,
      venues: pattern?.venues ?? ["FANTASY_402"],
      styles: pattern?.styles ?? [],
      sharpAxisScore: pattern?.sharpAxisScore ?? null,
      volumeAxisScore: pattern?.volumeAxisScore ?? null,
      clvBps: pattern?.clvBps ?? null,
      betCount: pattern?.betCount ?? null,
      handleUsd: pattern?.handleUsd ?? null,
      netUsd: pattern?.netUsd ?? null,
      holdPct: pattern?.holdPct ?? null,
      liveSharePct: pattern?.liveSharePct ?? null,
      topSports: pattern?.topSports ?? [],
      topSubSports: pattern?.topSubSports ?? [],
      topMarkets: pattern?.topMarkets ?? [],
      ringClusterId: pattern?.ringClusterId ?? null,
      delaySec: pattern?.delaySec ?? null,
      lastBetAt: pattern?.lastBetAt ?? null,
    });
    for (const subnet of pattern?.ipSubnets ?? []) {
      const clamped = clampIpSubnet(subnet);
      if (clamped !== null) subnets.push({ customerId: id, subnet: clamped });
    }
  }

  // Pattern-only customers not in the roster projection still belong in
  // the ledger (they are real capture customers by construction).
  for (const row of opts.snapshot.rows) {
    const key = row.customerId.toUpperCase();
    if (seen.has(key) || key.startsWith("SYNTH")) continue;
    seen.add(key);
    const master = resolveMasterAgentId(
      opts.treeNodes,
      row.agentId,
      row.masterAgentId,
    );
    customers.push({
      customerId: row.customerId,
      agentId: row.agentId,
      masterAgentId: master,
      venues: row.venues,
      styles: row.styles,
      sharpAxisScore: row.sharpAxisScore,
      volumeAxisScore: row.volumeAxisScore,
      clvBps: row.clvBps,
      betCount: row.betCount,
      handleUsd: row.handleUsd,
      netUsd: row.netUsd,
      holdPct: row.holdPct,
      liveSharePct: row.liveSharePct,
      topSports: row.topSports,
      topSubSports: row.topSubSports,
      topMarkets: row.topMarkets,
      ringClusterId: row.ringClusterId,
      delaySec: row.delaySec,
      lastBetAt: row.lastBetAt,
    });
    for (const subnet of row.ipSubnets) {
      const clamped = clampIpSubnet(subnet);
      if (clamped !== null) {
        subnets.push({ customerId: row.customerId, subnet: clamped });
      }
    }
  }
  return { customers, subnets };
}

async function readJsonIfExists(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  return file.json();
}

async function loadRoster(): Promise<RosterEntry[]> {
  const projected = await readJsonIfExists(
    resolve(REPO_ROOT, "Scratch/agent-feed/roster.projected.json"),
  );
  const players = (projected as { players?: unknown })?.players;
  if (Array.isArray(players) && players.length > 0) {
    return players
      .map((p) => {
        const rec = p as Record<string, unknown>;
        return {
          customerId: str(rec["customerId"]) ?? "",
          agentId: str(rec["agent"]),
        };
      })
      .filter((r) => r.customerId !== "");
  }
  const roster = await readJsonIfExists(
    resolve(REPO_ROOT, "Scratch/agent-feed/customer-roster.json"),
  );
  const customers = (roster as { customers?: unknown })?.customers;
  if (Array.isArray(customers)) {
    return customers
      .map((p) => {
        const rec = p as Record<string, unknown>;
        return {
          customerId: str(rec["customerId"]) ?? "",
          agentId: str(rec["agentId"]),
        };
      })
      .filter((r) => r.customerId !== "");
  }
  throw new Error(
    "[ROSTER_MISSING] no Scratch/agent-feed roster projection found; recapture the agent-feed roster first",
  );
}

async function loadTreeNodes(): Promise<GraphTreeNodes | null> {
  try {
    const client = await R2S3Client.fromEnvOrSecrets();
    if (
      client !== null &&
      (await client.headEtag("agent-tree/latest.json")) !== null
    ) {
      const doc = JSON.parse(
        await client.file("agent-tree/latest.json").text(),
      ) as { nodes?: GraphTreeNodes };
      return doc.nodes ?? (doc as GraphTreeNodes);
    }
  } catch {
    // fall through to the local mirror
  }
  const local = await readJsonIfExists(
    resolve(REPO_ROOT, "data/agent-tree.json"),
  );
  const doc = local as { nodes?: GraphTreeNodes } | null;
  return doc?.nodes ?? (doc as GraphTreeNodes | null);
}

const STREAM_TAIL_BYTES = 32 * 1024 * 1024;

function parseStreamText(text: string): {
  mapped: LedgerWagerRow[];
  maxMs: number;
  minMs: number;
} {
  const mapped: LedgerWagerRow[] = [];
  let maxMs = 0;
  let minMs = Number.POSITIVE_INFINITY;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const raw = JSON.parse(line) as Record<string, unknown>;
      const wager = mapStreamWager(raw);
      if (wager === null) continue;
      mapped.push(wager);
      const ms = wager.placedAt ? Date.parse(wager.placedAt) : NaN;
      if (Number.isFinite(ms)) {
        if (ms > maxMs) maxMs = ms;
        if (ms < minMs) minMs = ms;
      }
    } catch {
      // skip malformed stream lines (incl. the partial first tail line)
    }
  }
  return { mapped, maxMs, minMs };
}

async function loadStreamWagers(windowDays: number): Promise<LedgerWagerRow[]> {
  const path = resolveF402BetsJsonlPath();
  const file = Bun.file(path);
  // Incremental ticks only need the recent window: read the tail first and
  // fall back to a full read only when the tail does not cover the window.
  const tailText =
    file.size <= STREAM_TAIL_BYTES
      ? await file.text()
      : await file.slice(file.size - STREAM_TAIL_BYTES).text();
  let parsed = parseStreamText(tailText);
  const cutoffMs = parsed.maxMs - windowDays * 24 * 60 * 60 * 1000;
  if (file.size > STREAM_TAIL_BYTES && parsed.minMs > cutoffMs) {
    parsed = parseStreamText(await file.text());
  }
  const finalCutoffMs = parsed.maxMs - windowDays * 24 * 60 * 60 * 1000;
  const byId = new Map<string, LedgerWagerRow>();
  for (const wager of parsed.mapped) {
    const ms = wager.placedAt ? Date.parse(wager.placedAt) : NaN;
    if (Number.isFinite(ms) && ms < finalCutoffMs) continue;
    byId.set(wager.wagerId, wager);
  }
  return [...byId.values()];
}

async function loadPendingWagers(): Promise<LedgerWagerRow[]> {
  const raw = await readJsonIfExists(resolve(REPO_ROOT, "data/live-bets.json"));
  const doc = raw as { games?: unknown; rows?: unknown } | null;
  const games = Array.isArray(doc?.games)
    ? doc.games
    : Array.isArray(doc?.rows)
      ? doc.rows
      : [];
  const out: LedgerWagerRow[] = [];
  for (const g of games) {
    const mapped = mapPendingWagerRow(g as Record<string, unknown>);
    if (mapped !== null) out.push(mapped);
  }
  return out;
}

async function resolveLedgerToken(): Promise<string | null> {
  const fromEnv = process.env["LEDGER_WRITE_TOKEN"]?.trim();
  if (fromEnv) return fromEnv;
  try {
    const v = await getSecretBounded(
      Bun.secrets,
      { service: "bookdeskops-mcp", name: "LEDGER_WRITE_TOKEN" },
      5_000,
    );
    const trimmed = v?.trim() ?? "";
    return trimmed === "" ? null : trimmed;
  } catch {
    return null;
  }
}

/** `--window-days=N` and `--window-days N` forms; default 7. NaN if invalid. */
export function parseLedgerWindowDays(
  args: readonly string[],
  fallback = 7,
): number {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith("--window-days=")) {
      return Number(arg.slice("--window-days=".length));
    }
    if (arg === "--window-days") {
      return Number(args[i + 1]);
    }
  }
  return fallback;
}

export async function buildLedgerPayload(
  opts: {
    readonly windowDays?: number;
    /** Incremental tick: skip roster/snapshot loads and customer upserts. */
    readonly wagersOnly?: boolean;
  } = {},
): Promise<{
  readonly customers: LedgerCustomerRow[];
  readonly subnets: LedgerCustomerSubnet[];
  readonly wagers: LedgerWagerRow[];
  readonly streamCount: number;
  readonly pendingCount: number;
}> {
  if (opts.wagersOnly === true) {
    const [streamWagers, pendingWagers] = await Promise.all([
      loadStreamWagers(opts.windowDays ?? 1),
      loadPendingWagers(),
    ]);
    const wagers = dedupeLedgerWagers(streamWagers, pendingWagers);
    return {
      // Stub rows so brand-new wager customers are searchable by id/agent
      // within one tick; enrichment arrives with the next full run.
      customers: buildStubCustomers(wagers),
      subnets: [],
      wagers,
      streamCount: streamWagers.length,
      pendingCount: pendingWagers.length,
    };
  }
  const [roster, treeNodes, sources, streamWagers, pendingWagers] =
    await Promise.all([
      loadRoster(),
      loadTreeNodes(),
      loadCustomerPatternSources(),
      loadStreamWagers(opts.windowDays ?? 7),
      loadPendingWagers(),
    ]);
  const snapshot = buildCustomerPatternsSnapshot(sources, {
    windowDays: 30,
    generatedAt: new Date().toISOString(),
  });
  const { customers, subnets } = buildLedgerCustomers({
    roster,
    snapshot,
    treeNodes,
  });
  const wagers = dedupeLedgerWagers(streamWagers, pendingWagers);
  return {
    customers,
    subnets,
    wagers,
    streamCount: streamWagers.length,
    pendingCount: pendingWagers.length,
  };
}

/**
 * Minimal stub rows for wager-only ticks: a customer seen only in the
 * wager stream still becomes searchable by id/agent immediately (the DO
 * upsert COALESCEs enrichment fields, so stubs never erase pattern data).
 * All measured fields stay null — honest absence, not zeros.
 */
export function buildStubCustomers(
  wagers: readonly LedgerWagerRow[],
): LedgerCustomerRow[] {
  const byId = new Map<string, LedgerCustomerRow>();
  for (const w of wagers) {
    const rawId = w.customerId?.trim() ?? "";
    if (rawId === "" || rawId.toUpperCase().startsWith("SYNTH")) continue;
    const key = rawId.toUpperCase();
    const existing = byId.get(key);
    if (existing) continue;
    byId.set(key, {
      customerId: rawId,
      agentId: w.agentId,
      masterAgentId: null,
      venues: [],
      styles: [],
      sharpAxisScore: null,
      volumeAxisScore: null,
      clvBps: null,
      betCount: null,
      handleUsd: null,
      netUsd: null,
      holdPct: null,
      liveSharePct: null,
      topSports: [],
      topSubSports: [],
      topMarkets: [],
      ringClusterId: null,
      delaySec: null,
      lastBetAt: null,
    });
  }
  return [...byId.values()].sort((a, b) =>
    a.customerId.localeCompare(b.customerId),
  );
}

/**
 * POST one ledger batch and REQUIRE an explicit `{ok:true}` acknowledgement.
 * An HTTP 200 with an HTML body (e.g. a mis-scoped Cloudflare Access
 * sign-in page intercepting the path) is a failure, never a silent success.
 */
export async function postLedgerBatch(
  token: string,
  body: Record<string, unknown>,
  opts: {
    readonly endpoint?: string;
    readonly fetchImpl?: typeof fetch;
  } = {},
): Promise<
  { readonly ok: true; readonly stats?: unknown } & Record<string, unknown>
> {
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(opts.endpoint ?? LEDGER_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `ledger upsert failed HTTP ${res.status}: ${text.slice(0, 300)}`,
    );
  }
  let json: { ok?: unknown; stats?: unknown } | null = null;
  try {
    json = JSON.parse(text) as { ok?: unknown; stats?: unknown };
  } catch {
    json = null;
  }
  if (json === null || json.ok !== true) {
    throw new Error(
      `ledger upsert not acknowledged (HTTP ${res.status}, possible Access HTML intercept): ${text.slice(0, 300)}`,
    );
  }
  return json as { ok: true; stats?: unknown } & Record<string, unknown>;
}

const LEDGER_PRUNE_URL =
  process.env["BOOK_LEDGER_PRUNE_URL"]?.trim() ||
  LEDGER_URL.replace(/\/upsert$/, "/prune");

/** `--flag=N` and `--flag N` forms; NaN when invalid (caller validates). */
export function parseIntFlag(
  args: readonly string[],
  flag: string,
  fallback: number,
): number {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith(`${flag}=`)) return Number(arg.slice(flag.length + 1));
    if (arg === flag) return Number(args[i + 1]);
  }
  return fallback;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const wagersOnly = args.includes("--wagers-only");
  const full = args.includes("--full");
  const windowDays = parseLedgerWindowDays(args, wagersOnly ? 1 : 7);
  if (!Number.isInteger(windowDays) || windowDays <= 0) {
    console.error("error: --window-days must be a positive integer");
    process.exit(2);
  }
  const pruneOnly = args.includes("--prune-only");
  const wagerRetentionDays = parseIntFlag(args, "--wager-retention-days", 30);
  const stubRetentionDays = parseIntFlag(args, "--stub-retention-days", 90);
  if (
    !Number.isInteger(wagerRetentionDays) ||
    wagerRetentionDays < 7 ||
    wagerRetentionDays > 365 ||
    !Number.isInteger(stubRetentionDays) ||
    stubRetentionDays < 30 ||
    stubRetentionDays > 720
  ) {
    console.error(
      "error: retention out of range (wagers 7..365d, stubs 30..720d)",
    );
    process.exit(2);
  }
  try {
    if (pruneOnly) {
      if (dryRun) {
        console.log(
          JSON.stringify(
            {
              mode: "dry-run",
              pruneOnly: true,
              wagerRetentionDays,
              stubRetentionDays,
            },
            null,
            2,
          ),
        );
        return;
      }
      const pruneToken = await resolveLedgerToken();
      if (pruneToken === null) {
        throw new Error(
          "LEDGER_WRITE_TOKEN unresolved (env LEDGER_WRITE_TOKEN unset and Bun.secrets bookdeskops-mcp/LEDGER_WRITE_TOKEN unavailable)",
        );
      }
      const pruneResult = await postLedgerBatch(
        pruneToken,
        { wagerRetentionDays, stubRetentionDays },
        { endpoint: LEDGER_PRUNE_URL },
      );
      console.log(
        JSON.stringify(
          {
            mode: "prune-only",
            wagerRetentionDays,
            stubRetentionDays,
            wagersDeleted: pruneResult["wagersDeleted"] ?? null,
            stubCustomersDeleted: pruneResult["stubCustomersDeleted"] ?? null,
            stats: pruneResult["stats"] ?? null,
          },
          null,
          2,
        ),
      );
      return;
    }
    const payload = await buildLedgerPayload({
      windowDays,
      wagersOnly: wagersOnly && !full,
    });
    const summary = {
      mode: dryRun ? "dry-run" : "publish",
      wagersOnly: wagersOnly && !full,
      windowDays,
      customers: payload.customers.length,
      subnets: payload.subnets.length,
      wagers: payload.wagers.length,
      streamWagers: payload.streamCount,
      pendingWagers: payload.pendingCount,
      liveWagers: payload.wagers.filter((w) => w.source === "live").length,
      pendingWagersInLedger: payload.wagers.filter(
        (w) => w.source === "pending",
      ).length,
      fillRates: {
        period:
          payload.wagers.length === 0
            ? 0
            : payload.wagers.filter((w) => w.period !== null).length /
              payload.wagers.length,
        line:
          payload.wagers.length === 0
            ? 0
            : payload.wagers.filter((w) => w.line !== null).length /
              payload.wagers.length,
        price:
          payload.wagers.length === 0
            ? 0
            : payload.wagers.filter((w) => w.price !== null).length /
              payload.wagers.length,
      },
    };
    if (dryRun) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    const token = await resolveLedgerToken();
    if (token === null) {
      throw new Error(
        "LEDGER_WRITE_TOKEN unresolved (env LEDGER_WRITE_TOKEN unset and Bun.secrets bookdeskops-mcp/LEDGER_WRITE_TOKEN unavailable)",
      );
    }
    const batchId = crypto.randomUUID();
    let customerBatches = 0;
    for (let i = 0; i < payload.customers.length; i += BATCH_SIZE) {
      const slice = payload.customers.slice(i, i + BATCH_SIZE);
      const ids = new Set(slice.map((c) => c.customerId.toUpperCase()));
      const sliceSubnets = payload.subnets.filter((s) =>
        ids.has(s.customerId.toUpperCase()),
      );
      await postLedgerBatch(token, {
        batchId,
        customers: slice,
        subnets: sliceSubnets,
        wagers: [],
      });
      customerBatches += 1;
    }
    let wagerBatches = 0;
    for (let i = 0; i < payload.wagers.length; i += BATCH_SIZE) {
      await postLedgerBatch(token, {
        batchId,
        customers: [],
        subnets: [],
        wagers: payload.wagers.slice(i, i + BATCH_SIZE),
      });
      wagerBatches += 1;
    }
    // Retention pruning rides along on full runs only (the 15-minute
    // wagers-only tick never prunes). Fail-soft: upserts already landed.
    let prune: Record<string, unknown> | null = null;
    if (!wagersOnly || full) {
      try {
        const pruneResult = await postLedgerBatch(
          token,
          { wagerRetentionDays, stubRetentionDays },
          { endpoint: LEDGER_PRUNE_URL },
        );
        prune = {
          wagersDeleted: pruneResult["wagersDeleted"] ?? null,
          stubCustomersDeleted: pruneResult["stubCustomersDeleted"] ?? null,
        };
      } catch (err) {
        prune = {
          error: (err instanceof Error ? err.message : String(err)).slice(
            0,
            300,
          ),
        };
        console.error(
          JSON.stringify({
            event: "book_ledger_prune_warning",
            error: String(err instanceof Error ? err.message : err).slice(
              0,
              300,
            ),
          }),
        );
      }
    }
    console.log(
      JSON.stringify(
        { ...summary, batchId, customerBatches, wagerBatches, prune },
        null,
        2,
      ),
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
