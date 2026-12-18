/**
 * Local CLI + Bun.cron OS Watcher & Multi-Source Loader for NHL Pre-Tip (T-60m) Odds Movement.
 *
 * Reads:
 *   1. Local 4C files (`.jsonl`, `.jsonl.zst`, nested board `.json`) or `resolveFourcRoot()` probes
 *   2. Cloudflare R2 buckets (`4c-odds-archive`, `desk-archive`) via `R2S3Client`
 *   3. Optional live PPM Partner 118 prematch overlay (`sportsdesk-ops-reports`)
 *
 * Persists deduplicated move waves (JSONL + atomic state file), optionally pushes
 * Telegram HTML alerts (degrading gracefully if `@DeskByOps_bot` returns 401), and
 * optionally publishes reports under `sportsdesk-ops-reports/nhl-odds-watcher/`.
 *
 * @file lib/nhl_odds_watcher.ts
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { resolveFourcRoot } from "./fourc_root.ts";
import {
  DEFAULT_NHL_PRETIP_CONFIG,
  OddsFeedNormalizer,
  PreTipMovementAnalyzer,
  PreTipReportRenderer,
  type MoveWave,
  type NormalizedOddsTick,
  type PreTipAnalysisConfig,
  type PreTipMovementReport,
} from "./pretip_odds_movement.ts";
import {
  resolveR2S3Options,
  resolveSecretBackedEnv,
  R2S3Client,
  type BunSecretsReader,
  type R2S3Env,
} from "./r2_s3_client.ts";
import { getSecretBounded, KeychainTimeoutError } from "./secrets.ts";
import { errorMessage, isRecord } from "./shared_primitives.ts";
import { ZstdDecoder } from "./zstd_decompress.ts";

export const DEFAULT_FOURC_ARCHIVE_BUCKET = "4c-odds-archive" as const;
export const DEFAULT_DESK_ARCHIVE_BUCKET = "desk-archive" as const;
export const DEFAULT_REPORTS_BUCKET = "sportsdesk-ops-reports" as const;
export const DEFAULT_MAX_SEEN_FINGERPRINTS = 2000;

export interface NhlWatcherState {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly lastRunOk: boolean;
  readonly totalAlertsEmitted: number;
  readonly seenFingerprints: readonly string[];
  readonly lastDataWindowMaxIso: string | null;
}

export interface NhlR2Reader {
  listKeys(bucket: string, prefix: string): Promise<readonly string[]>;
  getBytes(bucket: string, key: string): Promise<Uint8Array | null>;
  putText?(
    bucket: string,
    key: string,
    body: string,
    contentType?: string,
  ): Promise<void>;
}

export interface NhlLoadOptions {
  readonly inputs?: readonly string[];
  readonly dates?: readonly string[];
  readonly fourcRoot?: string;
  readonly useLocalFourc?: boolean;
  readonly useR2?: boolean;
  readonly includeDeskLatest?: boolean;
  readonly includePpmOverlay?: boolean;
  readonly maxR2Runs?: number;
  readonly maxPpmChunks?: number;
  readonly r2Reader?: NhlR2Reader;
  readonly config?: Partial<PreTipAnalysisConfig>;
  readonly nowMs?: number;
}

export interface NhlWatcherTickOptions extends NhlLoadOptions {
  readonly statePath?: string;
  readonly alertsPath?: string;
  readonly dryRun?: boolean;
  readonly writeState?: boolean;
  readonly publishR2?: boolean;
  readonly sendTelegram?: boolean;
  readonly loadState?: () => Promise<NhlWatcherState>;
  readonly saveState?: (state: NhlWatcherState) => Promise<void>;
  readonly appendAlerts?: (lines: readonly string[]) => Promise<void>;
  readonly sendHtml?: (
    targetChat: string,
    html: string,
  ) => Promise<{ ok: boolean; description?: string }>;
}

export interface NhlWatcherTickResult {
  readonly ok: boolean;
  readonly generatedAtIso: string;
  readonly newWaveCount: number;
  readonly totalWaveCount: number;
  readonly totalMoveCount: number;
  readonly eventCount: number;
  readonly bookCount: number;
  readonly alertedTelegram: boolean;
  readonly publishedR2: boolean;
  readonly skippedReason?:
    | "no-new-waves"
    | "dry-run"
    | "telegram-disabled"
    | "telegram-unconfigured"
    | "send-failed";
  readonly errorDetail?: string;
  readonly newWaves: readonly MoveWave[];
  readonly report: PreTipMovementReport;
}

function repoRoot(): string {
  return resolve(import.meta.dir, "..");
}

function defaultStatePath(): string {
  const fromEnv = (Bun.env.NHL_ODDS_WATCHER_STATE_PATH ?? "").trim();
  if (fromEnv !== "") return resolve(fromEnv);
  return resolve(repoRoot(), "scratch/nhl-odds-watcher-state.json");
}

function defaultAlertsPath(): string {
  const fromEnv = (Bun.env.NHL_ODDS_WATCHER_ALERTS_PATH ?? "").trim();
  if (fromEnv !== "") return resolve(fromEnv);
  return resolve(repoRoot(), "scratch/nhl-odds-watcher-alerts.jsonl");
}

const TELEGRAM_SECRET_SERVICES = [
  "bookdeskops.desk",
  "sportsdesk-ops",
  "4c-odds-integration",
] as const;

const TELEGRAM_PLACEHOLDERS = new Set([
  "SET_BEFORE_PRODUCTION",
  "CHANGEME",
  "TODO",
]);

function cleanTelegramValue(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  return TELEGRAM_PLACEHOLDERS.has(trimmed) ? "" : trimmed;
}

async function resolveTelegramCreds(): Promise<{
  readonly botToken: string;
  readonly targetChat: string;
} | null> {
  let botToken = cleanTelegramValue(Bun.env.TELEGRAM_BOT_TOKEN);
  let targetChat = cleanTelegramValue(Bun.env.TELEGRAM_CHAT_ID);

  for (const service of TELEGRAM_SECRET_SERVICES) {
    if (botToken !== "" && targetChat !== "") break;
    try {
      if (botToken === "") {
        botToken = cleanTelegramValue(
          (await getSecretBounded(Bun.secrets, {
            service,
            name: "TELEGRAM_BOT_TOKEN",
          })) ?? undefined,
        );
      }
      if (targetChat === "") {
        targetChat = cleanTelegramValue(
          (await getSecretBounded(Bun.secrets, {
            service,
            name: "TELEGRAM_CHAT_ID",
          })) ?? undefined,
        );
      }
    } catch (err) {
      // ignore: missing or locked keychain entry falls through to next service
      if (err instanceof KeychainTimeoutError) break;
    }
  }

  if (botToken === "" || targetChat === "") return null;
  return { botToken, targetChat };
}

async function postTelegramHtml(
  botToken: string,
  targetChat: string,
  html: string,
): Promise<{ readonly ok: boolean; readonly description?: string }> {
  const res = await fetch(
    `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: targetChat,
        text: html.slice(0, 4096),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    // ignore: non-JSON Telegram error body handled below via HTTP status
  }
  if (isRecord(parsed) && parsed.ok === true) {
    return { ok: true };
  }
  const desc =
    isRecord(parsed) && typeof parsed.description === "string"
      ? parsed.description
      : `HTTP ${res.status}`;
  return { ok: false, description: desc };
}

function filterJsonlLinesForLeague(text: string, league: string): string {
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

function decodeInputBytes(bytes: Uint8Array, pathOrKey: string): string {
  if (pathOrKey.endsWith(".zst")) {
    return ZstdDecoder.decompressText(bytes);
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
    bytes,
  );
}

function parseJsonOrJsonlTicks(
  text: string,
  sourceKey: string,
  targetLeague: string,
): readonly NormalizedOddsTick[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  if (trimmed.startsWith("{") && !trimmed.includes("\n")) {
    try {
      const obj: unknown = JSON.parse(trimmed);
      if (isRecord(obj) && Array.isArray(obj.games)) {
        return OddsFeedNormalizer.parseBoardSnapshotJson(obj, {
          sourceKey,
          targetLeague,
        }).ticks;
      }
    } catch {
      // ignore: fall through to JSONL line parser when single line is not a board snapshot
    }
  }
  if (trimmed.startsWith("{") && trimmed.includes('"games"')) {
    try {
      const obj: unknown = JSON.parse(trimmed);
      if (isRecord(obj) && Array.isArray(obj.games)) {
        return OddsFeedNormalizer.parseBoardSnapshotJson(obj, {
          sourceKey,
          targetLeague,
        }).ticks;
      }
    } catch {
      // ignore: fall through to JSONL parser if multi-line JSONL happens to contain "games"
    }
  }
  const filtered = filterJsonlLinesForLeague(text, targetLeague);
  if (filtered === "") return [];
  return OddsFeedNormalizer.parseFlatTicksJsonl(filtered, {
    sourceKey,
    targetLeague,
  }).ticks;
}

function discoverLocalProbeFiles(
  rootDir: string,
  dates?: readonly string[],
): string[] {
  if (!existsSync(rootDir)) return [];
  const dateFilter =
    dates !== undefined && dates.length > 0 ? new Set(dates) : null;
  const searchDirs = [
    join(rootDir, "probes/runs"),
    join(rootDir, "probes/runs-close"),
    join(rootDir, "probes/board"),
    join(rootDir, "probes"),
  ];
  const discovered = new Set<string>();

  const walk = (dir: string, depth: number): void => {
    if (depth > 3 || !existsSync(dir)) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      // ignore: unreadable probe subdirectory is skipped during discovery
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        // ignore: broken symlink or vanished file skipped
        continue;
      }
      if (isDir) {
        walk(full, depth + 1);
      } else if (
        name === "ticks.jsonl" ||
        name === "ticks.jsonl.zst" ||
        name === "board.json" ||
        name === "4c-board.json"
      ) {
        if (dateFilter !== null) {
          const matchesDate = [...dateFilter].some((d) => full.includes(d));
          if (!matchesDate) continue;
        }
        discovered.add(full);
      }
    }
  };

  for (const base of searchDirs) {
    walk(base, 0);
  }
  return [...discovered].sort();
}

export class NhlOddsWatcher {
  static statePath(): string {
    return defaultStatePath();
  }

  static alertsPath(): string {
    return defaultAlertsPath();
  }

  static async loadState(
    path = defaultStatePath(),
  ): Promise<NhlWatcherState> {
    try {
      const raw = await readFile(path, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && parsed.schemaVersion === 1) {
        const seen = Array.isArray(parsed.seenFingerprints)
          ? parsed.seenFingerprints.filter(
              (v): v is string => typeof v === "string",
            )
          : [];
        return {
          schemaVersion: 1,
          updatedAt:
            typeof parsed.updatedAt === "string"
              ? parsed.updatedAt
              : new Date(0).toISOString(),
          lastRunOk: parsed.lastRunOk === true,
          totalAlertsEmitted:
            typeof parsed.totalAlertsEmitted === "number"
              ? parsed.totalAlertsEmitted
              : 0,
          seenFingerprints: seen,
          lastDataWindowMaxIso:
            typeof parsed.lastDataWindowMaxIso === "string"
              ? parsed.lastDataWindowMaxIso
              : null,
        };
      }
    } catch {
      // ignore: missing or unreadable watcher state file initializes clean empty state
    }
    return {
      schemaVersion: 1,
      updatedAt: new Date(0).toISOString(),
      lastRunOk: true,
      totalAlertsEmitted: 0,
      seenFingerprints: [],
      lastDataWindowMaxIso: null,
    };
  }

  static async saveState(
    state: NhlWatcherState,
    path = defaultStatePath(),
  ): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tmp, path);
  }

  static async createR2ReaderFromEnv(
    env: R2S3Env = Bun.env,
    secrets: BunSecretsReader | null = Bun.secrets,
  ): Promise<NhlR2Reader | null> {
    const resolvedEnv = await resolveSecretBackedEnv(env, secrets);
    const clients = new Map<string, R2S3Client>();

    const clientFor = (bucket: string): R2S3Client | null => {
      const existing = clients.get(bucket);
      if (existing !== undefined) return existing;
      const opts = resolveR2S3Options({
        ...resolvedEnv,
        R2_BUCKET_NAME: bucket,
      });
      if (opts === null) return null;
      const client = R2S3Client.fromOptions(opts);
      clients.set(bucket, client);
      return client;
    };

    // Verify credentials exist by building one client upfront.
    if (clientFor(DEFAULT_FOURC_ARCHIVE_BUCKET) === null) {
      return null;
    }

    return {
      async listKeys(bucket: string, prefix: string): Promise<readonly string[]> {
        const client = clientFor(bucket);
        if (client === null) return [];
        const keys: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.list(
            cursor === undefined
              ? { prefix, maxKeys: 1000 }
              : { prefix, maxKeys: 1000, continuationToken: cursor },
          );
          for (const obj of page?.contents ?? []) {
            if (typeof obj.key === "string") keys.push(obj.key);
          }
          cursor = page?.isTruncated ? page.nextContinuationToken : undefined;
        } while (cursor !== undefined);
        return keys;
      },

      async getBytes(bucket: string, key: string): Promise<Uint8Array | null> {
        const client = clientFor(bucket);
        if (client === null) return null;
        const res = await client.getObject(key);
        return res.status === 200 ? res.body : null;
      },

      async putText(
        bucket: string,
        key: string,
        body: string,
        contentType = "application/json; charset=utf-8",
      ): Promise<void> {
        const client = clientFor(bucket);
        if (client === null) {
          throw new Error(`R2 client unavailable for bucket ${bucket}`);
        }
        await client.write(key, body, { type: contentType });
      },
    };
  }

  static async loadTicks(options: NhlLoadOptions = {}): Promise<{
    readonly ticks: readonly NormalizedOddsTick[];
    readonly sources: readonly string[];
  }> {
    const targetLeague = (
      options.config?.league ?? DEFAULT_NHL_PRETIP_CONFIG.league
    )
      .trim()
      .toUpperCase();
    const ticks: NormalizedOddsTick[] = [];
    const sources: string[] = [];

    // 1. Explicit input files
    for (const filePath of options.inputs ?? []) {
      const abs = resolve(filePath);
      const raw = readFileSync(abs);
      const text = decodeInputBytes(new Uint8Array(raw), abs);
      const sourceKey = `file:${abs}`;
      const parsed = parseJsonOrJsonlTicks(text, sourceKey, targetLeague);
      ticks.push(...parsed);
      sources.push(sourceKey);
    }

    // 2. Local 4C probe corpus
    if (options.useLocalFourc === true) {
      const rootDir = options.fourcRoot ?? resolveFourcRoot();
      const files = discoverLocalProbeFiles(rootDir, options.dates);
      for (const filePath of files) {
        const raw = readFileSync(filePath);
        const text = decodeInputBytes(new Uint8Array(raw), filePath);
        const sourceKey = `local-4c:${filePath}`;
        const parsed = parseJsonOrJsonlTicks(text, sourceKey, targetLeague);
        ticks.push(...parsed);
        sources.push(sourceKey);
      }
    }

    // 3. Cloudflare R2 buckets
    if (options.useR2 === true) {
      const reader =
        options.r2Reader ?? (await NhlOddsWatcher.createR2ReaderFromEnv());
      if (reader === null) {
        throw new Error(
          "R2 credentials unavailable (set R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, CLOUDFLARE_ACCOUNT_ID or pass r2Reader)",
        );
      }

      const maxR2Runs = options.maxR2Runs ?? 150;
      const dates = options.dates ?? [];
      const tickKeys: string[] = [];

      if (dates.length > 0) {
        for (const dt of dates) {
          const keys = await reader.listKeys(
            DEFAULT_FOURC_ARCHIVE_BUCKET,
            `4c/board/${dt}/`,
          );
          for (const k of keys) {
            if (k.endsWith("/ticks.jsonl.zst") || k.endsWith("/ticks.jsonl")) {
              tickKeys.push(k);
            }
          }
        }
      } else {
        const allKeys = await reader.listKeys(
          DEFAULT_FOURC_ARCHIVE_BUCKET,
          "4c/board/",
        );
        const candidateKeys = allKeys
          .filter(
            (k) => k.endsWith("/ticks.jsonl.zst") || k.endsWith("/ticks.jsonl"),
          )
          .sort();
        tickKeys.push(...candidateKeys.slice(-maxR2Runs));
      }

      for (const key of tickKeys.slice(-maxR2Runs)) {
        const bytes = await reader.getBytes(DEFAULT_FOURC_ARCHIVE_BUCKET, key);
        if (bytes === null) continue;
        const text = decodeInputBytes(bytes, key);
        const sourceKey = `r2:${DEFAULT_FOURC_ARCHIVE_BUCKET}/${key}`;
        ticks.push(...parseJsonOrJsonlTicks(text, sourceKey, targetLeague));
        sources.push(sourceKey);
      }

      if (options.includeDeskLatest !== false) {
        const boardBytes = await reader.getBytes(
          DEFAULT_DESK_ARCHIVE_BUCKET,
          "desk/v1/4c/board/latest.json",
        );
        if (boardBytes !== null) {
          const boardText = new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: false,
          }).decode(boardBytes);
          const sourceKey = `r2:${DEFAULT_DESK_ARCHIVE_BUCKET}/desk/v1/4c/board/latest.json`;
          ticks.push(...parseJsonOrJsonlTicks(boardText, sourceKey, targetLeague));
          sources.push(sourceKey);
        }
      }

      if (options.includePpmOverlay === true) {
        const catManBytes = await reader.getBytes(
          DEFAULT_REPORTS_BUCKET,
          "manifests/ppm-catalog-prematch/latest",
        );
        const linesManBytes = await reader.getBytes(
          DEFAULT_REPORTS_BUCKET,
          "manifests/ppm-prematch-lines/latest",
        );
        if (catManBytes !== null && linesManBytes !== null) {
          const catMan: unknown = JSON.parse(
            new TextDecoder().decode(catManBytes),
          );
          const linesMan: unknown = JSON.parse(
            new TextDecoder().decode(linesManBytes),
          );
          if (
            isRecord(catMan) &&
            typeof catMan.latest_snapshot_key === "string" &&
            isRecord(linesMan) &&
            Array.isArray(linesMan.recent_chunks)
          ) {
            const snapBytes = await reader.getBytes(
              DEFAULT_REPORTS_BUCKET,
              catMan.latest_snapshot_key,
            );
            if (snapBytes !== null) {
              const catalogRaw: unknown = JSON.parse(
                new TextDecoder().decode(snapBytes),
              );
              const maxChunks = options.maxPpmChunks ?? 16;
              const chunkTexts: string[] = [];
              for (const chunkRef of linesMan.recent_chunks.slice(0, maxChunks)) {
                if (!isRecord(chunkRef) || typeof chunkRef.key !== "string") {
                  continue;
                }
                const chunkBytes = await reader.getBytes(
                  DEFAULT_REPORTS_BUCKET,
                  chunkRef.key,
                );
                if (chunkBytes !== null) {
                  chunkTexts.push(new TextDecoder().decode(chunkBytes));
                }
              }
              const batch = OddsFeedNormalizer.parseReferencePrematchOverlay(
                catalogRaw,
                chunkTexts.join("\n"),
                {
                  targetLeague,
                  sourceKey: `r2:${DEFAULT_REPORTS_BUCKET}/ppm-prematch-lines`,
                  bookCode: "PPM_P118",
                },
              );
              ticks.push(...batch.ticks);
              sources.push(batch.sourceKey);
            }
          }
        }
      }
    }

    return { ticks, sources };
  }

  static async generateReport(
    options: NhlLoadOptions = {},
  ): Promise<PreTipMovementReport> {
    const { ticks, sources } = await NhlOddsWatcher.loadTicks(options);
    return PreTipMovementAnalyzer.analyze(ticks, options.config, {
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
      sources,
    });
  }

  static async runWatcherTick(
    options: NhlWatcherTickOptions = {},
  ): Promise<NhlWatcherTickResult> {
    const nowMs = options.nowMs ?? Date.now();
    const generatedAtIso = new Date(nowMs).toISOString();
    const statePath = options.statePath ?? defaultStatePath();
    const alertsPath = options.alertsPath ?? defaultAlertsPath();

    const priorState =
      options.loadState === undefined
        ? await NhlOddsWatcher.loadState(statePath)
        : await options.loadState();

    const report = await NhlOddsWatcher.generateReport({
      ...options,
      nowMs,
    });

    const seenSet = new Set(priorState.seenFingerprints);
    const newWaves = report.waves.filter((w) => !seenSet.has(w.fingerprint));

    const save =
      options.saveState ??
      ((next: NhlWatcherState) => NhlOddsWatcher.saveState(next, statePath));
    const appendAlerts =
      options.appendAlerts ??
      (async (lines: readonly string[]) => {
        if (lines.length === 0) return;
        await mkdir(dirname(alertsPath), { recursive: true });
        await appendFile(alertsPath, `${lines.join("\n")}\n`, "utf8");
      });

    let publishedR2 = false;
    if (options.publishR2 === true && options.dryRun !== true) {
      const reader =
        options.r2Reader ?? (await NhlOddsWatcher.createR2ReaderFromEnv());
      if (reader?.putText !== undefined) {
        await reader.putText(
          DEFAULT_REPORTS_BUCKET,
          "nhl-odds-watcher/latest-report.json",
          `${JSON.stringify(report, null, 2)}\n`,
        );
        publishedR2 = true;
      }
    }

    if (newWaves.length === 0) {
      if (options.writeState !== false) {
        await save({
          ...priorState,
          updatedAt: generatedAtIso,
          lastRunOk: true,
          lastDataWindowMaxIso: report.provenance.dataWindowMaxIso,
        });
      }
      return {
        ok: true,
        generatedAtIso,
        newWaveCount: 0,
        totalWaveCount: report.waves.length,
        totalMoveCount: report.moves.length,
        eventCount: report.provenance.eventCount,
        bookCount: report.provenance.bookCount,
        alertedTelegram: false,
        publishedR2,
        skippedReason: "no-new-waves",
        newWaves,
        report,
      };
    }

    const alertLines = newWaves.map((wave) =>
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

    if (options.dryRun === true) {
      const previewHtml = PreTipReportRenderer.formatTelegramHtml(
        report,
        newWaves,
      );
      console.error(`[nhl-odds-watcher] dry-run alert preview:\n${previewHtml}`);
      if (options.writeState === true) {
        const mergedSeen = [
          ...priorState.seenFingerprints,
          ...newWaves.map((w) => w.fingerprint),
        ].slice(-DEFAULT_MAX_SEEN_FINGERPRINTS);
        await save({
          schemaVersion: 1,
          updatedAt: generatedAtIso,
          lastRunOk: true,
          totalAlertsEmitted: priorState.totalAlertsEmitted + newWaves.length,
          seenFingerprints: mergedSeen,
          lastDataWindowMaxIso: report.provenance.dataWindowMaxIso,
        });
      }
      return {
        ok: true,
        generatedAtIso,
        newWaveCount: newWaves.length,
        totalWaveCount: report.waves.length,
        totalMoveCount: report.moves.length,
        eventCount: report.provenance.eventCount,
        bookCount: report.provenance.bookCount,
        alertedTelegram: false,
        publishedR2,
        skippedReason: "dry-run",
        newWaves,
        report,
      };
    }

    await appendAlerts(alertLines);

    let alertedTelegram = false;
    let skippedReason: NhlWatcherTickResult["skippedReason"];
    let errorDetail: string | undefined;

    if (options.sendTelegram === false) {
      skippedReason = "telegram-disabled";
    } else if (options.sendHtml !== undefined) {
      try {
        const html = PreTipReportRenderer.formatTelegramHtml(report, newWaves);
        const sent = await options.sendHtml("injected", html);
        if (sent.ok) {
          alertedTelegram = true;
        } else {
          skippedReason = "send-failed";
          errorDetail = sent.description ?? "Telegram send returned ok=false";
        }
      } catch (err) {
        skippedReason = "send-failed";
        errorDetail = errorMessage(err);
      }
    } else {
      const creds = await resolveTelegramCreds();
      if (creds === null) {
        skippedReason = "telegram-unconfigured";
      } else {
        try {
          const html = PreTipReportRenderer.formatTelegramHtml(
            report,
            newWaves,
          );
          const sent = await postTelegramHtml(
            creds.botToken,
            creds.targetChat,
            html,
          );
          if (sent.ok) {
            alertedTelegram = true;
          } else {
            skippedReason = "send-failed";
            errorDetail = sent.description ?? "Telegram API error";
          }
        } catch (err) {
          skippedReason = "send-failed";
          errorDetail = errorMessage(err);
        }
      }
    }

    if (options.writeState !== false) {
      const mergedSeen = [
        ...priorState.seenFingerprints,
        ...newWaves.map((w) => w.fingerprint),
      ].slice(-DEFAULT_MAX_SEEN_FINGERPRINTS);
      await save({
        schemaVersion: 1,
        updatedAt: generatedAtIso,
        lastRunOk: true,
        totalAlertsEmitted: priorState.totalAlertsEmitted + newWaves.length,
        seenFingerprints: mergedSeen,
        lastDataWindowMaxIso: report.provenance.dataWindowMaxIso,
      });
    }

    return {
      ok: true,
      generatedAtIso,
      newWaveCount: newWaves.length,
      totalWaveCount: report.waves.length,
      totalMoveCount: report.moves.length,
      eventCount: report.provenance.eventCount,
      bookCount: report.provenance.bookCount,
      alertedTelegram,
      publishedR2,
      ...(skippedReason === undefined ? {} : { skippedReason }),
      ...(errorDetail === undefined ? {} : { errorDetail }),
      newWaves,
      report,
    };
  }
}
