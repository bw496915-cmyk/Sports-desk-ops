/**
 * @file cli/r2_market_roi_publish.ts
 * @description One-shot NDJSON -> `LiveMarketRoiPipeline` -> Zstd/SHA-256 publisher
 * for Cloudflare R2 (`rollups/ppm-roi/`).
 *
 * Defaults to `--dry-run` (no R2 mutation). Pass `--publish` explicitly to
 * write `archiveKey` -> `latest.json.zst` -> `latest.meta.json` sequentially.
 *
 * Usage:
 *   bun run cli/r2_market_roi_publish.ts --input ./legs.ndjson --dry-run
 *   ./bin/dx exec --with r2 -- bun run cli/r2_market_roi_publish.ts --input ./legs.ndjson --publish
 */

import { parseArgs } from "node:util";
import { LiveMarketRoiPipeline } from "../src/lib/market_roi_report.ts";
import { ingestNdjsonStream } from "../src/lib/market_roi_stream.ts";
import {
  createR2ClientFromEnv,
  readAndVerifyLatestMarketRoiSnapshot,
  startMarketRoiR2Publisher,
  wrapS3ClientAsStore,
  type R2ObjectStore,
} from "../src/lib/r2_market_roi_publisher.ts";

function createDryRunStore(): {
  store: R2ObjectStore;
  keys: string[];
  bytesByKey: Map<string, Uint8Array>;
} {
  const keys: string[] = [];
  const bytesByKey = new Map<string, Uint8Array>();
  return {
    keys,
    bytesByKey,
    store: {
      async put(key, body) {
        const bytes =
          typeof body === "string"
            ? new TextEncoder().encode(body)
            : new Uint8Array(body);
        keys.push(key);
        bytesByKey.set(key, bytes);
      },
      async getBytes(key) {
        const found = bytesByKey.get(key);
        if (!found) throw new Error(`Missing dry-run key: ${key}`);
        return found;
      },
    },
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      input: { type: "string" },
      prefix: { type: "string", default: "rollups/ppm-roi" },
      "lookback-days": { type: "string", default: "7" },
      sort: { type: "string", default: "handle" },
      publish: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });

  const doPublish = values.publish && !values["dry-run"];
  const prefix = values.prefix.replace(/^\/+|\/+$/g, "");
  const lookbackDays = Math.max(1, Number(values["lookback-days"]) || 7);

  let stream: ReadableStream<Uint8Array>;
  if (values.input) {
    const f = Bun.file(values.input);
    if (!(await f.exists())) {
      throw new Error(`Input file not found: ${values.input}`);
    }
    stream = f.stream();
  } else {
    stream = Bun.stdin.stream();
  }

  const pipeline = new LiveMarketRoiPipeline();
  const ingestStats = await ingestNdjsonStream(stream, pipeline);

  if (ingestStats.ingestedEvents === 0) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          reason: "NO_VALID_EVENTS",
          ingestStats,
          published: false,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }

  const dryRun = doPublish ? null : createDryRunStore();
  const store = dryRun
    ? dryRun.store
    : wrapS3ClientAsStore(createR2ClientFromEnv());

  const publisher = startMarketRoiR2Publisher(pipeline, {
    store,
    prefix,
    lookbackDays,
  });
  let receipt;
  try {
    receipt = await publisher.flushNow();
  } finally {
    publisher.stop();
  }

  if (receipt === null) {
    throw new Error("Publisher skipped flush unexpectedly");
  }

  const verified = await readAndVerifyLatestMarketRoiSnapshot(store, {
    prefix,
  });
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: doPublish ? "publish" : "dry-run",
        ingestStats,
        receipt,
        verifiedRowCount: verified.payload.rows.length,
        verifiedSha256: verified.receipt.sha256Hex,
      },
      null,
      2,
    ),
  );
}
