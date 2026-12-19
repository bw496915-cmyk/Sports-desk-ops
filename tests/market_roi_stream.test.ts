import { describe, expect, test } from "bun:test";
import { zstdDecompressSync } from "node:zlib";
import { LiveMarketRoiPipeline } from "../src/lib/market_roi_report.ts";
import {
  DEFAULT_SNAPSHOT_KEY,
  ERR_JSONL_BUFFER_OVERFLOW,
  ERR_JSONL_PARSE_FAILED,
  ingestNdjsonStream,
  publishMarketRoiSnapshot,
  scheduleMarketRoiSnapshots,
  type R2SnapshotSink,
  type R2SnapshotSinkMeta,
} from "../src/lib/market_roi_stream.ts";

function makeByteStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

describe("LiveMarketRoiPipeline & market_roi_stream", () => {
  test("ingestNdjsonStream handles split lines, trailing record without newline, and rejects bad rows", async () => {
    const pipeline = new LiveMarketRoiPipeline();
    const baseMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const oldMs = Date.UTC(2026, 11, 1, 12, 0, 0); // 13 days ago (outside 7d window)

    const stream = makeByteStream([
      `{"marketId":101,"stakeCents":"25000","netCents":"5000","epochMs":${baseMs}}\n{"marketId":208,`,
      `"stakeCents":10000,"netCents":null,"epochMs":${baseMs}}\n`,
      `{"marketId":6,"stakeCents":5000,"netCents":-5000,"epochMs":${oldMs}}\n`,
      `{"marketId":0,"stakeCents":5000,"epochMs":${baseMs}}\n`, // rejected (id <= 0)
      `{"marketId":905,"stakeCents":"15000","netCents":"-2500","epochMs":${baseMs}}`, // no trailing \n
    ]);

    const stats = await ingestNdjsonStream(stream, pipeline);
    expect(stats).toEqual({
      parsedEvents: 5,
      ingestedEvents: 4,
      rejectedEvents: 1,
    });
    expect(pipeline.countUniqueMarketsLastNDays(7, baseMs)).toBe(3); // {101, 208, 905}
    expect(pipeline.countUniqueMarketsLastNDays(14, baseMs)).toBe(4); // {6, 101, 208, 905}
  });

  test("ingestNdjsonStream fails closed on malformed JSONL and buffer overflow", async () => {
    const pipeline = new LiveMarketRoiPipeline();
    await expect(
      ingestNdjsonStream(makeByteStream(["{not-json}\n"]), pipeline),
    ).rejects.toThrow(ERR_JSONL_PARSE_FAILED);

    // Malformed tail without trailing newline also wraps with ERR_JSONL_PARSE_FAILED
    await expect(
      ingestNdjsonStream(makeByteStream(["{truncated-tail"]), pipeline),
    ).rejects.toThrow(ERR_JSONL_PARSE_FAILED);

    await expect(
      ingestNdjsonStream(
        makeByteStream([`{"marketId":1,"stakeCents":100,"epochMs":1}`]),
        pipeline,
        { maxBufferBytes: 10 },
      ),
    ).rejects.toThrow(ERR_JSONL_BUFFER_OVERFLOW);
  });

  test("publishMarketRoiSnapshot compresses with Zstd, computes SHA-256, and writes via injected sink", async () => {
    const pipeline = new LiveMarketRoiPipeline();
    const nowMs = Date.UTC(2026, 11, 14, 15, 0, 0);
    pipeline.ingest({
      marketId: 101,
      stakeCents: 25_000n,
      netCents: 5_000n,
      epochMs: nowMs,
    });
    pipeline.ingest({
      marketId: 208,
      stakeCents: 40_000n,
      netCents: null,
      epochMs: nowMs,
    });

    let capturedKey = "";
    let capturedBytes: Uint8Array = new Uint8Array(0);
    let capturedMeta: R2SnapshotSinkMeta | null = null;

    const sink: R2SnapshotSink = {
      putZstdSnapshot: async (key, bytes, meta) => {
        capturedKey = key;
        capturedBytes = bytes;
        capturedMeta = meta;
      },
    };

    const result = await publishMarketRoiSnapshot(pipeline, sink, {
      nowEpochMs: nowMs,
    });

    expect(capturedKey).toBe(DEFAULT_SNAPSHOT_KEY);
    expect(result.uniqueMarkets7d).toBe(2);
    expect(result.rowCount).toBe(2);
    // The callback assigns capturedMeta; TS control flow narrows it to null at this point.
    const meta = capturedMeta as R2SnapshotSinkMeta | null;
    expect(meta?.contentType).toBe("application/zstd");

    const inflated = zstdDecompressSync(capturedBytes, {
      maxOutputLength: 1024 * 1024,
    });
    const digest = new Bun.CryptoHasher("sha256")
      .update(inflated)
      .digest("hex");
    expect(digest).toBe(result.payloadSha256);

    const parsed = JSON.parse(inflated.toString("utf8")) as {
      uniqueMarkets7d: number;
      rows: Array<{
        marketId: number;
        totalStakeCents: string;
        roiBps: number | null;
      }>;
    };
    expect(parsed.uniqueMarkets7d).toBe(2);
    // Default sort is handle desc: 208 ($400) before 101 ($250)
    expect(parsed.rows.map((r) => r.marketId)).toEqual([208, 101]);
    expect(parsed.rows[0]?.totalStakeCents).toBe("40000");
    expect(parsed.rows[0]?.roiBps).toBeNull();
    expect(parsed.rows[1]?.roiBps).toBe(2000);
  });

  test("scheduleMarketRoiSnapshots registers Bun.cron handle and stops cleanly", () => {
    const pipeline = new LiveMarketRoiPipeline();
    const sink: R2SnapshotSink = {
      putZstdSnapshot: async () => {},
    };
    const handle = scheduleMarketRoiSnapshots(pipeline, sink, {
      cronExpression: "*/5 * * * *",
    });
    expect(handle.cronExpression).toBe("*/5 * * * *");
    expect(handle.isRunning()).toBe(false);
    handle.unref();
    handle.stop();
  });
});
