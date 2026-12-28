import { describe, expect, test } from "bun:test";
import worker from "../src/index.ts";
import {
  BACKTEST_REPORT_KEY,
  LATEST_REPORT_KEY,
  NhlWorkerWatcher,
  STATE_KEY,
  type WorkerR2BodyLike,
  type WorkerR2BucketLike,
  type WorkerR2HeadLike,
  type WorkerR2ListResultLike,
} from "../src/watcher_runtime.ts";

class MemoryWorkerR2Bucket implements WorkerR2BucketLike {
  readonly store = new Map<string, { data: Uint8Array; etag: string }>();
  private seq = 0;

  seed(key: string, data: string | Uint8Array): void {
    const bytes =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    this.seq += 1;
    this.store.set(key, { data: bytes, etag: `etag-${this.seq}` });
  }

  async list(options?: {
    readonly prefix?: string;
    readonly delimiter?: string;
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<WorkerR2ListResultLike> {
    const prefix = options?.prefix ?? "";
    const delimiter = options?.delimiter;
    const objects: WorkerR2HeadLike[] = [];
    const delimitedSet = new Set<string>();

    for (const [key, entry] of [...this.store.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (delimiter !== undefined && delimiter !== "") {
        const idx = rest.indexOf(delimiter);
        if (idx !== -1) {
          delimitedSet.add(`${prefix}${rest.slice(0, idx + delimiter.length)}`);
          continue;
        }
      }
      objects.push({
        key,
        size: entry.data.byteLength,
        etag: `"${entry.etag}"`,
        httpEtag: `"${entry.etag}"`,
      });
    }

    return {
      objects,
      truncated: false,
      delimitedPrefixes: [...delimitedSet].sort(),
    };
  }

  async get(key: string): Promise<WorkerR2BodyLike | null> {
    const entry = this.store.get(key);
    if (entry === undefined) return null;
    const copy = entry.data.slice();
    return {
      key,
      size: copy.byteLength,
      etag: `"${entry.etag}"`,
      httpEtag: `"${entry.etag}"`,
      async text(): Promise<string> {
        return new TextDecoder().decode(copy);
      },
      async arrayBuffer(): Promise<ArrayBuffer> {
        return copy.buffer;
      },
    };
  }

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream | Blob | null,
    options?: {
      readonly onlyIf?: {
        readonly etagMatches?: string;
        readonly etagDoesNotMatch?: string;
      };
    },
  ): Promise<WorkerR2HeadLike | null> {
    const current = this.store.get(key);
    if (options?.onlyIf?.etagDoesNotMatch === "*" && current !== undefined) {
      return null;
    }
    if (
      options?.onlyIf?.etagMatches !== undefined &&
      (current === undefined || current.etag !== options.onlyIf.etagMatches)
    ) {
      return null;
    }

    let bytes: Uint8Array;
    if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else {
      bytes = new Uint8Array(0);
    }

    this.seq += 1;
    const nextEtag = `etag-${this.seq}`;
    this.store.set(key, { data: bytes, etag: nextEtag });
    return {
      key,
      size: bytes.byteLength,
      etag: `"${nextEtag}"`,
      httpEtag: `"${nextEtag}"`,
    };
  }
}

function makeEnv(overrides: { token?: string; maxRuns?: string } = {}) {
  const fourc = new MemoryWorkerR2Bucket();
  const desk = new MemoryWorkerR2Bucket();
  const reports = new MemoryWorkerR2Bucket();

  const startMs = Date.parse("2026-11-12T00:07:00.000Z");
  const t45 = startMs - 45 * 60_000;
  const t30 = startMs - 30 * 60_000;
  const t20 = startMs - 20 * 60_000;

  const run1 = [
    JSON.stringify({
      gameExternalId: "nhl-w-1",
      sport: "hockey",
      league: "NHL",
      propSubject: null,
      startUtc: new Date(startMs).toISOString(),
      isLive: false,
      homeName: "Toronto Maple Leafs",
      awayName: "Vegas Golden Knights",
      marketType: "ml",
      side: "home",
      lineValue: null,
      bookCode: "PINNACLE",
      price: -135,
      observedAtMs: t45,
      delayed: true,
    }),
    JSON.stringify({
      gameExternalId: "nhl-w-1",
      sport: "hockey",
      league: "NHL",
      propSubject: null,
      startUtc: new Date(startMs).toISOString(),
      isLive: false,
      homeName: "Toronto Maple Leafs",
      awayName: "Vegas Golden Knights",
      marketType: "ml",
      side: "home",
      lineValue: null,
      bookCode: "DRAFTKINGS",
      price: -135,
      observedAtMs: t45,
      delayed: true,
    }),
  ].join("\n");

  const run2 = [
    JSON.stringify({
      gameExternalId: "nhl-w-1",
      sport: "hockey",
      league: "NHL",
      propSubject: null,
      startUtc: new Date(startMs).toISOString(),
      isLive: false,
      homeName: "Toronto Maple Leafs",
      awayName: "Vegas Golden Knights",
      marketType: "ml",
      side: "home",
      lineValue: null,
      bookCode: "PINNACLE",
      price: -158,
      observedAtMs: t30,
      delayed: true,
    }),
    JSON.stringify({
      gameExternalId: "nhl-w-1",
      sport: "hockey",
      league: "NHL",
      propSubject: null,
      startUtc: new Date(startMs).toISOString(),
      isLive: false,
      homeName: "Toronto Maple Leafs",
      awayName: "Vegas Golden Knights",
      marketType: "ml",
      side: "home",
      lineValue: null,
      bookCode: "DRAFTKINGS",
      price: -155,
      observedAtMs: t20,
      delayed: true,
    }),
  ].join("\n");

  const enc = new TextEncoder();
  fourc.seed(
    "4c/board/2026-11-12/2026-11-12T00-00-00-000Z/ticks.jsonl.zst",
    Bun.zstdCompressSync(enc.encode(run1)),
  );
  fourc.seed(
    "4c/board/2026-11-12/2026-11-12T00-05-00-000Z/ticks.jsonl.zst",
    Bun.zstdCompressSync(enc.encode(run2)),
  );

  desk.seed(
    "desk/v1/4c/board/latest.json",
    JSON.stringify({ source: "4c-public", delayed: true, games: [] }),
  );

  const env: Env = {
    FOURC_ARCHIVE: fourc,
    DESK_ARCHIVE: desk,
    REPORTS_BUCKET: reports,
    WINDOW_BEFORE_TIP_MIN: "60",
    MIN_TOTAL_LINE_DELTA: "0.5",
    MIN_PROB_DELTA_PCT: "1.5",
    WAVE_CLUSTER_MIN: "20",
    MAX_RUNS_PER_TICK: overrides.maxRuns ?? "1",
    BACKTEST_DATES: "2026-11-12",
    ...(overrides.token === undefined
      ? {}
      : { WATCHER_API_TOKEN: overrides.token }),
  };

  return { env, fourc, desk, reports };
}

describe("nhl-odds-watcher Worker", () => {
  test("fails closed on authenticated routes (503 unconfigured, 401 bad bearer) and serves /health", async () => {
    const { env: noTokenEnv } = makeEnv();
    const healthRes = await worker.fetch(
      new Request("https://nhl-watcher.bookdeskops.com/health"),
      noTokenEnv,
    );
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as {
      ok: boolean;
      initialized: boolean;
    };
    expect(healthBody.ok).toBe(true);
    expect(healthBody.initialized).toBe(false);

    const reportNoCfg = await worker.fetch(
      new Request("https://nhl-watcher.bookdeskops.com/report"),
      noTokenEnv,
    );
    expect(reportNoCfg.status).toBe(503);

    const { env: authedEnv } = makeEnv({ token: "secret-watcher-token" });
    const badAuth = await worker.fetch(
      new Request("https://nhl-watcher.bookdeskops.com/report", {
        headers: { authorization: "Bearer wrong-token" },
      }),
      authedEnv,
    );
    expect(badAuth.status).toBe(401);
  });

  test("caches zst runs incrementally across scheduled ticks, builds backtest + alerts, and serves /report /backtest /alerts", async () => {
    const { env, reports } = makeEnv({
      token: "secret-watcher-token",
      maxRuns: "1",
    });

    const waitList: Promise<unknown>[] = [];
    const ctx: ExecutionContext = {
      waitUntil(p) {
        waitList.push(p);
      },
      passThroughOnException() {},
    };

    // Tick 1 caches 1 of 2 runs
    await worker.scheduled(
      { cron: "*/5 * * * *", scheduledTime: Date.now(), type: "scheduled" },
      env,
      ctx,
    );
    await Promise.all(waitList);

    const state1 = JSON.parse(
      await (await reports.get(STATE_KEY))!.text(),
    ) as { cachedRunKeys: string[]; backtestComplete: boolean };
    expect(state1.cachedRunKeys.length).toBe(1);
    expect(state1.backtestComplete).toBe(false);

    // Tick 2 caches 2nd run, completes backtest, emits 1 wave alert
    const tick2Res = await worker.fetch(
      new Request("https://nhl-watcher.bookdeskops.com/run", {
        method: "POST",
        headers: { authorization: "Bearer secret-watcher-token" },
      }),
      env,
    );
    expect(tick2Res.status).toBe(200);
    const tick2 = (await tick2Res.json()) as {
      runsCachedThisTick: number;
      backtestComplete: boolean;
      backtestGeneratedThisTick: boolean;
      newWaveCount: number;
    };
    expect(tick2.runsCachedThisTick).toBe(1);
    expect(tick2.backtestComplete).toBe(true);
    expect(tick2.backtestGeneratedThisTick).toBe(true);
    expect(tick2.newWaveCount).toBe(1);

    // Verify /report and /backtest routes
    const reportRes = await worker.fetch(
      new Request("https://nhl-watcher.bookdeskops.com/report", {
        headers: { authorization: "Bearer secret-watcher-token" },
      }),
      env,
    );
    expect(reportRes.status).toBe(200);
    const reportJson = (await reportRes.json()) as {
      waves: { firstMovers: string[]; lastMovers: string[] }[];
    };
    expect(reportJson.waves.length).toBe(1);
    expect(reportJson.waves[0]?.firstMovers).toEqual(["PINNACLE"]);
    expect(reportJson.waves[0]?.lastMovers).toEqual(["DRAFTKINGS"]);

    const backtestRes = await worker.fetch(
      new Request("https://nhl-watcher.bookdeskops.com/backtest", {
        headers: { authorization: "Bearer secret-watcher-token" },
      }),
      env,
    );
    expect(backtestRes.status).toBe(200);
    expect(await reports.get(LATEST_REPORT_KEY)).not.toBeNull();
    expect(await reports.get(BACKTEST_REPORT_KEY)).not.toBeNull();

    // Alerts endpoint for today
    const today = new Date().toISOString().slice(0, 10);
    const alertsRes = await worker.fetch(
      new Request(
        `https://nhl-watcher.bookdeskops.com/alerts?date=${today}`,
        {
          headers: { authorization: "Bearer secret-watcher-token" },
        },
      ),
      env,
    );
    expect(alertsRes.status).toBe(200);
    const alertsNdjson = (await alertsRes.text()).trim().split("\n");
    expect(alertsNdjson.length).toBe(1);

    // CAS helper sanity check
    expect(
      NhlWorkerWatcher.configFromEnv(env).maxRunsPerTick,
    ).toBe(1);
  });
});
