/**
 * @file src/lib/r2_market_roi_publisher.ts
 * @description Periodic Zstd-compressed `LiveMarketRoiPipeline` snapshot publisher
 * and companion verifier for Cloudflare R2 using `Bun.cron` and an explicit,
 * endpoint-validated `Bun.S3Client` (never ambient `Bun.s3`).
 */

import {
  CryptoHasher,
  S3Client,
  cron,
  env,
  nanoseconds,
  randomUUIDv7,
  zstdCompressSync,
} from "bun";
import { zstdDecompressSync } from "node:zlib";
import {
  createPpmMarketSortPlugin,
  type MarketSortDir,
  type MarketSortField,
} from "./market_id_bitset.ts";
import type { LiveMarketRoiPipeline } from "./market_roi_report.ts";

export const MAX_R2_ENDPOINT_BYTES = 2048 as const;
export const DEFAULT_MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024; // 64 MiB inflate cap
export const ERR_MISSING_R2_CONFIG = "ERR_MISSING_R2_CONFIG" as const;
export const ERR_INVALID_R2_ENDPOINT = "ERR_INVALID_R2_ENDPOINT" as const;
export const ERR_R2_SNAPSHOT_INTEGRITY = "ERR_R2_SNAPSHOT_INTEGRITY" as const;
export const ERR_R2_SNAPSHOT_MISSING = "ERR_R2_SNAPSHOT_MISSING" as const;

export interface R2ObjectStore {
  put(
    key: string,
    body: Uint8Array | string,
    contentType: string,
  ): Promise<void>;
  getBytes(key: string): Promise<Uint8Array>;
}

export interface R2PublisherConfig {
  readonly endpoint?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly bucket?: string;
  /** Optional injected store (used in tests; overrides `S3Client`). */
  readonly store?: R2ObjectStore;
  readonly prefix?: string;
  readonly schedule?: string; // 5-field cron expression, default "*/5 * * * *"
  readonly lookbackDays?: number;
  readonly ppmMarketIds?: readonly number[];
  readonly sortBy?: MarketSortField;
  readonly sortDir?: MarketSortDir;
  readonly zstdLevel?: number;
  readonly onPublished?: (receipt: SnapshotPublishReceipt) => void;
  readonly onError?: (err: unknown) => void;
}

export interface SnapshotPublishReceipt {
  readonly snapshotId: string;
  readonly generatedAt: string;
  readonly archiveKey: string;
  readonly latestKey: string;
  readonly rawBytes: number;
  readonly compressedBytes: number;
  readonly sha256Hex: string;
  readonly activeMarkets: number;
  readonly uniqueMarketsNDays: number;
  readonly ingestedCount: number;
  readonly rejectedCount: number;
  readonly durationMs: number;
}

export interface MarketRoiSnapshotPayload {
  readonly schemaVersion: 1;
  readonly snapshotId: string;
  readonly generatedAt: string;
  readonly lookbackDays: number;
  readonly uniqueMarketsNDays: number;
  readonly counters: {
    readonly ingestedCount: number;
    readonly rejectedCount: number;
  };
  readonly sort: {
    readonly sortBy: MarketSortField;
    readonly sortDir: MarketSortDir;
    readonly filterIds: readonly number[] | null;
  };
  readonly rows: ReadonlyArray<{
    readonly marketId: number;
    readonly totalLegs: number;
    readonly settledLegs: number;
    readonly totalStakeCents: string;
    readonly settledStakeCents: string;
    readonly netCents: string;
    readonly roiBps: number | null;
  }>;
}

/**
 * Strictly validates Cloudflare R2 endpoint URLs:
 * `https:` only, no `@`/`?`/`#`/`\`/`*.r2.dev`, and `<= 2048` UTF-8 bytes.
 */
export function validateR2Endpoint(raw: string): string {
  const byteLen = Buffer.byteLength(raw, "utf8");
  if (byteLen === 0 || byteLen > MAX_R2_ENDPOINT_BYTES) {
    throw new Error(`${ERR_INVALID_R2_ENDPOINT}:length=${byteLen}`);
  }
  if (
    raw.includes("@") ||
    raw.includes("?") ||
    raw.includes("#") ||
    raw.includes("\\")
  ) {
    throw new Error(`${ERR_INVALID_R2_ENDPOINT}:forbidden_delimiter`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${ERR_INVALID_R2_ENDPOINT}:unparseable`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${ERR_INVALID_R2_ENDPOINT}:protocol=${parsed.protocol}`);
  }
  if (parsed.hostname.toLowerCase().endsWith(".r2.dev")) {
    throw new Error(`${ERR_INVALID_R2_ENDPOINT}:r2_dev_forbidden`);
  }
  return parsed.origin;
}

function sha256HexDigest(bytes: Uint8Array): string {
  return new CryptoHasher("sha256").update(bytes).digest("hex");
}

/**
 * Builds a dedicated Cloudflare R2 `S3Client` (`virtualHostedStyle: false`).
 * Accepts both explicit `R2_ENDPOINT`/`R2_BUCKET` and the repo's canonical
 * `lib/secret_manifest.ts` `r2` group (`CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_NAME`,
 * `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`).
 */
export function createR2ClientFromEnv(
  overrides: Partial<
    Pick<
      R2PublisherConfig,
      "endpoint" | "accessKeyId" | "secretAccessKey" | "bucket"
    >
  > = {},
  envMap: Readonly<Record<string, string | undefined>> = env,
): S3Client {
  const accountId = envMap.CLOUDFLARE_ACCOUNT_ID?.trim();
  const rawEndpoint =
    overrides.endpoint ??
    envMap.R2_ENDPOINT ??
    (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined);
  const accessKeyId = overrides.accessKeyId ?? envMap.R2_ACCESS_KEY_ID;
  const secretAccessKey =
    overrides.secretAccessKey ?? envMap.R2_SECRET_ACCESS_KEY;
  const bucket = overrides.bucket ?? envMap.R2_BUCKET ?? envMap.R2_BUCKET_NAME;

  const missing: string[] = [];
  if (!rawEndpoint) missing.push("R2_ENDPOINT (or CLOUDFLARE_ACCOUNT_ID)");
  if (!accessKeyId) missing.push("R2_ACCESS_KEY_ID");
  if (!secretAccessKey) missing.push("R2_SECRET_ACCESS_KEY");
  if (!bucket) missing.push("R2_BUCKET (or R2_BUCKET_NAME)");

  if (missing.length > 0) {
    throw new Error(`${ERR_MISSING_R2_CONFIG}: Missing ${missing.join(", ")}`);
  }

  const endpoint = validateR2Endpoint(rawEndpoint!);

  return new S3Client({
    endpoint,
    accessKeyId: accessKeyId!,
    secretAccessKey: secretAccessKey!,
    bucket: bucket!,
    region: "auto",
    virtualHostedStyle: false,
  });
}

export function wrapS3ClientAsStore(client: S3Client): R2ObjectStore {
  return {
    async put(key, body, contentType) {
      await client.write(key, body, { type: contentType });
    },
    async getBytes(key) {
      const f = client.file(key);
      if (!(await f.exists())) {
        throw new Error(`${ERR_R2_SNAPSHOT_MISSING}:${key}`);
      }
      return f.bytes();
    },
  };
}

export interface MarketRoiSnapshotPublisher {
  flushNow(): Promise<SnapshotPublishReceipt | null>;
  stop(): void;
}

/**
 * Starts an in-process `Bun.cron` job that snapshots `pipeline`, compresses with
 * Zstd, computes true SHA-256 (`Bun.CryptoHasher("sha256")`, NOT `Bun.sha`),
 * and writes `archiveKey` -> `latestKey` -> `latest.meta.json` sequentially so
 * readers never see a metadata pointer referencing an uncommitted archive object.
 *
 * Note: in-process `Bun.cron` timers do not survive process exit.
 */
export function startMarketRoiR2Publisher(
  pipeline: LiveMarketRoiPipeline,
  config: R2PublisherConfig = {},
): MarketRoiSnapshotPublisher {
  const store =
    config.store ?? wrapS3ClientAsStore(createR2ClientFromEnv(config));
  const prefix = (config.prefix ?? "rollups/ppm-roi").replace(/^\/+|\/+$/g, "");
  const schedule = config.schedule ?? "*/5 * * * *";
  const lookbackDays = config.lookbackDays ?? 7;
  const zstdLevel = config.zstdLevel ?? 6;

  const sortPlugin = createPpmMarketSortPlugin({
    ppmMarketIds: config.ppmMarketIds,
    sortBy: config.sortBy ?? "handle",
    sortDir: config.sortDir ?? "desc",
  });

  let inFlight = false;
  let lastIngestedWatermark = -1;

  const flushNow = async (): Promise<SnapshotPublishReceipt | null> => {
    if (inFlight) return null;
    if (pipeline.ingestedCount === lastIngestedWatermark) {
      return null;
    }

    inFlight = true;
    const t0 = nanoseconds();

    try {
      const snapshotId = randomUUIDv7();
      const nowMs = Date.now();
      const generatedAt = new Date(nowMs).toISOString();
      const datePartition = generatedAt.slice(0, 10);

      const view = sortPlugin.sort(pipeline.acc.snapshotActiveRows());
      const uniqueMarketsNDays = pipeline.countUniqueMarketsLastNDays(
        lookbackDays,
        nowMs,
      );
      const ingestedCount = pipeline.ingestedCount;
      const rejectedCount = pipeline.rejectedCount;

      const jsonPayload = JSON.stringify(
        {
          schemaVersion: 1,
          snapshotId,
          generatedAt,
          lookbackDays,
          uniqueMarketsNDays,
          counters: {
            ingestedCount,
            rejectedCount,
          },
          sort: {
            sortBy: view.sortBy,
            sortDir: view.sortDir,
            filterIds: view.filterIds,
          },
          rows: view.rows,
        },
        (_, v) => (typeof v === "bigint" ? v.toString() : v),
      );

      const rawBytesBuffer = Buffer.from(jsonPayload, "utf8");
      const compressed = zstdCompressSync(rawBytesBuffer, {
        level: zstdLevel,
      });
      const sha256Hex = sha256HexDigest(compressed);

      const archiveKey = `${prefix}/${datePartition}/${snapshotId}.json.zst`;
      const latestKey = `${prefix}/latest.json.zst`;
      const manifestKey = `${prefix}/latest.meta.json`;

      // Sequential commit: archive -> latest pointer -> metadata manifest last
      await store.put(archiveKey, compressed, "application/zstd");
      await store.put(latestKey, compressed, "application/zstd");

      const receipt: SnapshotPublishReceipt = {
        snapshotId,
        generatedAt,
        archiveKey,
        latestKey,
        rawBytes: rawBytesBuffer.byteLength,
        compressedBytes: compressed.byteLength,
        sha256Hex,
        activeMarkets: view.rows.length,
        uniqueMarketsNDays,
        ingestedCount,
        rejectedCount,
        durationMs: Number(((nanoseconds() - t0) / 1_000_000).toFixed(2)),
      };

      await store.put(
        manifestKey,
        JSON.stringify(receipt, null, 2),
        "application/json",
      );

      lastIngestedWatermark = ingestedCount;
      config.onPublished?.(receipt);
      return receipt;
    } catch (err) {
      config.onError?.(err);
      return null;
    } finally {
      inFlight = false;
    }
  };

  const job = cron(schedule, async () => {
    await flushNow();
  });

  return {
    flushNow,
    stop() {
      job.stop();
    },
  };
}

/**
 * Companion reader/verifier: reads `latest.meta.json` and `latest.json.zst`,
 * verifies true SHA-256 digest before inflating, and bounds decompression via
 * `node:zlib.zstdDecompressSync(..., { maxOutputLength })`.
 */
export async function readAndVerifyLatestMarketRoiSnapshot(
  store: R2ObjectStore,
  opts: {
    readonly prefix?: string;
    readonly maxOutputBytes?: number;
  } = {},
): Promise<{
  readonly receipt: SnapshotPublishReceipt;
  readonly payload: MarketRoiSnapshotPayload;
}> {
  const prefix = (opts.prefix ?? "rollups/ppm-roi").replace(/^\/+|\/+$/g, "");
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;

  const metaBytes = await store.getBytes(`${prefix}/latest.meta.json`);
  const receipt = JSON.parse(
    new TextDecoder("utf-8").decode(metaBytes),
  ) as SnapshotPublishReceipt;

  const expectedLatestKey = `${prefix}/latest.json.zst`;
  if (receipt.latestKey !== expectedLatestKey) {
    throw new Error(
      `${ERR_R2_SNAPSHOT_INTEGRITY}:unexpected_latest_key=${receipt.latestKey}`,
    );
  }

  const compressed = await store.getBytes(expectedLatestKey);
  const actualSha256 = sha256HexDigest(compressed);
  if (actualSha256 !== receipt.sha256Hex) {
    throw new Error(
      `${ERR_R2_SNAPSHOT_INTEGRITY}:expected=${receipt.sha256Hex}:got=${actualSha256}`,
    );
  }

  const raw = zstdDecompressSync(compressed, {
    maxOutputLength: maxOutputBytes,
  });
  const payload = JSON.parse(
    new TextDecoder("utf-8").decode(raw),
  ) as MarketRoiSnapshotPayload;

  return { receipt, payload };
}
