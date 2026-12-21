#!/usr/bin/env bun
/**
 * @file src/reporting/gslive/sync-users.ts
 * @description Hardened GSLive Player report (`#/reports/users`) flat-CSV runner
 * wired for `scripts/compile_binary.ts` (`--disallow-code-generation-from-strings=strict`,
 * `--no-compile-autoload-dotenv`, `--no-compile-autoload-bunfig`) and compatible with
 * `Bun.ModuleGraph` per-partner in-process execution (`runner.runWindow(windowParams)`).
 *
 * Strictly isolated from `F402*`:
 *   - Uses `parseGSLiveFlatPlayerCsv` (BOM-safe TypedArray SoA columns) and
 *     `computeFlatMarketBreakdown` (fixed-capacity TypedArray market accumulators).
 *   - Verifies exact integer-cent conservation and Summary reconciliation before any R2 PUT.
 *   - Emits zero raw player PII in stdout, stderr, structured logs, or R2 flat summaries.
 *   - Zero dynamic string code generation, zero `bun:ffi`, zero autoloaded `.env`/`bunfig.toml`.
 *
 * Compile with repo lockdown contract:
 *   bun run build:compile --entry src/reporting/gslive/sync-users.ts --out dist/gslive-sync-users
 */

import { parseArgs } from "node:util";

import {
  LazyCsprng,
  MonotonicClock,
  WallClock,
  type MonotonicClockSource,
  type WallClockSource,
} from "../clocks.ts";
import {
  buildGSLivePpmMarketCatalog,
  enrichMarketBreakdownWithPpm,
  type GSLiveCategoryBreakdownRow,
  type GSLiveCodecBreakdownRow,
  type GSLiveEnrichedMarketBreakdownRow,
  type GSLiveMarketCatalogCoverage,
  type GSLivePpmMarketMeta,
  type GSLiveStatusBreakdownRow,
} from "./market-catalog.ts";
import {
  GSLIVE_MARKET_SORT_KEYS,
  GSLivePlayerReportError,
  assertPlayerReportReconciled,
  buildPlayerReportUrl,
  computeFlatMarketBreakdown,
  parseGSLiveFlatPlayerCsv,
  type GSLiveMarketBreakdownRow,
  type GSLiveMarketBreakdownSortBy,
  type GSLiveMarketKey,
  type GSLivePlayerReconciliationBaseline,
  type GSLiveTraceToken,
} from "./player-report.ts";
import type { GSLiveEventFilter, GSLiveReportSearchBy } from "./routes.ts";
import {
  GSLivePlayerSync,
  GSLivePlayerSyncError,
} from "./sync-player-report.ts";

export type GSLiveWriteToken = string;

/** Canonical compile contract matching `lib/bun_compile.ts` + Bun 1.5 hardening flags. */
export const GSLIVE_SYNC_USERS_COMPILE_CONTRACT = Object.freeze({
  entrypoint: "src/reporting/gslive/sync-users.ts",
  outfile: "dist/gslive-sync-users",
  constants: "prod" as const,
  lockdownFlag: "--disallow-code-generation-from-strings=strict",
  noFfiCcFlag: "--no-ffi-cc",
  trimFlag: "--trim",
});

export const GSLIVE_SYNC_USERS_USAGE = [
  "usage: bun run src/reporting/gslive/sync-users.ts \\",
  "  --from <iso> --to <iso> [--partner-id 118] [--search-by agent|player] [--bot] \\",
  "  [--event-id <id>] [--market-id <id>] [--sort-by bet|profit|hold|wagers|players|marketId] \\",
  "  [--limit <n>] [--ppm-catalog-file <path.(json|json.gz)>] (--csv-file <path> | --csv-stdin) \\",
  "  [--summary-profit-cents <int>] [--summary-bet-cents <int>] [--summary-player-count <int>] \\",
  "  [--trace-id <token>] [--dry-run]",
  "",
  "hardened compile:",
  "  bun run build:compile --entry src/reporting/gslive/sync-users.ts --out dist/gslive-sync-users",
].join("\n");

export type GSLiveUsersRunnerErrorCode =
  | "ERR_GSLIVE_USERS_CLI_USAGE"
  | "ERR_GSLIVE_USERS_INPUT_MISSING"
  | "ERR_GSLIVE_USERS_R2_WRITER_MISSING"
  | "ERR_GSLIVE_USERS_CATALOG_INVALID"
  | "ERR_GSLIVE_USERS_CONSERVATION_FAILED";

export class GSLiveUsersRunnerError extends Error {
  readonly code: GSLiveUsersRunnerErrorCode;
  readonly exitCode: number;

  constructor(code: GSLiveUsersRunnerErrorCode, message: string, exitCode = 1) {
    super(`${code}: ${message}`);
    this.name = "GSLiveUsersRunnerError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface GSLiveUsersWindowParams {
  readonly partnerId: number;
  readonly fromIso: string;
  readonly toIso: string;
  readonly searchBy?: GSLiveReportSearchBy;
  readonly bot?: boolean;
  readonly eventId?: GSLiveEventFilter;
  readonly marketId?: GSLiveMarketKey;
  readonly sortBy?: GSLiveMarketBreakdownSortBy;
  readonly limit?: number;
  /** Optional real PPM wire catalog map for fail-honest market name/codec enrichment. */
  readonly ppmCatalog?: ReadonlyMap<number, GSLivePpmMarketMeta>;
  /** Pre-fetched CSV text (preferred for offline/fixture/stdin dry runs). */
  readonly csvText?: string;
  /** Optional `Bun.FetchSession` + fetcher for live Manager Tools CSV retrieval. */
  readonly session?: Bun.FetchSession;
  readonly fetchCsvText?: (
    url: string,
    session: Bun.FetchSession,
  ) => Promise<string>;
  /** Append-only R2 PUT seam (`if-none-match: *`). Required unless `dryRun: true`. */
  readonly r2Put?: (
    key: string,
    body: string,
    headers: Record<string, string>,
  ) => Promise<Response>;
  /** When true, skips R2 PUT after full parse, breakdown, and reconciliation checks. */
  readonly dryRun?: boolean;
  readonly summaryProfitCents?: number;
  readonly summaryBetCents?: number;
  readonly summaryPlayerCount?: number;
  readonly traceId?: GSLiveTraceToken;
  readonly onLog?: (entry: GSLiveUsersRedactedLogEntry) => void;
  readonly wallClock?: WallClockSource;
  readonly monotonicClock?: MonotonicClockSource;
}

/**
 * Zero-PII structured summary returned by `runWindow()` and written as the
 * append-only flat R2 snapshot body. Never contains raw player identifiers.
 */
export interface GSLiveUsersWindowSummary {
  readonly ok: true;
  readonly schemaVersion: 1;
  readonly dryRun: boolean;
  readonly partnerId: number;
  readonly fromIso: string;
  readonly toIso: string;
  readonly searchBy: GSLiveReportSearchBy;
  readonly bot: boolean;
  readonly eventId: GSLiveEventFilter;
  readonly filterMarketId: GSLiveMarketKey | null;
  readonly url: string;
  readonly r2Key: string;
  readonly r2Status: number;
  readonly writeId: GSLiveWriteToken;
  readonly traceId: GSLiveTraceToken;
  readonly capturedMs: number;
  readonly durationNs: string;
  readonly reconciled: boolean;
  readonly conservationVerified: boolean;
  readonly rowCount: number;
  readonly distinctPlayerCount: number;
  readonly profitCents: number;
  readonly betCents: number;
  readonly toWinCents: number;
  readonly wagerCount: number;
  readonly holdPercent: number;
  readonly totalMarketCount: number;
  readonly marketCount: number;
  readonly marketBreakdownTruncated: boolean;
  readonly catalogCoverage: GSLiveMarketCatalogCoverage | null;
  readonly statusBreakdownConservationVerified: boolean | null;
  readonly statusBreakdown: readonly GSLiveStatusBreakdownRow[] | null;
  readonly categoryBreakdownConservationVerified: boolean | null;
  readonly categoryBreakdown: readonly GSLiveCategoryBreakdownRow[] | null;
  readonly codecBreakdownConservationVerified: boolean | null;
  readonly codecBreakdown: readonly GSLiveCodecBreakdownRow[] | null;
  readonly marketBreakdown: readonly (
    GSLiveMarketBreakdownRow | GSLiveEnrichedMarketBreakdownRow
  )[];
}

export interface GSLiveUsersRedactedLogEntry {
  readonly event: "gslive.users_runner.window";
  readonly traceId: GSLiveTraceToken;
  readonly writeId: GSLiveWriteToken;
  readonly dryRun: boolean;
  readonly partnerId: number;
  readonly fromIso: string;
  readonly toIso: string;
  readonly searchBy: GSLiveReportSearchBy;
  readonly bot: boolean;
  readonly rowCount: number;
  readonly distinctPlayerCount: number;
  readonly marketCount: number;
  readonly profitCents: number;
  readonly betCents: number;
  readonly toWinCents: number;
  readonly wagerCount: number;
  readonly holdPercent: number;
  readonly reconciled: boolean;
  readonly conservationVerified: boolean;
  readonly durationNs: string;
  readonly r2Key: string;
  readonly r2Status: number;
}

export interface GSLiveUsersCliParsed {
  readonly help: boolean;
  readonly partnerId: number;
  readonly fromIso: string;
  readonly toIso: string;
  readonly searchBy: GSLiveReportSearchBy;
  readonly bot: boolean;
  readonly eventId?: GSLiveEventFilter;
  readonly marketId?: GSLiveMarketKey;
  readonly sortBy: GSLiveMarketBreakdownSortBy;
  readonly limit?: number;
  readonly ppmCatalogFile?: string;
  readonly csvFile?: string;
  readonly csvStdin: boolean;
  readonly dryRun: boolean;
  readonly summaryProfitCents?: number;
  readonly summaryBetCents?: number;
  readonly summaryPlayerCount?: number;
  readonly traceId?: GSLiveTraceToken;
}

export interface GSLiveUsersCliIo {
  readonly readFileText?: (path: string) => Promise<string>;
  readonly readFileBytes?: (path: string) => Promise<Uint8Array<ArrayBuffer>>;
  readonly readStdinText?: () => Promise<string>;
  readonly writeStdout?: (text: string) => void;
  readonly writeStderr?: (text: string) => void;
  readonly r2Put?: GSLiveUsersWindowParams["r2Put"];
  readonly wallClock?: WallClockSource;
  readonly monotonicClock?: MonotonicClockSource;
}

const VALID_SORT_SET: ReadonlySet<string> = new Set(GSLIVE_MARKET_SORT_KEYS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extract a merged raw `wagerTypes` dictionary from any checked-in PPM catalog
 * shape: census (`{ prematchWagerTypes, liveWagerTypes }`), event probe
 * (`{ wagerTypes }`), or a raw `Record<id, entry>` map.
 */
function loadCatalogFromParsedJson(
  parsed: unknown,
): ReadonlyMap<number, GSLivePpmMarketMeta> {
  if (!isPlainObject(parsed)) {
    throw new GSLiveUsersRunnerError(
      "ERR_GSLIVE_USERS_CATALOG_INVALID",
      "PPM catalog JSON must be an object",
      2,
    );
  }
  if (
    isPlainObject(parsed.prematchWagerTypes) ||
    isPlainObject(parsed.liveWagerTypes)
  ) {
    const live = isPlainObject(parsed.liveWagerTypes)
      ? parsed.liveWagerTypes
      : {};
    const prematch = isPlainObject(parsed.prematchWagerTypes)
      ? parsed.prematchWagerTypes
      : {};
    return buildGSLivePpmMarketCatalog({ ...live, ...prematch });
  }
  if (isPlainObject(parsed.wagerTypes)) {
    return buildGSLivePpmMarketCatalog(parsed.wagerTypes);
  }
  return buildGSLivePpmMarketCatalog(parsed);
}

function parseCliInteger(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new GSLiveUsersRunnerError(
      "ERR_GSLIVE_USERS_CLI_USAGE",
      `${flagName} must be an integer, received "${raw}"`,
      2,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new GSLiveUsersRunnerError(
      "ERR_GSLIVE_USERS_CLI_USAGE",
      `${flagName} overflows safe integer bounds: "${raw}"`,
      2,
    );
  }
  return value === 0 ? 0 : value;
}

export class GSLiveUsersRunner {
  /**
   * Execute one GSLive Player report window end-to-end using the flat columnar
   * TypedArray parser, fixed-capacity per-market breakdown, Summary reconciliation
   * gate, and append-only R2 snapshot writer (`if-none-match: *`).
   */
  static async runWindow(
    params: GSLiveUsersWindowParams,
  ): Promise<GSLiveUsersWindowSummary> {
    const wallClock = params.wallClock ?? WallClock;
    const monotonicClock = params.monotonicClock ?? MonotonicClock;
    const startNs = monotonicClock.nowNs();
    const capturedMs = wallClock.nowMs();
    const searchBy: GSLiveReportSearchBy = params.searchBy ?? "agent";
    const bot = params.bot ?? false;
    const dryRun = params.dryRun ?? false;
    const eventId = params.eventId ?? "";
    const trimmedMarketId =
      params.marketId !== undefined && params.marketId.trim() !== ""
        ? params.marketId.trim()
        : undefined;

    const url = buildPlayerReportUrl({
      partnerId: params.partnerId,
      fromIso: params.fromIso,
      toIso: params.toIso,
      searchBy,
      bot,
      t: capturedMs,
      eventId,
      ...(trimmedMarketId !== undefined ? { marketId: trimmedMarketId } : {}),
    });

    let csvText: string;
    if (params.csvText !== undefined) {
      csvText = params.csvText;
    } else if (
      params.fetchCsvText !== undefined &&
      params.session !== undefined
    ) {
      csvText = await params.fetchCsvText(url, params.session);
    } else {
      throw new GSLiveUsersRunnerError(
        "ERR_GSLIVE_USERS_INPUT_MISSING",
        "provide either csvText or both session and fetchCsvText",
        2,
      );
    }

    const flat = parseGSLiveFlatPlayerCsv(csvText);
    const breakdown = computeFlatMarketBreakdown(flat, {
      ...(params.sortBy !== undefined ? { sortBy: params.sortBy } : {}),
      ...(trimmedMarketId !== undefined ? { marketId: trimmedMarketId } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    });

    if (
      !breakdown.conservationVerified ||
      breakdown.totalProfitCents !== flat.totalProfitCents ||
      breakdown.totalBetCents !== flat.totalBetCents ||
      breakdown.totalToWinCents !== flat.totalToWinCents ||
      breakdown.totalWagerCount !== flat.totalWagerCount ||
      breakdown.totalRowCount !== flat.rowCount
    ) {
      throw new GSLiveUsersRunnerError(
        "ERR_GSLIVE_USERS_CONSERVATION_FAILED",
        "flat market breakdown totals diverged from parsed columnar totals",
        1,
      );
    }

    const hasBaseline =
      params.summaryProfitCents !== undefined ||
      params.summaryBetCents !== undefined ||
      params.summaryPlayerCount !== undefined;

    if (hasBaseline) {
      const baseline: GSLivePlayerReconciliationBaseline = {
        ...(params.summaryProfitCents !== undefined
          ? { summaryProfitCents: params.summaryProfitCents }
          : {}),
        ...(params.summaryBetCents !== undefined
          ? { summaryBetCents: params.summaryBetCents }
          : {}),
        ...(params.summaryPlayerCount !== undefined
          ? { summaryPlayerCount: params.summaryPlayerCount }
          : {}),
      };
      assertPlayerReportReconciled(
        {
          profitCents: flat.totalProfitCents,
          betCents: flat.totalBetCents,
          playerCount: flat.rowCount,
        },
        baseline,
      );
    }

    const r2Key = GSLivePlayerSync.buildSnapshotKey({
      partnerId: params.partnerId,
      fromIso: params.fromIso,
      toIso: params.toIso,
      searchBy,
      bot,
      eventId,
      ...(trimmedMarketId !== undefined ? { marketId: trimmedMarketId } : {}),
    });

    const writeId: GSLiveWriteToken = LazyCsprng.randomHex(16);
    const traceId: GSLiveTraceToken = params.traceId ?? LazyCsprng.randomHex(8);
    const durationNs = (monotonicClock.nowNs() - startNs).toString();

    const enriched =
      params.ppmCatalog !== undefined
        ? enrichMarketBreakdownWithPpm(breakdown, params.ppmCatalog)
        : null;

    const snapshotBody = {
      schemaVersion: 1 as const,
      partnerId: params.partnerId,
      fromIso: params.fromIso,
      toIso: params.toIso,
      searchBy,
      bot,
      eventId,
      filterMarketId: trimmedMarketId ?? null,
      rowCount: flat.rowCount,
      distinctPlayerCount: breakdown.totalPlayerCount,
      profitCents: flat.totalProfitCents,
      betCents: flat.totalBetCents,
      toWinCents: flat.totalToWinCents,
      wagerCount: flat.totalWagerCount,
      holdPercent: flat.holdPercent,
      conservationVerified: breakdown.conservationVerified,
      totalMarketCount: breakdown.totalMarketCount,
      marketCount: breakdown.marketCount,
      marketBreakdownTruncated: breakdown.truncated,
      catalogCoverage: enriched?.catalogCoverage ?? null,
      statusBreakdownConservationVerified:
        enriched?.statusBreakdownConservationVerified ?? null,
      statusBreakdown: enriched?.statusBreakdown ?? null,
      categoryBreakdownConservationVerified:
        enriched?.categoryBreakdownConservationVerified ?? null,
      categoryBreakdown: enriched?.categoryBreakdown ?? null,
      codecBreakdownConservationVerified:
        enriched?.codecBreakdownConservationVerified ?? null,
      codecBreakdown: enriched?.codecBreakdown ?? null,
      marketBreakdown: enriched?.markets ?? breakdown.markets,
    };

    let r2Status = 0;
    if (!dryRun) {
      if (params.r2Put === undefined) {
        throw new GSLiveUsersRunnerError(
          "ERR_GSLIVE_USERS_R2_WRITER_MISSING",
          "r2Put is required when dryRun is false",
          2,
        );
      }
      const res = await params.r2Put(r2Key, JSON.stringify(snapshotBody), {
        "content-type": "application/json",
        "x-amz-meta-write-id": writeId,
        "x-amz-meta-captured-ms": String(capturedMs),
        "x-amz-meta-duration-ns": durationNs,
        "if-none-match": "*",
      });
      if (!res.ok && res.status !== 412) {
        throw new GSLivePlayerSyncError(
          "ERR_R2_PUT_FAILED",
          `ERR_R2_PUT_FAILED:${res.status}`,
          res.status,
        );
      }
      r2Status = res.status;
    }

    const summary: GSLiveUsersWindowSummary = {
      ok: true,
      dryRun,
      url,
      r2Key,
      r2Status,
      writeId,
      traceId,
      capturedMs,
      durationNs,
      reconciled: hasBaseline,
      ...snapshotBody,
    };

    if (params.onLog !== undefined) {
      params.onLog({
        event: "gslive.users_runner.window",
        traceId,
        writeId,
        dryRun,
        partnerId: params.partnerId,
        fromIso: params.fromIso,
        toIso: params.toIso,
        searchBy,
        bot,
        rowCount: flat.rowCount,
        distinctPlayerCount: breakdown.totalPlayerCount,
        marketCount: breakdown.totalMarketCount,
        profitCents: flat.totalProfitCents,
        betCents: flat.totalBetCents,
        toWinCents: flat.totalToWinCents,
        wagerCount: flat.totalWagerCount,
        holdPercent: flat.holdPercent,
        reconciled: hasBaseline,
        conservationVerified: breakdown.conservationVerified,
        durationNs,
        r2Key,
        r2Status,
      });
    }

    return summary;
  }

  static parseCliArgs(argv: readonly string[]): GSLiveUsersCliParsed {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: [...argv],
        strict: true,
        allowPositionals: false,
        options: {
          help: { type: "boolean", short: "h", default: false },
          "partner-id": { type: "string", default: "118" },
          from: { type: "string" },
          to: { type: "string" },
          "search-by": { type: "string", default: "agent" },
          bot: { type: "boolean", default: false },
          "event-id": { type: "string" },
          "market-id": { type: "string" },
          "sort-by": { type: "string", default: "bet" },
          limit: { type: "string" },
          "ppm-catalog-file": { type: "string" },
          "csv-file": { type: "string" },
          "csv-stdin": { type: "boolean", default: false },
          "dry-run": { type: "boolean", default: true },
          "summary-profit-cents": { type: "string" },
          "summary-bet-cents": { type: "string" },
          "summary-player-count": { type: "string" },
          "trace-id": { type: "string" },
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new GSLiveUsersRunnerError("ERR_GSLIVE_USERS_CLI_USAGE", msg, 2);
    }

    const v = parsed.values;
    if (v.help === true) {
      return {
        help: true,
        partnerId: 118,
        fromIso: "",
        toIso: "",
        searchBy: "agent",
        bot: false,
        sortBy: "bet",
        csvStdin: false,
        dryRun: true,
      };
    }

    const fromIso = typeof v.from === "string" ? v.from.trim() : "";
    const toIso = typeof v.to === "string" ? v.to.trim() : "";
    if (fromIso === "" || toIso === "") {
      throw new GSLiveUsersRunnerError(
        "ERR_GSLIVE_USERS_CLI_USAGE",
        "--from and --to ISO-8601 timestamps are required",
        2,
      );
    }

    const partnerId = parseCliInteger(
      typeof v["partner-id"] === "string" ? v["partner-id"] : "118",
      "--partner-id",
    );

    const rawSearchBy =
      typeof v["search-by"] === "string" ? v["search-by"] : "agent";
    if (rawSearchBy !== "agent" && rawSearchBy !== "player") {
      throw new GSLiveUsersRunnerError(
        "ERR_GSLIVE_USERS_CLI_USAGE",
        `--search-by must be "agent" or "player", received "${rawSearchBy}"`,
        2,
      );
    }

    const rawSortBy = typeof v["sort-by"] === "string" ? v["sort-by"] : "bet";
    if (!VALID_SORT_SET.has(rawSortBy)) {
      throw new GSLiveUsersRunnerError(
        "ERR_GSLIVE_USERS_CLI_USAGE",
        `--sort-by must be one of ${GSLIVE_MARKET_SORT_KEYS.join(", ")}`,
        2,
      );
    }

    const csvFile =
      typeof v["csv-file"] === "string" && v["csv-file"].trim() !== ""
        ? v["csv-file"].trim()
        : undefined;
    const csvStdin = v["csv-stdin"] === true;
    if (csvFile === undefined && !csvStdin) {
      throw new GSLiveUsersRunnerError(
        "ERR_GSLIVE_USERS_CLI_USAGE",
        "provide either --csv-file <path> or --csv-stdin",
        2,
      );
    }
    if (csvFile !== undefined && csvStdin) {
      throw new GSLiveUsersRunnerError(
        "ERR_GSLIVE_USERS_CLI_USAGE",
        "--csv-file and --csv-stdin are mutually exclusive",
        2,
      );
    }

    const ppmCatalogFile =
      typeof v["ppm-catalog-file"] === "string" &&
      v["ppm-catalog-file"].trim() !== ""
        ? v["ppm-catalog-file"].trim()
        : undefined;

    const limit =
      typeof v.limit === "string"
        ? parseCliInteger(v.limit, "--limit")
        : undefined;
    const summaryProfitCents =
      typeof v["summary-profit-cents"] === "string"
        ? parseCliInteger(v["summary-profit-cents"], "--summary-profit-cents")
        : undefined;
    const summaryBetCents =
      typeof v["summary-bet-cents"] === "string"
        ? parseCliInteger(v["summary-bet-cents"], "--summary-bet-cents")
        : undefined;
    const summaryPlayerCount =
      typeof v["summary-player-count"] === "string"
        ? parseCliInteger(v["summary-player-count"], "--summary-player-count")
        : undefined;

    return {
      help: false,
      partnerId,
      fromIso,
      toIso,
      searchBy: rawSearchBy,
      bot: v.bot === true,
      ...(typeof v["event-id"] === "string" ? { eventId: v["event-id"] } : {}),
      ...(typeof v["market-id"] === "string"
        ? { marketId: v["market-id"] }
        : {}),
      sortBy: rawSortBy as GSLiveMarketBreakdownSortBy,
      ...(limit !== undefined ? { limit } : {}),
      ...(ppmCatalogFile !== undefined ? { ppmCatalogFile } : {}),
      ...(csvFile !== undefined ? { csvFile } : {}),
      csvStdin,
      dryRun: v["dry-run"] !== false,
      ...(summaryProfitCents !== undefined ? { summaryProfitCents } : {}),
      ...(summaryBetCents !== undefined ? { summaryBetCents } : {}),
      ...(summaryPlayerCount !== undefined ? { summaryPlayerCount } : {}),
      ...(typeof v["trace-id"] === "string" ? { traceId: v["trace-id"] } : {}),
    };
  }

  static async runCli(
    argv: readonly string[],
    io: GSLiveUsersCliIo = {},
  ): Promise<number> {
    const writeStdout =
      io.writeStdout ?? ((text: string) => process.stdout.write(text));
    const writeStderr =
      io.writeStderr ?? ((text: string) => process.stderr.write(text));
    const readFileText =
      io.readFileText ?? ((filePath: string) => Bun.file(filePath).text());
    const readFileBytes =
      io.readFileBytes ??
      (async (filePath: string) =>
        new Uint8Array(await Bun.file(filePath).arrayBuffer()));
    const readStdinText =
      io.readStdinText ?? (() => new Response(Bun.stdin.stream()).text());

    try {
      const cli = GSLiveUsersRunner.parseCliArgs(argv);
      if (cli.help) {
        writeStdout(`${GSLIVE_SYNC_USERS_USAGE}\n`);
        return 0;
      }

      const csvText = cli.csvStdin
        ? await readStdinText()
        : await readFileText(cli.csvFile ?? "");

      let ppmCatalog: ReadonlyMap<number, GSLivePpmMarketMeta> | undefined;
      if (cli.ppmCatalogFile !== undefined) {
        let jsonText: string;
        if (cli.ppmCatalogFile.endsWith(".gz")) {
          const gzBytes = await readFileBytes(cli.ppmCatalogFile);
          jsonText = new TextDecoder().decode(Bun.gunzipSync(gzBytes));
        } else {
          jsonText = await readFileText(cli.ppmCatalogFile);
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(jsonText);
        } catch {
          throw new GSLiveUsersRunnerError(
            "ERR_GSLIVE_USERS_CATALOG_INVALID",
            `PPM catalog file is not valid JSON: "${cli.ppmCatalogFile}"`,
            2,
          );
        }
        ppmCatalog = loadCatalogFromParsedJson(parsedJson);
      }

      const summary = await GSLiveUsersRunner.runWindow({
        partnerId: cli.partnerId,
        fromIso: cli.fromIso,
        toIso: cli.toIso,
        searchBy: cli.searchBy,
        bot: cli.bot,
        ...(cli.eventId !== undefined ? { eventId: cli.eventId } : {}),
        ...(cli.marketId !== undefined ? { marketId: cli.marketId } : {}),
        sortBy: cli.sortBy,
        ...(cli.limit !== undefined ? { limit: cli.limit } : {}),
        ...(ppmCatalog !== undefined ? { ppmCatalog } : {}),
        csvText,
        dryRun: cli.dryRun,
        ...(io.r2Put !== undefined ? { r2Put: io.r2Put } : {}),
        ...(cli.summaryProfitCents !== undefined
          ? { summaryProfitCents: cli.summaryProfitCents }
          : {}),
        ...(cli.summaryBetCents !== undefined
          ? { summaryBetCents: cli.summaryBetCents }
          : {}),
        ...(cli.summaryPlayerCount !== undefined
          ? { summaryPlayerCount: cli.summaryPlayerCount }
          : {}),
        ...(cli.traceId !== undefined ? { traceId: cli.traceId } : {}),
        ...(io.wallClock !== undefined ? { wallClock: io.wallClock } : {}),
        ...(io.monotonicClock !== undefined
          ? { monotonicClock: io.monotonicClock }
          : {}),
      });

      writeStdout(`${JSON.stringify(summary)}\n`);
      return 0;
    } catch (error) {
      if (error instanceof GSLiveUsersRunnerError) {
        writeStderr(
          `${JSON.stringify({ ok: false, code: error.code, message: error.message })}\n`,
        );
        return error.exitCode;
      }
      if (error instanceof GSLivePlayerReportError) {
        const exitCode =
          error.code === "ERR_GSLIVE_PLAYER_RECONCILIATION_MISMATCH" ? 65 : 1;
        writeStderr(
          `${JSON.stringify({ ok: false, code: error.code, message: error.message })}\n`,
        );
        return exitCode;
      }
      if (error instanceof GSLivePlayerSyncError) {
        writeStderr(
          `${JSON.stringify({ ok: false, code: error.code, message: error.message })}\n`,
        );
        return 1;
      }
      const message = error instanceof Error ? error.message : String(error);
      writeStderr(
        `${JSON.stringify({ ok: false, code: "ERR_GSLIVE_USERS_RUNNER", message })}\n`,
      );
      return 1;
    }
  }
}

export async function runWindow(
  params: GSLiveUsersWindowParams,
): Promise<GSLiveUsersWindowSummary> {
  return GSLiveUsersRunner.runWindow(params);
}

if (import.meta.main) {
  process.exitCode = await GSLiveUsersRunner.runCli(Bun.argv.slice(2));
}
