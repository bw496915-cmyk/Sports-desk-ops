/**
 * @file src/reporting/gslive/player-report.ts
 * @description GSLive Manager Tools Player report (`#/reports/users`) contract, CSV parser,
 * integer-cent boundary normalization, Summary reconciliation, and zero-PII log redaction.
 *
 * Strictly isolated from `F402*`. Hold % is derived in `src/pricing/holdPercent.ts` and
 * re-exported here.
 */

import { computeHoldPercent } from "../../pricing/holdPercent.ts";
import {
  buildGSLiveReportUrl,
  type GSLiveEventFilter,
  type GSLiveMarketKey,
  type GSLiveReportSearchBy,
} from "./routes.ts";

export { computeHoldPercent, type GSLiveMarketKey };
export type GSLiveTraceToken = string;

export const GSLIVE_PLAYER_HASH_HEX_LEN = 16;
export const GSLIVE_UNASSIGNED_MARKET_ID: GSLiveMarketKey = "UNASSIGNED";
export const GSLIVE_MARKET_SORT_KEYS = [
  "bet",
  "profit",
  "hold",
  "wagers",
  "players",
  "marketId",
] as const;

export type GSLiveMarketBreakdownSortBy =
  (typeof GSLIVE_MARKET_SORT_KEYS)[number];

export type GSLivePlayerReportErrorCode =
  | "ERR_GSLIVE_PLAYER_CSV_EMPTY"
  | "ERR_GSLIVE_PLAYER_CSV_MALFORMED"
  | "ERR_GSLIVE_PLAYER_INVALID_MONEY"
  | "ERR_GSLIVE_PLAYER_INVALID_COUNT"
  | "ERR_GSLIVE_PLAYER_INVALID_SORT"
  | "ERR_GSLIVE_PLAYER_TOTAL_OVERFLOW"
  | "ERR_GSLIVE_PLAYER_RECONCILIATION_MISMATCH";

export class GSLivePlayerReportError extends Error {
  readonly code: GSLivePlayerReportErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: GSLivePlayerReportErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "GSLivePlayerReportError";
    this.code = code;
    this.details = details;
  }
}

export interface GSLivePlayerRecord {
  readonly player: string;
  readonly profitCents: number;
  readonly betCents: number;
  readonly toWinCents: number;
  readonly wagerCount: number;
  readonly marketId?: GSLiveMarketKey;
}

export interface GSLiveMarketBreakdownRow {
  readonly marketId: GSLiveMarketKey;
  readonly playerCount: number;
  readonly rowCount: number;
  readonly profitCents: number;
  readonly betCents: number;
  readonly toWinCents: number;
  readonly wagerCount: number;
  readonly holdPercent: number;
  readonly betShare: number;
}

export interface GSLiveMarketBreakdownOptions {
  readonly sortBy?: GSLiveMarketBreakdownSortBy;
  readonly marketId?: GSLiveMarketKey;
  readonly limit?: number;
}

export interface GSLiveMarketBreakdownSummary {
  readonly totalMarketCount: number;
  readonly marketCount: number;
  readonly truncated: boolean;
  readonly conservationVerified: boolean;
  readonly totalRowCount: number;
  readonly totalPlayerCount: number;
  readonly totalProfitCents: number;
  readonly totalBetCents: number;
  readonly totalToWinCents: number;
  readonly totalWagerCount: number;
  readonly holdPercent: number;
  readonly markets: readonly GSLiveMarketBreakdownRow[];
}

/**
 * Columnar (SoA) flat Player report parsed directly into TypedArrays without
 * per-row object allocations. Numeric columns store exact 53-bit signed/unsigned
 * safe integers (`Float64Array`) to prevent `Int32` overflow on high-handle books.
 */
export interface GSLiveFlatPlayerReport {
  readonly header: readonly string[];
  readonly rowCount: number;
  /** Raw player identifiers indexed by row `0 .. rowCount - 1`. Never emit in logs. */
  readonly players: readonly string[];
  /** Dictionary of unique `marketId` keys (`"UNASSIGNED"` when a row has no market). */
  readonly marketIds: readonly GSLiveMarketKey[];
  /** Per-row dictionary index into `marketIds` (`0 .. marketIds.length - 1`). */
  readonly marketIndex: Uint32Array;
  /** Exact signed integer profit cents per row. */
  readonly profitCents: Float64Array;
  /** Exact signed integer bet cents per row. */
  readonly betCents: Float64Array;
  /** Exact signed integer to-win cents per row. */
  readonly toWinCents: Float64Array;
  /** Exact non-negative integer wager count per row. */
  readonly wagerCount: Float64Array;
  readonly totalProfitCents: number;
  readonly totalBetCents: number;
  readonly totalToWinCents: number;
  readonly totalWagerCount: number;
  readonly holdPercent: number;
}

export interface GSLivePlayerSyncResult {
  readonly partnerId: number;
  readonly fromIso: string;
  readonly toIso: string;
  readonly searchBy: GSLiveReportSearchBy;
  readonly bot: boolean;
  readonly playerCount: number;
  readonly profitCents: number;
  readonly betCents: number;
  readonly toWinCents: number;
  readonly wagerCount: number;
  readonly marketBreakdown: readonly GSLiveMarketBreakdownRow[];
  readonly rows: readonly GSLivePlayerRecord[];
}

export interface GSLivePlayerReportUrlParams {
  readonly partnerId: number;
  readonly fromIso: string;
  readonly toIso: string;
  readonly searchBy: GSLiveReportSearchBy;
  readonly bot: boolean;
  readonly eventId?: GSLiveEventFilter;
  readonly marketId?: GSLiveMarketKey;
  readonly t?: number;
  readonly baseUrl?: string;
}

export interface GSLivePlayerReconciliationBaseline {
  readonly summaryProfitCents?: number;
  readonly summaryBetCents?: number;
  readonly summaryPlayerCount?: number;
}

export interface GSLivePlayerReconciliationReport {
  readonly matched: boolean;
  readonly profitDeltaCents: number | null;
  readonly betDeltaCents: number | null;
  readonly playerCountDelta: number | null;
}

/**
 * Redacted structured log payload for a Player report sync.
 * Never carries raw player identifiers.
 */
export interface GSLivePlayerRedactedLogEntry {
  readonly event: "gslive.player_report.sync";
  readonly traceId: GSLiveTraceToken;
  readonly partnerId: number;
  readonly fromIso: string;
  readonly toIso: string;
  readonly searchBy: GSLiveReportSearchBy;
  readonly bot: boolean;
  readonly playerCount: number;
  readonly marketCount: number;
  readonly profitCents: number;
  readonly betCents: number;
  readonly toWinCents: number;
  readonly wagerCount: number;
  readonly holdPercent: number;
  readonly durationNs: string;
  readonly reconciled: boolean;
  readonly r2Key: string;
  readonly r2Status: number;
}

interface CsvColumnMap {
  readonly player: number;
  readonly profit: number;
  readonly bet: number;
  readonly wagerCount: number | null;
  readonly toWin: number | null;
  readonly marketId: number | null;
}

const MONEY_DECIMAL_RE = /^([+-]?)(?:(\d+)(?:\.(\d+))?|\.(\d+))$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function normalizeHeaderName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function resolveCsvColumns(headerCols: readonly string[]): CsvColumnMap {
  let player: number | null = null;
  let profit: number | null = null;
  let bet: number | null = null;
  let wagerCount: number | null = null;
  let toWin: number | null = null;
  let marketId: number | null = null;

  for (let i = 0; i < headerCols.length; i += 1) {
    const col = headerCols[i];
    if (col === undefined) continue;
    const key = normalizeHeaderName(col);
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
    return {
      player,
      profit,
      bet,
      wagerCount,
      toWin,
      marketId,
    };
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

/**
 * RFC-4180 single-line CSV splitter supporting quoted fields with commas and
 * doubled quote escapes (`""`).
 */
function splitCsvLine(line: string): string[] {
  const res: string[] = [];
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
    } else if (ch !== undefined) {
      cur += ch;
    }
  }
  res.push(cur);
  return res;
}

/**
 * Exact decimal-to-signed-integer-cents parser.
 * Supports plain numeric strings (`"123370.55"`, `"-42.10"`), currency symbols/commas
 * (`"$2,695,664.11"`), and accounting parens (`"($15.25)"`). Rounds half-away-from-zero
 * on the third decimal place without IEEE-754 float drift and fails closed on invalid input.
 */
export function parseSignedCents(raw: string, fieldName: string): number {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new GSLivePlayerReportError(
      "ERR_GSLIVE_PLAYER_INVALID_MONEY",
      `${fieldName} is empty; expected a signed decimal dollar amount`,
      { fieldName },
    );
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
    throw new GSLivePlayerReportError(
      "ERR_GSLIVE_PLAYER_INVALID_MONEY",
      `${fieldName} is not a valid decimal currency value: "${trimmed}"`,
      { fieldName },
    );
  }

  const explicitNegative = match[1] === "-";
  if (accountingNegative && explicitNegative) {
    throw new GSLivePlayerReportError(
      "ERR_GSLIVE_PLAYER_INVALID_MONEY",
      `${fieldName} cannot combine accounting parentheses with a minus sign: "${trimmed}"`,
      { fieldName },
    );
  }

  const sign = accountingNegative || explicitNegative ? -1n : 1n;
  const whole = BigInt(match[2] ?? "0");
  const fracRaw = match[3] ?? match[4] ?? "";
  const thousandthsStr = fracRaw.padEnd(3, "0").slice(0, 3);
  const thousandths = sign * (whole * 1_000n + BigInt(thousandthsStr));
  const quotient = thousandths / 10n;
  const remainder = thousandths % 10n;
  const centsBigInt =
    (remainder >= 5n && thousandths >= 0n) ||
    (remainder <= -5n && thousandths < 0n)
      ? quotient + (thousandths >= 0n ? 1n : -1n)
      : quotient;

  if (centsBigInt > MAX_SAFE_BIGINT || centsBigInt < MIN_SAFE_BIGINT) {
    throw new GSLivePlayerReportError(
      "ERR_GSLIVE_PLAYER_INVALID_MONEY",
      `${fieldName} overflows safe integer cents: "${trimmed}"`,
      { fieldName },
    );
  }

  const cents = Number(centsBigInt);
  return cents === 0 ? 0 : cents;
}

const NON_NEGATIVE_INT_RE = /^\d+$/;

function parseWagerCount(raw: string | undefined, rowIndex: number): number {
  if (raw === undefined) return 0;
  const trimmed = raw.trim();
  if (trimmed === "") return 0;
  const cleaned = trimmed.replace(/[,\s]/g, "");
  if (!NON_NEGATIVE_INT_RE.test(cleaned)) {
    throw new GSLivePlayerReportError(
      "ERR_GSLIVE_PLAYER_INVALID_COUNT",
      `Row ${rowIndex} has invalid wagerCount: "${trimmed}"`,
      { rowIndex },
    );
  }
  const value = Number(cleaned);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new GSLivePlayerReportError(
      "ERR_GSLIVE_PLAYER_INVALID_COUNT",
      `Row ${rowIndex} has unsafe wagerCount: "${trimmed}"`,
      { rowIndex },
    );
  }
  return value === 0 ? 0 : value;
}

const VALID_MARKET_SORT_KEYS: ReadonlySet<string> = new Set(
  GSLIVE_MARKET_SORT_KEYS,
);

function assertSafeAggregate(value: number, fieldName: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new GSLivePlayerReportError(
      "ERR_GSLIVE_PLAYER_TOTAL_OVERFLOW",
      `ERR_GSLIVE_PLAYER_TOTAL_OVERFLOW: ${fieldName} exceeded safe integer bounds`,
      { fieldName },
    );
  }
}

function normalizeMarketKey(raw: GSLiveMarketKey | undefined): GSLiveMarketKey {
  if (raw === undefined) return GSLIVE_UNASSIGNED_MARKET_ID;
  const trimmed = raw.trim();
  return trimmed === "" ? GSLIVE_UNASSIGNED_MARKET_ID : trimmed;
}

function compareMarketBreakdownRows(
  a: GSLiveMarketBreakdownRow,
  b: GSLiveMarketBreakdownRow,
  sortBy: GSLiveMarketBreakdownSortBy,
): number {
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
  }
  if (diff !== 0) return diff;
  const absProfitDiff = Math.abs(b.profitCents) - Math.abs(a.profitCents);
  if (absProfitDiff !== 0) return absProfitDiff;
  return a.marketId.localeCompare(b.marketId);
}

export class GSLivePlayerReport {
  static buildUrl(params: GSLivePlayerReportUrlParams): string {
    return buildGSLiveReportUrl({
      kind: "users",
      partnerId: params.partnerId,
      fromIso: params.fromIso,
      toIso: params.toIso,
      searchBy: params.searchBy,
      bot: params.bot,
      ...(params.eventId !== undefined ? { eventId: params.eventId } : {}),
      ...(params.marketId !== undefined ? { marketId: params.marketId } : {}),
      ...(params.t !== undefined ? { t: params.t } : {}),
      ...(params.baseUrl !== undefined ? { baseUrl: params.baseUrl } : {}),
    });
  }

  static parseCsv(csvText: string): GSLivePlayerRecord[] {
    const normalized = csvText.startsWith("\uFEFF")
      ? csvText.slice(1)
      : csvText;
    const lines = normalized.split(/\r?\n/);
    const headerLine = lines[0];
    if (headerLine === undefined || headerLine.trim() === "") {
      throw new GSLivePlayerReportError(
        "ERR_GSLIVE_PLAYER_CSV_EMPTY",
        "GSLive Player CSV has no header row",
      );
    }

    const headerCols = splitCsvLine(headerLine);
    if (headerCols.length < 3) {
      throw new GSLivePlayerReportError(
        "ERR_GSLIVE_PLAYER_CSV_MALFORMED",
        `GSLive Player CSV header requires at least 3 columns, found ${headerCols.length}`,
        { columnCount: headerCols.length },
      );
    }

    const colMap = resolveCsvColumns(headerCols);
    const rows: GSLivePlayerRecord[] = [];

    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line === undefined || line.trim() === "") continue;
      const cols = splitCsvLine(line);
      if (cols.length < 3) {
        throw new GSLivePlayerReportError(
          "ERR_GSLIVE_PLAYER_CSV_MALFORMED",
          `GSLive Player CSV row ${i} has ${cols.length} columns; expected at least 3`,
          { rowIndex: i, columnCount: cols.length },
        );
      }

      const rawPlayer = cols[colMap.player];
      if (rawPlayer === undefined) continue;
      const player = rawPlayer.trim();
      if (player === "") continue;

      const rawProfit = cols[colMap.profit];
      const rawBet = cols[colMap.bet];
      if (rawProfit === undefined || rawBet === undefined) {
        throw new GSLivePlayerReportError(
          "ERR_GSLIVE_PLAYER_CSV_MALFORMED",
          `GSLive Player CSV row ${i} is missing required Profit or Bet columns`,
          { rowIndex: i },
        );
      }

      const profitCents = parseSignedCents(rawProfit, `row[${i}].profit`);
      const betCents = parseSignedCents(rawBet, `row[${i}].bet`);

      const rawWagerCount =
        colMap.wagerCount !== null ? cols[colMap.wagerCount] : undefined;
      const wagerCount = parseWagerCount(rawWagerCount, i);

      const rawToWin = colMap.toWin !== null ? cols[colMap.toWin] : undefined;
      const toWinCents =
        rawToWin !== undefined && rawToWin.trim() !== ""
          ? parseSignedCents(rawToWin, `row[${i}].toWin`)
          : 0;

      const rawMarketId =
        colMap.marketId !== null ? cols[colMap.marketId] : undefined;
      const marketId =
        rawMarketId !== undefined && rawMarketId.trim() !== ""
          ? rawMarketId.trim()
          : undefined;

      rows.push({
        player,
        profitCents,
        betCents,
        toWinCents,
        wagerCount,
        ...(marketId !== undefined ? { marketId } : {}),
      });
    }

    return rows;
  }

  /**
   * Aggregate Player report rows by `marketId` with exact signed integer-cent
   * conservation and zero raw player identifiers in the output.
   * Rows without a `marketId` roll into `GSLIVE_UNASSIGNED_MARKET_ID` (`"UNASSIGNED"`).
   */
  static computeMarketBreakdown(
    rows: readonly GSLivePlayerRecord[],
    options: GSLiveMarketBreakdownOptions = {},
  ): GSLiveMarketBreakdownSummary {
    const sortBy: GSLiveMarketBreakdownSortBy = options.sortBy ?? "bet";
    if (!VALID_MARKET_SORT_KEYS.has(sortBy)) {
      throw new GSLivePlayerReportError(
        "ERR_GSLIVE_PLAYER_INVALID_SORT",
        `ERR_GSLIVE_PLAYER_INVALID_SORT: unsupported sortBy "${String(sortBy)}"`,
        { sortBy },
      );
    }
    if (
      options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) || options.limit < 0)
    ) {
      throw new GSLivePlayerReportError(
        "ERR_GSLIVE_PLAYER_INVALID_COUNT",
        `ERR_GSLIVE_PLAYER_INVALID_COUNT: limit must be a non-negative safe integer`,
        { limit: options.limit },
      );
    }

    interface Bucket {
      readonly players: Set<string>;
      rowCount: number;
      profitCents: number;
      betCents: number;
      toWinCents: number;
      wagerCount: number;
    }

    const buckets = new Map<GSLiveMarketKey, Bucket>();
    const allPlayers = new Set<string>();
    let totalProfitCents = 0;
    let totalBetCents = 0;
    let totalToWinCents = 0;
    let totalWagerCount = 0;

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row === undefined) continue;
      const key = normalizeMarketKey(row.marketId);
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = {
          players: new Set<string>(),
          rowCount: 0,
          profitCents: 0,
          betCents: 0,
          toWinCents: 0,
          wagerCount: 0,
        };
        buckets.set(key, bucket);
      }

      bucket.players.add(row.player);
      bucket.rowCount += 1;
      bucket.profitCents += row.profitCents;
      bucket.betCents += row.betCents;
      bucket.toWinCents += row.toWinCents;
      bucket.wagerCount += row.wagerCount;

      allPlayers.add(row.player);
      totalProfitCents += row.profitCents;
      totalBetCents += row.betCents;
      totalToWinCents += row.toWinCents;
      totalWagerCount += row.wagerCount;
    }

    assertSafeAggregate(totalProfitCents, "totalProfitCents");
    assertSafeAggregate(totalBetCents, "totalBetCents");
    assertSafeAggregate(totalToWinCents, "totalToWinCents");
    assertSafeAggregate(totalWagerCount, "totalWagerCount");

    let checkProfitCents = 0;
    let checkBetCents = 0;
    let checkToWinCents = 0;
    let checkWagerCount = 0;
    let checkRowCount = 0;

    const allMarkets: GSLiveMarketBreakdownRow[] = [];
    for (const [marketId, bucket] of buckets) {
      assertSafeAggregate(
        bucket.profitCents,
        `market[${marketId}].profitCents`,
      );
      assertSafeAggregate(bucket.betCents, `market[${marketId}].betCents`);
      assertSafeAggregate(bucket.toWinCents, `market[${marketId}].toWinCents`);
      assertSafeAggregate(bucket.wagerCount, `market[${marketId}].wagerCount`);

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

    const filterMarket =
      options.marketId !== undefined && options.marketId.trim() !== ""
        ? options.marketId.trim()
        : null;
    const filtered =
      filterMarket !== null
        ? allMarkets.filter((m) => m.marketId === filterMarket)
        : allMarkets;
    const markets =
      options.limit !== undefined ? filtered.slice(0, options.limit) : filtered;
    const truncated = markets.length < filtered.length;

    return {
      totalMarketCount: allMarkets.length,
      marketCount: markets.length,
      truncated,
      conservationVerified,
      totalRowCount: rows.length,
      totalPlayerCount: allPlayers.size,
      totalProfitCents,
      totalBetCents,
      totalToWinCents,
      totalWagerCount,
      holdPercent: computeHoldPercent(totalProfitCents, totalBetCents),
      markets,
    };
  }

  /**
   * Hash a raw player identifier into a deterministic non-reversible `sha256:<16-hex>` token
   * suitable for trace correlation without leaking PII into logs.
   */
  static hashPlayerIdentifier(player: string): string {
    const digest = Bun.CryptoHasher.hash("sha256", player, "hex").slice(
      0,
      GSLIVE_PLAYER_HASH_HEX_LEN,
    );
    return `sha256:${digest}`;
  }

  /**
   * Compare aggregated Player report cents/counts against a Summary (`summary?searchBy=player`)
   * baseline for the exact same `[fromIso, toIso]` window.
   */
  static reconcileWithSummary(
    totals: Pick<
      GSLivePlayerSyncResult,
      "profitCents" | "betCents" | "playerCount"
    >,
    baseline: GSLivePlayerReconciliationBaseline,
  ): GSLivePlayerReconciliationReport {
    const profitDeltaCents =
      baseline.summaryProfitCents !== undefined
        ? totals.profitCents - baseline.summaryProfitCents
        : null;
    const betDeltaCents =
      baseline.summaryBetCents !== undefined
        ? totals.betCents - baseline.summaryBetCents
        : null;
    const playerCountDelta =
      baseline.summaryPlayerCount !== undefined
        ? totals.playerCount - baseline.summaryPlayerCount
        : null;

    const matched =
      (profitDeltaCents === null || profitDeltaCents === 0) &&
      (betDeltaCents === null || betDeltaCents === 0) &&
      (playerCountDelta === null || playerCountDelta === 0);

    return {
      matched,
      profitDeltaCents,
      betDeltaCents,
      playerCountDelta,
    };
  }

  static assertReconciled(
    totals: Pick<
      GSLivePlayerSyncResult,
      "profitCents" | "betCents" | "playerCount"
    >,
    baseline: GSLivePlayerReconciliationBaseline,
  ): GSLivePlayerReconciliationReport {
    const report = GSLivePlayerReport.reconcileWithSummary(totals, baseline);
    if (!report.matched) {
      throw new GSLivePlayerReportError(
        "ERR_GSLIVE_PLAYER_RECONCILIATION_MISMATCH",
        `ERR_GSLIVE_PLAYER_RECONCILIATION_MISMATCH: Player report totals diverged from Summary baseline (profitDeltaCents=${String(report.profitDeltaCents)}, betDeltaCents=${String(report.betDeltaCents)}, playerCountDelta=${String(report.playerCountDelta)})`,
        {
          profitCents: totals.profitCents,
          betCents: totals.betCents,
          playerCount: totals.playerCount,
          ...report,
        },
      );
    }
    return report;
  }

  /**
   * Parse GSLive Player CSV directly into a flat columnar (`GSLiveFlatPlayerReport`)
   * TypedArray layout with leading UTF-8 BOM stripping and zero per-row object
   * allocations. Preserves exact signed integer-cent boundaries and marketId
   * dictionary interning.
   */
  static parseFlatCsv(csvText: string): GSLiveFlatPlayerReport {
    const lines = csvText.replace(/^\uFEFF/, "").split(/\r?\n/);
    const headerLine = lines[0];
    if (headerLine === undefined || headerLine.trim() === "") {
      throw new GSLivePlayerReportError(
        "ERR_GSLIVE_PLAYER_CSV_EMPTY",
        "GSLive Player CSV has no header row",
      );
    }

    const header = splitCsvLine(headerLine).map((h) => h.trim());
    if (header.length < 3) {
      throw new GSLivePlayerReportError(
        "ERR_GSLIVE_PLAYER_CSV_MALFORMED",
        `GSLive Player CSV header requires at least 3 columns, found ${header.length}`,
        { columnCount: header.length },
      );
    }

    const colMap = resolveCsvColumns(header);
    const maxRows = Math.max(0, lines.length - 1);
    const players: string[] = [];
    const marketIds: GSLiveMarketKey[] = [];
    const marketIndexByKey = new Map<GSLiveMarketKey, number>();
    const marketIndexBuf = new Uint32Array(maxRows);
    const profitBuf = new Float64Array(maxRows);
    const betBuf = new Float64Array(maxRows);
    const toWinBuf = new Float64Array(maxRows);
    const wagerBuf = new Float64Array(maxRows);

    let rowCount = 0;
    let totalProfitCents = 0;
    let totalBetCents = 0;
    let totalToWinCents = 0;
    let totalWagerCount = 0;

    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line === undefined || line.trim() === "") continue;
      const cols = splitCsvLine(line);
      if (cols.length < 3) {
        throw new GSLivePlayerReportError(
          "ERR_GSLIVE_PLAYER_CSV_MALFORMED",
          `GSLive Player CSV row ${i} has ${cols.length} columns; expected at least 3`,
          { rowIndex: i, columnCount: cols.length },
        );
      }

      const rawPlayer = cols[colMap.player];
      if (rawPlayer === undefined) continue;
      const player = rawPlayer.trim();
      if (player === "") continue;

      const rawProfit = cols[colMap.profit];
      const rawBet = cols[colMap.bet];
      if (rawProfit === undefined || rawBet === undefined) {
        throw new GSLivePlayerReportError(
          "ERR_GSLIVE_PLAYER_CSV_MALFORMED",
          `GSLive Player CSV row ${i} is missing required Profit or Bet columns`,
          { rowIndex: i },
        );
      }

      const pCents = parseSignedCents(rawProfit, `row[${i}].profit`);
      const bCents = parseSignedCents(rawBet, `row[${i}].bet`);

      const rawWagerCount =
        colMap.wagerCount !== null ? cols[colMap.wagerCount] : undefined;
      const wc = parseWagerCount(rawWagerCount, i);

      const rawToWin = colMap.toWin !== null ? cols[colMap.toWin] : undefined;
      const twCents =
        rawToWin !== undefined && rawToWin.trim() !== ""
          ? parseSignedCents(rawToWin, `row[${i}].toWin`)
          : 0;

      const rawMarket =
        colMap.marketId !== null ? cols[colMap.marketId] : undefined;
      const marketKey = normalizeMarketKey(rawMarket);
      let mIdx = marketIndexByKey.get(marketKey);
      if (mIdx === undefined) {
        mIdx = marketIds.length;
        marketIds.push(marketKey);
        marketIndexByKey.set(marketKey, mIdx);
      }

      players.push(player);
      marketIndexBuf[rowCount] = mIdx;
      profitBuf[rowCount] = pCents;
      betBuf[rowCount] = bCents;
      toWinBuf[rowCount] = twCents;
      wagerBuf[rowCount] = wc;
      rowCount += 1;

      totalProfitCents += pCents;
      totalBetCents += bCents;
      totalToWinCents += twCents;
      totalWagerCount += wc;
    }

    assertSafeAggregate(totalProfitCents, "totalProfitCents");
    assertSafeAggregate(totalBetCents, "totalBetCents");
    assertSafeAggregate(totalToWinCents, "totalToWinCents");
    assertSafeAggregate(totalWagerCount, "totalWagerCount");

    return {
      header,
      rowCount,
      players,
      marketIds,
      marketIndex: marketIndexBuf.subarray(0, rowCount),
      profitCents: profitBuf.subarray(0, rowCount),
      betCents: betBuf.subarray(0, rowCount),
      toWinCents: toWinBuf.subarray(0, rowCount),
      wagerCount: wagerBuf.subarray(0, rowCount),
      totalProfitCents,
      totalBetCents,
      totalToWinCents,
      totalWagerCount,
      holdPercent: computeHoldPercent(totalProfitCents, totalBetCents),
    };
  }

  /**
   * Compute per-`marketId` breakdown directly over a flat columnar
   * `GSLiveFlatPlayerReport` using fixed-capacity TypedArray accumulators.
   */
  static computeFlatMarketBreakdown(
    flat: GSLiveFlatPlayerReport,
    options: GSLiveMarketBreakdownOptions = {},
  ): GSLiveMarketBreakdownSummary {
    const sortBy: GSLiveMarketBreakdownSortBy = options.sortBy ?? "bet";
    if (!VALID_MARKET_SORT_KEYS.has(sortBy)) {
      throw new GSLivePlayerReportError(
        "ERR_GSLIVE_PLAYER_INVALID_SORT",
        `ERR_GSLIVE_PLAYER_INVALID_SORT: unsupported sortBy "${String(sortBy)}"`,
        { sortBy },
      );
    }
    if (
      options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) || options.limit < 0)
    ) {
      throw new GSLivePlayerReportError(
        "ERR_GSLIVE_PLAYER_INVALID_COUNT",
        `ERR_GSLIVE_PLAYER_INVALID_COUNT: limit must be a non-negative safe integer`,
        { limit: options.limit },
      );
    }

    const marketCount = flat.marketIds.length;
    const rowCounts = new Uint32Array(marketCount);
    const profitSums = new Float64Array(marketCount);
    const betSums = new Float64Array(marketCount);
    const toWinSums = new Float64Array(marketCount);
    const wagerSums = new Float64Array(marketCount);
    const playersPerMarket: Set<string>[] = Array.from(
      { length: marketCount },
      () => new Set<string>(),
    );
    const allPlayers = new Set<string>();

    let totalProfitCents = 0;
    let totalBetCents = 0;
    let totalToWinCents = 0;
    let totalWagerCount = 0;

    for (let i = 0; i < flat.rowCount; i += 1) {
      const mIdx = flat.marketIndex[i] ?? 0;
      const pCents = flat.profitCents[i] ?? 0;
      const bCents = flat.betCents[i] ?? 0;
      const twCents = flat.toWinCents[i] ?? 0;
      const wc = flat.wagerCount[i] ?? 0;
      const player = flat.players[i] ?? "";

      rowCounts[mIdx] = (rowCounts[mIdx] ?? 0) + 1;
      profitSums[mIdx] = (profitSums[mIdx] ?? 0) + pCents;
      betSums[mIdx] = (betSums[mIdx] ?? 0) + bCents;
      toWinSums[mIdx] = (toWinSums[mIdx] ?? 0) + twCents;
      wagerSums[mIdx] = (wagerSums[mIdx] ?? 0) + wc;

      playersPerMarket[mIdx]?.add(player);
      allPlayers.add(player);

      totalProfitCents += pCents;
      totalBetCents += bCents;
      totalToWinCents += twCents;
      totalWagerCount += wc;
    }

    assertSafeAggregate(totalProfitCents, "totalProfitCents");
    assertSafeAggregate(totalBetCents, "totalBetCents");
    assertSafeAggregate(totalToWinCents, "totalToWinCents");
    assertSafeAggregate(totalWagerCount, "totalWagerCount");

    let checkProfitCents = 0;
    let checkBetCents = 0;
    let checkToWinCents = 0;
    let checkWagerCount = 0;
    let checkRowCount = 0;

    const allMarkets: GSLiveMarketBreakdownRow[] = [];
    for (let m = 0; m < marketCount; m += 1) {
      const marketId = flat.marketIds[m] ?? GSLIVE_UNASSIGNED_MARKET_ID;
      const mProfit = profitSums[m] ?? 0;
      const mBet = betSums[m] ?? 0;
      const mToWin = toWinSums[m] ?? 0;
      const mWagers = wagerSums[m] ?? 0;
      const mRows = rowCounts[m] ?? 0;

      assertSafeAggregate(mProfit, `market[${marketId}].profitCents`);
      assertSafeAggregate(mBet, `market[${marketId}].betCents`);
      assertSafeAggregate(mToWin, `market[${marketId}].toWinCents`);
      assertSafeAggregate(mWagers, `market[${marketId}].wagerCount`);

      checkProfitCents += mProfit;
      checkBetCents += mBet;
      checkToWinCents += mToWin;
      checkWagerCount += mWagers;
      checkRowCount += mRows;

      allMarkets.push({
        marketId,
        playerCount: playersPerMarket[m]?.size ?? 0,
        rowCount: mRows,
        profitCents: mProfit,
        betCents: mBet,
        toWinCents: mToWin,
        wagerCount: mWagers,
        holdPercent: computeHoldPercent(mProfit, mBet),
        betShare: totalBetCents === 0 || mBet === 0 ? 0 : mBet / totalBetCents,
      });
    }

    const conservationVerified =
      checkProfitCents === totalProfitCents &&
      checkBetCents === totalBetCents &&
      checkToWinCents === totalToWinCents &&
      checkWagerCount === totalWagerCount &&
      checkRowCount === flat.rowCount;

    allMarkets.sort((a, b) => compareMarketBreakdownRows(a, b, sortBy));

    const filterMarket =
      options.marketId !== undefined && options.marketId.trim() !== ""
        ? options.marketId.trim()
        : null;
    const filtered =
      filterMarket !== null
        ? allMarkets.filter((m) => m.marketId === filterMarket)
        : allMarkets;
    const markets =
      options.limit !== undefined ? filtered.slice(0, options.limit) : filtered;
    const truncated = markets.length < filtered.length;

    return {
      totalMarketCount: allMarkets.length,
      marketCount: markets.length,
      truncated,
      conservationVerified,
      totalRowCount: flat.rowCount,
      totalPlayerCount: allPlayers.size,
      totalProfitCents,
      totalBetCents,
      totalToWinCents,
      totalWagerCount,
      holdPercent: computeHoldPercent(totalProfitCents, totalBetCents),
      markets,
    };
  }

  /**
   * Build a zero-PII structured JSON log entry for a completed Player report sync.
   */
  static buildRedactedLog(input: {
    readonly payload: GSLivePlayerSyncResult;
    readonly traceId: GSLiveTraceToken;
    readonly durationNs: bigint;
    readonly reconciled: boolean;
    readonly r2Key: string;
    readonly r2Status: number;
  }): GSLivePlayerRedactedLogEntry {
    return {
      event: "gslive.player_report.sync",
      traceId: input.traceId,
      partnerId: input.payload.partnerId,
      fromIso: input.payload.fromIso,
      toIso: input.payload.toIso,
      searchBy: input.payload.searchBy,
      bot: input.payload.bot,
      playerCount: input.payload.playerCount,
      marketCount: input.payload.marketBreakdown.length,
      profitCents: input.payload.profitCents,
      betCents: input.payload.betCents,
      toWinCents: input.payload.toWinCents,
      wagerCount: input.payload.wagerCount,
      holdPercent: computeHoldPercent(
        input.payload.profitCents,
        input.payload.betCents,
      ),
      durationNs: input.durationNs.toString(),
      reconciled: input.reconciled,
      r2Key: input.r2Key,
      r2Status: input.r2Status,
    };
  }
}

export function buildPlayerReportUrl(
  params: GSLivePlayerReportUrlParams,
): string {
  return GSLivePlayerReport.buildUrl(params);
}

export function parseGSLivePlayerCsv(csvText: string): GSLivePlayerRecord[] {
  return GSLivePlayerReport.parseCsv(csvText);
}

export function parseGSLiveFlatPlayerCsv(
  csvText: string,
): GSLiveFlatPlayerReport {
  return GSLivePlayerReport.parseFlatCsv(csvText);
}

export function computeMarketBreakdown(
  rows: readonly GSLivePlayerRecord[],
  options?: GSLiveMarketBreakdownOptions,
): GSLiveMarketBreakdownSummary {
  return GSLivePlayerReport.computeMarketBreakdown(rows, options);
}

export function computeFlatMarketBreakdown(
  flat: GSLiveFlatPlayerReport,
  options?: GSLiveMarketBreakdownOptions,
): GSLiveMarketBreakdownSummary {
  return GSLivePlayerReport.computeFlatMarketBreakdown(flat, options);
}

export function hashPlayerIdentifier(player: string): string {
  return GSLivePlayerReport.hashPlayerIdentifier(player);
}

export function reconcilePlayerReportWithSummary(
  totals: Pick<
    GSLivePlayerSyncResult,
    "profitCents" | "betCents" | "playerCount"
  >,
  baseline: GSLivePlayerReconciliationBaseline,
): GSLivePlayerReconciliationReport {
  return GSLivePlayerReport.reconcileWithSummary(totals, baseline);
}

export function assertPlayerReportReconciled(
  totals: Pick<
    GSLivePlayerSyncResult,
    "profitCents" | "betCents" | "playerCount"
  >,
  baseline: GSLivePlayerReconciliationBaseline,
): GSLivePlayerReconciliationReport {
  return GSLivePlayerReport.assertReconciled(totals, baseline);
}

export function buildRedactedPlayerSyncLog(input: {
  readonly payload: GSLivePlayerSyncResult;
  readonly traceId: GSLiveTraceToken;
  readonly durationNs: bigint;
  readonly reconciled: boolean;
  readonly r2Key: string;
  readonly r2Status: number;
}): GSLivePlayerRedactedLogEntry {
  return GSLivePlayerReport.buildRedactedLog(input);
}
