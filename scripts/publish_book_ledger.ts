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
import { SPORT_CATEGORIES } from "../lib/sport_taxonomy.ts";
import { resolveF402BetsJsonlPath } from "../lib/f402_bets_corpus_path.ts";
import { normalizeCanonicalPeriod } from "../lib/leg_taxonomy.ts";
import { splitWireLegs } from "../lib/wager_composition.ts";
import { R2S3Client } from "../lib/r2_s3_client.ts";
import {
  verifyGradingReceipt,
  type GradingReceipt,
} from "../lib/ledger_report.ts";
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
  /** Canonical period token (GAME/1H/2H/1Q..4Q/1P..3P/F5/S1../OT/MULTI) or null. */
  readonly period: string | null;
  /** Signed line (spread) / total value; null for moneyline & multi-leg. */
  readonly line: number | null;
  /** American odds price (explicit, EV, or implied); null when unknowable. */
  readonly price: number | null;
  readonly wagerType: string | null;
  readonly legCount: number | null;
  readonly isLive: number | null;
  readonly rotNum: number | null;
  /** Normalized selection identity for copy-pair detection (lowercased tail). */
  readonly selectionKey: string | null;
  /** Fine market breakdown beyond the wire type letter and raw segment. */
  readonly marketType: string | null;
  readonly subjectKind: string | null;
  readonly statLabel: string | null;
  readonly sideKind: string | null;
  /** Competition label from the structured sport prefix ("Top Soccer"); null when absent. */
  readonly leagueLabel: string | null;
  /** Matchup/pick names ("Slovan Bratislava vs Shakhtar Donetsk (Ukr)"); null when unknown. */
  readonly eventLabel: string | null;
  readonly venue: string | null;
  /** Graded outcome when a verified grading source joins by wager id. */
  readonly status: string;
  readonly netUsd: number | null;
  readonly gradedAt: string | null;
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
  if (value === null || value.length > 64) return null;
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)
    ? `${value.slice(0, 10)}T${value.slice(11)}`
    : value;
}

const SPORT_CATEGORY_PATTERNS: ReadonlyArray<{
  readonly category: string;
  readonly pattern: RegExp;
}> = [...SPORT_CATEGORIES]
  .filter((c) => c !== "Other")
  .sort((a, b) => b.length - a.length)
  .map((cat) => ({
    category: cat,
    pattern: new RegExp(
      `\\b${cat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
      "i",
    ),
  }));

export function sportOfWagerDescription(desc: string | null): string | null {
  if (desc === null) return null;
  // Sport words live at the head of a description; bound the scan so
  // oversized capture text cannot smuggle a late sport word into the label.
  const head = desc.slice(0, 4096);
  if (/\bmma\b/i.test(head)) return "Martial Arts";
  for (const { category, pattern } of SPORT_CATEGORY_PATTERNS) {
    if (pattern.test(head)) return category;
  }
  return null;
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
  const setMatch =
    s.match(/set\s*(\d)/) ?? s.match(/(\d)(?:st|nd|rd|th)?\s*set/);
  if (setMatch) return `S${setMatch[1]}`;
  const qtrMatch = s.match(/(\d)(?:st|nd|rd|th)?\s*qtr/);
  if (qtrMatch) return `${qtrMatch[1]}Q`;
  if (/\bf5\b|first 5|1st 5|5th inning/.test(s)) return "F5";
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
export interface TicketFields {
  readonly period: string | null;
  readonly line: number | null;
  readonly price: number | null;
  readonly legCount: number | null;
  readonly isLive: number | null;
  readonly rotNum: number | null;
  /** Canonical parser sport category, or null when unrecognised/multi-leg. */
  readonly sport: string | null;
}

interface ExtractedTicketFields {
  readonly fields: TicketFields;
  /** Shared parser result when the description reached `parseBetMarket`. */
  readonly parsed: ReturnType<typeof parseBetMarket> | null;
}

function extractTicketFields(
  descriptionRaw: string | null,
  wagerType: string | null,
  hints: {
    readonly period?: string | null;
    readonly writer?: string | null;
  } = {},
): ExtractedTicketFields {
  const writerIsLive =
    (hints.writer ?? "").trim().toUpperCase() === "GSLIVE" ? 1 : 0;
  if (
    descriptionRaw !== null &&
    descriptionRaw.length > MAX_DESCRIPTION_PARSE_CHARS
  ) {
    return {
      fields: {
        period: null,
        line: null,
        price: null,
        legCount: null,
        isLive: writerIsLive,
        rotNum: null,
        sport: null,
      },
      parsed: null,
    };
  }
  const trimmed = descriptionRaw === null ? "" : descriptionRaw.trim();
  const legs = descriptionRaw === null ? [] : splitWireLegs(descriptionRaw);
  // Strip HTML entities first: "&#189;" would otherwise count as rotation #189.
  const rotations =
    descriptionRaw === null || !descriptionRaw.includes("#")
      ? []
      : (descriptionRaw.replace(/&#x?[0-9a-f]+;/gi, " ").match(/#\d+/g) ?? []);
  const legCount =
    trimmed === "" ? null : Math.max(legs.length, rotations.length, 1);
  if (descriptionRaw === null || trimmed === "") {
    return {
      fields: {
        period: null,
        line: null,
        price: null,
        legCount,
        isLive: null,
        rotNum: null,
        sport: null,
      },
      parsed: null,
    };
  }
  const isParlayType = (wagerType ?? "").trim().toUpperCase() === "P";
  if (isParlayType || legs.length !== 1 || rotations.length > 1) {
    return {
      fields: {
        period: "MULTI",
        line: null,
        price: null,
        legCount,
        isLive: writerIsLive,
        rotNum: null,
        sport: null,
      },
      parsed: null,
    };
  }
  const firstRotation = rotations[0] ? Number(rotations[0].slice(1)) : null;
  let parsed: ReturnType<typeof parseBetMarket>;
  try {
    parsed = parseBetMarket(
      legs[0] ?? descriptionRaw,
      hints.period ? { period: hints.period } : {},
    );
  } catch {
    // ignore: fail-closed fallback return ({ fields: { period: normalizeWagerPeriod(hints.p) when the guarded operation throws
    return {
      fields: {
        period:
          normalizeWagerPeriod(hints.period ?? null) ??
          (writerIsLive === 1 ? null : "GAME"),
        line: null,
        price: null,
        legCount,
        isLive: writerIsLive,
        rotNum: firstRotation,
        sport: null,
      },
      parsed: null,
    };
  }
  const explicitPeriod =
    normalizeWagerPeriod(
      parsed.periodLabel !== "" ? parsed.periodLabel : null,
    ) ?? normalizeWagerPeriod(hints.period ?? null);
  // Single-leg bets with no period token are full-game unless the ticket
  // is live-in-play (GSLIVE writer or parser-flagged), where the period
  // is genuinely unknown.
  const period =
    explicitPeriod ?? (parsed.isLive || writerIsLive === 1 ? null : "GAME");
  let price =
    parsed.americanOdds === null ? null : Math.round(parsed.americanOdds);
  if (price === null && /\bEVEN\b|\bEV\b/i.test(legs[0] ?? descriptionRaw)) {
    price = 100;
  }
  return {
    fields: {
      period,
      line: parsed.marketType === "moneyline" ? null : parsed.line,
      price,
      legCount,
      isLive: writerIsLive === 1 || parsed.isLive ? 1 : 0,
      rotNum: parsed.rotationNumber ?? firstRotation,
      sport: parsed.sport === "" ? null : parsed.sport,
    },
    parsed,
  };
}

export function parseTicketFields(
  descriptionRaw: string | null,
  wagerType: string | null,
  hints: {
    readonly period?: string | null;
    readonly writer?: string | null;
  } = {},
): TicketFields {
  return extractTicketFields(descriptionRaw, wagerType, hints).fields;
}

/**
 * Exact implied American odds from stake/to-win when no explicit price
 * token exists (including multi-leg tickets, whose price would otherwise
 * be null). Bounded to sane odds; null when stake/to-win are not both
 * positive or the implied price is out of range.
 */
export function impliedAmericanOdds(
  stakeUsd: number | null,
  toWinUsd: number | null,
): number | null {
  if (stakeUsd === null || toWinUsd === null) return null;
  if (!(stakeUsd > 0) || !(toWinUsd > 0)) return null;
  const implied =
    toWinUsd >= stakeUsd
      ? Math.round((toWinUsd / stakeUsd) * 100)
      : -Math.round((stakeUsd / toWinUsd) * 100);
  return implied >= -100000 && implied <= 100000 ? implied : null;
}

function cleanDescription(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.includes("&#") ? raw.replace(/&#x0D;/gi, " ") : raw;
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (cleaned.length > 240) cleaned = cleaned.slice(0, 240);
  return cleaned === "" ? null : cleaned;
}

export interface StructuredSegments {
  /** Sport prefix before " - " in the head segment, code token stripped. */
  readonly sportPrefix: string | null;
  /** Event text after " - "; may contain " / " player pairs (doubles). */
  readonly eventText: string;
  /** Period segment text ("Match", "1st Half", …) or null when absent. */
  readonly periodSegment: string | null;
  /** Market segment (segment after the period, or after the head). */
  readonly marketSegment: string;
  /** Selection segment remainder (pick, side, line, price). */
  readonly selectionSegment: string;
  /** Index of the period segment: -1 none, 1 normal, >1 shifted (doubles). */
  readonly periodIdx: number;
}

const PERIOD_SEGMENT_RE =
  /^(?:1st|2nd|3rd|4th)\s+(?:half|quarter|period|inning|set)\b|^(?:game|full\s+game|match(?:\s*\(.*?\))?|reg(?:ulation)?\s*time|regular\s*time|overtime|tournament|race)\b|^(?:f5|first\s+5)\b/i;

/**
 * The single segmentation grammar for structured descriptions
 * ("<code> <Sport> - <Event> / <Period?> / <Market> / <Selection>").
 * Segments are located by anchoring on the period segment's vocabulary,
 * never by blind index: bare "/" appears inside names (Bodo/Glimt) and
 * doubles pairs carry extra " / " pieces in the head, both of which shift
 * naive indexing. Returns null for non-structured descriptions (compact
 * rotation rows, no " - " head, fewer than 3 parts).
 */
function parseStructuredSegmentsFromClean(
  cleanInput: string | null,
): StructuredSegments | null {
  if (cleanInput === null || cleanInput.trim() === "") return null;
  const clean = cleanInput;
  const parts = clean
    .split(" / ")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (parts.length < 3) return null;
  const head = (parts[0] ?? "")
    .replace(/^[A-Z]\.(?:G?\d+)?\s+/i, "")
    .replace(/^[A-Z]:/i, "")
    .replace(/^G\d+\s+/i, "")
    .trim();
  const dash = head.indexOf(" - ");
  if (dash <= 0) return null;
  const sportPrefix = head.slice(0, dash).trim();
  const eventHead = head.slice(dash + 3).trim();
  const periodIdx = parts.findIndex(
    (s, i) => i >= 1 && PERIOD_SEGMENT_RE.test(s),
  );
  if (periodIdx >= 1) {
    return {
      sportPrefix: sportPrefix === "" ? null : sportPrefix,
      eventText: [eventHead, ...parts.slice(1, periodIdx)].join(" / "),
      periodSegment: parts[periodIdx]!,
      marketSegment: parts[periodIdx + 1] ?? "",
      selectionSegment: parts.slice(periodIdx + 2).join(" / "),
      periodIdx,
    };
  }
  return {
    sportPrefix: sportPrefix === "" ? null : sportPrefix,
    eventText: eventHead,
    periodSegment: null,
    marketSegment: parts[1] ?? "",
    selectionSegment: parts.slice(2).join(" / "),
    periodIdx: -1,
  };
}

export function parseStructuredSegments(
  descriptionRaw: string | null,
): StructuredSegments | null {
  if (descriptionRaw === null || descriptionRaw.trim() === "") return null;
  return parseStructuredSegmentsFromClean(cleanDescription(descriptionRaw));
}

/**
 * Normalized selection identity shared by copy-detection: structured rows
 * key on the trailing market/selection segments, compact rows on the text
 * after the rotation token. Lowercased, entity-stripped, whitespace-folded.
 */
export function selectionKeyFromDescription(
  desc: string | null,
): string | null {
  if (desc === null || desc.length > MAX_DESCRIPTION_PARSE_CHARS) return null;
  let cleaned = desc;
  if (cleaned.includes("&")) {
    cleaned = cleaned
      .replace(/&#x0D;/gi, " ")
      .replace(/&#189;/gi, "½")
      .replace(/&#x?[0-9a-f]+;/gi, " ");
  }
  const clean = cleaned.replace(/\s+/g, " ").trim().toLowerCase();
  if (clean === "") return null;
  const rawParts = clean.split("/");
  const parts: string[] = [];
  for (const part of rawParts) {
    const trimmedPart = part.trim();
    if (trimmedPart !== "") parts.push(trimmedPart);
  }
  if (parts.length >= 3) return parts.slice(2).join("/").slice(0, 512);
  const m = clean.match(/#\d+\s+(.+)$/);
  return (m ? m[1]! : clean).slice(0, 240);
}

export interface WagerMarketBreakdown {
  /** moneyline|spread|total|team_total|player_prop|prop|multi, or null when unclassified. */
  readonly marketType: string | null;
  /** player|team|event, or null when unclassified/multi. */
  readonly subjectKind: string | null;
  /** Normalized stat phrase ("tackles", "throw-ins", "points"); null for game totals/spreads/ML. */
  readonly statLabel: string | null;
  /** over|under|pick, or null when unclassified/multi. */
  readonly sideKind: string | null;
  /** Parser event label: "Team A vs Team B" matchup, or pick team on compact rows. */
  readonly eventLabel: string | null;
}

/** Fail-closed bound on raw description text handed to the shared parser. */
export const MAX_DESCRIPTION_PARSE_CHARS = 8192;
/** Event labels longer than this are not trustworthy matchup names. */
export const MAX_EVENT_LABEL_CHARS = 160;

const EMPTY_BREAKDOWN: WagerMarketBreakdown = {
  marketType: null,
  subjectKind: null,
  statLabel: null,
  sideKind: null,
  eventLabel: null,
};

function subjectKindForMarketType(marketType: string): string | null {
  switch (marketType) {
    case "player_prop":
      return "player";
    case "team_total":
    case "spread":
    case "moneyline":
      return "team";
    case "total":
    case "prop":
      return "event";
    default:
      return null;
  }
}

/**
 * Break a wager past the wire type letter (S/M/L/P) and the raw market
 * segment into marketType × subjectKind × statLabel × sideKind.
 *
 * The shared parser mislabels structured GSBUILDER stat props: a team stat
 * total ("Slovan Bratislava total tackles / Over 16.5") reads as a plain
 * "total", and a player stat prop ("Total Points / Collin Sexton Over 13.5")
 * reads as "team_total". For structured rows this classifier re-derives the
 * subject from the market/selection segments: a market segment prefixed by
 * one of the event teams is a team total, a named non-team subject on an
 * O/U stat market is a player prop, and a bare stat market is an event
 * total. Unclassified rows stay all-null (never guessed).
 */
function classifyWagerMarketEarly(
  descriptionRaw: string | null,
  wagerTypeRaw: string | null,
  legCount: number | null,
): WagerMarketBreakdown | null {
  if (descriptionRaw === null || descriptionRaw.trim() === "") {
    return EMPTY_BREAKDOWN;
  }
  if (
    (wagerTypeRaw ?? "").trim().toUpperCase() === "P" ||
    (legCount !== null && legCount > 1)
  ) {
    return { ...EMPTY_BREAKDOWN, marketType: "multi" };
  }
  // Fail-closed input bound: the shared parser runs on the raw description
  // (callers may pass uncapped capture text); oversized input is untrusted
  // garbage for segmentation purposes and classifies as unknown.
  if (descriptionRaw.length > MAX_DESCRIPTION_PARSE_CHARS) {
    return EMPTY_BREAKDOWN;
  }
  return null;
}

function classifyWagerMarketCore(
  parsed: ReturnType<typeof parseBetMarket>,
  clean: string,
  parsedSeg: StructuredSegments | null,
): WagerMarketBreakdown {
  if (parsed.marketType === "other") return EMPTY_BREAKDOWN;

  const sideKind =
    parsed.side === "over" || parsed.side === "under"
      ? parsed.side
      : parsed.side !== null
        ? "pick"
        : null;
  // Segment leakage (tennis doubles slashes shift the parser's segments)
  // produces labels containing the segment separator; those are not names.
  // Oversized labels are likewise not matchup names we can group on.
  const eventLabel =
    parsed.eventLabel !== "" &&
    parsed.eventLabel.length <= MAX_EVENT_LABEL_CHARS &&
    !parsed.eventLabel.includes(" / ")
      ? parsed.eventLabel
      : null;

  let statLabel: string | null = null;
  if (parsedSeg !== null) {
    const periodIdx = parsedSeg.periodIdx;
    const marketSeg = parsedSeg.marketSegment;
    const selectionSeg = parsedSeg.selectionSegment;
    const marketLower = marketSeg.toLowerCase();
    const genericMarket =
      /spread|handicap|winner|money\s*line|run\s*line|puck\s*line/.test(
        marketLower,
      );
    const teamPrefix = (parsed.teams ?? []).find((t) =>
      marketLower.startsWith(`${t.toLowerCase()} `),
    );
    let statRaw = marketSeg;
    if (teamPrefix !== undefined) {
      statRaw = marketSeg.slice(teamPrefix.length).trim();
    }
    statRaw = statRaw
      .replace(/^total(?:\s+|$)/i, "")
      .replace(/^player(?:\s+|$)/i, "")
      .replace(/\s+/g, " ")
      .trim();
    const teamWord = /^team\s+/i.test(statRaw);
    if (teamWord) statRaw = statRaw.replace(/^team\s+/i, "");
    statRaw = statRaw.replace(/\s+/g, " ").trim().toLowerCase();
    statLabel =
      statRaw === "" ||
      statRaw === "total" ||
      genericMarket ||
      statRaw.length > 48
        ? null
        : statRaw;

    const selSubject = selectionSeg
      .replace(/^(?:over|under)\s+.*$/i, "")
      .replace(/\s+(?:over|under)\s+.*$/i, "")
      .replace(/[-+]\d+(?:\.\d+)?\s*$/, "")
      .trim();
    const selIsNonTeamSubject =
      selSubject !== "" &&
      !(parsed.teams ?? []).some(
        (t) => t.toLowerCase() === selSubject.toLowerCase(),
      ) &&
      /(?:over|under)\s+[-+]?[\d.]/i.test(selectionSeg);

    let marketType = parsed.marketType;
    let subjectKind = subjectKindForMarketType(parsed.marketType);
    if (/\bplayer\b/i.test(marketSeg) || parsed.playerName !== null) {
      marketType = "player_prop";
      subjectKind = "player";
    } else if (
      (teamPrefix !== undefined || teamWord) &&
      (sideKind === "over" || sideKind === "under")
    ) {
      marketType = "team_total";
      subjectKind = "team";
    } else if (selIsNonTeamSubject && statLabel !== null && !genericMarket) {
      marketType = "player_prop";
      subjectKind = "player";
    } else if (
      statLabel !== null &&
      (sideKind === "over" || sideKind === "under")
    ) {
      marketType = "total";
      subjectKind = "event";
    }
    if (marketType === "spread" || marketType === "moneyline") {
      statLabel = null;
    }
    return {
      marketType,
      subjectKind,
      statLabel,
      sideKind,
      // Shifted segments (period past index 1, e.g. tennis doubles names)
      // make the parser event label a single player, not the matchup.
      eventLabel: periodIdx > 1 ? null : eventLabel,
    };
  }

  // Compact rows: only player props carry a stat, as "Player/Stat O|U <line>".
  // Anchored on the parser's player name so game-total slash picks
  // ("Bulls/Magic O 108") and spread slashes never leak in as fake stats.
  if (parsed.marketType === "player_prop" && parsed.playerName !== null) {
    const idx = clean
      .toLowerCase()
      .indexOf(`${parsed.playerName.toLowerCase()}/`);
    if (idx >= 0) {
      const rest = clean.slice(idx + parsed.playerName.length + 1);
      const m = rest.match(/^([^/]*?)\s+(?:O|U|Over|Under)\b/i);
      if (m) {
        const s = m[1]!
          .replace(/^total(?:\s+|$)/i, "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        // Matchup text leaking through the slash (doubles names) is not a stat.
        statLabel =
          s === "" ||
          s === "total" ||
          s.length > 48 ||
          /\bvs\.?\b/.test(s) ||
          (s.match(/ /g)?.length ?? 0) >= 4
            ? null
            : s;
      }
    }
  }
  return {
    marketType: parsed.marketType,
    subjectKind: subjectKindForMarketType(parsed.marketType),
    statLabel,
    sideKind,
    eventLabel,
  };
}

function classifyWagerMarketFromExtraction(
  descriptionRaw: string | null,
  wagerTypeRaw: string | null,
  legCount: number | null,
  parsed: ReturnType<typeof parseBetMarket> | null,
  clean: string | null,
  parsedSeg: StructuredSegments | null,
): WagerMarketBreakdown {
  const early = classifyWagerMarketEarly(
    descriptionRaw,
    wagerTypeRaw,
    legCount,
  );
  if (early !== null) return early;
  if (parsed === null) return EMPTY_BREAKDOWN;
  return classifyWagerMarketCore(parsed, clean ?? "", parsedSeg);
}

export function classifyWagerMarket(
  descriptionRaw: string | null,
  wagerTypeRaw: string | null,
  legCount: number | null = null,
): WagerMarketBreakdown {
  const early = classifyWagerMarketEarly(
    descriptionRaw,
    wagerTypeRaw,
    legCount,
  );
  if (early !== null) return early;
  const raw = descriptionRaw ?? "";
  let parsed: ReturnType<typeof parseBetMarket>;
  try {
    parsed = parseBetMarket(raw);
  } catch {
    // ignore: fail-closed fallback return (EMPTY_BREAKDOWN) when the guarded operation throws
    return EMPTY_BREAKDOWN;
  }
  const clean = cleanDescription(raw) ?? "";
  const parsedSeg = parseStructuredSegmentsFromClean(clean);
  return classifyWagerMarketCore(parsed, clean, parsedSeg);
}

export interface BreakdownFields {
  readonly period: string | null;
  readonly marketType: string | null;
  readonly subjectKind: string | null;
  readonly statLabel: string | null;
  readonly sideKind: string | null;
  readonly leagueLabel: string | null;
  readonly eventLabel: string | null;
}

/**
 * Non-null fill rates for period + breakdown fields, for publisher summary
 * observability. Empty input reports 0 rates (same convention as fillRates).
 */
export function computeBreakdownFillRates(rows: readonly BreakdownFields[]): {
  readonly period: number;
  readonly marketType: number;
  readonly subjectKind: number;
  readonly statLabel: number;
  readonly sideKind: number;
  readonly leagueLabel: number;
  readonly eventLabel: number;
} {
  const rate = (pick: (r: BreakdownFields) => string | null): number =>
    rows.length === 0
      ? 0
      : rows.filter((r) => pick(r) !== null).length / rows.length;
  return {
    period: rate((r) => r.period),
    marketType: rate((r) => r.marketType),
    subjectKind: rate((r) => r.subjectKind),
    statLabel: rate((r) => r.statLabel),
    sideKind: rate((r) => r.sideKind),
    leagueLabel: rate((r) => r.leagueLabel),
    eventLabel: rate((r) => r.eventLabel),
  };
}

/**
 * Competition label carried by structured descriptions: the sport prefix
 * before " - " in the "A vs B" head segment ("Top Soccer", "Football",
 * "C:FOOTBALL" -> "Football"). This is the finest league-like label the
 * wager stream carries — there are no league ids/names in wager rows (true
 * leagueIds exist only in ppm prematch payloads, in a different identity
 * space). "Top Soccer" is a virtual grouping over Soccer competitions, kept
 * verbatim because it is the book's own label. Compact rows and anything
 * that does not validate as a short alphabetic prefix stay null.
 */
function leagueLabelFromSegments(
  parsedSeg: StructuredSegments | null,
): string | null {
  if (parsedSeg === null) return null;
  if (!/\s+vs\.?\s+/i.test(parsedSeg.eventText)) return null;
  const head = parsedSeg.sportPrefix ?? "";
  if (head === "" || head.length > 40) return null;
  if (/[#\d()+]/.test(head)) return null;
  if (!/^[\p{L}][\p{L} '\-.]*$/u.test(head)) return null;
  const lower = head.toLowerCase();
  const exact = SPORT_CATEGORIES.find((c) => c.toLowerCase() === lower);
  if (exact !== undefined) return exact;
  const words = head.split(/\s+/).filter((w) => w !== "");
  if (words.length > 4) return null;
  return head;
}

export function leagueLabelFromDescription(
  descriptionRaw: string | null,
): string | null {
  if (descriptionRaw === null || descriptionRaw.trim() === "") return null;
  return leagueLabelFromSegments(parseStructuredSegments(descriptionRaw));
}

function firstNonEmptyString(...values: readonly unknown[]): string | null {
  for (const value of values) {
    const s = str(value);
    if (s !== null) return s;
  }
  return null;
}

const MAX_LEDGER_ID_CHARS = 64;
const MAX_LEDGER_TEXT_CHARS = 160;
const MAX_LEDGER_STATUS_CHARS = 16;
const MAX_ROTATION_NUMBER = 0xffff_ffff;

// oxlint-disable-next-line no-control-regex -- control characters are what gets stripped.
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
// oxlint-disable-next-line no-control-regex -- control characters are what gets stripped.
const CONTROL_CHARS_GLOBAL_RE = /[\u0000-\u001f\u007f]+/g;

/** Bound and control-strip untrusted producer strings before ledger storage. */
function boundedText(value: unknown, limit: number): string | null {
  const s = str(value);
  if (s === null) return null;
  if (s.length <= limit && !CONTROL_CHARS_RE.test(s)) return s;
  const clean = s.replace(CONTROL_CHARS_GLOBAL_RE, " ").trim();
  if (clean === "") return null;
  return clean.length > limit ? clean.slice(0, limit) : clean;
}

function boundedFirstText(
  limit: number,
  ...values: readonly unknown[]
): string | null {
  for (const value of values) {
    const s = boundedText(value, limit);
    if (s !== null) return s;
  }
  return null;
}

function firstNonEmptyId(...values: readonly unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      const s = String(value).trim();
      if (s !== "") return s;
    }
    const s = str(value);
    if (s !== null) return s;
  }
  return null;
}

/** `ticketKey` is `${ticketNumber}-${wagerNumber}`; the ledger keys on ticketNumber. */
function canonicalTicketIdFromKey(
  ...values: readonly unknown[]
): string | null {
  const key = firstNonEmptyString(...values);
  if (key === null) return null;
  const canonical = key.replace(/-\d+$/, "").trim();
  return canonical === "" ? key : canonical;
}

function numericValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function centsFrom(...values: readonly unknown[]): number | null {
  for (const value of values) {
    const n = numericValue(value);
    if (n !== null) return Math.round(n) / 100;
  }
  return null;
}

function usdFrom(...values: readonly unknown[]): number | null {
  for (const value of values) {
    const n = numericValue(value);
    if (n !== null) return n;
  }
  return null;
}

/** Valid American odds: integer magnitude in [100, 100000]. */
function americanOddsValue(...values: readonly unknown[]): number | null {
  for (const value of values) {
    const n = numericValue(value);
    if (n === null) continue;
    const rounded = Math.round(n);
    if (Math.abs(rounded) >= 100 && Math.abs(rounded) <= 100_000) {
      return rounded;
    }
  }
  return null;
}

function pendingStatus(row: Record<string, unknown>): string {
  const raw = boundedFirstText(
    MAX_LEDGER_STATUS_CHARS,
    row["WagerStatus"],
    row["wagerStatus"],
    row["status"],
    row["Outcome"],
    row["outcome"],
  );
  if (raw === null) return "PENDING";
  const code = raw.toUpperCase();
  switch (code) {
    case "P":
    case "PENDING":
    case "OPEN":
      return "PENDING";
    case "W":
    case "WIN":
    case "WON":
      return "WON";
    case "L":
    case "LOSS":
    case "LOST":
      return "LOST";
    case "X":
    case "V":
    case "VOID":
    case "CANCEL":
    case "CANCELED":
    case "CANCELLED":
      return "VOID";
    case "T":
    case "PUSH":
    case "PUSHED":
    case "TIE":
      return "PUSH";
    case "M":
    case "MIXED":
      return "MIXED";
    default:
      return code.slice(0, MAX_LEDGER_STATUS_CHARS);
  }
}

function firstInteger(...values: readonly unknown[]): number | null {
  for (const value of values) {
    const n =
      typeof value === "number"
        ? value
        : typeof value === "string" && value.trim() !== ""
          ? Number(value)
          : NaN;
    if (Number.isInteger(n) && n >= 0) return n;
  }
  return null;
}

function rotationText(...values: readonly unknown[]): string | null {
  for (const value of values) {
    const s = str(value);
    if (s !== null) return s;
    if (typeof value === "number" && Number.isFinite(value)) return `#${value}`;
  }
  return null;
}

function boundedRotation(...values: readonly unknown[]): number | null {
  const value = firstInteger(...values);
  return value !== null && value <= MAX_ROTATION_NUMBER ? value : null;
}

function teamRotationNumber(team: unknown): number | null {
  if (team === null || typeof team !== "object") return null;
  const rec = team as Record<string, unknown>;
  return boundedRotation(
    rec["rotationNumber"],
    rec["rotNum"],
    rec["RotationNumber"],
    rec["RotNum"],
  );
}

function selectedPendingRotation(row: Record<string, unknown>): number | null {
  const team1 = teamRotationNumber(row["team1"]);
  const team2 = teamRotationNumber(row["team2"]);
  const rawTeam1 = boundedRotation(row["Team1RotNum"], row["team1RotNum"]);
  const rawTeam2 = boundedRotation(row["Team2RotNum"], row["team2RotNum"]);
  const rot1 = team1 ?? rawTeam1;
  const rot2 = team2 ?? rawTeam2;
  const chosen = firstNonEmptyString(
    row["chosenTeam"],
    row["ChosenTeamID"],
    row["chosenTeamId"],
    row["ChosenTeam"],
  );
  const team2Names = [
    row["ShortName2"],
    row["Team2ID"],
    (row["team2"] as Record<string, unknown> | undefined)?.["name"],
    (row["team2"] as Record<string, unknown> | undefined)?.["shortName"],
  ]
    .map((v) => str(v)?.toLowerCase() ?? null)
    .filter((v): v is string => v !== null);
  if (chosen !== null && team2Names.includes(chosen.toLowerCase())) {
    return rot2 ?? rot1;
  }
  return rot1 ?? rot2;
}

function pendingAgentId(row: Record<string, unknown>): string | null {
  const agent = row["agent"];
  const agentRecord =
    agent !== null && typeof agent === "object"
      ? (agent as Record<string, unknown>)
      : null;
  return boundedFirstText(
    MAX_LEDGER_ID_CHARS,
    row["AgentID"],
    row["agentID"],
    row["agentId"],
    agent,
    agentRecord?.["id"],
    agentRecord?.["agentId"],
    agentRecord?.["AgentID"],
    agentRecord?.["key"],
  );
}

export type WagerSourceKind = "stream" | "pending";

export type WagerNormalizeResult =
  | { readonly ok: true; readonly row: LedgerWagerRow }
  | { readonly ok: false; readonly reason: "invalid_id" | "invalid_shape" };

function isRecordObject(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw);
}

/** Map one raw f402-bets.jsonl / LIST row. Login fields are never copied. */
function normalizeStreamWagerRecord(
  row: Record<string, unknown>,
): WagerNormalizeResult {
  const rawWagerId = firstNonEmptyId(row["WagerNumber"], row["wagerNumber"]);
  if (rawWagerId === null) return { ok: false, reason: "invalid_id" };
  const wagerId = rawWagerId.slice(0, MAX_LEDGER_ID_CHARS);
  const descriptionRaw = firstNonEmptyString(
    row["ShortDesc"],
    row["shortDesc"],
  );
  const description = cleanDescription(descriptionRaw);
  const parsedSeg = parseStructuredSegmentsFromClean(description);
  const wagerTypeRaw = boundedFirstText(16, row["WagerType"], row["wagerType"]);
  const writer = boundedFirstText(
    MAX_LEDGER_ID_CHARS,
    row["TicketWriter"],
    row["ticketWriter"],
  );
  const extraction = extractTicketFields(descriptionRaw, wagerTypeRaw, {
    writer,
  });
  const ticketFields = extraction.fields;
  const breakdown = classifyWagerMarketFromExtraction(
    descriptionRaw,
    wagerTypeRaw,
    ticketFields.legCount,
    extraction.parsed,
    description,
    parsedSeg,
  );
  const marketSegment = parsedSeg?.marketSegment ?? null;
  const stakeUsd = centsFrom(row["AmountWagered"], row["amountWagered"]);
  const toWinUsd = centsFrom(row["ToWinAmount"], row["toWinAmount"]);
  const mapped: LedgerWagerRow = {
    wagerId,
    customerId: boundedFirstText(
      MAX_LEDGER_ID_CHARS,
      row["CustomerID"],
      row["customerID"],
      row["customerId"],
    ),
    agentId: boundedFirstText(
      MAX_LEDGER_ID_CHARS,
      row["AgentID"],
      row["agentID"],
      row["agentId"],
    ),
    source: "live",
    sport: ticketFields.sport ?? sportOfWagerDescription(description),
    subSport:
      parsedSeg !== null && parsedSeg.periodSegment !== null
        ? parsedSeg.periodSegment
        : null,
    market:
      marketSegment !== null &&
      marketSegment !== "" &&
      marketSegment.length <= 40
        ? marketSegment
        : wagerTypeRaw,
    description,
    stakeUsd,
    toWinUsd,
    placedAt: normalizePlacedAt(
      boundedFirstText(
        64,
        row["InsertDateTime"],
        row["insertDateTime"],
        row["insertedAt"],
      ),
    ),
    writer,
    rotation: descriptionRaw?.match(/#\d+/)?.[0] ?? null,
    period: ticketFields.period,
    line: ticketFields.line,
    price: ticketFields.price ?? impliedAmericanOdds(stakeUsd, toWinUsd),
    wagerType: wagerTypeRaw,
    legCount: ticketFields.legCount,
    isLive: ticketFields.isLive,
    rotNum: ticketFields.rotNum,
    selectionKey: selectionKeyFromDescription(descriptionRaw),
    marketType: breakdown.marketType,
    subjectKind: breakdown.subjectKind,
    statLabel: breakdown.statLabel,
    sideKind: breakdown.sideKind,
    leagueLabel: leagueLabelFromSegments(parsedSeg),
    eventLabel: breakdown.eventLabel,
    venue: "FANTASY_402",
    status: "PENDING",
    netUsd: null,
    gradedAt: null,
  };
  return { ok: true, row: mapped };
}

/** Map one pending-capture game row (data/live-bets.json shape). */
function normalizePendingWagerRecord(
  row: Record<string, unknown>,
): WagerNormalizeResult {
  // Pending captures carry the unique ticket id in `ticketNumber`; `wagerNumber`
  // is the leg number (usually "1"), so preferring it collapses every pending
  // row onto the same canonical wager id. A ticketKey-only row is normalized
  // back to its ticketNumber part so live-over-pending dedupe still matches.
  const rawWagerId =
    firstNonEmptyId(row["ticketNumber"], row["TicketNumber"]) ??
    canonicalTicketIdFromKey(row["ticketKey"], row["TicketKey"]) ??
    firstNonEmptyId(row["wagerNumber"], row["WagerNumber"]);
  if (rawWagerId === null) return { ok: false, reason: "invalid_id" };
  const wagerId = rawWagerId.slice(0, MAX_LEDGER_ID_CHARS);
  const descriptionRaw = firstNonEmptyString(
    row["description"],
    row["ShortDesc"],
    row["Description"],
  );
  const description = cleanDescription(descriptionRaw);
  const parsedSeg = parseStructuredSegmentsFromClean(description);
  const wagerTypeRaw = boundedFirstText(16, row["wagerType"], row["WagerType"]);
  const writerRaw = boundedFirstText(
    MAX_LEDGER_ID_CHARS,
    row["writer"],
    row["TicketWriter"],
    row["writerName"],
    row["PlacedOn"],
    row["placedOn"],
  );
  const extraction = extractTicketFields(descriptionRaw, wagerTypeRaw, {
    period: boundedFirstText(64, row["period"], row["PeriodDescription"]),
    writer: writerRaw,
  });
  const ticketFields = extraction.fields;
  const breakdown = classifyWagerMarketFromExtraction(
    descriptionRaw,
    wagerTypeRaw,
    ticketFields.legCount,
    extraction.parsed,
    description,
    parsedSeg,
  );
  const stakeUsd =
    usdFrom(row["riskUsd"]) ?? centsFrom(row["wagered"], row["AmountWagered"]);
  const toWinUsd =
    usdFrom(row["toWinUsd"]) ?? centsFrom(row["toWin"], row["ToWinAmount"]);
  const picks = firstInteger(
    row["picks"],
    row["Picks"],
    row["totalPicks"],
    row["TotalPicks"],
  );
  const legCount = Math.max(ticketFields.legCount ?? 0, picks ?? 0) || null;
  const rotNum =
    boundedRotation(ticketFields.rotNum) ?? selectedPendingRotation(row);
  const rotation =
    boundedText(
      rotationText(
        row["rotation"],
        row["Rotation"],
        row["rotationNumber"],
        row["RotationNumber"],
      ),
      32,
    ) ??
    descriptionRaw?.match(/#\d+/)?.[0] ??
    (rotNum === null ? null : `#${rotNum}`);
  const wagerTypeUpper = (wagerTypeRaw ?? "").toUpperCase();
  const isMoneyline =
    breakdown.marketType === "moneyline" || wagerTypeUpper === "M";
  const isTotal =
    !isMoneyline &&
    (breakdown.marketType === "total" ||
      breakdown.marketType === "team_total" ||
      firstNonEmptyString(row["TotalPointsOU"], row["totalPointsOU"]) !==
        null ||
      wagerTypeUpper === "L");
  const rawLine = isMoneyline
    ? null
    : isTotal
      ? (numericValue(row["AdjTotalPoints"]) ??
        numericValue(row["OrigTotalPoints"]))
      : (numericValue(row["AdjSpread"]) ?? numericValue(row["OrigSpread"]));
  const finalMoneyPrice = americanOddsValue(
    row["FinalMoney"],
    row["finalMoney"],
  );
  const writer = writerRaw;
  const status = pendingStatus(row);
  const selectionKey = boundedText(
    selectionKeyFromDescription(descriptionRaw),
    512,
  );
  const mapped: LedgerWagerRow = {
    wagerId,
    customerId: boundedFirstText(
      MAX_LEDGER_ID_CHARS,
      row["customerID"],
      row["customerId"],
      row["CustomerID"],
    ),
    agentId: pendingAgentId(row),
    source: "pending",
    sport:
      boundedFirstText(MAX_LEDGER_TEXT_CHARS, row["sport"], row["SportType"]) ??
      ticketFields.sport ??
      sportOfWagerDescription(description),
    subSport:
      boundedFirstText(
        MAX_LEDGER_TEXT_CHARS,
        row["subSport"],
        row["SportSubType"],
      ) ??
      parsedSeg?.periodSegment ??
      null,
    market:
      parsedSeg !== null &&
      parsedSeg.marketSegment !== "" &&
      parsedSeg.marketSegment.length <= 40
        ? parsedSeg.marketSegment
        : boundedFirstText(
            MAX_LEDGER_TEXT_CHARS,
            row["wagerType"],
            row["WagerType"],
            row["market"],
            row["Market"],
          ),
    description,
    stakeUsd,
    toWinUsd,
    placedAt: normalizePlacedAt(
      boundedFirstText(
        64,
        row["acceptedAt"],
        row["placed_at"],
        row["AcceptedDateTime"],
        row["acceptedDateTime"],
        row["InsertDateTime"],
        row["insertDateTime"],
      ),
    ),
    writer,
    rotation,
    period: ticketFields.period,
    line: ticketFields.line ?? rawLine,
    price:
      ticketFields.price ??
      finalMoneyPrice ??
      impliedAmericanOdds(stakeUsd, toWinUsd),
    wagerType:
      wagerTypeRaw ?? boundedFirstText(16, row["market"], row["Market"]),
    legCount,
    isLive:
      typeof row["isLive"] === "boolean"
        ? row["isLive"]
          ? 1
          : 0
        : (firstInteger(row["isLive"]) ??
          ticketFields.isLive ??
          (writer === null ? null : writer.toUpperCase() === "GSLIVE" ? 1 : 0)),
    rotNum,
    selectionKey,
    marketType: breakdown.marketType,
    subjectKind: breakdown.subjectKind,
    statLabel: breakdown.statLabel,
    sideKind: breakdown.sideKind,
    leagueLabel: leagueLabelFromSegments(parsedSeg),
    eventLabel: breakdown.eventLabel,
    venue: "FANTASY_402",
    status,
    netUsd: null,
    gradedAt: null,
  };
  return { ok: true, row: mapped };
}

/**
 * Single normalization boundary for raw stream and pending wager rows:
 * shape validation, schema aliases, field bounds and the PII allowlist all
 * live behind this call. Returns a typed result instead of throwing on
 * non-object input.
 */
export function normalizeWagerRecord(
  source: WagerSourceKind,
  raw: unknown,
): WagerNormalizeResult {
  if (!isRecordObject(raw)) return { ok: false, reason: "invalid_shape" };
  switch (source) {
    case "stream":
      return normalizeStreamWagerRecord(raw);
    case "pending":
      return normalizePendingWagerRecord(raw);
  }
}

export function mapStreamWager(
  row: Record<string, unknown>,
): LedgerWagerRow | null {
  const result = normalizeWagerRecord("stream", row);
  return result.ok ? result.row : null;
}

export function mapPendingWagerRow(
  row: Record<string, unknown>,
): LedgerWagerRow | null {
  const result = normalizeWagerRecord("pending", row);
  return result.ok ? result.row : null;
}

export interface GradedOutcome {
  readonly status: string;
  readonly netUsd: number | null;
}

/**
 * Aggregate Report/getGrading-shaped rows (graded-scheduled.json) by
 * TicketNumber. Amounts are wire cents; net = won - lost. The source
 * carries no graded timestamp, so gradedAt stays null downstream —
 * AcceptedDateTime is placement time, never relabeled.
 */
export function parseGradedOutcomes(
  rows: readonly unknown[],
): Map<string, GradedOutcome> {
  const agg = new Map<
    string,
    { won: number; lost: number; statuses: Set<string> }
  >();
  for (const raw of rows) {
    if (raw === null || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const ticket = str(rec["TicketNumber"] ?? rec["ticketNumber"]);
    if (ticket === null) continue;
    const entry = agg.get(ticket) ?? {
      won: 0,
      lost: 0,
      statuses: new Set<string>(),
    };
    // Amounts are wire cents; graded-today carries them as float strings.
    const amount = (v: unknown): number => {
      const n = typeof v === "string" ? Number(v) : num(v);
      return n !== null && Number.isFinite(n) ? n : 0;
    };
    entry.won += amount(rec["AmountWon"]);
    entry.lost += amount(rec["AmountLost"]);
    const st = (str(rec["WagerStatus"]) ?? "").toUpperCase();
    if (st !== "") entry.statuses.add(st);
    agg.set(ticket, entry);
  }
  const out = new Map<string, GradedOutcome>();
  for (const [ticket, e] of agg) {
    const hasWin = e.statuses.has("W");
    const hasLoss = e.statuses.has("L");
    const status =
      hasWin && hasLoss
        ? "MIXED"
        : hasWin
          ? "WON"
          : hasLoss
            ? "LOST"
            : e.statuses.has("X")
              ? "VOID"
              : e.statuses.has("P")
                ? "PUSH"
                : "PENDING";
    out.set(ticket, {
      status,
      netUsd: Math.round(e.won - e.lost) / 100,
    });
  }
  return out;
}

export interface LedgerGradedRow {
  readonly ticketNumber: string;
  readonly customerId: string | null;
  readonly agentId: string | null;
  readonly sport: string | null;
  readonly subSport: string | null;
  readonly market: string | null;
  readonly marketType: string | null;
  readonly subjectKind: string | null;
  readonly statLabel: string | null;
  readonly sideKind: string | null;
  readonly leagueLabel: string | null;
  readonly eventLabel: string | null;
  readonly period: string | null;
  readonly wagerType: string | null;
  readonly status: string;
  readonly stakeUsd: number | null;
  readonly netUsd: number | null;
  readonly acceptedAt: string | null;
}

function gradedAmount(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : num(v);
  return n !== null && Number.isFinite(n) ? n : 0;
}

/**
 * Merge graded-today + graded-scheduled rows by TicketNumber. Scheduled
 * (later capture) wins for amounts/status; today's Description survives
 * because scheduled rows carry none.
 */
export function mergeGradedRows(
  todayRows: readonly unknown[],
  scheduledRows: readonly unknown[],
): Array<Record<string, unknown>> {
  const byTicket = new Map<string, Record<string, unknown>>();
  for (const raw of todayRows) {
    if (raw === null || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const ticket = str(rec["TicketNumber"] ?? rec["ticketNumber"]);
    if (ticket !== null) byTicket.set(ticket, { ...rec });
  }
  for (const raw of scheduledRows) {
    if (raw === null || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const ticket = str(rec["TicketNumber"] ?? rec["ticketNumber"]);
    if (ticket === null) continue;
    const existing = byTicket.get(ticket) ?? {};
    byTicket.set(ticket, {
      ...existing,
      ...rec,
      Description:
        typeof rec["Description"] === "string" && rec["Description"] !== ""
          ? rec["Description"]
          : existing["Description"],
      WagerType:
        typeof rec["WagerType"] === "string" && rec["WagerType"] !== ""
          ? rec["WagerType"]
          : existing["WagerType"],
    });
  }
  return [...byTicket.values()];
}

/** Build BookLedgerDO graded_wagers rows from merged raw graded rows. */
export function buildGradedWagers(
  mergedRows: readonly Record<string, unknown>[],
  agentByCustomerId: ReadonlyMap<string, string | null>,
): LedgerGradedRow[] {
  const byTicket = new Map<string, Record<string, unknown>[]>();
  for (const rec of mergedRows) {
    const ticket = str(rec["TicketNumber"] ?? rec["ticketNumber"]);
    if (ticket === null) continue;
    const group = byTicket.get(ticket) ?? [];
    group.push(rec);
    byTicket.set(ticket, group);
  }
  const outcomes = parseGradedOutcomes(mergedRows);
  const rows: LedgerGradedRow[] = [];
  for (const [ticket, legs] of [...byTicket.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const first = legs[0]!;
    const customerId = str(first["CustomerID"] ?? first["customerId"]);
    if (customerId === null || customerId.toUpperCase().startsWith("SYNTH")) {
      continue;
    }
    const descRaw =
      legs
        .map((l) => str(l["Description"] ?? l["ShortDesc"]))
        .find((d) => d !== null) ?? null;
    const wagerType = str(first["WagerType"] ?? first["wagerType"]);
    const descSafe = descRaw ?? null;
    const clean = cleanDescription(descSafe);
    const parsedSeg = parseStructuredSegmentsFromClean(clean);
    const extraction = extractTicketFields(descSafe, wagerType);
    const fields = extraction.fields;
    let sport: string | null = sportOfWagerDescription(descSafe);
    let parsedSport: string | null = null;
    if (descSafe !== null && descSafe.length <= MAX_DESCRIPTION_PARSE_CHARS) {
      if (extraction.parsed !== null) {
        const parsed = extraction.parsed;
        parsedSport = parsed.sport === "" ? null : parsed.sport;
      } else {
        try {
          const parsed = parseBetMarket(descSafe);
          parsedSport = parsed.sport === "" ? null : parsed.sport;
        } catch {
          parsedSport = null;
        }
      }
    }
    if (parsedSport !== null) sport = parsedSport;
    const breakdown = classifyWagerMarketFromExtraction(
      descSafe,
      wagerType,
      legs.length,
      extraction.parsed,
      clean,
      parsedSeg,
    );
    const outcome = outcomes.get(ticket);
    const stakeCents = legs.reduce(
      (acc, l) => acc + gradedAmount(l["AmountWagered"]),
      0,
    );
    const acceptedCandidates = legs
      .map((l) =>
        normalizePlacedAt(str(l["AcceptedDateTime"] ?? l["acceptedAt"])),
      )
      .filter((d): d is string => d !== null)
      .sort();
    rows.push({
      ticketNumber: ticket,
      customerId,
      agentId: agentByCustomerId.get(customerId.toUpperCase()) ?? null,
      sport,
      subSport: parsedSeg?.periodSegment ?? null,
      market:
        parsedSeg !== null &&
        parsedSeg.marketSegment !== "" &&
        parsedSeg.marketSegment.length <= 40
          ? parsedSeg.marketSegment
          : wagerType,
      marketType: breakdown.marketType,
      subjectKind: breakdown.subjectKind,
      statLabel: breakdown.statLabel,
      sideKind: breakdown.sideKind,
      leagueLabel: leagueLabelFromSegments(parsedSeg),
      eventLabel: breakdown.eventLabel,
      period: fields.period,
      wagerType,
      status: outcome?.status ?? "PENDING",
      stakeUsd: stakeCents > 0 ? Math.round(stakeCents) / 100 : null,
      netUsd: outcome?.netUsd ?? null,
      acceptedAt: acceptedCandidates[0] ?? null,
    });
  }
  return rows;
}

export async function loadGradedOutcomes(
  root: string = REPO_ROOT,
  opts: { readonly todayOnly?: boolean } = {},
): Promise<Map<string, GradedOutcome>> {
  // graded-today.json carries the same named fields alongside positional
  // cells; graded-scheduled.json is the later capture and wins per ticket.
  // NOTE: both sources key by Report TicketNumber (1079M space), which has
  // ZERO overlap with the stream's WagerNumber space (762M-772M monotonic)
  // — verified across the full 1.7M-line stream. The join is wired by
  // ticket number for correctness; matches remain 0 until a source in
  // stream ID space appears. Outcomes are never fuzzy-matched.
  const merged = new Map<string, GradedOutcome>();
  for (const rel of [
    "Scratch/graded/graded-today.json",
    ...(opts.todayOnly === true
      ? []
      : ["Scratch/graded/graded-scheduled.json"]),
  ]) {
    const raw = await readJsonIfExists(resolve(root, rel));
    if (!Array.isArray(raw)) continue;
    for (const [k, v] of parseGradedOutcomes(raw)) merged.set(k, v);
  }
  return merged;
}

/** Raw merged graded rows (today + scheduled, scheduled wins per ticket). */
export async function loadMergedGradedRows(
  root: string = REPO_ROOT,
): Promise<Array<Record<string, unknown>>> {
  const todayRaw = await readJsonIfExists(
    resolve(root, "Scratch/graded/graded-today.json"),
  );
  const scheduledRaw = await readJsonIfExists(
    resolve(root, "Scratch/graded/graded-scheduled.json"),
  );
  return mergeGradedRows(
    Array.isArray(todayRaw) ? todayRaw : [],
    Array.isArray(scheduledRaw) ? scheduledRaw : [],
  );
}

/** Apply graded outcomes by wager id; unmatched wagers stay PENDING/null. */
export function applyGradedOutcomes(
  wagers: readonly LedgerWagerRow[],
  outcomes: ReadonlyMap<string, GradedOutcome>,
): { readonly wagers: LedgerWagerRow[]; readonly matched: number } {
  let matched = 0;
  const mapped = wagers.map((w) => {
    const outcome = outcomes.get(w.wagerId);
    if (!outcome) return w;
    matched += 1;
    return { ...w, status: outcome.status, netUsd: outcome.netUsd };
  });
  return { wagers: mapped, matched };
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

export const MAX_LEDGER_CORPUS_JSON_BYTES = 256 * 1024 * 1024;
export const MAX_PENDING_CORPUS_ROWS = 200_000;

async function readJsonIfExists(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  const stat = await file.stat();
  if (stat.size > MAX_LEDGER_CORPUS_JSON_BYTES) {
    throw new Error(
      `ERR_LEDGER_CORPUS_TOO_LARGE: ${path} is ${stat.size} bytes (max ${MAX_LEDGER_CORPUS_JSON_BYTES})`,
    );
  }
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
    // ignore: fall through to the local mirror
    // fall through to the local mirror
  }
  const local = await readJsonIfExists(
    resolve(REPO_ROOT, "data/agent-tree.json"),
  );
  const doc = local as { nodes?: GraphTreeNodes } | null;
  return doc?.nodes ?? (doc as GraphTreeNodes | null);
}

const STREAM_TAIL_BYTES = 32 * 1024 * 1024;
export const MAX_JSONL_MALFORMED_RECORDS = 1_000;
export const MAX_JSONL_INPUT_BYTES = 64 * 1024 * 1024;

type JsonlInput = string | Uint8Array<ArrayBufferLike>;

export interface StreamParseResult {
  readonly mapped: LedgerWagerRow[];
  readonly maxMs: number;
  readonly minMs: number;
  readonly skippedRecords: number;
  /** Object-valued parsed records processed, including unmappable ones. */
  readonly records: number;
  /** Mapped rows dropped for `placedAt` earlier than `sinceMs`. */
  readonly outOfWindow: number;
  /** Rows whose normalization threw (also counted in skippedRecords). */
  readonly mappingErrors: number;
}

export interface StreamParseOptions {
  readonly sinceMs?: number | null;
}

function nextJsonlRecordOffset(input: JsonlInput, read: number): number {
  // parseChunk often reports the error at the newline terminating the last
  // valid record; skip that delimiter before finding the end of the bad line.
  if (typeof input === "string") {
    const start = input.charCodeAt(read) === 0x0a ? read + 1 : read;
    const nextNewline = input.indexOf("\n", start);
    return nextNewline === -1 ? -1 : nextNewline + 1;
  }
  const start = input[read] === 0x0a ? read + 1 : read;
  for (let i = start; i < input.length; i++) {
    if (input[i] === 0x0a) return i + 1;
  }
  return -1;
}

function createStreamAccumulator(opts: StreamParseOptions = {}): {
  accept(value: unknown): void;
  addSkipped(count?: number): void;
  finish(): StreamParseResult;
} {
  const sinceMs = opts.sinceMs ?? null;
  const mapped: LedgerWagerRow[] = [];
  let maxMs = 0;
  let minMs = Number.POSITIVE_INFINITY;
  let skippedRecords = 0;
  let records = 0;
  let outOfWindow = 0;
  let mappingErrors = 0;
  const addSkipped = (count = 1) => {
    skippedRecords += count;
    if (skippedRecords > MAX_JSONL_MALFORMED_RECORDS) {
      throw new Error(
        `ERR_JSONL_MALFORMED_RECORD_LIMIT: skipped more than ${MAX_JSONL_MALFORMED_RECORDS} malformed stream records`,
      );
    }
  };
  return {
    addSkipped,
    accept(value: unknown) {
      if (value === null || typeof value !== "object") return;
      records += 1;
      try {
        const result = normalizeWagerRecord("stream", value);
        if (!result.ok) return;
        const wager = result.row;
        const ms = wager.placedAt ? Date.parse(wager.placedAt) : NaN;
        if (sinceMs !== null && Number.isFinite(ms) && ms < sinceMs) {
          outOfWindow += 1;
          return;
        }
        mapped.push(wager);
        if (Number.isFinite(ms)) {
          if (ms > maxMs) maxMs = ms;
          if (ms < minMs) minMs = ms;
        }
      } catch {
        mappingErrors += 1;
        addSkipped();
      }
    },
    finish() {
      return {
        mapped,
        maxMs,
        minMs,
        skippedRecords,
        records,
        outOfWindow,
        mappingErrors,
      };
    },
  };
}

/**
 * Shared text-JSONL parsing core: UTF-8 byte bound, string BOM parity with
 * Bun.JSONL's byte path, fail-closed malformed-line cap and next-record
 * recovery. `parseJsonlValues` and `parseStreamText` both fold through here.
 */
function scanJsonlText(
  input: JsonlInput,
  onValue: (value: unknown) => void,
  onMalformed: () => void,
): void {
  // Bun.JSONL skips a UTF-8 BOM for Uint8Array input; mirror that for strings
  // so the first valid record is not misclassified as a malformed line.
  const parseInput =
    typeof input === "string" && input.charCodeAt(0) === 0xfeff
      ? input.slice(1)
      : input;
  const byteLength =
    typeof input === "string"
      ? Buffer.byteLength(input, "utf8")
      : input.byteLength;
  if (byteLength > MAX_JSONL_INPUT_BYTES) {
    throw new Error(
      `ERR_JSONL_INPUT_TOO_LARGE: ${byteLength} bytes (max ${MAX_JSONL_INPUT_BYTES})`,
    );
  }
  let offset = 0;
  while (offset < parseInput.length) {
    const chunk = Bun.JSONL.parseChunk(parseInput, offset);
    if (chunk.values.length > 0) {
      for (const value of chunk.values) onValue(value);
    }
    if (chunk.error) {
      onMalformed();
      const nextOffset = nextJsonlRecordOffset(parseInput, chunk.read);
      if (nextOffset === -1 || nextOffset <= offset) break;
      offset = nextOffset;
      continue;
    }
    if (chunk.done) break;
    if (chunk.read <= offset) break;
    offset = chunk.read;
  }
}

function parseJsonlWithStats(input: JsonlInput): {
  readonly values: unknown[];
  readonly skippedRecords: number;
} {
  const values: unknown[] = [];
  let skippedRecords = 0;
  scanJsonlText(
    input,
    (value) => {
      values.push(value);
    },
    () => {
      skippedRecords += 1;
      if (skippedRecords > MAX_JSONL_MALFORMED_RECORDS) {
        throw new Error(
          `ERR_JSONL_MALFORMED_RECORD_LIMIT: skipped more than ${MAX_JSONL_MALFORMED_RECORDS} malformed stream records`,
        );
      }
    },
  );
  return { values, skippedRecords };
}

/**
 * Parse newline-delimited JSON with Bun's native chunk parser, skipping a
 * malformed line (e.g. the partial first line of a tail slice) and resuming at
 * the next record instead of dropping the rest of the stream. Passing a
 * Uint8Array lets Bun parse ASCII bytes without copying per the Bun reference.
 */
export function parseJsonlValues(input: JsonlInput): unknown[] {
  return parseJsonlWithStats(input).values;
}

export function parseStreamText(
  input: JsonlInput,
  opts: StreamParseOptions = {},
): StreamParseResult {
  const accumulator = createStreamAccumulator(opts);
  scanJsonlText(
    input,
    (value) => accumulator.accept(value),
    () => accumulator.addSkipped(),
  );
  return accumulator.finish();
}

/**
 * Stream a file through Bun.JSONL.parseChunk in bounded chunks, mapping rows as
 * they arrive and retaining only the partial trailing record between chunks.
 * This avoids materializing the full byte buffer and parsed-values array on
 * large full-file fallbacks.
 */
export async function parseStreamFile(
  file: ReturnType<typeof Bun.file>,
  opts: StreamParseOptions = {},
): Promise<StreamParseResult> {
  const accumulator = createStreamAccumulator(opts);
  const reader = file.stream().getReader();
  let carry: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      let buffer: Uint8Array;
      if (carry.length === 0) {
        buffer = value;
      } else {
        buffer = new Uint8Array(carry.length + value.byteLength);
        buffer.set(carry, 0);
        buffer.set(value, carry.length);
      }
      while (buffer.length > 0) {
        const chunk = Bun.JSONL.parseChunk(buffer);
        for (const parsedValue of chunk.values) {
          accumulator.accept(parsedValue);
        }
        if (chunk.error) {
          const next = nextJsonlRecordOffset(buffer, chunk.read);
          if (next === -1 || next <= 0) {
            // Incomplete/malformed tail with no newline yet: retain only the
            // error line so already-accepted valid rows are not re-parsed.
            const errorStart =
              buffer[chunk.read] === 0x0a ? chunk.read + 1 : chunk.read;
            if (errorStart >= buffer.length) {
              buffer = new Uint8Array(0);
            } else {
              buffer = new Uint8Array(
                buffer.buffer,
                buffer.byteOffset + errorStart,
                buffer.length - errorStart,
              );
            }
            break; // wait for the next chunk
          }
          accumulator.addSkipped();
          // View the remainder without copying; Bun's typed-array view syntax.
          buffer = new Uint8Array(
            buffer.buffer,
            buffer.byteOffset + next,
            buffer.length - next,
          );
          continue;
        }
        if (chunk.done) {
          buffer = new Uint8Array(0);
          break;
        }
        if (chunk.read > 0) {
          buffer = new Uint8Array(
            buffer.buffer,
            buffer.byteOffset + chunk.read,
            buffer.length - chunk.read,
          );
        }
        break; // trailing incomplete record: wait for the next chunk
      }
      carry = buffer;
    }
    if (carry.length > 0) {
      const chunk = Bun.JSONL.parseChunk(carry);
      for (const parsedValue of chunk.values) accumulator.accept(parsedValue);
      if (chunk.error) accumulator.addSkipped();
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return accumulator.finish();
}

async function loadStreamWagers(windowDays: number): Promise<{
  readonly wagers: LedgerWagerRow[];
  readonly skippedRecords: number;
  readonly outOfWindow: number;
}> {
  const path = resolveF402BetsJsonlPath();
  const file = Bun.file(path);
  // Incremental ticks only need the recent window: stream the tail first and
  // fall back to the full file only when the tail does not cover the window.
  const tailFile =
    file.size <= STREAM_TAIL_BYTES
      ? file
      : file.slice(file.size - STREAM_TAIL_BYTES);
  let parsed = await parseStreamFile(tailFile);
  const cutoffMs = parsed.maxMs - windowDays * 24 * 60 * 60 * 1000;
  if (file.size > STREAM_TAIL_BYTES && parsed.minMs > cutoffMs) {
    // Bound the fallback while streaming: rows older than the tail-derived
    // cutoff are dropped as they are mapped and never retained.
    parsed = await parseStreamFile(file, { sinceMs: cutoffMs });
  }
  const finalCutoffMs = parsed.maxMs - windowDays * 24 * 60 * 60 * 1000;
  const byId = new Map<string, LedgerWagerRow>();
  for (const wager of parsed.mapped) {
    const ms = wager.placedAt ? Date.parse(wager.placedAt) : NaN;
    if (Number.isFinite(ms) && ms < finalCutoffMs) continue;
    byId.set(wager.wagerId, wager);
  }
  return {
    wagers: [...byId.values()],
    skippedRecords: parsed.skippedRecords,
    outOfWindow: parsed.outOfWindow,
  };
}

async function loadPendingWagers(): Promise<LedgerWagerRow[]> {
  const raw = await readJsonIfExists(resolve(REPO_ROOT, "data/live-bets.json"));
  const doc = raw as { games?: unknown; rows?: unknown } | null;
  const games = Array.isArray(doc?.games)
    ? doc.games
    : Array.isArray(doc?.rows)
      ? doc.rows
      : [];
  if (games.length > MAX_PENDING_CORPUS_ROWS) {
    throw new Error(
      `ERR_LEDGER_PENDING_CORPUS_TOO_LARGE: ${games.length} rows (max ${MAX_PENDING_CORPUS_ROWS})`,
    );
  }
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
    // ignore: fail-closed fallback return (null) when the guarded operation throws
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
    /** Graded-table backfill only: skip roster/stream loads entirely. */
    readonly gradedOnly?: boolean;
  } = {},
): Promise<{
  readonly customers: LedgerCustomerRow[];
  readonly subnets: LedgerCustomerSubnet[];
  readonly wagers: LedgerWagerRow[];
  readonly gradedWagers: LedgerGradedRow[];
  readonly streamCount: number;
  readonly pendingCount: number;
  readonly gradedMatched: number;
  readonly streamSkippedRecords: number;
  readonly streamOutOfWindow: number;
}> {
  if (opts.gradedOnly === true) {
    const [mergedRows, roster] = await Promise.all([
      loadMergedGradedRows(),
      loadRoster(),
    ]);
    const agentById = new Map(
      roster.map((r) => [r.customerId.toUpperCase(), r.agentId]),
    );
    return {
      customers: [],
      subnets: [],
      wagers: [],
      gradedWagers: buildGradedWagers(mergedRows, agentById),
      streamCount: 0,
      pendingCount: 0,
      gradedMatched: 0,
      streamSkippedRecords: 0,
      streamOutOfWindow: 0,
    };
  }
  if (opts.wagersOnly === true) {
    const [streamResult, pendingWagers, gradedOutcomes] = await Promise.all([
      loadStreamWagers(opts.windowDays ?? 1),
      loadPendingWagers(),
      // Fast ticks join graded outcomes from graded-today.json only; the
      // full scheduled file is joined on --full / --graded-only runs.
      loadGradedOutcomes(REPO_ROOT, { todayOnly: true }),
    ]);
    const streamWagers = streamResult.wagers;
    const deduped = dedupeLedgerWagers(streamWagers, pendingWagers);
    const { wagers, matched } = applyGradedOutcomes(deduped, gradedOutcomes);
    return {
      // Stub rows so brand-new wager customers are searchable by id/agent
      // within one tick; enrichment arrives with the next full run.
      customers: buildStubCustomers(wagers),
      subnets: [],
      wagers,
      gradedWagers: [],
      streamCount: streamWagers.length,
      pendingCount: pendingWagers.length,
      gradedMatched: matched,
      streamSkippedRecords: streamResult.skippedRecords,
      streamOutOfWindow: streamResult.outOfWindow,
    };
  }
  const [roster, treeNodes, sources, streamResult, pendingWagers] =
    await Promise.all([
      loadRoster(),
      loadTreeNodes(),
      loadCustomerPatternSources(),
      loadStreamWagers(opts.windowDays ?? 7),
      loadPendingWagers(),
    ]);
  const streamWagers = streamResult.wagers;
  const snapshot = buildCustomerPatternsSnapshot(sources, {
    windowDays: 30,
    generatedAt: new Date().toISOString(),
  });
  const { customers, subnets } = buildLedgerCustomers({
    roster,
    snapshot,
    treeNodes,
  });
  const deduped = dedupeLedgerWagers(streamWagers, pendingWagers);
  const { wagers, matched } = applyGradedOutcomes(
    deduped,
    await loadGradedOutcomes(),
  );
  const agentById = new Map(
    roster.map((r) => [r.customerId.toUpperCase(), r.agentId]),
  );
  const gradedWagers = buildGradedWagers(
    await loadMergedGradedRows(),
    agentById,
  );
  return {
    customers,
    subnets,
    wagers,
    gradedWagers,
    streamCount: streamWagers.length,
    pendingCount: pendingWagers.length,
    gradedMatched: matched,
    streamSkippedRecords: streamResult.skippedRecords,
    streamOutOfWindow: streamResult.outOfWindow,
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

export const MAX_LEDGER_RESPONSE_BYTES = 256 * 1024;
export const MAX_LEDGER_REQUEST_BYTES = 16 * 1024 * 1024;

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (res.body === null) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return { text: "", truncated };
  // Blob concatenates the chunk views and decodes UTF-8 without another
  // intermediate ArrayBuffer/string copy.
  return {
    text: await new Blob(chunks).text(),
    truncated,
  };
}

/**
 * POST one ledger batch and REQUIRE an explicit `{ok:true}` acknowledgement.
 * An HTTP 200 with an HTML body (e.g. a mis-scoped Cloudflare Access
 * sign-in page intercepting the path) is a failure, never a silent success.
 * The response is bounded so a misbehaving proxy cannot exhaust memory.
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
  const bodyText = JSON.stringify(body);
  const requestBytes = Buffer.byteLength(bodyText, "utf8");
  if (requestBytes > MAX_LEDGER_REQUEST_BYTES) {
    throw new Error(
      `ERR_LEDGER_BATCH_TOO_LARGE: ${requestBytes} bytes (max ${MAX_LEDGER_REQUEST_BYTES})`,
    );
  }
  const bodyBuf = Buffer.from(bodyText, "utf8");
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(opts.endpoint ?? LEDGER_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: bodyBuf,
    signal: AbortSignal.timeout(60_000),
  });
  const { text, truncated } = await readBoundedResponseText(
    res,
    MAX_LEDGER_RESPONSE_BYTES,
  );
  const truncationNote = truncated
    ? `, response truncated at ${MAX_LEDGER_RESPONSE_BYTES} bytes`
    : "";
  if (!res.ok) {
    throw new Error(
      `ledger upsert failed HTTP ${res.status}${truncationNote}: ${text.slice(0, 300)}`,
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
      `ledger upsert not acknowledged (HTTP ${res.status}, possible Access HTML intercept${truncationNote}): ${text.slice(0, 300)}`,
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

export async function publishGradedTickets(
  batchId: string,
  rows: readonly LedgerGradedRow[],
  receipt: GradingReceipt | undefined,
  post: (body: Record<string, unknown>) => Promise<Record<string, unknown>>,
) {
  const batches = Math.max(
    Math.ceil(rows.length / BATCH_SIZE),
    receipt ? 1 : 0,
  );
  for (let i = 0; i < batches; i++) {
    const final = i === batches - 1 && receipt !== undefined;
    const reply = await post({
      batchId,
      customers: [],
      subnets: [],
      wagers: [],
      gradedWagers: rows.slice(i * BATCH_SIZE, (i + 1) * BATCH_SIZE),
      ...(final ? { gradingReceipt: receipt } : {}),
    });
    if (final) verifyGradingReceipt(receipt, batchId, reply.gradingReceipt);
  }
  return batches;
}

export function indexRosterAgents(roster: readonly RosterEntry[]) {
  const keys = roster.map((entry) => entry.customerId.toUpperCase());
  const order = new Uint32Array(roster.length);
  for (let i = 0; i < order.length; i++) order[i] = i;
  order.sort((i, j) => {
    const a = keys[i]!;
    const b = keys[j]!;
    return a === b ? 0 : a < b ? -1 : 1;
  });
  return {
    get(customerId: string) {
      let low = 0;
      let high = order.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (keys[order[mid]!]! <= customerId) low = mid + 1;
        else high = mid;
      }
      const index = order[low - 1];
      return index !== undefined && keys[index] === customerId
        ? roster[index]!.agentId
        : undefined;
    },
  };
}

export function changedGradedTickets(
  current: readonly LedgerGradedRow[],
  prior: readonly LedgerGradedRow[],
  priorEventLabelsPublished = true,
) {
  let index = 0;
  return current.filter((ticket) => {
    while (
      index < prior.length &&
      prior[index]!.ticketNumber.localeCompare(ticket.ticketNumber) < 0
    )
      index++;
    const before = prior[index];
    // Re-parsing old source files with today's parser invents a previous
    // label even when that field was never sent to the ledger.
    return (
      (!priorEventLabelsPublished && ticket.eventLabel !== null) ||
      !before ||
      before.ticketNumber !== ticket.ticketNumber ||
      JSON.stringify(before) !== JSON.stringify(ticket)
    );
  });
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
  const gradedOnly = args.includes("--graded-only");
  if (gradedOnly && (wagersOnly || pruneOnly)) {
    console.error(
      "error: --graded-only cannot combine with --wagers-only/--prune-only",
    );
    process.exit(2);
  }
  const gradedRetentionDays = parseIntFlag(args, "--graded-retention-days", 90);
  if (
    !Number.isInteger(gradedRetentionDays) ||
    gradedRetentionDays < 30 ||
    gradedRetentionDays > 720
  ) {
    console.error("error: --graded-retention-days out of range (30..720)");
    process.exit(2);
  }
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
        { wagerRetentionDays, stubRetentionDays, gradedRetentionDays },
        { endpoint: LEDGER_PRUNE_URL },
      );
      console.log(
        JSON.stringify(
          {
            mode: "prune-only",
            wagerRetentionDays,
            stubRetentionDays,
            gradedRetentionDays,
            wagersDeleted: pruneResult["wagersDeleted"] ?? null,
            stubCustomersDeleted: pruneResult["stubCustomersDeleted"] ?? null,
            gradedDeleted: pruneResult["gradedDeleted"] ?? null,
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
      gradedOnly,
    });
    const summary = {
      mode: dryRun ? "dry-run" : "publish",
      wagersOnly: wagersOnly && !full,
      gradedOnly,
      windowDays,
      gradedRows: payload.gradedWagers.length,
      customers: payload.customers.length,
      subnets: payload.subnets.length,
      wagers: payload.wagers.length,
      streamWagers: payload.streamCount,
      streamSkippedRecords: payload.streamSkippedRecords,
      streamOutOfWindow: payload.streamOutOfWindow,
      pendingWagers: payload.pendingCount,
      liveWagers: payload.wagers.filter((w) => w.source === "live").length,
      pendingWagersInLedger: payload.wagers.filter(
        (w) => w.source === "pending",
      ).length,
      gradedMatched: payload.gradedMatched,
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
      breakdownFillRates: computeBreakdownFillRates(payload.wagers),
      gradedBreakdownFillRates: computeBreakdownFillRates(payload.gradedWagers),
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
    let gradedBatches = 0;
    for (let i = 0; i < payload.gradedWagers.length; i += BATCH_SIZE) {
      await postLedgerBatch(token, {
        batchId,
        customers: [],
        subnets: [],
        wagers: [],
        gradedWagers: payload.gradedWagers.slice(i, i + BATCH_SIZE),
      });
      gradedBatches += 1;
    }
    // Retention pruning rides along on full runs only (the 15-minute
    // wagers-only tick never prunes). Fail-soft: upserts already landed.
    let prune: Record<string, unknown> | null = null;
    if (!wagersOnly || full) {
      try {
        const pruneResult = await postLedgerBatch(
          token,
          { wagerRetentionDays, stubRetentionDays, gradedRetentionDays },
          { endpoint: LEDGER_PRUNE_URL },
        );
        prune = {
          wagersDeleted: pruneResult["wagersDeleted"] ?? null,
          stubCustomersDeleted: pruneResult["stubCustomersDeleted"] ?? null,
          gradedDeleted: pruneResult["gradedDeleted"] ?? null,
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
        {
          ...summary,
          batchId,
          customerBatches,
          wagerBatches,
          gradedBatches,
          prune,
        },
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
