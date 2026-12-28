import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NhlOddsWatcher, type NhlR2Reader } from "./nhl_odds_watcher.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nhl-odds-watcher-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("NhlOddsWatcher", () => {
  test("reads local .jsonl.zst and nested board JSON, deduplicates wave alerts across ticks, and survives Telegram 401", async () => {
    const dir = makeTempDir();
    const startMs = Date.parse("2026-11-12T00:07:00.000Z");
    const t45 = startMs - 45 * 60_000;
    const t30 = startMs - 30 * 60_000;
    const t20 = startMs - 20 * 60_000;

    const jsonl = [
      JSON.stringify({
        gameExternalId: "nhl-test-1",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: new Date(startMs).toISOString(),
        isLive: false,
        homeName: "Toronto Maple Leafs",
        awayName: "San Jose Sharks",
        marketType: "tot",
        side: "over",
        lineValue: 5.5,
        bookCode: "PINNACLE",
        price: -115,
        observedAtMs: t45,
        delayed: true,
      }),
      JSON.stringify({
        gameExternalId: "nhl-test-1",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: new Date(startMs).toISOString(),
        isLive: false,
        homeName: "Toronto Maple Leafs",
        awayName: "San Jose Sharks",
        marketType: "tot",
        side: "over",
        lineValue: 6.0,
        bookCode: "PINNACLE",
        price: -105,
        observedAtMs: t30,
        delayed: true,
      }),
      JSON.stringify({
        gameExternalId: "nhl-test-1",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: new Date(startMs).toISOString(),
        isLive: false,
        homeName: "Toronto Maple Leafs",
        awayName: "San Jose Sharks",
        marketType: "tot",
        side: "over",
        lineValue: 5.5,
        bookCode: "DRAFTKINGS",
        price: -115,
        observedAtMs: t45,
        delayed: true,
      }),
      JSON.stringify({
        gameExternalId: "nhl-test-1",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: new Date(startMs).toISOString(),
        isLive: false,
        homeName: "Toronto Maple Leafs",
        awayName: "San Jose Sharks",
        marketType: "tot",
        side: "over",
        lineValue: 6.0,
        bookCode: "DRAFTKINGS",
        price: -108,
        observedAtMs: t20,
        delayed: true,
      }),
    ].join("\n");

    const zstPath = join(dir, "ticks.jsonl.zst");
    writeFileSync(zstPath, Bun.zstdCompressSync(new TextEncoder().encode(jsonl)));

    const statePath = join(dir, "state.json");
    const alertsPath = join(dir, "alerts.jsonl");

    // Dry run should not persist alerts or state
    const dryRes = await NhlOddsWatcher.runWatcherTick({
      inputs: [zstPath],
      statePath,
      alertsPath,
      dryRun: true,
      writeState: false,
      nowMs: startMs - 10 * 60_000,
    });
    expect(dryRes.ok).toBe(true);
    expect(dryRes.newWaveCount).toBe(1);
    expect(dryRes.skippedReason).toBe("dry-run");

    // Real tick with mocked Telegram returning 401 failure -> still succeeds & persists dedupe state + alerts JSONL
    const tick1 = await NhlOddsWatcher.runWatcherTick({
      inputs: [zstPath],
      statePath,
      alertsPath,
      nowMs: startMs - 10 * 60_000,
      sendHtml: async () => ({
        ok: false,
        description: "Unauthorized (401)",
      }),
    });
    expect(tick1.ok).toBe(true);
    expect(tick1.newWaveCount).toBe(1);
    expect(tick1.alertedTelegram).toBe(false);
    expect(tick1.skippedReason).toBe("send-failed");

    const writtenAlerts = readFileSync(alertsPath, "utf8").trim().split("\n");
    expect(writtenAlerts.length).toBe(1);

    // Second tick on identical data -> deduped (0 new waves)
    const tick2 = await NhlOddsWatcher.runWatcherTick({
      inputs: [zstPath],
      statePath,
      alertsPath,
      nowMs: startMs - 5 * 60_000,
      sendHtml: async () => ({ ok: true }),
    });
    expect(tick2.newWaveCount).toBe(0);
    expect(tick2.skippedReason).toBe("no-new-waves");
  });

  test("hydrates R2 4c-odds-archive + desk-archive + PPM prematch overlay via injected R2 reader", async () => {
    const startMs = Date.parse("2026-12-13T01:07:00.000Z");
    const startUnix = Math.floor(startMs / 1000);
    const t45 = startMs - 45 * 60_000;
    const t25 = startMs - 25 * 60_000;
    const t15 = startMs - 15 * 60_000;

    const fourcTicks = [
      JSON.stringify({
        gameExternalId: "4c-stl-dal",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: new Date(startMs).toISOString(),
        isLive: false,
        homeName: "Dallas Stars",
        awayName: "St. Louis Blues",
        marketType: "ml",
        side: "home",
        lineValue: null,
        bookCode: "PINNACLE",
        price: -165,
        observedAtMs: t45,
        delayed: true,
      }),
      JSON.stringify({
        gameExternalId: "4c-stl-dal",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: new Date(startMs).toISOString(),
        isLive: false,
        homeName: "Dallas Stars",
        awayName: "St. Louis Blues",
        marketType: "ml",
        side: "home",
        lineValue: null,
        bookCode: "PINNACLE",
        price: -190,
        observedAtMs: t25,
        delayed: true,
      }),
    ].join("\n");

    const objects = new Map<string, Uint8Array>();
    const enc = new TextEncoder();
    objects.set(
      "4c-odds-archive::4c/board/2026-12-13/2026-12-13T00-45-00-000Z/ticks.jsonl.zst",
      Bun.zstdCompressSync(enc.encode(fourcTicks)),
    );
    objects.set(
      "desk-archive::desk/v1/4c/board/latest.json",
      enc.encode(JSON.stringify({ source: "4c-public", delayed: true, games: [] })),
    );
    objects.set(
      "sportsdesk-ops-reports::manifests/ppm-catalog-prematch/latest",
      enc.encode(
        JSON.stringify({
          latest_snapshot_key: "ppm-catalog-prematch/snapshots/snap.json",
        }),
      ),
    );
    objects.set(
      "sportsdesk-ops-reports::ppm-catalog-prematch/snapshots/snap.json",
      enc.encode(
        JSON.stringify({
          leagues: [{ league_id: 10, name: "NHL", slug: "nhl" }],
          events: [
            {
              event_id: 212176101,
              sport_id: 4,
              league_id: 10,
              team1: "St. Louis Blues",
              team2: "Dallas Stars",
              start_time_unix: startUnix,
              in_play: false,
            },
          ],
        }),
      ),
    );
    objects.set(
      "sportsdesk-ops-reports::manifests/ppm-prematch-lines/latest",
      enc.encode(
        JSON.stringify({
          recent_chunks: [{ key: "ppm-prematch-lines/chunks/chunk1.ndjson" }],
        }),
      ),
    );
    objects.set(
      "sportsdesk-ops-reports::ppm-prematch-lines/chunks/chunk1.ndjson",
      enc.encode(
        [
          JSON.stringify({
            event_id: 212176101,
            ts_ms: t45,
            league_id: 10,
            market_kind: "MONEYLINE",
            period_kind: "FT",
            line: null,
            odds_a: 2.45,
            odds_b: 1.61,
          }),
          JSON.stringify({
            event_id: 212176101,
            ts_ms: t15,
            league_id: 10,
            market_kind: "MONEYLINE",
            period_kind: "FT",
            line: null,
            odds_a: 2.65,
            odds_b: 1.52,
          }),
        ].join("\n"),
      ),
    );

    const written = new Map<string, string>();
    const fakeReader: NhlR2Reader = {
      async listKeys(bucket: string, prefix: string): Promise<readonly string[]> {
        const out: string[] = [];
        for (const fullKey of objects.keys()) {
          const sep = `${bucket}::`;
          if (fullKey.startsWith(sep)) {
            const k = fullKey.slice(sep.length);
            if (k.startsWith(prefix)) out.push(k);
          }
        }
        return out;
      },
      async getBytes(bucket: string, key: string): Promise<Uint8Array | null> {
        return objects.get(`${bucket}::${key}`) ?? null;
      },
      async putText(bucket: string, key: string, body: string): Promise<void> {
        written.set(`${bucket}::${key}`, body);
      },
    };

    const dir = makeTempDir();
    const res = await NhlOddsWatcher.runWatcherTick({
      useR2: true,
      dates: ["2026-12-13"],
      includePpmOverlay: true,
      includeDeskLatest: true,
      publishR2: true,
      r2Reader: fakeReader,
      statePath: join(dir, "state.json"),
      alertsPath: join(dir, "alerts.jsonl"),
      sendTelegram: false,
      nowMs: startMs - 5 * 60_000,
    });

    expect(res.ok).toBe(true);
    expect(res.publishedR2).toBe(true);
    expect(res.eventCount).toBe(1);
    expect(res.bookCount).toBe(2);
    expect(res.newWaveCount).toBe(1);
    expect(res.newWaves[0]?.firstMovers).toEqual(["PINNACLE"]);
    expect(res.newWaves[0]?.lastMovers).toEqual(["PPM_P118"]);
    expect(
      written.has("sportsdesk-ops-reports::nhl-odds-watcher/latest-report.json"),
    ).toBe(true);
  });
});
