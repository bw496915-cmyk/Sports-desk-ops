/**
 * @file src/reporting/gslive/sync-player-report.ts
 * @description Automated GSLive Player report (`#/reports/users`) sync, Summary baseline
 * reconciliation, append-only R2 snapshot writer (`if-none-match: *`), zero-PII structured
 * logging, and hourly `Bun.cron()` scheduling.
 *
 * Strictly isolated from `F402*`. Uses `Bun.FetchSession`, `WallClock.nowMs()`,
 * `MonotonicClock.nowNs()`, and lazy CSPRNG `x-amz-meta-write-id`.
 */

import {
  startInProcessCron,
  type InProcessCronJob,
  type StartInProcessCronOptions,
} from "../../../lib/bun_cron.ts";
import {
  LazyCsprng,
  MonotonicClock,
  WallClock,
  type MonotonicClockSource,
  type WallClockSource,
} from "../clocks.ts";
import {
  assertPlayerReportReconciled,
  buildPlayerReportUrl,
  buildRedactedPlayerSyncLog,
  computeMarketBreakdown,
  parseGSLivePlayerCsv,
  type GSLivePlayerReconciliationBaseline,
  type GSLivePlayerRedactedLogEntry,
  type GSLivePlayerSyncResult,
  type GSLiveTraceToken,
} from "./player-report.ts";
import type {
  GSLiveEventFilter,
  GSLiveMarketKey,
  GSLiveReportSearchBy,
} from "./routes.ts";

/** Default hourly cadence for the 2,515-row 7-day Player report snapshot. */
export const GSLIVE_PLAYER_SYNC_DEFAULT_CRON = "0 * * * *" as const;

export type GSLivePlayerSyncErrorCode =
  "ERR_R2_PUT_FAILED" | "ERR_GSLIVE_PLAYER_TOTAL_OVERFLOW";

export class GSLivePlayerSyncError extends Error {
  readonly code: GSLivePlayerSyncErrorCode;
  readonly httpStatus: number | null;

  constructor(
    code: GSLivePlayerSyncErrorCode,
    message: string,
    httpStatus: number | null = null,
  ) {
    super(message);
    this.name = "GSLivePlayerSyncError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface GSLivePlayerSyncOptions {
  readonly session: Bun.FetchSession;
  readonly partnerId: number;
  readonly fromIso: string;
  readonly toIso: string;
  readonly searchBy?: GSLiveReportSearchBy;
  readonly bot?: boolean;
  readonly eventId?: GSLiveEventFilter;
  readonly marketId?: GSLiveMarketKey;
  readonly r2Put: (
    key: string,
    body: string,
    headers: Record<string, string>,
  ) => Promise<Response>;
  readonly fetchCsvText: (
    url: string,
    session: Bun.FetchSession,
  ) => Promise<string>;
  readonly summaryProfitCents?: number;
  readonly summaryBetCents?: number;
  readonly summaryPlayerCount?: number;
  readonly traceId?: GSLiveTraceToken;
  readonly onLog?: (entry: GSLivePlayerRedactedLogEntry) => void;
  readonly wallClock?: WallClockSource;
  readonly monotonicClock?: MonotonicClockSource;
}

export interface GSLivePlayerCronScheduleOptions {
  /** Cron expression; defaults to hourly `"0 * * * *"`. */
  readonly cron?: string;
  /** Optional IANA timezone for `Bun.cron` (e.g. `"America/Chicago"`). */
  readonly tz?: string;
  readonly keepAlive?: boolean;
  readonly resolveSyncOptions: () =>
    GSLivePlayerSyncOptions | Promise<GSLivePlayerSyncOptions>;
  readonly onSuccess?: (result: GSLivePlayerSyncResult) => void;
  readonly onError?: (error: unknown) => void;
  /** Injectable scheduler seam for tests; defaults to `startInProcessCron` (`Bun.cron`). */
  readonly scheduler?: (
    schedule: string,
    handler: () => void | Promise<void>,
    options?: StartInProcessCronOptions,
  ) => InProcessCronJob;
}

function assertSafeTotal(value: number, fieldName: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new GSLivePlayerSyncError(
      "ERR_GSLIVE_PLAYER_TOTAL_OVERFLOW",
      `ERR_GSLIVE_PLAYER_TOTAL_OVERFLOW:${fieldName}`,
    );
  }
}

export interface GSLivePlayerSnapshotKeyParams {
  readonly partnerId: number;
  readonly fromIso: string;
  readonly toIso: string;
  readonly searchBy: GSLiveReportSearchBy;
  readonly bot: boolean;
  readonly eventId?: GSLiveEventFilter;
  readonly marketId?: GSLiveMarketKey;
}

export class GSLivePlayerSync {
  /**
   * Build a collision-free append-only R2 snapshot key scoped to the full report
   * identity (`partnerId`, `fromIso`, `toIso`, `searchBy`, `bot`, `eventId`,
   * plus optional `marketId`).
   */
  static buildSnapshotKey(params: GSLivePlayerSnapshotKeyParams): string {
    const dateKey = params.fromIso.slice(0, 10);
    const trimmedMarketId =
      params.marketId !== undefined ? params.marketId.trim() : "";
    const scopeTuple: readonly (string | number | boolean)[] =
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
    const scopeDigest = Bun.CryptoHasher.hash(
      "sha256",
      JSON.stringify(scopeTuple),
      "hex",
    ).slice(0, 16);
    return `gslive/players/${params.partnerId}/${dateKey}-${params.searchBy}-${scopeDigest}.json`;
  }

  static async run(
    opts: GSLivePlayerSyncOptions,
  ): Promise<GSLivePlayerSyncResult> {
    const wallClock = opts.wallClock ?? WallClock;
    const monotonicClock = opts.monotonicClock ?? MonotonicClock;
    const startNs = monotonicClock.nowNs();
    const searchBy: GSLiveReportSearchBy = opts.searchBy ?? "agent";
    const bot = opts.bot ?? false;

    const url = buildPlayerReportUrl({
      partnerId: opts.partnerId,
      fromIso: opts.fromIso,
      toIso: opts.toIso,
      searchBy,
      bot,
      t: wallClock.nowMs(),
      ...(opts.eventId !== undefined ? { eventId: opts.eventId } : {}),
      ...(opts.marketId !== undefined ? { marketId: opts.marketId } : {}),
    });

    const csvText = await opts.fetchCsvText(url, opts.session);
    const rows = parseGSLivePlayerCsv(csvText);

    let profitCents = 0;
    let betCents = 0;
    let toWinCents = 0;
    let wagerCount = 0;

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row === undefined) continue;
      profitCents += row.profitCents;
      betCents += row.betCents;
      toWinCents += row.toWinCents;
      wagerCount += row.wagerCount;
    }

    assertSafeTotal(profitCents, "profitCents");
    assertSafeTotal(betCents, "betCents");
    assertSafeTotal(toWinCents, "toWinCents");
    assertSafeTotal(wagerCount, "wagerCount");

    const breakdown = computeMarketBreakdown(rows);

    const hasBaseline =
      opts.summaryProfitCents !== undefined ||
      opts.summaryBetCents !== undefined ||
      opts.summaryPlayerCount !== undefined;

    if (hasBaseline) {
      const baseline: GSLivePlayerReconciliationBaseline = {
        ...(opts.summaryProfitCents !== undefined
          ? { summaryProfitCents: opts.summaryProfitCents }
          : {}),
        ...(opts.summaryBetCents !== undefined
          ? { summaryBetCents: opts.summaryBetCents }
          : {}),
        ...(opts.summaryPlayerCount !== undefined
          ? { summaryPlayerCount: opts.summaryPlayerCount }
          : {}),
      };
      assertPlayerReportReconciled(
        {
          profitCents,
          betCents,
          playerCount: rows.length,
        },
        baseline,
      );
    }

    const writeId = LazyCsprng.randomHex(16);
    const traceId = opts.traceId ?? LazyCsprng.randomHex(8);

    const payload: GSLivePlayerSyncResult = {
      partnerId: opts.partnerId,
      fromIso: opts.fromIso,
      toIso: opts.toIso,
      searchBy,
      bot,
      playerCount: rows.length,
      profitCents,
      betCents,
      toWinCents,
      wagerCount,
      marketBreakdown: breakdown.markets,
      rows,
    };

    const r2Key = GSLivePlayerSync.buildSnapshotKey({
      partnerId: opts.partnerId,
      fromIso: opts.fromIso,
      toIso: opts.toIso,
      searchBy,
      bot,
      ...(opts.eventId !== undefined ? { eventId: opts.eventId } : {}),
      ...(opts.marketId !== undefined ? { marketId: opts.marketId } : {}),
    });
    const durationNs = monotonicClock.nowNs() - startNs;

    const res = await opts.r2Put(r2Key, JSON.stringify(payload), {
      "content-type": "application/json",
      "x-amz-meta-write-id": writeId,
      "x-amz-meta-captured-ms": String(wallClock.nowMs()),
      "x-amz-meta-duration-ns": String(durationNs),
      "if-none-match": "*",
    });

    // 412 PreconditionFailed is expected on idempotent replay
    if (!res.ok && res.status !== 412) {
      throw new GSLivePlayerSyncError(
        "ERR_R2_PUT_FAILED",
        `ERR_R2_PUT_FAILED:${res.status}`,
        res.status,
      );
    }

    if (opts.onLog !== undefined) {
      opts.onLog(
        buildRedactedPlayerSyncLog({
          payload,
          traceId,
          durationNs,
          reconciled: hasBaseline,
          r2Key,
          r2Status: res.status,
        }),
      );
    }

    return payload;
  }

  /**
   * Schedule hourly / EOD Player report sync via `Bun.cron()`.
   * Guards against overlapping invocations and never leaves floating promises.
   */
  static schedule(opts: GSLivePlayerCronScheduleOptions): InProcessCronJob {
    const cronExpr = opts.cron ?? GSLIVE_PLAYER_SYNC_DEFAULT_CRON;
    const scheduler = opts.scheduler ?? startInProcessCron;
    let inFlight = false;

    const cronOptions: StartInProcessCronOptions = {
      ...(opts.tz !== undefined ? { tz: opts.tz } : {}),
      ...(opts.keepAlive !== undefined ? { keepAlive: opts.keepAlive } : {}),
    };

    return scheduler(
      cronExpr,
      async () => {
        if (inFlight) return;
        inFlight = true;
        try {
          const syncOpts = await opts.resolveSyncOptions();
          const result = await GSLivePlayerSync.run(syncOpts);
          opts.onSuccess?.(result);
        } catch (error) {
          if (opts.onError !== undefined) {
            opts.onError(error);
          } else {
            throw error;
          }
        } finally {
          inFlight = false;
        }
      },
      cronOptions,
    );
  }
}

export async function syncPlayerReport(
  opts: GSLivePlayerSyncOptions,
): Promise<GSLivePlayerSyncResult> {
  return GSLivePlayerSync.run(opts);
}

export function schedulePlayerReportSync(
  opts: GSLivePlayerCronScheduleOptions,
): InProcessCronJob {
  return GSLivePlayerSync.schedule(opts);
}
