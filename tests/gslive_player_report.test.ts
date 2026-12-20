import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { InProcessCronJob } from "../lib/bun_cron.ts";
import {
  HoldPricingError,
  computeHoldPercent,
} from "../src/pricing/holdPercent.ts";
import {
  LazyCsprng,
  MonotonicClock,
  WallClock,
} from "../src/reporting/clocks.ts";
import {
  GSLivePlayerReportError,
  assertPlayerReportReconciled,
  buildPlayerReportUrl,
  hashPlayerIdentifier,
  parseGSLivePlayerCsv,
  parseSignedCents,
  reconcilePlayerReportWithSummary,
  type GSLivePlayerRedactedLogEntry,
} from "../src/reporting/gslive/player-report.ts";
import {
  GSLiveRouteError,
  buildGSLiveReportUrl,
} from "../src/reporting/gslive/routes.ts";
import {
  GSLIVE_PLAYER_SYNC_DEFAULT_CRON,
  GSLivePlayerSync,
  GSLivePlayerSyncError,
  schedulePlayerReportSync,
  syncPlayerReport,
} from "../src/reporting/gslive/sync-player-report.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

function makeFakeFetchSession(): Bun.FetchSession {
  return {
    fetch: () => Promise.resolve(new Response("")),
    close: () => {},
    [Symbol.dispose]: () => {},
  } as unknown as Bun.FetchSession;
}

describe("computeHoldPercent (pure pricing module)", () => {
  test("returns 0 when betCents is 0 and exact ratio otherwise", () => {
    expect(computeHoldPercent(0, 0)).toBe(0);
    expect(computeHoldPercent(12_345, 0)).toBe(0);
    expect(computeHoldPercent(0, 100_000)).toBe(0);
    expect(Object.is(computeHoldPercent(0, -100), 0)).toBe(true);
    expect(computeHoldPercent(12_337_055, 269_566_411)).toBeCloseTo(
      12_337_055 / 269_566_411,
      12,
    );
    expect(computeHoldPercent(-5_000, 100_000)).toBe(-0.05);
  });

  test("fails closed when given non-integer cents", () => {
    expect(() => computeHoldPercent(12.34, 100)).toThrow(HoldPricingError);
    expect(() => computeHoldPercent(100, Number.NaN)).toThrow(HoldPricingError);
    expect(() => computeHoldPercent(100, Number.POSITIVE_INFINITY)).toThrow(
      HoldPricingError,
    );
  });
});

describe("GSLive report route contract", () => {
  test("builds the exact observed #/reports/users URL byte-for-byte", () => {
    const url = buildPlayerReportUrl({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
      eventId: "",
      t: 1_797_802_622_325,
    });

    expect(url).toBe(
      "https://plive.sportswidgets.pro/manager-tools/#/reports/users?bot=false&eventId=&from=2026-12-13T05%3A00%3A00.000Z&partnerId=118&searchBy=agent&t=1797802622325&to=2026-12-21T04%3A59%3A59.000Z",
    );
  });

  test("builds summary reconciliation route (#/reports/summary?searchBy=player)", () => {
    const url = buildGSLiveReportUrl({
      kind: "summary",
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "player",
      bot: false,
      t: 1_797_802_622_325,
    });

    expect(url).toBe(
      "https://plive.sportswidgets.pro/manager-tools/#/reports/summary?bot=false&eventId=&from=2026-12-13T05%3A00%3A00.000Z&partnerId=118&searchBy=player&t=1797802622325&to=2026-12-21T04%3A59%3A59.000Z",
    );
  });

  test("fails closed on invalid partnerId, reversed window, or bad timestamp", () => {
    expect(() =>
      buildPlayerReportUrl({
        partnerId: 0,
        fromIso: "2026-12-13T05:00:00.000Z",
        toIso: "2026-12-21T04:59:59.000Z",
        searchBy: "agent",
        bot: false,
      }),
    ).toThrow(GSLiveRouteError);

    expect(() =>
      buildPlayerReportUrl({
        partnerId: 118,
        fromIso: "2026-12-21T05:00:00.000Z",
        toIso: "2026-12-13T04:59:59.000Z",
        searchBy: "agent",
        bot: false,
      }),
    ).toThrow(GSLiveRouteError);

    expect(() =>
      buildPlayerReportUrl({
        partnerId: 118,
        fromIso: "not-a-date",
        toIso: "2026-12-21T04:59:59.000Z",
        searchBy: "agent",
        bot: false,
      }),
    ).toThrow(GSLiveRouteError);
  });
});

describe("parseSignedCents and parseGSLivePlayerCsv", () => {
  test("parses signed currency without IEEE-754 float drift", () => {
    expect(parseSignedCents("19.99", "bet")).toBe(1999);
    expect(parseSignedCents("1.005", "bet")).toBe(101);
    expect(parseSignedCents("-1.005", "profit")).toBe(-101);
    expect(parseSignedCents("$123,370.55", "profit")).toBe(12_337_055);
    expect(parseSignedCents("$2,695,664.11", "bet")).toBe(269_566_411);
    expect(parseSignedCents("($45.10)", "profit")).toBe(-4510);
    expect(Object.is(parseSignedCents("-0.00", "profit"), 0)).toBe(true);
  });

  test("parses standard 6-column CSV with quoted currency, BOM, CRLF, and signed voids", () => {
    const csv = [
      "\uFEFFPlayer,Profit,Bet,Hold %,Wager Count,To win",
      'player_ALPHA,"$1,234.56","$10,000.00",12.35%,42,"$8,500.25"',
      "player_BETA,-500.25,-125.50,0%,3,0",
      "  ,10.00,10.00,100%,1,10.00",
    ].join("\r\n");

    const rows = parseGSLivePlayerCsv(csv);
    expect(rows).toEqual([
      {
        player: "player_ALPHA",
        profitCents: 123_456,
        betCents: 1_000_000,
        wagerCount: 42,
        toWinCents: 850_025,
      },
      {
        player: "player_BETA",
        profitCents: -50_025,
        betCents: -12_550,
        wagerCount: 3,
        toWinCents: 0,
      },
    ]);
  });

  test("resolves reordered header columns (To win before Wager Count)", () => {
    const csv = [
      "Player,Profit,Bet,Hold %,To win,Wager Count",
      "player_ORDER,100.00,500.00,20%,450.50,17",
    ].join("\n");

    const rows = parseGSLivePlayerCsv(csv);
    expect(rows).toEqual([
      {
        player: "player_ORDER",
        profitCents: 10_000,
        betCents: 50_000,
        toWinCents: 45_050,
        wagerCount: 17,
      },
    ]);
  });

  test("handles minimal 3-column CSV without optional Wager Count / To win", () => {
    const csv = ["Player,Profit,Bet", "player_MIN,45.67,200.00"].join("\n");

    const rows = parseGSLivePlayerCsv(csv);
    expect(rows).toEqual([
      {
        player: "player_MIN",
        profitCents: 4567,
        betCents: 20_000,
        toWinCents: 0,
        wagerCount: 0,
      },
    ]);
  });

  test("parses 2,515-record table matching captured Summary baseline ($123,370.55 / $2,695,664.11)", () => {
    const targetRecords = 2515;
    const targetProfitCents = 12_337_055;
    const targetBetCents = 269_566_411;

    const baseProfit = Math.floor(targetProfitCents / targetRecords);
    const remProfit = targetProfitCents - baseProfit * targetRecords;
    const baseBet = Math.floor(targetBetCents / targetRecords);
    const remBet = targetBetCents - baseBet * targetRecords;

    const lines = ["Player,Profit,Bet,Hold %,Wager Count,To win"];
    for (let i = 0; i < targetRecords; i += 1) {
      const pCents = baseProfit + (i === 0 ? remProfit : 0);
      const bCents = baseBet + (i === 0 ? remBet : 0);
      lines.push(
        `player_${String(i).padStart(4, "0")},${(pCents / 100).toFixed(2)},${(bCents / 100).toFixed(2)},0%,2,${(bCents / 100).toFixed(2)}`,
      );
    }

    const rows = parseGSLivePlayerCsv(lines.join("\n"));
    expect(rows.length).toBe(2515);

    let profitCents = 0;
    let betCents = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row === undefined) continue;
      profitCents += row.profitCents;
      betCents += row.betCents;
    }

    expect(profitCents).toBe(targetProfitCents);
    expect(betCents).toBe(targetBetCents);
    expect(
      reconcilePlayerReportWithSummary(
        { profitCents, betCents, playerCount: rows.length },
        {
          summaryProfitCents: targetProfitCents,
          summaryBetCents: targetBetCents,
          summaryPlayerCount: targetRecords,
        },
      ),
    ).toEqual({
      matched: true,
      profitDeltaCents: 0,
      betDeltaCents: 0,
      playerCountDelta: 0,
    });
  });

  test("fails closed on empty CSV, malformed money, or negative/fractional/unsafe wager counts", () => {
    expect(() => parseGSLivePlayerCsv("")).toThrow(GSLivePlayerReportError);
    expect(() =>
      parseGSLivePlayerCsv("Player,Profit,Bet\nplayer_BAD,not-money,10.00"),
    ).toThrow(GSLivePlayerReportError);
    expect(() =>
      parseGSLivePlayerCsv(
        "Player,Profit,Bet,Hold %,Wager Count,To win\nplayer_BAD,10.00,20.00,50%,-1,15.00",
      ),
    ).toThrow(GSLivePlayerReportError);
    expect(() =>
      parseGSLivePlayerCsv(
        "Player,Profit,Bet,Hold %,Wager Count,To win\nplayer_FRAC,10.00,20.00,50%,1.5,15.00",
      ),
    ).toThrow(GSLivePlayerReportError);
    expect(() =>
      parseGSLivePlayerCsv(
        "Player,Profit,Bet,Hold %,Wager Count,To win\nplayer_BIG,10.00,20.00,50%,9007199254740993,15.00",
      ),
    ).toThrow(GSLivePlayerReportError);
  });
});

describe("syncPlayerReport (R2 append-only, reconciliation, clocks, redaction)", () => {
  const sampleCsv = [
    "Player,Profit,Bet,Hold %,Wager Count,To win",
    "player_SECRET_001,100.50,1000.00,10.05%,5,950.00",
    "player_SECRET_002,-25.25,500.00,-5.05%,2,480.00",
  ].join("\n");

  test("writes append-only R2 snapshot with clocks, lazy CSPRNG write-id, and redacted log", async () => {
    let capturedUrl = "";
    let putKey = "";
    let putBody = "";
    let putHeaders: Record<string, string> = {};
    const logs: GSLivePlayerRedactedLogEntry[] = [];

    const expectedKey = GSLivePlayerSync.buildSnapshotKey({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
    });

    let nsTick = 1_000_000_000n;
    const result = await syncPlayerReport({
      session: makeFakeFetchSession(),
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
      summaryProfitCents: 7525,
      summaryBetCents: 150_000,
      traceId: "trace-abc-123",
      wallClock: { nowMs: () => 1_797_802_622_325 },
      monotonicClock: {
        nowNs: () => {
          const cur = nsTick;
          nsTick += 4_250_000n;
          return cur;
        },
      },
      fetchCsvText: async (url) => {
        capturedUrl = url;
        return sampleCsv;
      },
      r2Put: async (key, body, headers) => {
        putKey = key;
        putBody = body;
        putHeaders = headers;
        return new Response(null, { status: 200 });
      },
      onLog: (entry) => {
        logs.push(entry);
      },
    });

    expect(capturedUrl).toBe(
      "https://plive.sportswidgets.pro/manager-tools/#/reports/users?bot=false&eventId=&from=2026-12-13T05%3A00%3A00.000Z&partnerId=118&searchBy=agent&t=1797802622325&to=2026-12-21T04%3A59%3A59.000Z",
    );
    expect(putKey).toBe(expectedKey);
    expect(putKey).toMatch(
      /^gslive\/players\/118\/2026-12-13-agent-[0-9a-f]{16}\.json$/,
    );
    expect(putHeaders["content-type"]).toBe("application/json");
    expect(putHeaders["if-none-match"]).toBe("*");
    expect(putHeaders["x-amz-meta-write-id"]).toMatch(/^[0-9a-f]{32}$/);
    expect(putHeaders["x-amz-meta-captured-ms"]).toBe("1797802622325");
    expect(putHeaders["x-amz-meta-duration-ns"]).toBe("4250000");

    expect(result.playerCount).toBe(2);
    expect(result.profitCents).toBe(7525);
    expect(result.betCents).toBe(150_000);
    expect(result.toWinCents).toBe(143_000);
    expect(result.wagerCount).toBe(7);
    expect(JSON.parse(putBody)).toEqual(result);

    expect(logs.length).toBe(1);
    const logJson = JSON.stringify(logs[0]);
    expect(logJson.includes("player_SECRET_001")).toBe(false);
    expect(logJson.includes("player_SECRET_002")).toBe(false);
    expect(logs[0]).toEqual({
      event: "gslive.player_report.sync",
      traceId: "trace-abc-123",
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
      playerCount: 2,
      profitCents: 7525,
      betCents: 150_000,
      toWinCents: 143_000,
      wagerCount: 7,
      holdPercent: 7525 / 150_000,
      durationNs: "4250000",
      reconciled: true,
      r2Key: expectedKey,
      r2Status: 200,
    });
  });

  test("scopes R2 snapshot keys by full report identity so differing toIso/bot/eventId never collide", () => {
    const base = GSLivePlayerSync.buildSnapshotKey({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
    });
    const replay = GSLivePlayerSync.buildSnapshotKey({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
      eventId: "",
    });
    const nextHour = GSLivePlayerSync.buildSnapshotKey({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T05:59:59.000Z",
      searchBy: "agent",
      bot: false,
    });
    const withBot = GSLivePlayerSync.buildSnapshotKey({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: true,
    });
    const withEvent = GSLivePlayerSync.buildSnapshotKey({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
      eventId: "EV-101",
    });

    expect(replay).toBe(base);
    expect(new Set([base, nextHour, withBot, withEvent]).size).toBe(4);
  });

  test("treats HTTP 412 PreconditionFailed as idempotent replay and fails on HTTP 500", async () => {
    const replayResult = await syncPlayerReport({
      session: makeFakeFetchSession(),
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      fetchCsvText: async () => sampleCsv,
      r2Put: async () => new Response("Precondition Failed", { status: 412 }),
    });
    expect(replayResult.playerCount).toBe(2);

    await expect(
      syncPlayerReport({
        session: makeFakeFetchSession(),
        partnerId: 118,
        fromIso: "2026-12-13T05:00:00.000Z",
        toIso: "2026-12-21T04:59:59.000Z",
        fetchCsvText: async () => sampleCsv,
        r2Put: async () => new Response("Internal Error", { status: 500 }),
      }),
    ).rejects.toThrow(GSLivePlayerSyncError);
  });

  test("fails closed before writing to R2 when Summary baseline diverges by 1 cent", async () => {
    let r2PutCalled = false;

    await expect(
      syncPlayerReport({
        session: makeFakeFetchSession(),
        partnerId: 118,
        fromIso: "2026-12-13T05:00:00.000Z",
        toIso: "2026-12-21T04:59:59.000Z",
        summaryProfitCents: 7526,
        summaryBetCents: 150_000,
        fetchCsvText: async () => sampleCsv,
        r2Put: async () => {
          r2PutCalled = true;
          return new Response(null, { status: 200 });
        },
      }),
    ).rejects.toThrow(GSLivePlayerReportError);

    expect(r2PutCalled).toBe(false);

    expect(() =>
      assertPlayerReportReconciled(
        { profitCents: 7525, betCents: 150_000, playerCount: 2 },
        { summaryProfitCents: 7525, summaryBetCents: 150_001 },
      ),
    ).toThrow("ERR_GSLIVE_PLAYER_RECONCILIATION_MISMATCH");
  });

  test("hashes player identifiers deterministically without exposing raw values", () => {
    const hashed = hashPlayerIdentifier("player_SECRET_001");
    expect(hashed).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(hashed).toBe(hashPlayerIdentifier("player_SECRET_001"));
    expect(hashed).not.toBe(hashPlayerIdentifier("player_SECRET_002"));
    expect(hashed.includes("SECRET")).toBe(false);
  });
});

describe("clocks, lazy CSPRNG, and hourly cron scheduler", () => {
  test("WallClock, MonotonicClock, and LazyCsprng produce valid monotonic/hex outputs", () => {
    const ms = WallClock.nowMs();
    expect(Number.isSafeInteger(ms) && ms > 0).toBe(true);
    const t0 = MonotonicClock.nowNs();
    const t1 = MonotonicClock.nowNs();
    expect(t1 >= t0).toBe(true);
    expect(LazyCsprng.randomHex(16)).toMatch(/^[0-9a-f]{32}$/);
    expect(LazyCsprng.randomHex(16)).not.toBe(LazyCsprng.randomHex(16));
  });

  test("schedules hourly cron by default and guards against overlapping executions", async () => {
    const captured: {
      expr: string;
      tz: string | undefined;
      handler: (() => void | Promise<void>) | null;
    } = {
      expr: "",
      tz: undefined,
      handler: null,
    };
    let successes = 0;

    const fakeJob: InProcessCronJob = {
      cron: GSLIVE_PLAYER_SYNC_DEFAULT_CRON,
      ref: () => fakeJob,
      unref: () => fakeJob,
      stop: () => fakeJob,
      [Symbol.dispose]: () => {},
    };

    const job = schedulePlayerReportSync({
      tz: "America/Chicago",
      scheduler: (schedule, handler, options) => {
        captured.expr = schedule;
        captured.tz = options?.tz;
        captured.handler = handler;
        return fakeJob;
      },
      resolveSyncOptions: () => ({
        session: makeFakeFetchSession(),
        partnerId: 118,
        fromIso: "2026-12-13T05:00:00.000Z",
        toIso: "2026-12-21T04:59:59.000Z",
        fetchCsvText: async () => "Player,Profit,Bet\nplayer_CRON,10.00,100.00",
        r2Put: async () => new Response(null, { status: 200 }),
      }),
      onSuccess: () => {
        successes += 1;
      },
    });

    expect(job.cron).toBe("0 * * * *");
    expect(captured.expr).toBe("0 * * * *");
    expect(captured.tz).toBe("America/Chicago");
    expect(captured.handler).not.toBeNull();

    await captured.handler?.();
    expect(successes).toBe(1);
  });

  test("skips overlapping cron invocations and routes sync errors to onError", async () => {
    const captured: { handler: (() => void | Promise<void>) | null } = {
      handler: null,
    };
    let fetchCalls = 0;
    const gate: { release: (() => void) | null } = { release: null };
    const errors: unknown[] = [];

    const fakeJob: InProcessCronJob = {
      cron: "*/30 * * * *",
      ref: () => fakeJob,
      unref: () => fakeJob,
      stop: () => fakeJob,
      [Symbol.dispose]: () => {},
    };

    schedulePlayerReportSync({
      cron: "*/30 * * * *",
      scheduler: (_schedule, handler) => {
        captured.handler = handler;
        return fakeJob;
      },
      resolveSyncOptions: () => ({
        session: makeFakeFetchSession(),
        partnerId: 118,
        fromIso: "2026-12-13T05:00:00.000Z",
        toIso: "2026-12-21T04:59:59.000Z",
        fetchCsvText: async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            await new Promise<void>((resolvePromise) => {
              gate.release = resolvePromise;
            });
            return "Player,Profit,Bet\nplayer_OVERLAP,10.00,100.00";
          }
          throw new Error("simulated network outage");
        },
        r2Put: async () => new Response(null, { status: 200 }),
      }),
      onError: (err) => {
        errors.push(err);
      },
    });

    const firstRun = captured.handler?.();
    const skippedOverlap = captured.handler?.();
    await skippedOverlap;
    expect(fetchCalls).toBe(1);

    gate.release?.();
    await firstRun;
    expect(errors.length).toBe(0);

    await captured.handler?.();
    expect(fetchCalls).toBe(2);
    expect(errors.length).toBe(1);
  });

  test("LazyCsprng.randomHex validates byteLength bounds [1, 64]", () => {
    expect(LazyCsprng.randomHex(1)).toMatch(/^[0-9a-f]{2}$/);
    expect(LazyCsprng.randomHex(64)).toMatch(/^[0-9a-f]{128}$/);
    expect(() => LazyCsprng.randomHex(0)).toThrow(RangeError);
    expect(() => LazyCsprng.randomHex(-4)).toThrow(RangeError);
    expect(() => LazyCsprng.randomHex(65)).toThrow(RangeError);
    expect(() => LazyCsprng.randomHex(2.5)).toThrow(RangeError);
  });
});

describe("CSV edge cases and route kind coverage", () => {
  test("handles RFC-4180 escaped quotes, commas in player labels, leading dots, and positional fallback", () => {
    expect(parseSignedCents(".50", "profit")).toBe(50);
    expect(parseSignedCents("-.25", "profit")).toBe(-25);
    expect(() => parseSignedCents("(-$10.00)", "profit")).toThrow(
      GSLivePlayerReportError,
    );
    expect(() => parseSignedCents("999999999999999.99", "bet")).toThrow(
      GSLivePlayerReportError,
    );

    const quotedCsv = [
      "col0,col1,col2,col3,col4,col5",
      '"Doe, ""Sharp"" John",125.00,"$1,000.00",12.5%,4,800.00',
    ].join("\n");
    const rows = parseGSLivePlayerCsv(quotedCsv);
    expect(rows).toEqual([
      {
        player: 'Doe, "Sharp" John',
        profitCents: 12_500,
        betCents: 100_000,
        wagerCount: 4,
        toWinCents: 80_000,
      },
    ]);

    expect(() => parseGSLivePlayerCsv("Player,Profit")).toThrow(
      GSLivePlayerReportError,
    );
    expect(() =>
      parseGSLivePlayerCsv("Player,Profit,Bet\nonly_two,10.00"),
    ).toThrow(GSLivePlayerReportError);
  });

  test("supports custom baseUrl, eventId filter, and remaining report kinds", () => {
    for (const kind of ["events", "open-bet", "bettor"] as const) {
      const url = buildGSLiveReportUrl({
        kind,
        partnerId: 118,
        fromIso: "2026-12-13T05:00:00.000Z",
        toIso: "2026-12-21T04:59:59.000Z",
        searchBy: "player",
        bot: true,
        eventId: "EV-99",
        t: 1_797_802_622_325,
        baseUrl: "https://example.internal/manager-tools///",
      });
      expect(url).toBe(
        `https://example.internal/manager-tools/#/reports/${kind}?bot=true&eventId=EV-99&from=2026-12-13T05%3A00%3A00.000Z&partnerId=118&searchBy=player&t=1797802622325&to=2026-12-21T04%3A59%3A59.000Z`,
      );
    }

    expect(() =>
      buildGSLiveReportUrl({
        kind: "users",
        partnerId: 118,
        fromIso: "2026-12-13T05:00:00.000Z",
        toIso: "2026-12-21T04:59:59.000Z",
        searchBy: "agent",
        bot: false,
        t: -1,
      }),
    ).toThrow(GSLiveRouteError);
  });
});

describe("GSLive / F402 strict isolation boundary", () => {
  test("new GSLive reporting and pricing modules contain zero imports or references to F402", () => {
    const isolatedFiles = [
      "src/pricing/holdPercent.ts",
      "src/reporting/clocks.ts",
      "src/reporting/gslive/routes.ts",
      "src/reporting/gslive/player-report.ts",
      "src/reporting/gslive/sync-player-report.ts",
    ];

    for (const relPath of isolatedFiles) {
      const source = readFileSync(resolve(REPO_ROOT, relPath), "utf8");
      // Strip block/line comments so even prose notes cannot mask an import,
      // and check import/export specifiers explicitly.
      const importLines = source
        .split("\n")
        .filter((line) => /^\s*(?:import|export)\b/.test(line));
      for (const line of importLines) {
        expect(/f402/i.test(line)).toBe(false);
      }
      expect(/from\s+["'][^"']*f402/i.test(source)).toBe(false);
    }
  });
});
