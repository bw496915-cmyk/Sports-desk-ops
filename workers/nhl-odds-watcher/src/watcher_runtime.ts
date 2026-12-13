/**
 * Cloudflare Worker runtime for NHL Pre-Tip (T-60m) Multi-Book Odds Movement Watcher.
 *
 * Reads:
 *   - `FOURC_ARCHIVE` (`4c-odds-archive`): `4c/board/<YYYY-MM-DD>/<stamp>/ticks.jsonl.zst`
 *   - `DESK_ARCHIVE` (`desk-archive`): `desk/v1/4c/board/latest.json`
 *   - `REPORTS_BUCKET` (`sportsdesk-ops-reports`): live Partner 118 PPM prematch manifests/chunks
 *
 * Persists ONLY under `REPORTS_BUCKET` prefix `nhl-odds-watcher/`:
 *   - `nhl-odds-watcher/state.json` (strong-ETag CAS)
 *   - `nhl-odds-watcher/cache/<date>/<stamp>.nhl.json`
 *   - `nhl-odds-watcher/latest-report.json`
 *   - `nhl-odds-watcher/backtest-nov10-12.json`
 *   - `nhl-odds-watcher/alerts/<YYYY-MM-DD>.ndjson`
 *
 * @file workers/nhl-odds-watcher/src/watcher_runtime.ts
 */

import {
  DEFAULT_NHL_PRETIP_CONFIG,
  OddsFeedNormalizer,
  PreTipMovementAnalyzer,
  type MoveWave,
  type NormalizedOddsTick,
  type PreTipAnalysisConfig,
  type PreTipMovementReport,
} from "../../../lib/pretip_odds_movement.ts";
import { ZstdDecoder } from "../../../lib/zstd_decompress.ts";

export const STATE_KEY = "nhl-odds-watcher/state.json" as const;
export const LATEST_REPORT_KEY = "nhl-odds-watcher/latest-report.json" as const;
export const BACKTEST_REPORT_KEY =
  "nhl-odds-watcher/backtest-nov10-12.json" as const;
export const CACHE_PREFIX = "nhl-odds-watcher/cache/" as const;
export const ALERTS_PREFIX = "nhl-odds-watcher/alerts/" as const;

const MAX_SEEN_FINGERPRINTS = 2000;
const MAX_CACHED_RUN_KEYS = 2500;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: false,
});

export interface WorkerWatcherState {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly lastCronAt: string | null;
  readonly lastCronExpr: string | null;
  readonly latestFourcDate: string | null;
  readonly cachedRunKeys: readonly string[];
  readonly backtestDates: readonly string[];
  readonly backtestComplete: boolean;
  readonly totalRunsCachedThisTick: number;
  readonly totalAlertsEmitted: number;
  readonly seenFingerprints: readonly string[];
  readonly lastDataWindowMaxIso: string | null;
  readonly lastBacktestGeneratedAt: string | null;
}

export interface WorkerTickSummary {
  readonly ok: boolean;
  readonly updatedAt: string;
  readonly latestFourcDate: string | null;
  readonly runsCachedThisTick: number;
  readonly uncachedRunsRemaining: number;
  readonly backtestComplete: boolean;
  readonly backtestGeneratedThisTick: boolean;
  readonly newWaveCount: number;
  readonly totalWaveCount: number;
  readonly eventCount: number;
  readonly bookCount: number;
  readonly delayedFeed: boolean;
  readonly isStale: boolean;
  readonly singleBookOnly: boolean;
}

export interface WorkerR2HeadLike {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly httpEtag: string;
}

export interface WorkerR2BodyLike extends WorkerR2HeadLike {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface WorkerR2ListResultLike {
  readonly objects: readonly WorkerR2HeadLike[];
  readonly truncated: boolean;
  readonly cursor?: string;
  readonly delimitedPrefixes: readonly string[];
}

export interface WorkerR2BucketLike {
  list(options?: {
    readonly prefix?: string;
    readonly delimiter?: string;
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<WorkerR2ListResultLike>;
  get(key: string): Promise<WorkerR2BodyLike | null>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream | Blob | null,
    options?: {
      readonly onlyIf?: {
        readonly etagMatches?: string;
        readonly etagDoesNotMatch?: string;
      };
      readonly httpMetadata?: {
        readonly contentType?: string;
        readonly cacheControl?: string;
      };
    },
  ): Promise<WorkerR2HeadLike | null>;
}

export interface WatcherWorkerEnvLike {
  readonly FOURC_ARCHIVE: WorkerR2BucketLike;
  readonly DESK_ARCHIVE: WorkerR2BucketLike;
  readonly REPORTS_BUCKET: WorkerR2BucketLike;
  readonly WINDOW_BEFORE_TIP_MIN?: string;
  readonly MIN_TOTAL_LINE_DELTA?: string;
  readonly MIN_PROB_DELTA_PCT?: string;
  readonly WAVE_CLUSTER_MIN?: string;
  readonly MAX_RUNS_PER_TICK?: string;
  readonly BACKTEST_DATES?: string;
  readonly WATCHER_API_TOKEN?: string;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function normalizeStrongEtag(
  rawEtag: string | null | undefined,
): string | null {
  if (!rawEtag) return null;
  let cleaned = rawEtag.trim();
  if (cleaned.startsWith("W/")) {
    cleaned = cleaned.slice(2).trim();
  }
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1);
  }
  if (cleaned === "" || cleaned === "*") return null;
  return cleaned;
}

export async function constantTimeBearerMatch(
  authorizationHeader: string | null,
  expectedSecret: string | undefined,
): Promise<boolean> {
  if (!expectedSecret || expectedSecret.trim() === "") return false;
  if (!authorizationHeader) return false;
  const trimmed = authorizationHeader.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) return false;
  const presented = trimmed.slice(7).trim();
  if (presented === "") return false;

  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(presented)),
    crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(expectedSecret.trim())),
  ]);
  const a = new Uint8Array(aHash);
  const b = new Uint8Array(bHash);

  const subtleWithTiming = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (
      left: ArrayBufferView | ArrayBuffer,
      right: ArrayBufferView | ArrayBuffer,
    ) => boolean;
  };
  if (typeof subtleWithTiming.timingSafeEqual === "function") {
    return subtleWithTiming.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseCsvList(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

function previousUtcDate(ymd: string): string {
  const ms = Date.parse(`${ymd}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return ymd;
  return new Date(ms - 86_400_000).toISOString().slice(0, 10);
}

function filterLeagueLines(text: string, league: string): string {
  const upper = league.toUpperCase();
  const lower = league.toLowerCase();
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    if (
      line.includes(`"${upper}"`) ||
      line.includes(`"${lower}"`) ||
      line.includes('"hockey"')
    ) {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

function cacheKeyForRun(runKey: string): string | null {
  // Expected: 4c/board/<date>/<stamp>/ticks.jsonl.zst
  const match = /^4c\/board\/([^/]+)\/([^/]+)\/ticks\.jsonl(?:\.zst)?$/.exec(
    runKey,
  );
  if (match === null) return null;
  return `${CACHE_PREFIX}${match[1]!}/${match[2]!}.nhl.json`;
}

async function listAllDelimitedPrefixes(
  bucket: WorkerR2BucketLike,
  prefix: string,
): Promise<string[]> {
  const prefixes: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list(
      cursor === undefined
        ? { prefix, delimiter: "/", limit: 1000 }
        : { prefix, delimiter: "/", limit: 1000, cursor },
    );
    prefixes.push(...page.delimitedPrefixes);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return prefixes.sort();
}

async function listAllObjects(
  bucket: WorkerR2BucketLike,
  prefix: string,
): Promise<WorkerR2HeadLike[]> {
  const objects: WorkerR2HeadLike[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list(
      cursor === undefined
        ? { prefix, limit: 1000 }
        : { prefix, limit: 1000, cursor },
    );
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return objects;
}

function defaultState(backtestDates: readonly string[]): WorkerWatcherState {
  return {
    schemaVersion: 1,
    updatedAt: new Date(0).toISOString(),
    lastCronAt: null,
    lastCronExpr: null,
    latestFourcDate: null,
    cachedRunKeys: [],
    backtestDates,
    backtestComplete: false,
    totalRunsCachedThisTick: 0,
    totalAlertsEmitted: 0,
    seenFingerprints: [],
    lastDataWindowMaxIso: null,
    lastBacktestGeneratedAt: null,
  };
}

function parseState(
  raw: string,
  fallbackDates: readonly string[],
): WorkerWatcherState {
  try {
    const parsed: unknown = JSON.parse(raw);
    const obj = asPlainRecord(parsed);
    if (obj === null || obj.schemaVersion !== 1) {
      return defaultState(fallbackDates);
    }
    return {
      schemaVersion: 1,
      updatedAt:
        typeof obj.updatedAt === "string"
          ? obj.updatedAt
          : new Date(0).toISOString(),
      lastCronAt: typeof obj.lastCronAt === "string" ? obj.lastCronAt : null,
      lastCronExpr:
        typeof obj.lastCronExpr === "string" ? obj.lastCronExpr : null,
      latestFourcDate:
        typeof obj.latestFourcDate === "string" ? obj.latestFourcDate : null,
      cachedRunKeys: Array.isArray(obj.cachedRunKeys)
        ? obj.cachedRunKeys.filter((v): v is string => typeof v === "string")
        : [],
      backtestDates: Array.isArray(obj.backtestDates)
        ? obj.backtestDates.filter((v): v is string => typeof v === "string")
        : fallbackDates,
      backtestComplete: obj.backtestComplete === true,
      totalRunsCachedThisTick:
        typeof obj.totalRunsCachedThisTick === "number"
          ? obj.totalRunsCachedThisTick
          : 0,
      totalAlertsEmitted:
        typeof obj.totalAlertsEmitted === "number" ? obj.totalAlertsEmitted : 0,
      seenFingerprints: Array.isArray(obj.seenFingerprints)
        ? obj.seenFingerprints.filter((v): v is string => typeof v === "string")
        : [],
      lastDataWindowMaxIso:
        typeof obj.lastDataWindowMaxIso === "string"
          ? obj.lastDataWindowMaxIso
          : null,
      lastBacktestGeneratedAt:
        typeof obj.lastBacktestGeneratedAt === "string"
          ? obj.lastBacktestGeneratedAt
          : null,
    };
  } catch (err) {
    console.error("[nhl-odds-watcher] failed to parse state JSON, resetting:", err);
    return defaultState(fallbackDates);
  }
}

export class NhlWorkerWatcher {
  static configFromEnv(env: WatcherWorkerEnvLike): {
    readonly analysis: Partial<PreTipAnalysisConfig>;
    readonly maxRunsPerTick: number;
    readonly backtestDates: readonly string[];
  } {
    const windowMin = parsePositiveNumber(env.WINDOW_BEFORE_TIP_MIN, 60);
    const minTotalLineDelta = parsePositiveNumber(env.MIN_TOTAL_LINE_DELTA, 0.5);
    const minProbDeltaPct = parsePositiveNumber(env.MIN_PROB_DELTA_PCT, 1.5);
    const waveClusterMin = parsePositiveNumber(env.WAVE_CLUSTER_MIN, 20);
    const maxRunsPerTick = Math.max(
      1,
      Math.trunc(parsePositiveNumber(env.MAX_RUNS_PER_TICK, 120)),
    );
    const backtestDates = parseCsvList(env.BACKTEST_DATES);
    return {
      analysis: {
        ...DEFAULT_NHL_PRETIP_CONFIG,
        windowBeforeTipMs: windowMin * 60_000,
        minTotalLineDelta,
        minProbDeltaPct,
        waveClusterMs: waveClusterMin * 60_000,
      },
      maxRunsPerTick,
      backtestDates,
    };
  }

  static async readStateWithEtag(
    reportsBucket: WorkerR2BucketLike,
    backtestDates: readonly string[],
  ): Promise<{
    readonly state: WorkerWatcherState;
    readonly etag: string | null;
  }> {
    const obj = await reportsBucket.get(STATE_KEY);
    if (obj === null) {
      return { state: defaultState(backtestDates), etag: null };
    }
    const text = await obj.text();
    const etag = normalizeStrongEtag(obj.etag || obj.httpEtag);
    return { state: parseState(text, backtestDates), etag };
  }

  static async cacheOneFourcRun(
    fourcBucket: WorkerR2BucketLike,
    reportsBucket: WorkerR2BucketLike,
    runKey: string,
    targetLeague: string,
    skipExistenceCheck = false,
  ): Promise<boolean> {
    const cKey = cacheKeyForRun(runKey);
    if (cKey === null) return false;

    if (!skipExistenceCheck) {
      const existing = await reportsBucket.get(cKey);
      if (existing !== null) {
        return true;
      }
    }

    const obj = await fourcBucket.get(runKey);
    if (obj === null) return false;

    const rawBytes = new Uint8Array(await obj.arrayBuffer());
    const text = runKey.endsWith(".zst")
      ? ZstdDecoder.decompressText(rawBytes)
      : UTF8_DECODER.decode(rawBytes);
    const filtered = filterLeagueLines(text, targetLeague);
    const batch =
      filtered === ""
        ? {
            sourceKey: `r2:4c-odds-archive/${runKey}`,
            ticks: [] as readonly NormalizedOddsTick[],
          }
        : OddsFeedNormalizer.parseFlatTicksJsonl(filtered, {
            sourceKey: `r2:4c-odds-archive/${runKey}`,
            targetLeague,
          });

    await reportsBucket.put(
      cKey,
      JSON.stringify({
        schemaVersion: 1,
        runKey,
        sourceKey: batch.sourceKey,
        ticks: batch.ticks,
      }),
      {
        httpMetadata: {
          contentType: "application/json; charset=utf-8",
          cacheControl: "max-age=86400",
        },
      },
    );
    return true;
  }

  static async loadCachedTicksForDates(
    reportsBucket: WorkerR2BucketLike,
    dates: readonly string[],
  ): Promise<{
    readonly ticks: readonly NormalizedOddsTick[];
    readonly sources: readonly string[];
  }> {
    const ticks: NormalizedOddsTick[] = [];
    const sources: string[] = [];
    for (const dt of dates) {
      const objects = await listAllObjects(reportsBucket, `${CACHE_PREFIX}${dt}/`);
      const keys = objects
        .map((objHead) => objHead.key)
        .filter((k) => k.endsWith(".nhl.json"));
      for (let i = 0; i < keys.length; i += 8) {
        const chunkKeys = keys.slice(i, i + 8);
        const bodies = await Promise.all(
          chunkKeys.map((key) => reportsBucket.get(key)),
        );
        for (let j = 0; j < chunkKeys.length; j += 1) {
          const body = bodies[j];
          if (body === null || body === undefined) continue;
          try {
            const parsed: unknown = JSON.parse(await body.text());
            const rec = asPlainRecord(parsed);
            if (rec === null || !Array.isArray(rec.ticks)) continue;
            for (const t of rec.ticks) {
              ticks.push(t as NormalizedOddsTick);
            }
            if (typeof rec.sourceKey === "string") {
              sources.push(rec.sourceKey);
            }
          } catch (err) {
            console.error(
              `[nhl-odds-watcher] corrupt cache object ${chunkKeys[j]}:`,
              err,
            );
          }
        }
      }
    }
    return { ticks, sources };
  }

  static async loadDeskAndPpmTicks(
    deskBucket: WorkerR2BucketLike,
    reportsBucket: WorkerR2BucketLike,
    targetLeague: string,
    options: { readonly includeDeskArchive?: boolean } = {},
  ): Promise<{
    readonly ticks: readonly NormalizedOddsTick[];
    readonly sources: readonly string[];
  }> {
    const ticks: NormalizedOddsTick[] = [];
    const sources: string[] = [];

    if (options.includeDeskArchive !== false) {
      const boardObj = await deskBucket.get("desk/v1/4c/board/latest.json");
      if (boardObj !== null) {
        try {
          const raw: unknown = JSON.parse(await boardObj.text());
          const batch = OddsFeedNormalizer.parseBoardSnapshotJson(raw, {
            sourceKey: "r2:desk-archive/desk/v1/4c/board/latest.json",
            targetLeague,
          });
          ticks.push(...batch.ticks);
          sources.push(batch.sourceKey);
        } catch (err) {
          console.error(
            "[nhl-odds-watcher] failed to parse desk-archive 4c board:",
            err,
          );
        }
      }
    }

    const [catManObj, linesManObj] = await Promise.all([
      reportsBucket.get("manifests/ppm-catalog-prematch/latest"),
      reportsBucket.get("manifests/ppm-prematch-lines/latest"),
    ]);
    if (catManObj !== null && linesManObj !== null) {
      try {
        const catMan = asPlainRecord(JSON.parse(await catManObj.text()));
        const linesMan = asPlainRecord(JSON.parse(await linesManObj.text()));
        if (
          catMan !== null &&
          typeof catMan.latest_snapshot_key === "string" &&
          linesMan !== null &&
          Array.isArray(linesMan.recent_chunks)
        ) {
          const snapObj = await reportsBucket.get(catMan.latest_snapshot_key);
          if (snapObj !== null) {
            const snapRaw: unknown = JSON.parse(await snapObj.text());
            const chunkKeys: string[] = [];
            for (const chunkRef of linesMan.recent_chunks.slice(0, 32)) {
              const refRec = asPlainRecord(chunkRef);
              if (refRec !== null && typeof refRec.key === "string") {
                chunkKeys.push(refRec.key);
              }
            }
            const chunkTexts: string[] = [];
            for (let i = 0; i < chunkKeys.length; i += 8) {
              const batchKeys = chunkKeys.slice(i, i + 8);
              const batchObjs = await Promise.all(
                batchKeys.map((key) => reportsBucket.get(key)),
              );
              for (const chunkObj of batchObjs) {
                if (chunkObj !== null && chunkObj !== undefined) {
                  chunkTexts.push(await chunkObj.text());
                }
              }
            }
            const ppmBatch = OddsFeedNormalizer.parseReferencePrematchOverlay(
              snapRaw,
              chunkTexts.join("\n"),
              {
                targetLeague,
                sourceKey: "r2:sportsdesk-ops-reports/ppm-prematch-lines",
                bookCode: "PPM_P118",
              },
            );
            ticks.push(...ppmBatch.ticks);
            sources.push(ppmBatch.sourceKey);
          }
        }
      } catch (err) {
        console.error(
          "[nhl-odds-watcher] failed to parse PPM prematch overlay:",
          err,
        );
      }
    }

    return { ticks, sources };
  }

  static async appendAlertsToR2(
    reportsBucket: WorkerR2BucketLike,
    deskDate: string,
    newWaves: readonly MoveWave[],
    report: PreTipMovementReport,
    generatedAtIso: string,
  ): Promise<void> {
    if (newWaves.length === 0) return;
    const key = `${ALERTS_PREFIX}${deskDate}.ndjson`;
    const existing = await reportsBucket.get(key);
    const existingText = existing === null ? "" : await existing.text();
    const lines = newWaves.map((wave) =>
      JSON.stringify({
        at: generatedAtIso,
        fingerprint: wave.fingerprint,
        league: wave.league,
        matchup: wave.matchup,
        market: wave.market,
        direction: wave.direction,
        minsToTipAtStart: wave.minsToTipAtStart,
        firstMovers: wave.firstMovers,
        lastMovers: wave.lastMovers,
        spanSec: wave.spanSec,
        bookCount: wave.bookCount,
        sequence: wave.sequence,
        provenance: report.provenance,
      }),
    );
    const combined =
      existingText === ""
        ? `${lines.join("\n")}\n`
        : `${existingText.trimEnd()}\n${lines.join("\n")}\n`;
    await reportsBucket.put(key, combined, {
      httpMetadata: {
        contentType: "application/x-ndjson; charset=utf-8",
        cacheControl: "no-store",
      },
    });
  }

  static async runScheduledTick(
    env: WatcherWorkerEnvLike,
    options: {
      readonly cron?: string;
      readonly scheduledTime?: number;
      readonly nowMs?: number;
    } = {},
  ): Promise<WorkerTickSummary> {
    const nowMs = options.nowMs ?? Date.now();
    const updatedAt = new Date(nowMs).toISOString();
    const deskDate = updatedAt.slice(0, 10);
    const { analysis, maxRunsPerTick, backtestDates } =
      NhlWorkerWatcher.configFromEnv(env);
    const targetLeague = (analysis.league ?? "NHL").toUpperCase();

    const { state: priorState, etag: priorEtag } =
      await NhlWorkerWatcher.readStateWithEtag(env.REPORTS_BUCKET, backtestDates);

    // 1. Discover 4c-odds-archive dates under 4c/board/
    const datePrefixes = await listAllDelimitedPrefixes(
      env.FOURC_ARCHIVE,
      "4c/board/",
    );
    const allDates = datePrefixes
      .map((p) => p.replace(/^4c\/board\//, "").replace(/\/$/, ""))
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort();
    const latestFourcDate =
      allDates.length > 0 ? allDates[allDates.length - 1]! : null;

    // Load [prevDate, latestFourcDate] so 00:07Z ET NHL games keep their 23:07Z-23:59Z pre-tip window.
    const latestDates: string[] = [];
    if (latestFourcDate !== null) {
      const prevDate = previousUtcDate(latestFourcDate);
      if (allDates.includes(prevDate)) latestDates.push(prevDate);
      latestDates.push(latestFourcDate);
    }
    const latestDateSet = new Set(latestDates);

    const datesToInspect = new Set<string>(latestDates);
    for (const bd of backtestDates) {
      if (allDates.includes(bd)) datesToInspect.add(bd);
    }

    const cachedSet = new Set(priorState.cachedRunKeys);
    const newlyCached: string[] = [];
    const pendingBacktestRuns: string[] = [];
    const pendingLatestRuns: string[] = [];
    const backtestDateSet = new Set(backtestDates);

    for (const dt of datesToInspect) {
      const [objs, cachedObjs] = await Promise.all([
        listAllObjects(env.FOURC_ARCHIVE, `4c/board/${dt}/`),
        listAllObjects(env.REPORTS_BUCKET, `${CACHE_PREFIX}${dt}/`),
      ]);
      const existingCacheKeySet = new Set<string>();
      for (const co of cachedObjs) {
        existingCacheKeySet.add(co.key);
      }
      for (const obj of objs) {
        if (
          !obj.key.endsWith("/ticks.jsonl.zst") &&
          !obj.key.endsWith("/ticks.jsonl")
        ) {
          continue;
        }
        const expectedCacheKey = cacheKeyForRun(obj.key);
        if (
          expectedCacheKey !== null &&
          existingCacheKeySet.has(expectedCacheKey)
        ) {
          cachedSet.add(obj.key);
          continue;
        }
        if (cachedSet.has(obj.key)) continue;
        if (latestDateSet.has(dt)) pendingLatestRuns.push(obj.key);
        else if (backtestDateSet.has(dt)) pendingBacktestRuns.push(obj.key);
      }
    }

    const freshCutoffDate = new Date(nowMs - 86_400_000)
      .toISOString()
      .slice(0, 10);
    const latestIsFresh =
      latestFourcDate !== null && latestFourcDate >= freshCutoffDate;
    const workQueue =
      !priorState.backtestComplete && !latestIsFresh
        ? [...pendingBacktestRuns, ...pendingLatestRuns]
        : [...pendingLatestRuns, ...pendingBacktestRuns];

    const batchSlice = workQueue.slice(0, maxRunsPerTick);
    let runsCachedThisTick = 0;
    let newlyCachedBacktestCount = 0;
    for (let i = 0; i < batchSlice.length; i += 4) {
      const chunk = batchSlice.slice(i, i + 4);
      const results = await Promise.all(
        chunk.map(async (runKey) => {
          try {
            return await NhlWorkerWatcher.cacheOneFourcRun(
              env.FOURC_ARCHIVE,
              env.REPORTS_BUCKET,
              runKey,
              targetLeague,
              true,
            );
          } catch (err) {
            console.error(
              "[nhl-odds-watcher] failed to cache run",
              runKey,
              err,
            );
            return false;
          }
        }),
      );
      for (let j = 0; j < chunk.length; j += 1) {
        if (results[j] === true) {
          const runKey = chunk[j]!;
          cachedSet.add(runKey);
          newlyCached.push(runKey);
          runsCachedThisTick += 1;
          for (const bd of backtestDates) {
            if (runKey.startsWith(`4c/board/${bd}/`)) {
              newlyCachedBacktestCount += 1;
              break;
            }
          }
        }
      }
    }

    const uncachedRunsRemaining = Math.max(
      0,
      workQueue.length - runsCachedThisTick,
    );

    // Count uncached backtest runs without allocating an intermediate array.
    let uncachedBacktestRemaining = 0;
    for (const runKey of workQueue) {
      if (cachedSet.has(runKey)) continue;
      for (const bd of backtestDates) {
        if (runKey.startsWith(`4c/board/${bd}/`)) {
          uncachedBacktestRemaining += 1;
          break;
        }
      }
    }

    // 2. Build backtest report once all backtest dates are cached
    let backtestComplete = priorState.backtestComplete;
    let backtestGeneratedThisTick = false;
    let lastBacktestGeneratedAt = priorState.lastBacktestGeneratedAt;
    const backtestDatesChanged =
      priorState.backtestDates.join(",") !== backtestDates.join(",");
    if (
      backtestDates.length > 0 &&
      uncachedBacktestRemaining === 0 &&
      (!priorState.backtestComplete ||
        newlyCachedBacktestCount > 0 ||
        backtestDatesChanged)
    ) {
      const backtestCached = await NhlWorkerWatcher.loadCachedTicksForDates(
        env.REPORTS_BUCKET,
        backtestDates,
      );
      const backtestReport = PreTipMovementAnalyzer.analyze(
        backtestCached.ticks,
        analysis,
        {
          nowMs,
          sources: backtestCached.sources,
        },
      );
      await env.REPORTS_BUCKET.put(
        BACKTEST_REPORT_KEY,
        JSON.stringify(backtestReport, null, 2),
        {
          httpMetadata: {
            contentType: "application/json; charset=utf-8",
            cacheControl: "no-store",
          },
        },
      );
      backtestComplete = true;
      backtestGeneratedThisTick = true;
      lastBacktestGeneratedAt = updatedAt;
    }

    // 3. Build latest-report.json (latestDates [prevDate, latestFourcDate] + live PPM overlay; desk-archive only if no 4c board date)
    const latestCached =
      latestDates.length > 0
        ? await NhlWorkerWatcher.loadCachedTicksForDates(
            env.REPORTS_BUCKET,
            latestDates,
          )
        : { ticks: [] as readonly NormalizedOddsTick[], sources: [] as string[] };
    const overlay = await NhlWorkerWatcher.loadDeskAndPpmTicks(
      env.DESK_ARCHIVE,
      env.REPORTS_BUCKET,
      targetLeague,
      { includeDeskArchive: latestFourcDate === null },
    );

    const latestReport = PreTipMovementAnalyzer.analyze(
      [...latestCached.ticks, ...overlay.ticks],
      analysis,
      {
        nowMs,
        sources: [...latestCached.sources, ...overlay.sources],
      },
    );

    await env.REPORTS_BUCKET.put(
      LATEST_REPORT_KEY,
      JSON.stringify(latestReport, null, 2),
      {
        httpMetadata: {
          contentType: "application/json; charset=utf-8",
          cacheControl: "no-store",
        },
      },
    );

    // 4. Deduplicate & append new waves
    const seenSet = new Set(priorState.seenFingerprints);
    const newWaves = latestReport.waves.filter(
      (w) => !seenSet.has(w.fingerprint),
    );
    await NhlWorkerWatcher.appendAlertsToR2(
      env.REPORTS_BUCKET,
      deskDate,
      newWaves,
      latestReport,
      updatedAt,
    );

    const nextSeen = [
      ...priorState.seenFingerprints,
      ...newWaves.map((w) => w.fingerprint),
    ].slice(-MAX_SEEN_FINGERPRINTS);
    const nextCachedRunKeys = [...cachedSet].sort().slice(-MAX_CACHED_RUN_KEYS);

    const nextState: WorkerWatcherState = {
      schemaVersion: 1,
      updatedAt,
      lastCronAt: options.cron !== undefined ? updatedAt : priorState.lastCronAt,
      lastCronExpr: options.cron ?? priorState.lastCronExpr,
      latestFourcDate,
      cachedRunKeys: nextCachedRunKeys,
      backtestDates,
      backtestComplete,
      totalRunsCachedThisTick: runsCachedThisTick,
      totalAlertsEmitted: priorState.totalAlertsEmitted + newWaves.length,
      seenFingerprints: nextSeen,
      lastDataWindowMaxIso: latestReport.provenance.dataWindowMaxIso,
      lastBacktestGeneratedAt,
    };

    const putCond =
      priorEtag === null
        ? { etagDoesNotMatch: "*" }
        : { etagMatches: priorEtag };
    const casResult = await env.REPORTS_BUCKET.put(
      STATE_KEY,
      JSON.stringify(nextState, null, 2),
      {
        onlyIf: putCond,
        httpMetadata: {
          contentType: "application/json; charset=utf-8",
          cacheControl: "no-store",
        },
      },
    );
    if (casResult === null) {
      throw new Error(
        `ERR_R2_MANIFEST_CAS_REJECTED: concurrent write to ${STATE_KEY}`,
      );
    }

    return {
      ok: true,
      updatedAt,
      latestFourcDate,
      runsCachedThisTick,
      uncachedRunsRemaining,
      backtestComplete,
      backtestGeneratedThisTick,
      newWaveCount: newWaves.length,
      totalWaveCount: latestReport.waves.length,
      eventCount: latestReport.provenance.eventCount,
      bookCount: latestReport.provenance.bookCount,
      delayedFeed: latestReport.provenance.delayedFeed,
      isStale: latestReport.provenance.isStale,
      singleBookOnly: latestReport.provenance.singleBookOnly,
    };
  }
}
