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
  type GSLiveReportSearchBy,
} from "./routes.ts";

export { computeHoldPercent };
export type GSLiveTraceToken = string;

export const GSLIVE_PLAYER_HASH_HEX_LEN = 16;

export type GSLivePlayerReportErrorCode =
  | "ERR_GSLIVE_PLAYER_CSV_EMPTY"
  | "ERR_GSLIVE_PLAYER_CSV_MALFORMED"
  | "ERR_GSLIVE_PLAYER_INVALID_MONEY"
  | "ERR_GSLIVE_PLAYER_INVALID_COUNT"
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
  readonly rows: readonly GSLivePlayerRecord[];
}

export interface GSLivePlayerReportUrlParams {
  readonly partnerId: number;
  readonly fromIso: string;
  readonly toIso: string;
  readonly searchBy: GSLiveReportSearchBy;
  readonly bot: boolean;
  readonly eventId?: GSLiveEventFilter;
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
    }
  }

  if (player !== null && profit !== null && bet !== null) {
    return {
      player,
      profit,
      bet,
      wagerCount,
      toWin,
    };
  }

  return {
    player: 0,
    profit: 1,
    bet: 2,
    wagerCount: headerCols.length > 4 ? 4 : null,
    toWin: headerCols.length > 5 ? 5 : null,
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

      rows.push({
        player,
        profitCents,
        betCents,
        toWinCents,
        wagerCount,
      });
    }

    return rows;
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
