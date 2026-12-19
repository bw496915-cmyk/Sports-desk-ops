import { describe, expect, test } from "bun:test";
import { LiveMarketRoiPipeline } from "../src/lib/market_roi_report.ts";
import {
  ERR_INVALID_R2_ENDPOINT,
  ERR_MISSING_R2_CONFIG,
  ERR_R2_SNAPSHOT_INTEGRITY,
  createR2ClientFromEnv,
  readAndVerifyLatestMarketRoiSnapshot,
  startMarketRoiR2Publisher,
  validateR2Endpoint,
  type R2ObjectStore,
} from "../src/lib/r2_market_roi_publisher.ts";

function createInMemoryStore(): {
  store: R2ObjectStore;
  objects: Map<string, { bytes: Uint8Array; contentType: string }>;
  putOrder: string[];
} {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const putOrder: string[] = [];
  const store: R2ObjectStore = {
    async put(key, body, contentType) {
      const bytes =
        typeof body === "string"
          ? new TextEncoder().encode(body)
          : new Uint8Array(body);
      objects.set(key, { bytes, contentType });
      putOrder.push(key);
    },
    async getBytes(key) {
      const entry = objects.get(key);
      if (!entry) throw new Error(`Missing key: ${key}`);
      return entry.bytes;
    },
  };
  return { store, objects, putOrder };
}

describe("r2_market_roi_publisher", () => {
  test("validateR2Endpoint enforces https and forbids r2.dev and delimiters", () => {
    expect(validateR2Endpoint("https://abc123.r2.cloudflarestorage.com")).toBe(
      "https://abc123.r2.cloudflarestorage.com",
    );
    expect(() =>
      validateR2Endpoint("http://abc123.r2.cloudflarestorage.com"),
    ).toThrow(ERR_INVALID_R2_ENDPOINT);
    expect(() => validateR2Endpoint("https://pub-xxx.r2.dev")).toThrow(
      ERR_INVALID_R2_ENDPOINT,
    );
    expect(() =>
      validateR2Endpoint("https://user@abc123.r2.cloudflarestorage.com"),
    ).toThrow(ERR_INVALID_R2_ENDPOINT);
    expect(() =>
      validateR2Endpoint("https://abc123.r2.cloudflarestorage.com?x=1"),
    ).toThrow(ERR_INVALID_R2_ENDPOINT);

    // Canonical lib/secret_manifest.ts `r2` group (CLOUDFLARE_ACCOUNT_ID + R2_BUCKET_NAME)
    expect(() =>
      createR2ClientFromEnv(
        {},
        {
          CLOUDFLARE_ACCOUNT_ID: "abc123def456",
          R2_BUCKET_NAME: "sportsdesk-ops-reports",
          R2_ACCESS_KEY_ID: "AKIAFAKEKEY",
          R2_SECRET_ACCESS_KEY: "FAKESECRET",
        },
      ),
    ).not.toThrow();

    // Missing report names only the unset variables
    expect(() =>
      createR2ClientFromEnv({}, { R2_ACCESS_KEY_ID: "AKIAFAKEKEY" }),
    ).toThrow(
      `${ERR_MISSING_R2_CONFIG}: Missing R2_ENDPOINT (or CLOUDFLARE_ACCOUNT_ID), R2_SECRET_ACCESS_KEY, R2_BUCKET (or R2_BUCKET_NAME)`,
    );
  });

  test("publishes archive -> latest -> meta sequentially with true SHA-256 and skips idle flushes", async () => {
    const pipeline = new LiveMarketRoiPipeline();
    const nowMs = Date.now();
    pipeline.ingest({
      marketId: 101,
      stakeCents: 25_000n,
      netCents: 5_000n,
      epochMs: nowMs,
    });

    const { store, objects, putOrder } = createInMemoryStore();
    const publisher = startMarketRoiR2Publisher(pipeline, {
      store,
      prefix: "rollups/ppm-roi",
      schedule: "*/5 * * * *",
    });

    try {
      const receipt = await publisher.flushNow();
      expect(receipt).not.toBeNull();
      expect(putOrder).toEqual([
        receipt!.archiveKey,
        "rollups/ppm-roi/latest.json.zst",
        "rollups/ppm-roi/latest.meta.json",
      ]);

      // Idle watermark skip
      const second = await publisher.flushNow();
      expect(second).toBeNull();

      // Companion verifier checks true SHA-256 (not Bun.sha SHA-512/256)
      const verified = await readAndVerifyLatestMarketRoiSnapshot(store);
      expect(verified.receipt.sha256Hex).toBe(receipt!.sha256Hex);
      expect(verified.payload.rows[0]?.marketId).toBe(101);
      expect(verified.payload.rows[0]?.totalStakeCents).toBe("25000");

      const expectedCryptoSha256 = new Bun.CryptoHasher("sha256")
        .update(objects.get("rollups/ppm-roi/latest.json.zst")!.bytes)
        .digest("hex");
      expect(verified.receipt.sha256Hex).toBe(expectedCryptoSha256);

      // maxOutputBytes ceiling rejects oversized payloads before JSON.parse
      await expect(
        readAndVerifyLatestMarketRoiSnapshot(store, { maxOutputBytes: 16 }),
      ).rejects.toThrow();

      // Corrupt compressed bytes and assert fail-closed integrity check
      const corrupted = new Uint8Array(
        objects.get("rollups/ppm-roi/latest.json.zst")!.bytes,
      );
      corrupted[0] = (corrupted[0] ?? 0) ^ 0xff;
      objects.set("rollups/ppm-roi/latest.json.zst", {
        bytes: corrupted,
        contentType: "application/zstd",
      });
      await expect(readAndVerifyLatestMarketRoiSnapshot(store)).rejects.toThrow(
        ERR_R2_SNAPSHOT_INTEGRITY,
      );

      // Pointer-escape guard: reject manifest pointing outside `${prefix}/latest.json.zst`
      const tamperedMeta = {
        ...receipt!,
        latestKey: "other-prefix/secret.json.zst",
      };
      objects.set("rollups/ppm-roi/latest.meta.json", {
        bytes: new TextEncoder().encode(JSON.stringify(tamperedMeta)),
        contentType: "application/json",
      });
      await expect(readAndVerifyLatestMarketRoiSnapshot(store)).rejects.toThrow(
        "unexpected_latest_key",
      );
    } finally {
      publisher.stop();
    }
  });
});
