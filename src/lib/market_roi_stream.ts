import {
  createPpmMarketSortPlugin,
  type PpmMarketSortPlugin,
} from "./market_id_bitset.ts";
import type {
  LiveMarketRoiPipeline,
  WagerLegEvent,
} from "./market_roi_report.ts";

export const DEFAULT_SNAPSHOT_KEY =
  "rollups/ppm-market-roi-latest.json.zst" as const;
export const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024; // 16 MiB partial-line ceiling
export const ERR_JSONL_BUFFER_OVERFLOW = "ERR_JSONL_BUFFER_OVERFLOW" as const;
export const ERR_JSONL_PARSE_FAILED = "ERR_JSONL_PARSE_FAILED" as const;

export interface R2SnapshotSinkMeta {
  readonly contentType: "application/zstd";
  readonly payloadSha256: string;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly generatedAt: string;
}

/**
 * Injected R2 upload boundary so ambient `Bun.s3` stays sealed and tests stay pure.
 */
export interface R2SnapshotSink {
  putZstdSnapshot(
    key: string,
    compressedBytes: Uint8Array,
    meta: R2SnapshotSinkMeta,
  ): Promise<void>;
}

export interface IngestNdjsonOptions {
  readonly maxBufferBytes?: number;
}

export interface IngestNdjsonStats {
  readonly parsedEvents: number;
  readonly ingestedEvents: number;
  readonly rejectedEvents: number;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/**
 * Streams NDJSON wager events from a `ReadableStream<Uint8Array>` using
 * `Bun.JSONL.parseChunk` over raw UTF-8 bytes so multi-byte characters and
 * partial trailing lines stay intact across chunk boundaries.
 */
export async function ingestNdjsonStream(
  stream: ReadableStream<Uint8Array>,
  pipeline: LiveMarketRoiPipeline,
  opts: IngestNdjsonOptions = {},
): Promise<IngestNdjsonStats> {
  const maxBufferBytes = opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  const reader = stream.getReader();
  const startIngested = pipeline.ingestedCount;
  const startRejected = pipeline.rejectedCount;
  let parsedEvents = 0;
  let pending: Uint8Array = new Uint8Array(0);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      pending = concatBytes(pending, value);
      if (pending.byteLength > maxBufferBytes) {
        throw new RangeError(
          `${ERR_JSONL_BUFFER_OVERFLOW}:bytes=${pending.byteLength}:max=${maxBufferBytes}`,
        );
      }

      const chunk = Bun.JSONL.parseChunk(pending);
      if (chunk.error !== null) {
        throw new Error(`${ERR_JSONL_PARSE_FAILED}:${chunk.error.message}`, {
          cause: chunk.error,
        });
      }

      for (let i = 0; i < chunk.values.length; i++) {
        parsedEvents++;
        pipeline.ingest(chunk.values[i] as WagerLegEvent);
      }

      pending = chunk.read > 0 ? pending.slice(chunk.read) : pending;
    }

    if (pending.byteLength > 0) {
      const trimmed = new TextDecoder("utf-8").decode(pending).trim();
      if (trimmed.length > 0) {
        let tail: WagerLegEvent[];
        try {
          tail = Bun.JSONL.parse(trimmed) as WagerLegEvent[];
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`${ERR_JSONL_PARSE_FAILED}:${msg}`, { cause: err });
        }
        for (let i = 0; i < tail.length; i++) {
          parsedEvents++;
          pipeline.ingest(tail[i]!);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return {
    parsedEvents,
    ingestedEvents: pipeline.ingestedCount - startIngested,
    rejectedEvents: pipeline.rejectedCount - startRejected,
  };
}

export interface SnapshotPublishResult {
  readonly key: string;
  readonly generatedAt: string;
  readonly uniqueMarkets7d: number;
  readonly rowCount: number;
  readonly uncompressedBytes: number;
  readonly compressedBytes: number;
  readonly payloadSha256: string;
}

/**
 * Serializes the sorted market ROI rollup as JSON (with `bigint` encoded as
 * decimal strings), compresses with `Bun.zstdCompressSync`, and writes through
 * the injected `R2SnapshotSink` (never ambient `Bun.s3`).
 */
export async function publishMarketRoiSnapshot(
  pipeline: LiveMarketRoiPipeline,
  sink: R2SnapshotSink,
  opts: {
    readonly sortPlugin?: PpmMarketSortPlugin;
    readonly key?: string;
    readonly nowEpochMs?: number;
  } = {},
): Promise<SnapshotPublishResult> {
  const sortPlugin =
    opts.sortPlugin ??
    createPpmMarketSortPlugin({ sortBy: "handle", sortDir: "desc" });
  const key = opts.key ?? DEFAULT_SNAPSHOT_KEY;
  const nowEpochMs = opts.nowEpochMs ?? Date.now();
  const generatedAt = new Date(nowEpochMs).toISOString();
  const uniqueMarkets7d = pipeline.countUniqueMarketsLastNDays(7, nowEpochMs);
  const view = sortPlugin.sort(pipeline.acc.snapshotActiveRows());

  const payload = JSON.stringify(
    {
      generatedAt,
      uniqueMarkets7d,
      rows: view.rows,
    },
    (_, v) => (typeof v === "bigint" ? v.toString() : v),
  );

  const rawBytes = Buffer.from(payload, "utf8");
  const payloadSha256 = new Bun.CryptoHasher("sha256")
    .update(rawBytes)
    .digest("hex");
  const compressed = Bun.zstdCompressSync(rawBytes);

  await sink.putZstdSnapshot(key, compressed, {
    contentType: "application/zstd",
    payloadSha256,
    compressedBytes: compressed.byteLength,
    uncompressedBytes: rawBytes.byteLength,
    generatedAt,
  });

  return {
    key,
    generatedAt,
    uniqueMarkets7d,
    rowCount: view.rows.length,
    uncompressedBytes: rawBytes.byteLength,
    compressedBytes: compressed.byteLength,
    payloadSha256,
  };
}

export interface SnapshotScheduleHandle {
  readonly cronExpression: string;
  stop(): void;
  unref(): void;
  isRunning(): boolean;
}

/**
 * Schedules periodic Zstd-compressed rollup snapshots while the process is alive
 * using in-process `Bun.cron` with overlap protection and explicit teardown.
 *
 * Note: in-process `Bun.cron` timers do not survive process exit.
 */
export function scheduleMarketRoiSnapshots(
  pipeline: LiveMarketRoiPipeline,
  sink: R2SnapshotSink,
  opts: {
    readonly cronExpression?: string;
    readonly sortPlugin?: PpmMarketSortPlugin;
    readonly key?: string;
    readonly onPublished?: (result: SnapshotPublishResult) => void;
    readonly onError?: (error: unknown) => void;
  } = {},
): SnapshotScheduleHandle {
  const cronExpression = opts.cronExpression ?? "*/5 * * * *";
  let running = false;

  const job = Bun.cron(cronExpression, async () => {
    if (running) return;
    running = true;
    try {
      const result = await publishMarketRoiSnapshot(pipeline, sink, {
        ...(opts.sortPlugin ? { sortPlugin: opts.sortPlugin } : {}),
        ...(opts.key ? { key: opts.key } : {}),
      });
      opts.onPublished?.(result);
    } catch (err) {
      opts.onError?.(err);
    } finally {
      running = false;
    }
  });

  return {
    cronExpression,
    stop: () => job.stop(),
    unref: () => job.unref(),
    isRunning: () => running,
  };
}
