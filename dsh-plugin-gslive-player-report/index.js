/**
 * GSLive Player Report (`#/reports/users`) — dependency-free, read-only DSH Host plugin.
 *
 * Exposes five concurrency-safe tools via raw `ctx.tools.register(...)` (no peer dependencies
 * so directory-linked installs work in Electron's Node Host and under Bun), plus five
 * same-origin Host HTTP routes (`/api/gslive-player-report/*`) consumed by `client.js`,
 * and exports `createToolDefinitions(rawConfig)` for the companion stdio MCP server (`mcp.mjs`):
 *
 *   1. `gslive_player_report_url`              — builds canonical `#/reports/users`, `#/reports/summary`, or `#/reports/markets` URLs
 *   2. `gslive_player_report_parse`            — parses Player report CSV to integer cents with zero-PII redaction + market rollup
 *   3. `gslive_player_report_market_breakdown` — computes per-`marketId` breakdown with cent conservation, sorting, and filtering
 *   4. `gslive_player_report_reconcile`        — reconciles parsed CSV or totals against a Summary baseline
 *   5. `gslive_player_report_status`           — reports local reporting pipeline files, cadence, and key schema
 *
 * Strict isolation: zero cross-imports into other `dsh-plugin*` bundles, zero references to
 * external venue namespaces, zero raw player PII in tool/HTTP outputs, and integer-cent math only.
 *
 * @module dsh-plugin-sportsdesk-gslive-player-report
 */

import { createHash } from "node:crypto";
// ast-grep-ignore: node-fs-read-write-file -- Host plugin runs in Node as well as Bun.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveConfiguredRepoPath } from "./repo_path_resolve.js";

export const name = "sportsdesk-gslive-player-report";
export const inject = ["tools"];

export const GSLIVE_REPORT_BASE_URL =
  "https://plive.sportswidgets.pro/manager-tools/";
export const GSLIVE_REPORT_KINDS = Object.freeze([
  "users",
  "summary",
  "markets",
  "events",
  "open-bet",
  "bettor",
]);
export const GSLIVE_SEARCH_BY_MODES = Object.freeze(["agent", "player"]);
export const GSLIVE_UNASSIGNED_MARKET_ID = "UNASSIGNED";
export const GSLIVE_MARKET_SORT_KEYS = Object.freeze([
  "bet",
  "profit",
  "hold",
  "wagers",
  "players",
  "marketId",
]);
export const DEFAULT_CRON = "0 * * * *";
export const HTTP_PREFIX = "/api/gslive-player-report";
export const MAX_HTTP_BODY_BYTES = 8 * 1024 * 1024;
export const TOOL_NAMES = Object.freeze([
  "gslive_player_report_url",
  "gslive_player_report_parse",
  "gslive_player_report_market_breakdown",
  "gslive_player_report_reconcile",
  "gslive_player_report_status",
]);
export const HTTP_ROUTES = Object.freeze([
  `${HTTP_PREFIX}/status`,
  `${HTTP_PREFIX}/url`,
  `${HTTP_PREFIX}/parse`,
  `${HTTP_PREFIX}/market-breakdown`,
  `${HTTP_PREFIX}/reconcile`,
]);

const DEFAULT_CONFIG = Object.freeze({
  repoPath: "",
  partnerId: 118,
  defaultSearchBy: "agent",
  defaultBot: false,
  cron: DEFAULT_CRON,
  bunPath: "bun",
  timeoutMs: 30_000,
});

const MONEY_DECIMAL_RE = /^([+-]?)(?:(\d+)(?:\.(\d+))?|\.(\d+))$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const HASH_HEX_LEN = 16;
const MAX_SAMPLE_ROWS = 50;
const MAX_MARKET_LIMIT = 500;

const PIPELINE_FILES = Object.freeze([
  "src/pricing/holdPercent.ts",
  "src/reporting/clocks.ts",
  "src/reporting/gslive/routes.ts",
  "src/reporting/gslive/player-report.ts",
  "src/reporting/gslive/sync-player-report.ts",
  "tests/gslive_player_report.test.ts",
]);

/**
 * Normalize bundle row config; malformed entries fall back safely to defaults.
 *
 * @param {unknown} raw
 */
export function normalizeConfig(raw) {
  const given = typeof raw === "object" && raw !== null ? raw : {};
  const partnerId =
    Number.isSafeInteger(given.partnerId) && given.partnerId > 0
      ? given.partnerId
      : DEFAULT_CONFIG.partnerId;
  const defaultSearchBy =
    given.defaultSearchBy === "player" || given.defaultSearchBy === "agent"
      ? given.defaultSearchBy
      : DEFAULT_CONFIG.defaultSearchBy;
  const defaultBot =
    typeof given.defaultBot === "boolean"
      ? given.defaultBot
      : DEFAULT_CONFIG.defaultBot;
  const cron =
    typeof given.cron === "string" && given.cron.trim() !== ""
      ? given.cron.trim()
      : DEFAULT_CONFIG.cron;
  const repoPath =
    typeof given.repoPath === "string" ? given.repoPath.trim() : "";
  const bunPath =
    typeof given.bunPath === "string" && given.bunPath.trim() !== ""
      ? given.bunPath.trim()
      : DEFAULT_CONFIG.bunPath;
  const timeoutMs =
    Number.isSafeInteger(given.timeoutMs) &&
    given.timeoutMs >= 1_000 &&
    given.timeoutMs <= 300_000
      ? given.timeoutMs
      : DEFAULT_CONFIG.timeoutMs;
  return {
    repoPath,
    partnerId,
    defaultSearchBy,
    defaultBot,
    cron,
    bunPath,
    timeoutMs,
  };
}

/**
 * Pure integer-cent hold ratio (`betCents === 0 ? 0 : profitCents / betCents`).
 *
 * @param {number} profitCents
 * @param {number} betCents
 * @returns {number}
 */
export function computeHoldPercent(profitCents, betCents) {
  if (!Number.isSafeInteger(profitCents) || !Number.isSafeInteger(betCents)) {
    throw new Error("ERR_PRICING_INVALID_CENTS: cents must be safe integers");
  }
  if (betCents === 0 || profitCents === 0) return 0;
  return profitCents / betCents;
}

/**
 * Deterministic zero-PII player hash (`sha256:<16-hex>`).
 *
 * @param {string} player
 * @returns {string}
 */
export function hashPlayerIdentifier(player) {
  const digest = createHash("sha256")
    .update(String(player))
    .digest("hex")
    .slice(0, HASH_HEX_LEN);
  return `sha256:${digest}`;
}

/**
 * Build canonical GSLive Manager Tools report route URL with deterministic query order.
 *
 * @param {{
 *   kind?: string,
 *   partnerId: number,
 *   fromIso: string,
 *   toIso: string,
 *   searchBy: string,
 *   bot: boolean,
 *   eventId?: string,
 *   t?: number,
 *   baseUrl?: string,
 * }} params
 * @returns {string}
 */
export function buildGSLiveReportUrl(params) {
  const kind = params.kind ?? "users";
  if (!GSLIVE_REPORT_KINDS.includes(kind)) {
    throw new Error(`ERR_GSLIVE_INVALID_ROUTE_KIND: ${String(kind)}`);
  }
  if (!Number.isSafeInteger(params.partnerId) || params.partnerId <= 0) {
    throw new Error(
      `ERR_GSLIVE_INVALID_PARTNER_ID: ${String(params.partnerId)}`,
    );
  }
  if (!GSLIVE_SEARCH_BY_MODES.includes(params.searchBy)) {
    throw new Error(`ERR_GSLIVE_INVALID_SEARCH_BY: ${String(params.searchBy)}`);
  }
  if (typeof params.bot !== "boolean") {
    throw new Error("ERR_GSLIVE_INVALID_BOT: bot must be boolean");
  }
  const fromMs = Date.parse(params.fromIso);
  const toMs = Date.parse(params.toIso);
  if (
    typeof params.fromIso !== "string" ||
    typeof params.toIso !== "string" ||
    params.fromIso.trim() === "" ||
    params.toIso.trim() === "" ||
    Number.isNaN(fromMs) ||
    Number.isNaN(toMs) ||
    fromMs > toMs
  ) {
    throw new Error("ERR_GSLIVE_INVALID_WINDOW: invalid or reversed ISO range");
  }
  // ast-grep-ignore: perf-now-timing -- URL cache-buster requires Unix epoch ms.
  const cacheBusterMs = params.t ?? Date.now();
  if (!Number.isSafeInteger(cacheBusterMs) || cacheBusterMs < 0) {
    throw new Error(`ERR_GSLIVE_INVALID_TIMESTAMP: ${String(cacheBusterMs)}`);
  }
  const base = (params.baseUrl ?? GSLIVE_REPORT_BASE_URL).replace(/\/+$/, "");
  const marketId =
    typeof params.marketId === "string" ? params.marketId.trim() : "";
  const pairs = [
    ["bot", String(params.bot)],
    ["eventId", params.eventId ?? ""],
    ["from", params.fromIso],
  ];
  if (marketId !== "") {
    pairs.push(["marketId", marketId]);
  }
  pairs.push(
    ["partnerId", String(params.partnerId)],
    ["searchBy", params.searchBy],
    ["t", String(cacheBusterMs)],
    ["to", params.toIso],
  );
  const query = new URLSearchParams(pairs);
  return `${base}/#/reports/${kind}?${query.toString()}`;
}

/**
 * Exact decimal-to-signed-integer-cents parser (half-away-from-zero, zero float drift).
 *
 * @param {string} raw
 * @param {string} fieldName
 * @returns {number}
 */
export function parseSignedCents(raw, fieldName) {
  const trimmed = String(raw).trim();
  if (trimmed === "") {
    throw new Error(`ERR_GSLIVE_PLAYER_INVALID_MONEY: ${fieldName} is empty`);
  }
  let accountingNegative = false;
  let unwrapped = trimmed;
  if (unwrapped.startsWith("(") && unwrapped.endsWith(")")) {
    accountingNegative = true;
    unwrapped = unwrapped.slice(1, -1).trim();
  }
  const cleaned = unwrapped.replace(/[$,\s]/g, "");
  const match = MONEY_DECIMAL_RE.exec(cleaned);
  if (match === null) {
    throw new Error(
      `ERR_GSLIVE_PLAYER_INVALID_MONEY: ${fieldName} is invalid ("${trimmed}")`,
    );
  }
  const explicitNegative = match[1] === "-";
  if (accountingNegative && explicitNegative) {
    throw new Error(
      `ERR_GSLIVE_PLAYER_INVALID_MONEY: ${fieldName} combines parens and minus`,
    );
  }
  const sign = accountingNegative || explicitNegative ? -1n : 1n;
  const whole = BigInt(match[2] ?? "0");
  const fracRaw = match[3] ?? match[4] ?? "";
  const thousandths =
    sign * (whole * 1_000n + BigInt(fracRaw.padEnd(3, "0").slice(0, 3)));
  const quotient = thousandths / 10n;
  const remainder = thousandths % 10n;
  const centsBigInt =
    (remainder >= 5n && thousandths >= 0n) ||
    (remainder <= -5n && thousandths < 0n)
      ? quotient + (thousandths >= 0n ? 1n : -1n)
      : quotient;
  if (centsBigInt > MAX_SAFE_BIGINT || centsBigInt < MIN_SAFE_BIGINT) {
    throw new Error(`ERR_GSLIVE_PLAYER_INVALID_MONEY: ${fieldName} overflow`);
  }
  const cents = Number(centsBigInt);
  return cents === 0 ? 0 : cents;
}

function splitCsvLine(line) {
  const res = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      res.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  res.push(cur);
  return res;
}

function resolveCsvColumns(headerCols) {
  let player = null;
  let profit = null;
  let bet = null;
  let wagerCount = null;
  let toWin = null;
  let marketId = null;
  for (let i = 0; i < headerCols.length; i += 1) {
    const key = headerCols[i]
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    if (
      player === null &&
      (key === "player" ||
        key === "playerid" ||
        key === "login" ||
        key === "user" ||
        key === "userid")
    ) {
      player = i;
    } else if (
      profit === null &&
      (key === "profit" || key === "profitusd" || key === "net")
    ) {
      profit = i;
    } else if (
      bet === null &&
      (key === "bet" || key === "bets" || key === "risk" || key === "handle")
    ) {
      bet = i;
    } else if (
      wagerCount === null &&
      (key === "wagercount" || key === "wagers" || key === "tickets")
    ) {
      wagerCount = i;
    } else if (toWin === null && (key === "towin" || key === "towinusd")) {
      toWin = i;
    } else if (
      marketId === null &&
      (key === "marketid" ||
        key === "market" ||
        key === "marketcode" ||
        key === "marketkey")
    ) {
      marketId = i;
    }
  }
  if (player !== null && profit !== null && bet !== null) {
    return { player, profit, bet, wagerCount, toWin, marketId };
  }
  return {
    player: 0,
    profit: 1,
    bet: 2,
    wagerCount: headerCols.length > 4 ? 4 : null,
    toWin: headerCols.length > 5 ? 5 : null,
    marketId,
  };
}

function compareMarketBreakdownRows(a, b, sortBy) {
  let diff = 0;
  switch (sortBy) {
    case "bet":
      diff = b.betCents - a.betCents;
      break;
    case "profit":
      diff = b.profitCents - a.profitCents;
      break;
    case "hold":
      diff = b.holdPercent - a.holdPercent;
      break;
    case "wagers":
      diff = b.wagerCount - a.wagerCount;
      break;
    case "players":
      diff = b.playerCount - a.playerCount;
      break;
    case "marketId":
      diff = a.marketId.localeCompare(b.marketId);
      break;
    default:
      break;
  }
  if (diff !== 0) return diff;
  const absProfitDiff = Math.abs(b.profitCents) - Math.abs(a.profitCents);
  if (absProfitDiff !== 0) return absProfitDiff;
  return a.marketId.localeCompare(b.marketId);
}

/**
 * Compute per-`marketId` breakdown from redacted Player report rows with exact
 * signed integer-cent conservation and zero raw player identifiers.
 *
 * @param {readonly {
 *   playerHash: string,
 *   profitCents: number,
 *   betCents: number,
 *   toWinCents: number,
 *   wagerCount: number,
 *   marketId?: string,
 * }[]} rows
 * @param {{ sortBy?: string, marketId?: string, limit?: number }} [options]
 */
export function computeMarketBreakdown(rows, options = {}) {
  const sortBy = options.sortBy ?? "bet";
  if (!GSLIVE_MARKET_SORT_KEYS.includes(sortBy)) {
    throw new Error(
      `ERR_GSLIVE_PLAYER_INVALID_SORT: unsupported sortBy "${String(sortBy)}"`,
    );
  }
  if (
    options.limit !== undefined &&
    (!Number.isSafeInteger(options.limit) ||
      options.limit < 0 ||
      options.limit > MAX_MARKET_LIMIT)
  ) {
    throw new Error(
      `ERR_GSLIVE_PLAYER_INVALID_COUNT: limit must be an integer in 0..${MAX_MARKET_LIMIT}`,
    );
  }

  const buckets = new Map();
  const allPlayers = new Set();
  let totalProfitCents = 0;
  let totalBetCents = 0;
  let totalToWinCents = 0;
  let totalWagerCount = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const key =
      typeof row.marketId === "string" && row.marketId.trim() !== ""
        ? row.marketId.trim()
        : GSLIVE_UNASSIGNED_MARKET_ID;
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = {
        players: new Set(),
        rowCount: 0,
        profitCents: 0,
        betCents: 0,
        toWinCents: 0,
        wagerCount: 0,
      };
      buckets.set(key, bucket);
    }

    bucket.players.add(row.playerHash);
    bucket.rowCount += 1;
    bucket.profitCents += row.profitCents;
    bucket.betCents += row.betCents;
    bucket.toWinCents += row.toWinCents;
    bucket.wagerCount += row.wagerCount;

    allPlayers.add(row.playerHash);
    totalProfitCents += row.profitCents;
    totalBetCents += row.betCents;
    totalToWinCents += row.toWinCents;
    totalWagerCount += row.wagerCount;
  }

  if (
    !Number.isSafeInteger(totalProfitCents) ||
    !Number.isSafeInteger(totalBetCents) ||
    !Number.isSafeInteger(totalToWinCents) ||
    !Number.isSafeInteger(totalWagerCount)
  ) {
    throw new Error(
      "ERR_GSLIVE_PLAYER_TOTAL_OVERFLOW: aggregated market breakdown totals exceed safe integer bounds",
    );
  }

  let checkProfitCents = 0;
  let checkBetCents = 0;
  let checkToWinCents = 0;
  let checkWagerCount = 0;
  let checkRowCount = 0;

  const allMarkets = [];
  for (const [marketId, bucket] of buckets) {
    if (
      !Number.isSafeInteger(bucket.profitCents) ||
      !Number.isSafeInteger(bucket.betCents) ||
      !Number.isSafeInteger(bucket.toWinCents) ||
      !Number.isSafeInteger(bucket.wagerCount)
    ) {
      throw new Error(
        `ERR_GSLIVE_PLAYER_TOTAL_OVERFLOW: market "${marketId}" totals exceed safe integer bounds`,
      );
    }
    checkProfitCents += bucket.profitCents;
    checkBetCents += bucket.betCents;
    checkToWinCents += bucket.toWinCents;
    checkWagerCount += bucket.wagerCount;
    checkRowCount += bucket.rowCount;

    allMarkets.push({
      marketId,
      playerCount: bucket.players.size,
      rowCount: bucket.rowCount,
      profitCents: bucket.profitCents,
      betCents: bucket.betCents,
      toWinCents: bucket.toWinCents,
      wagerCount: bucket.wagerCount,
      holdPercent: computeHoldPercent(bucket.profitCents, bucket.betCents),
      betShare:
        totalBetCents === 0 || bucket.betCents === 0
          ? 0
          : bucket.betCents / totalBetCents,
    });
  }

  const conservationVerified =
    checkProfitCents === totalProfitCents &&
    checkBetCents === totalBetCents &&
    checkToWinCents === totalToWinCents &&
    checkWagerCount === totalWagerCount &&
    checkRowCount === rows.length;

  allMarkets.sort((a, b) => compareMarketBreakdownRows(a, b, sortBy));

  const filterMarketId =
    typeof options.marketId === "string" && options.marketId.trim() !== ""
      ? options.marketId.trim()
      : null;
  const filtered =
    filterMarketId !== null
      ? allMarkets.filter((m) => m.marketId === filterMarketId)
      : allMarkets;
  const markets =
    options.limit !== undefined ? filtered.slice(0, options.limit) : filtered;

  return {
    totalMarketCount: allMarkets.length,
    marketCount: markets.length,
    truncated: markets.length < filtered.length,
    conservationVerified,
    totalRowCount: rows.length,
    totalPlayerCount: allPlayers.size,
    totalProfitCents,
    totalBetCents,
    totalToWinCents,
    totalWagerCount,
    holdPercent: computeHoldPercent(totalProfitCents, totalBetCents),
    sortBy,
    filterMarketId,
    markets,
  };
}

/**
 * Parse GSLive Player CSV into integer-cent records with SHA-256 redacted player tokens
 * and per-`marketId` breakdown.
 *
 * @param {string} csvText
 */
export function parseGSLivePlayerCsvRedacted(csvText) {
  const normalized = csvText.startsWith("\uFEFF") ? csvText.slice(1) : csvText;
  const lines = normalized.split(/\r?\n/);
  if (lines.length === 0 || lines[0].trim() === "") {
    throw new Error("ERR_GSLIVE_PLAYER_CSV_EMPTY: CSV has no header row");
  }
  const headerCols = splitCsvLine(lines[0]);
  if (headerCols.length < 3) {
    throw new Error(
      `ERR_GSLIVE_PLAYER_CSV_MALFORMED: expected >= 3 header columns, got ${headerCols.length}`,
    );
  }
  const colMap = resolveCsvColumns(headerCols);
  const rows = [];
  let profitCents = 0;
  let betCents = 0;
  let toWinCents = 0;
  let wagerCount = 0;

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.trim() === "") continue;
    const cols = splitCsvLine(line);
    if (cols.length < 3) {
      throw new Error(
        `ERR_GSLIVE_PLAYER_CSV_MALFORMED: row ${i} has ${cols.length} columns`,
      );
    }
    const rawPlayer = cols[colMap.player];
    if (rawPlayer === undefined) continue;
    const player = rawPlayer.trim();
    if (player === "") continue;

    const pCents = parseSignedCents(cols[colMap.profit], `row[${i}].profit`);
    const bCents = parseSignedCents(cols[colMap.bet], `row[${i}].bet`);

    let rowWagerCount = 0;
    if (colMap.wagerCount !== null && cols[colMap.wagerCount] !== undefined) {
      const trimmed = cols[colMap.wagerCount].trim();
      if (trimmed !== "") {
        const cleaned = trimmed.replace(/[,\s]/g, "");
        if (!/^\d+$/.test(cleaned)) {
          throw new Error(
            `ERR_GSLIVE_PLAYER_INVALID_COUNT: row ${i} wagerCount "${trimmed}"`,
          );
        }
        const parsed = Number(cleaned);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new Error(
            `ERR_GSLIVE_PLAYER_INVALID_COUNT: row ${i} unsafe wagerCount "${trimmed}"`,
          );
        }
        rowWagerCount = parsed === 0 ? 0 : parsed;
      }
    }

    let rowToWinCents = 0;
    if (colMap.toWin !== null && cols[colMap.toWin] !== undefined) {
      const trimmed = cols[colMap.toWin].trim();
      if (trimmed !== "") {
        rowToWinCents = parseSignedCents(trimmed, `row[${i}].toWin`);
      }
    }

    let marketId;
    if (colMap.marketId !== null && cols[colMap.marketId] !== undefined) {
      const trimmed = cols[colMap.marketId].trim();
      if (trimmed !== "") {
        marketId = trimmed;
      }
    }

    profitCents += pCents;
    betCents += bCents;
    toWinCents += rowToWinCents;
    wagerCount += rowWagerCount;

    rows.push({
      playerHash: hashPlayerIdentifier(player),
      profitCents: pCents,
      betCents: bCents,
      toWinCents: rowToWinCents,
      wagerCount: rowWagerCount,
      holdPercent: computeHoldPercent(pCents, bCents),
      ...(marketId !== undefined ? { marketId } : {}),
    });
  }

  if (
    !Number.isSafeInteger(profitCents) ||
    !Number.isSafeInteger(betCents) ||
    !Number.isSafeInteger(toWinCents) ||
    !Number.isSafeInteger(wagerCount)
  ) {
    throw new Error(
      "ERR_GSLIVE_PLAYER_TOTAL_OVERFLOW: aggregated report totals exceed safe integer bounds",
    );
  }

  const breakdown = computeMarketBreakdown(rows);

  return {
    playerCount: rows.length,
    profitCents,
    betCents,
    toWinCents,
    wagerCount,
    holdPercent: computeHoldPercent(profitCents, betCents),
    marketCount: breakdown.totalMarketCount,
    marketBreakdown: breakdown.markets,
    rows,
  };
}

/**
 * Build a collision-free append-only R2 snapshot key scoped to the full report
 * identity (`partnerId`, `fromIso`, `toIso`, `searchBy`, `bot`, `eventId`,
 * plus optional `marketId`).
 *
 * @param {{
 *   partnerId: number,
 *   fromIso: string,
 *   toIso: string,
 *   searchBy: string,
 *   bot: boolean,
 *   eventId?: string,
 *   marketId?: string,
 * }} params
 * @returns {string}
 */
export function buildSnapshotKey(params) {
  const dateKey = String(params.fromIso).slice(0, 10);
  const trimmedMarketId =
    typeof params.marketId === "string" ? params.marketId.trim() : "";
  const scopeTuple =
    trimmedMarketId !== ""
      ? [
          params.partnerId,
          params.fromIso,
          params.toIso,
          params.searchBy,
          params.bot,
          params.eventId ?? "",
          trimmedMarketId,
        ]
      : [
          params.partnerId,
          params.fromIso,
          params.toIso,
          params.searchBy,
          params.bot,
          params.eventId ?? "",
        ];
  const scopeDigest = createHash("sha256")
    .update(JSON.stringify(scopeTuple))
    .digest("hex")
    .slice(0, HASH_HEX_LEN);
  return `gslive/players/${params.partnerId}/${dateKey}-${params.searchBy}-${scopeDigest}.json`;
}

/**
 * Reconcile aggregated integer-cent totals against a Summary baseline.
 * Fails closed when `summaryPlayerCount` is requested without a current `playerCount`.
 *
 * @param {{ profitCents: number, betCents: number, playerCount?: number }} totals
 * @param {{ summaryProfitCents?: number, summaryBetCents?: number, summaryPlayerCount?: number }} baseline
 */
export function reconcileWithSummary(totals, baseline) {
  const profitDeltaCents =
    baseline.summaryProfitCents !== undefined
      ? totals.profitCents - baseline.summaryProfitCents
      : null;
  const betDeltaCents =
    baseline.summaryBetCents !== undefined
      ? totals.betCents - baseline.summaryBetCents
      : null;
  const countCheckMissing =
    baseline.summaryPlayerCount !== undefined &&
    totals.playerCount === undefined;
  const playerCountDelta =
    baseline.summaryPlayerCount !== undefined &&
    totals.playerCount !== undefined
      ? totals.playerCount - baseline.summaryPlayerCount
      : null;
  const matched =
    !countCheckMissing &&
    (profitDeltaCents === null || profitDeltaCents === 0) &&
    (betDeltaCents === null || betDeltaCents === 0) &&
    (playerCountDelta === null || playerCountDelta === 0);
  return {
    matched,
    code: countCheckMissing
      ? "ERR_GSLIVE_PLAYER_RECONCILIATION_COUNT_MISSING"
      : matched
        ? "OK"
        : "ERR_GSLIVE_PLAYER_RECONCILIATION_MISMATCH",
    profitDeltaCents,
    betDeltaCents,
    playerCountDelta,
  };
}

function invalidArguments(message) {
  return {
    ok: false,
    code: "ERR_INVALID_ARGUMENTS",
    message,
  };
}

function toErrorResult(error) {
  const message = error instanceof Error ? error.message : String(error);
  const colonIdx = message.indexOf(":");
  const code =
    colonIdx > 0 && message.startsWith("ERR_")
      ? message.slice(0, colonIdx)
      : "ERR_GSLIVE_PLAYER_REPORT";
  return { ok: false, code, message };
}

/**
 * Build the five canonical read-only tool definitions shared by the Cordis Host
 * plugin (`apply`), same-origin HTTP routes (`/api/gslive-player-report/*`),
 * and the standalone stdio MCP server (`mcp.mjs`).
 *
 * @param {unknown} [rawConfig]
 */
export function createToolDefinitions(rawConfig) {
  const config = normalizeConfig(rawConfig);

  const urlTool = {
    name: "gslive_player_report_url",
    description:
      "Build a canonical GSLive Manager Tools #/reports/users, #/reports/summary, or #/reports/markets URL with validated ISO bounds and deterministic query ordering.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: [...GSLIVE_REPORT_KINDS],
          description: "Report route kind (default 'users').",
        },
        partnerId: {
          type: "integer",
          description: "Positive partner id (defaults to plugin config, 118).",
        },
        fromIso: {
          type: "string",
          description: "Window start ISO-8601 UTC timestamp.",
        },
        toIso: {
          type: "string",
          description: "Window end ISO-8601 UTC timestamp.",
        },
        searchBy: {
          type: "string",
          enum: [...GSLIVE_SEARCH_BY_MODES],
          description: "Grouping mode: 'agent' or 'player'.",
        },
        bot: {
          type: "boolean",
          description: "Include bot report flag (default false).",
        },
        eventId: {
          type: "string",
          description: "Optional eventId filter (default '').",
        },
        marketId: {
          type: "string",
          description:
            "Optional marketId filter (omitted from query when blank).",
        },
        t: {
          type: "integer",
          description: "Optional epoch-ms cache buster (default Date.now()).",
        },
      },
      required: ["fromIso", "toIso"],
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      if (typeof args !== "object" || args === null) {
        return invalidArguments("arguments must be an object");
      }
      try {
        const searchBy = args.searchBy ?? config.defaultSearchBy;
        const partnerId = args.partnerId ?? config.partnerId;
        const bot = args.bot ?? config.defaultBot;
        const eventId = typeof args.eventId === "string" ? args.eventId : "";
        const marketId =
          typeof args.marketId === "string" ? args.marketId.trim() : "";
        const url = buildGSLiveReportUrl({
          kind: args.kind ?? "users",
          partnerId,
          fromIso: args.fromIso,
          toIso: args.toIso,
          searchBy,
          bot,
          eventId,
          ...(marketId !== "" ? { marketId } : {}),
          ...(args.t !== undefined ? { t: args.t } : {}),
        });
        return {
          ok: true,
          url,
          r2Key: buildSnapshotKey({
            partnerId,
            fromIso: args.fromIso,
            toIso: args.toIso,
            searchBy,
            bot,
            eventId,
            ...(marketId !== "" ? { marketId } : {}),
          }),
        };
      } catch (error) {
        return toErrorResult(error);
      }
    },
  };

  const parseTool = {
    name: "gslive_player_report_parse",
    description:
      "Parse a GSLive Player report CSV into signed integer cents, hold %, and per-marketId breakdown. Redacts every player identifier to sha256:<16> so zero raw PII leaves the tool.",
    inputSchema: {
      type: "object",
      properties: {
        csvText: {
          type: "string",
          description:
            "Raw CSV text exported from GS Manager Tools #/reports/users.",
        },
        sampleLimit: {
          type: "integer",
          description:
            "Max redacted sample rows to include (0..50, default 10).",
        },
        marketLimit: {
          type: "integer",
          description:
            "Max per-marketId breakdown rows to include (0..500, default 50).",
        },
      },
      required: ["csvText"],
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      if (
        typeof args !== "object" ||
        args === null ||
        typeof args.csvText !== "string"
      ) {
        return invalidArguments("csvText string is required");
      }
      const rawLimit = args.sampleLimit ?? 10;
      if (
        !Number.isSafeInteger(rawLimit) ||
        rawLimit < 0 ||
        rawLimit > MAX_SAMPLE_ROWS
      ) {
        return invalidArguments(
          `sampleLimit must be an integer in 0..${MAX_SAMPLE_ROWS}`,
        );
      }
      const rawMarketLimit = args.marketLimit ?? 50;
      if (
        !Number.isSafeInteger(rawMarketLimit) ||
        rawMarketLimit < 0 ||
        rawMarketLimit > MAX_MARKET_LIMIT
      ) {
        return invalidArguments(
          `marketLimit must be an integer in 0..${MAX_MARKET_LIMIT}`,
        );
      }
      try {
        const parsed = parseGSLivePlayerCsvRedacted(args.csvText);
        const marketBreakdown = parsed.marketBreakdown.slice(0, rawMarketLimit);
        return {
          ok: true,
          redaction: "sha256:16-hex (zero raw player identifiers)",
          playerCount: parsed.playerCount,
          marketCount: parsed.marketCount,
          profitCents: parsed.profitCents,
          betCents: parsed.betCents,
          toWinCents: parsed.toWinCents,
          wagerCount: parsed.wagerCount,
          holdPercent: parsed.holdPercent,
          marketBreakdownTruncated:
            marketBreakdown.length < parsed.marketBreakdown.length,
          marketBreakdown,
          sampleRows: parsed.rows.slice(0, rawLimit),
        };
      } catch (error) {
        return toErrorResult(error);
      }
    },
  };

  const marketBreakdownTool = {
    name: "gslive_player_report_market_breakdown",
    description:
      "Aggregate a GSLive Player report CSV into a per-marketId breakdown (profitCents, betCents, toWinCents, wagerCount, distinct playerCount, holdPercent, betShare) with verified integer-cent conservation and zero raw player PII.",
    inputSchema: {
      type: "object",
      properties: {
        csvText: {
          type: "string",
          description:
            "Raw CSV text exported from GS Manager Tools (optional Market ID / Market column; rows without one roll into 'UNASSIGNED').",
        },
        marketId: {
          type: "string",
          description:
            "Optional exact marketId filter to inspect a single market.",
        },
        sortBy: {
          type: "string",
          enum: [...GSLIVE_MARKET_SORT_KEYS],
          description:
            "Sort order: 'bet' (default), 'profit', 'hold', 'wagers', 'players', or 'marketId'.",
        },
        limit: {
          type: "integer",
          description: "Max market rows to return (0..500, default 100).",
        },
      },
      required: ["csvText"],
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      if (
        typeof args !== "object" ||
        args === null ||
        typeof args.csvText !== "string"
      ) {
        return invalidArguments("csvText string is required");
      }
      const sortBy = args.sortBy ?? "bet";
      if (
        typeof sortBy !== "string" ||
        !GSLIVE_MARKET_SORT_KEYS.includes(sortBy)
      ) {
        return invalidArguments(
          `sortBy must be one of: ${GSLIVE_MARKET_SORT_KEYS.join(", ")}`,
        );
      }
      const limit = args.limit ?? 100;
      if (
        !Number.isSafeInteger(limit) ||
        limit < 0 ||
        limit > MAX_MARKET_LIMIT
      ) {
        return invalidArguments(
          `limit must be an integer in 0..${MAX_MARKET_LIMIT}`,
        );
      }
      if (args.marketId !== undefined && typeof args.marketId !== "string") {
        return invalidArguments("marketId must be a string when provided");
      }
      try {
        const parsed = parseGSLivePlayerCsvRedacted(args.csvText);
        const breakdown = computeMarketBreakdown(parsed.rows, {
          sortBy,
          limit,
          ...(args.marketId !== undefined ? { marketId: args.marketId } : {}),
        });
        return {
          ok: true,
          redaction: "sha256:16-hex (zero raw player identifiers)",
          ...breakdown,
        };
      } catch (error) {
        return toErrorResult(error);
      }
    },
  };

  const reconcileTool = {
    name: "gslive_player_report_reconcile",
    description:
      "Cross-check GSLive Player report totals (from csvText or integer-cent sums) against a Summary baseline (summary?searchBy=player). Fails closed on any 1-cent mismatch.",
    inputSchema: {
      type: "object",
      properties: {
        csvText: {
          type: "string",
          description:
            "Optional CSV export to parse and aggregate before reconciling.",
        },
        profitCents: {
          type: "integer",
          description:
            "Aggregated signed integer profit cents (when csvText is omitted).",
        },
        betCents: {
          type: "integer",
          description:
            "Aggregated signed integer bet cents (when csvText is omitted).",
        },
        playerCount: {
          type: "integer",
          description: "Optional record count (when csvText is omitted).",
        },
        summaryProfitCents: {
          type: "integer",
          description: "Expected Summary baseline profit in integer cents.",
        },
        summaryBetCents: {
          type: "integer",
          description: "Expected Summary baseline bet in integer cents.",
        },
        summaryPlayerCount: {
          type: "integer",
          description: "Optional expected Summary player count.",
        },
      },
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      if (typeof args !== "object" || args === null) {
        return invalidArguments("arguments must be an object");
      }
      if (
        args.summaryProfitCents === undefined &&
        args.summaryBetCents === undefined &&
        args.summaryPlayerCount === undefined
      ) {
        return invalidArguments(
          "at least one of summaryProfitCents, summaryBetCents, or summaryPlayerCount is required",
        );
      }
      try {
        let totals;
        if (typeof args.csvText === "string") {
          const parsed = parseGSLivePlayerCsvRedacted(args.csvText);
          totals = {
            profitCents: parsed.profitCents,
            betCents: parsed.betCents,
            playerCount: parsed.playerCount,
          };
        } else {
          if (
            !Number.isSafeInteger(args.profitCents) ||
            !Number.isSafeInteger(args.betCents)
          ) {
            return invalidArguments(
              "provide either csvText or integer profitCents and betCents",
            );
          }
          if (
            args.summaryPlayerCount !== undefined &&
            (!Number.isSafeInteger(args.playerCount) || args.playerCount < 0)
          ) {
            return invalidArguments(
              "non-negative integer playerCount is required when summaryPlayerCount is provided without csvText",
            );
          }
          totals = {
            profitCents: args.profitCents,
            betCents: args.betCents,
            ...(Number.isSafeInteger(args.playerCount)
              ? { playerCount: args.playerCount }
              : {}),
          };
        }
        const reconciliation = reconcileWithSummary(totals, {
          ...(args.summaryProfitCents !== undefined
            ? { summaryProfitCents: args.summaryProfitCents }
            : {}),
          ...(args.summaryBetCents !== undefined
            ? { summaryBetCents: args.summaryBetCents }
            : {}),
          ...(args.summaryPlayerCount !== undefined
            ? { summaryPlayerCount: args.summaryPlayerCount }
            : {}),
        });
        return {
          ok: reconciliation.matched,
          ...reconciliation,
          totals,
          holdPercent: computeHoldPercent(totals.profitCents, totals.betCents),
        };
      } catch (error) {
        return toErrorResult(error);
      }
    },
  };

  const statusTool = {
    name: "gslive_player_report_status",
    description:
      "Inspect local sportsdesk-ops checkout readiness for the GSLive Player report pipeline (files present, cron cadence, R2 key template, and read-only boundary).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    async execute() {
      let repoPath = null;
      let repoError = null;
      try {
        repoPath = resolveConfiguredRepoPath(config.repoPath);
      } catch (error) {
        repoError = error instanceof Error ? error.message : String(error);
      }
      const files = PIPELINE_FILES.map((rel) => ({
        path: rel,
        present: repoPath !== null && existsSync(join(repoPath, rel)),
      }));
      const allPresent = files.every((entry) => entry.present);
      return {
        ok: repoError === null && allPresent,
        plugin: name,
        mode: "read-only",
        cron: config.cron,
        defaultPartnerId: config.partnerId,
        defaultSearchBy: config.defaultSearchBy,
        defaultBot: config.defaultBot,
        r2KeyTemplate:
          "gslive/players/<partnerId>/<YYYY-MM-DD>-<searchBy>-<scopeHash16>.json",
        repoResolved: repoPath !== null,
        repoError,
        files,
      };
    },
  };

  return [urlTool, parseTool, marketBreakdownTool, reconcileTool, statusTool];
}

/* -------------------------------------------------------------------------- */
/* Same-origin Host HTTP carrier (consumed by client.js in Harness Web UI)    */
/* -------------------------------------------------------------------------- */

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(payload);
}

function readOriginAllowed(expectedOrigin, req) {
  const origin = req?.headers?.origin;
  if (typeof origin !== "string" || origin.trim() === "") return true;
  if (typeof expectedOrigin !== "string" || expectedOrigin.trim() === "") {
    return false;
  }
  return origin.trim() === expectedOrigin.trim();
}

function readJsonBody(req, maxBytes = MAX_HTTP_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    if (typeof req?.body === "string") {
      try {
        resolve(JSON.parse(req.body));
      } catch {
        reject(new Error("ERR_INVALID_JSON: request body is not valid JSON"));
      }
      return;
    }
    if (typeof req?.body === "object" && req.body !== null) {
      resolve(req.body);
      return;
    }
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        reject(new Error(`ERR_BODY_TOO_LARGE: exceeds ${maxBytes} byte limit`));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw === "") {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("ERR_INVALID_JSON: request body is not valid JSON"));
      }
    });
    req.on("error", (error) => reject(error));
  });
}

function registerHttpRoute(webServer, originRef, method, path, handler) {
  return webServer.register({
    kind: "exact",
    path,
    handler: async (req, res) => {
      if (req.method !== method) {
        sendJson(res, 405, {
          ok: false,
          code: "ERR_METHOD_NOT_ALLOWED",
          message: `${method} only`,
        });
        return;
      }
      if (!readOriginAllowed(originRef.value, req)) {
        sendJson(res, 403, {
          ok: false,
          code: "ERR_ORIGIN_REFUSED",
          message: "cross-origin request refused",
        });
        return;
      }
      try {
        await handler(req, res);
      } catch (error) {
        const result = toErrorResult(error);
        const status =
          result.code === "ERR_BODY_TOO_LARGE"
            ? 413
            : result.code === "ERR_INVALID_JSON" ||
                result.code === "ERR_INVALID_ARGUMENTS"
              ? 400
              : 500;
        sendJson(res, status, result);
      }
    },
  });
}

/**
 * Cordis plugin entrypoint: registers five read-only Host tools and optional
 * same-origin `/api/gslive-player-report/*` routes for the Harness Web UI.
 *
 * @param {{
 *   tools?: { register?: (def: unknown) => (() => void) | void },
 *   inject?: (deps: string[], cb: (subCtx: { webServer?: unknown }) => void) => void,
 * }} ctx
 * @param {unknown} [rawConfig]
 */
export function apply(ctx, rawConfig) {
  const tools = createToolDefinitions(rawConfig);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const disposers = [];

  for (const tool of tools) {
    if (!ctx?.tools || typeof ctx.tools.register !== "function") break;
    const dispose = ctx.tools.register(tool);
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  const originRef = { value: null };
  if (typeof ctx?.inject === "function") {
    ctx.inject(["webServer"], (serverCtx) => {
      const webServer = serverCtx?.webServer;
      if (!webServer || typeof webServer.register !== "function") return;
      try {
        originRef.value =
          typeof webServer.getOrigin === "function"
            ? webServer.getOrigin()
            : null;
      } catch {
        // ignore: webServer may not report an origin in test doubles
        originRef.value = null;
      }

      const statusTool = byName.get("gslive_player_report_status");
      const urlTool = byName.get("gslive_player_report_url");
      const parseTool = byName.get("gslive_player_report_parse");
      const marketBreakdownTool = byName.get(
        "gslive_player_report_market_breakdown",
      );
      const reconcileTool = byName.get("gslive_player_report_reconcile");

      disposers.push(
        registerHttpRoute(
          webServer,
          originRef,
          "GET",
          `${HTTP_PREFIX}/status`,
          async (_req, res) => {
            const payload = await statusTool.execute({});
            sendJson(res, 200, payload);
          },
        ),
        registerHttpRoute(
          webServer,
          originRef,
          "GET",
          `${HTTP_PREFIX}/url`,
          async (req, res) => {
            const rawUrl =
              typeof req.url === "string" ? req.url : `${HTTP_PREFIX}/url`;
            const params = new URL(rawUrl, "http://127.0.0.1").searchParams;
            const args = {};
            const kind = params.get("kind");
            if (kind !== null && kind !== "") args.kind = kind;
            const partnerId = params.get("partnerId");
            if (partnerId !== null && partnerId !== "") {
              args.partnerId = Number(partnerId);
            }
            const fromIso = params.get("fromIso");
            if (fromIso !== null) args.fromIso = fromIso;
            const toIso = params.get("toIso");
            if (toIso !== null) args.toIso = toIso;
            const searchBy = params.get("searchBy");
            if (searchBy !== null && searchBy !== "") args.searchBy = searchBy;
            const bot = params.get("bot");
            if (bot === "true" || bot === "false") args.bot = bot === "true";
            const eventId = params.get("eventId");
            if (eventId !== null) args.eventId = eventId;
            const marketId = params.get("marketId");
            if (marketId !== null && marketId !== "") args.marketId = marketId;
            const t = params.get("t");
            if (t !== null && t !== "") args.t = Number(t);

            const payload = await urlTool.execute(args);
            sendJson(res, payload.ok ? 200 : 400, payload);
          },
        ),
        registerHttpRoute(
          webServer,
          originRef,
          "POST",
          `${HTTP_PREFIX}/parse`,
          async (req, res) => {
            const body = await readJsonBody(req);
            const payload = await parseTool.execute(body);
            sendJson(res, payload.ok ? 200 : 400, payload);
          },
        ),
        registerHttpRoute(
          webServer,
          originRef,
          "POST",
          `${HTTP_PREFIX}/market-breakdown`,
          async (req, res) => {
            const body = await readJsonBody(req);
            const payload = await marketBreakdownTool.execute(body);
            sendJson(res, payload.ok ? 200 : 400, payload);
          },
        ),
        registerHttpRoute(
          webServer,
          originRef,
          "POST",
          `${HTTP_PREFIX}/reconcile`,
          async (req, res) => {
            const body = await readJsonBody(req);
            const payload = await reconcileTool.execute(body);
            const status =
              payload.ok ||
              payload.code === "ERR_GSLIVE_PLAYER_RECONCILIATION_MISMATCH"
                ? 200
                : 400;
            sendJson(res, status, payload);
          },
        ),
      );
    });
  }

  return () => {
    for (const dispose of disposers) dispose();
  };
}
