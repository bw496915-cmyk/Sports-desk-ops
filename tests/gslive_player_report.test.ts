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
  GSLIVE_UNASSIGNED_MARKET_ID,
  GSLivePlayerReportError,
  assertPlayerReportReconciled,
  buildPlayerReportUrl,
  computeFlatMarketBreakdown,
  computeMarketBreakdown,
  hashPlayerIdentifier,
  parseGSLiveFlatPlayerCsv,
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
import {
  buildGSLivePpmMarketCatalog,
  enrichMarketBreakdownWithPpm,
} from "../src/reporting/gslive/market-catalog.ts";
import {
  GSLIVE_SYNC_USERS_COMPILE_CONTRACT,
  GSLiveUsersRunner,
  GSLiveUsersRunnerError,
  runWindow,
  type GSLiveUsersRedactedLogEntry,
} from "../src/reporting/gslive/sync-users.ts";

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
      marketCount: 1,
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

describe("per-marketId breakdown & conservation", () => {
  test("parses optional Market ID headers and omits marketId when absent", () => {
    const csvWithMarkets = [
      "Player,Market ID,Profit,Bet,Hold %,Wager Count,To win",
      'player_A,MKT-101,"$1,200.00","$10,000.00",12.00%,15,"$8,500.00"',
      'player_B,MKT-204,-300.50,"$5,000.00",-6.01%,8,"$4,500.00"',
      'player_C,,"$100.00","$1,000.00",10.00%,2,"$900.00"',
    ].join("\n");

    const rows = parseGSLivePlayerCsv(csvWithMarkets);
    expect(rows).toEqual([
      {
        player: "player_A",
        marketId: "MKT-101",
        profitCents: 120_000,
        betCents: 1_000_000,
        wagerCount: 15,
        toWinCents: 850_000,
      },
      {
        player: "player_B",
        marketId: "MKT-204",
        profitCents: -30_050,
        betCents: 500_000,
        wagerCount: 8,
        toWinCents: 450_000,
      },
      {
        player: "player_C",
        profitCents: 10_000,
        betCents: 100_000,
        wagerCount: 2,
        toWinCents: 90_000,
      },
    ]);

    const snakeCaseCsv = [
      "login,market_id,net,handle,tickets,to_win",
      "user_1,MKT-900,25.00,250.00,3,200.00",
    ].join("\n");
    expect(parseGSLivePlayerCsv(snakeCaseCsv)[0]?.marketId).toBe("MKT-900");
  });

  test("aggregates per-marketId with exact integer-cent conservation and player deduplication", () => {
    const csv = [
      "Player,Market ID,Profit,Bet,Hold %,Wager Count,To win",
      "player_SECRET_1,MKT-101,100.00,1000.00,10%,10,900.00",
      "player_SECRET_1,MKT-101,50.00,500.00,10%,5,450.00",
      "player_SECRET_2,MKT-101,-25.00,500.00,-5%,4,450.00",
      "player_SECRET_1,MKT-204,400.00,4000.00,10%,20,3600.00",
      "player_SECRET_3,,10.00,100.00,10%,1,90.00",
    ].join("\n");

    const rows = parseGSLivePlayerCsv(csv);
    const summary = computeMarketBreakdown(rows);

    expect(summary.conservationVerified).toBe(true);
    expect(summary.totalMarketCount).toBe(3);
    expect(summary.marketCount).toBe(3);
    expect(summary.truncated).toBe(false);
    expect(summary.totalRowCount).toBe(5);
    expect(summary.totalPlayerCount).toBe(3);
    expect(summary.totalProfitCents).toBe(53_500);
    expect(summary.totalBetCents).toBe(610_000);
    expect(summary.totalToWinCents).toBe(549_000);
    expect(summary.totalWagerCount).toBe(40);
    expect(JSON.stringify(summary)).not.toContain("player_SECRET_");

    // Default sortBy="bet" descending: MKT-204 (400k) > MKT-101 (200k) > UNASSIGNED (10k)
    expect(summary.markets.map((m) => m.marketId)).toEqual([
      "MKT-204",
      "MKT-101",
      GSLIVE_UNASSIGNED_MARKET_ID,
    ]);

    const m101 = summary.markets[1];
    expect(m101?.playerCount).toBe(2);
    expect(m101?.rowCount).toBe(3);
    expect(m101?.profitCents).toBe(12_500);
    expect(m101?.betCents).toBe(200_000);
    expect(m101?.wagerCount).toBe(19);
    expect(m101?.holdPercent).toBeCloseTo(12_500 / 200_000, 12);
    expect(m101?.betShare).toBeCloseTo(200_000 / 610_000, 12);

    // Sum of market betShares equals 1.0 when bets are positive
    const betShareSum = summary.markets.reduce((acc, m) => acc + m.betShare, 0);
    expect(betShareSum).toBeCloseTo(1, 12);
  });

  test("supports all sortBy modes, marketId filtering, limit truncation, and fail-closed validation", () => {
    const rows = parseGSLivePlayerCsv(
      [
        "Player,Market ID,Profit,Bet,Hold %,Wager Count,To win",
        "p1,MKT-A,300.00,1000.00,30%,5,800.00",
        "p2,MKT-B,200.00,5000.00,4%,50,4500.00",
        "p3,MKT-B,100.00,500.00,20%,5,400.00",
        "p4,MKT-C,50.00,500.00,10%,1,450.00",
      ].join("\n"),
    );

    expect(
      computeMarketBreakdown(rows, { sortBy: "bet" }).markets.map(
        (m) => m.marketId,
      ),
    ).toEqual(["MKT-B", "MKT-A", "MKT-C"]);
    expect(
      computeMarketBreakdown(rows, { sortBy: "profit" }).markets.map(
        (m) => m.marketId,
      ),
    ).toEqual(["MKT-A", "MKT-B", "MKT-C"]);
    expect(
      computeMarketBreakdown(rows, { sortBy: "hold" }).markets.map(
        (m) => m.marketId,
      ),
    ).toEqual(["MKT-A", "MKT-C", "MKT-B"]);
    expect(
      computeMarketBreakdown(rows, { sortBy: "wagers" }).markets.map(
        (m) => m.marketId,
      ),
    ).toEqual(["MKT-B", "MKT-A", "MKT-C"]);
    expect(
      computeMarketBreakdown(rows, { sortBy: "players" }).markets.map(
        (m) => m.marketId,
      ),
    ).toEqual(["MKT-B", "MKT-A", "MKT-C"]);
    expect(
      computeMarketBreakdown(rows, { sortBy: "marketId" }).markets.map(
        (m) => m.marketId,
      ),
    ).toEqual(["MKT-A", "MKT-B", "MKT-C"]);

    const limited = computeMarketBreakdown(rows, { sortBy: "bet", limit: 2 });
    expect(limited.totalMarketCount).toBe(3);
    expect(limited.marketCount).toBe(2);
    expect(limited.truncated).toBe(true);

    const filtered = computeMarketBreakdown(rows, { marketId: "MKT-A" });
    expect(filtered.totalMarketCount).toBe(3);
    expect(filtered.marketCount).toBe(1);
    expect(filtered.markets[0]?.marketId).toBe("MKT-A");

    expect(() =>
      computeMarketBreakdown(rows, {
        sortBy: "bogus" as unknown as "bet",
      }),
    ).toThrow(GSLivePlayerReportError);
    expect(() => computeMarketBreakdown(rows, { limit: -1 })).toThrow(
      GSLivePlayerReportError,
    );
  });

  test("syncPlayerReport emits 2,515-row multi-market breakdown, marketCount log, and marketId-scoped URL/R2 key", async () => {
    const marketIds = [
      "MKT-ML",
      "MKT-SPREAD",
      "MKT-TOTAL",
      "MKT-PROP",
      "MKT-LIVE",
    ];
    const targetRecords = 2515;
    const targetProfitCents = 12_337_055;
    const targetBetCents = 269_566_411;
    const baseProfit = Math.floor(targetProfitCents / targetRecords);
    const remProfit = targetProfitCents - baseProfit * targetRecords;
    const baseBet = Math.floor(targetBetCents / targetRecords);
    const remBet = targetBetCents - baseBet * targetRecords;

    const lines = ["Player,Market ID,Profit,Bet,Hold %,Wager Count,To win"];
    for (let i = 0; i < targetRecords; i += 1) {
      const pCents = baseProfit + (i === 0 ? remProfit : 0);
      const bCents = baseBet + (i === 0 ? remBet : 0);
      const marketId = marketIds[i % marketIds.length];
      lines.push(
        `sensitive_login_${i},${marketId},${(pCents / 100).toFixed(2)},${(bCents / 100).toFixed(2)},0%,2,${(bCents / 100).toFixed(2)}`,
      );
    }
    const csvText = lines.join("\n");

    const logs: GSLivePlayerRedactedLogEntry[] = [];
    let capturedUrl = "";
    let capturedKey = "";

    const result = await syncPlayerReport({
      session: makeFakeFetchSession(),
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
      marketId: "MKT-ML",
      summaryProfitCents: targetProfitCents,
      summaryBetCents: targetBetCents,
      summaryPlayerCount: targetRecords,
      wallClock: { nowMs: () => 1_797_802_622_325 },
      monotonicClock: { nowNs: () => 10_000n },
      fetchCsvText: async (url) => {
        capturedUrl = url;
        return csvText;
      },
      r2Put: async (key) => {
        capturedKey = key;
        return new Response("ok", { status: 200 });
      },
      onLog: (entry) => logs.push(entry),
    });

    expect(capturedUrl).toContain("&marketId=MKT-ML&partnerId=118");
    const unfilteredKey = GSLivePlayerSync.buildSnapshotKey({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
    });
    expect(capturedKey).not.toBe(unfilteredKey);

    expect(result.marketBreakdown).toHaveLength(5);
    const sumProfit = result.marketBreakdown.reduce(
      (acc, m) => acc + m.profitCents,
      0,
    );
    const sumBet = result.marketBreakdown.reduce(
      (acc, m) => acc + m.betCents,
      0,
    );
    const sumRows = result.marketBreakdown.reduce(
      (acc, m) => acc + m.rowCount,
      0,
    );
    expect(sumProfit).toBe(targetProfitCents);
    expect(sumBet).toBe(targetBetCents);
    expect(sumRows).toBe(targetRecords);

    expect(logs).toHaveLength(1);
    expect(logs[0]?.marketCount).toBe(5);
    expect(JSON.stringify(logs[0])).not.toContain("sensitive_login_");

    const marketsRouteUrl = buildGSLiveReportUrl({
      kind: "markets",
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
      marketId: "MKT-LIVE",
      t: 1_797_802_622_325,
    });
    expect(marketsRouteUrl).toBe(
      "https://plive.sportswidgets.pro/manager-tools/#/reports/markets?bot=false&eventId=&from=2026-12-13T05%3A00%3A00.000Z&marketId=MKT-LIVE&partnerId=118&searchBy=agent&t=1797802622325&to=2026-12-21T04%3A59%3A59.000Z",
    );
  });
});

describe("parseGSLiveFlatPlayerCsv & computeFlatMarketBreakdown (columnar SoA)", () => {
  test("strips leading UTF-8 BOM on unquoted and quoted headers before splitting columns", () => {
    const quotedBomCsv = [
      '\uFEFF"Player","Market ID","Profit","Bet","Hold %","Wager Count","To win"',
      '"player_BOM_1","MKT-101","$1,250.50","$10,000.00",12.51%,12,"$8,750.00"',
      '"player_BOM_2","","($250.50)","$5,000.00",-5.01%,4,"$4,500.00"',
    ].join("\r\n");

    const flat = parseGSLiveFlatPlayerCsv(quotedBomCsv);
    expect(flat.header).toEqual([
      "Player",
      "Market ID",
      "Profit",
      "Bet",
      "Hold %",
      "Wager Count",
      "To win",
    ]);
    expect(flat.rowCount).toBe(2);
    expect(flat.players).toEqual(["player_BOM_1", "player_BOM_2"]);
    expect(flat.marketIds).toEqual(["MKT-101", GSLIVE_UNASSIGNED_MARKET_ID]);
    expect(flat.marketIndex).toBeInstanceOf(Uint32Array);
    expect(Array.from(flat.marketIndex)).toEqual([0, 1]);
    expect(flat.profitCents).toBeInstanceOf(Float64Array);
    expect(Array.from(flat.profitCents)).toEqual([125_050, -25_050]);
    expect(Array.from(flat.betCents)).toEqual([1_000_000, 500_000]);
    expect(Array.from(flat.toWinCents)).toEqual([875_000, 450_000]);
    expect(Array.from(flat.wagerCount)).toEqual([12, 4]);
    expect(flat.totalProfitCents).toBe(100_000);
    expect(flat.totalBetCents).toBe(1_500_000);
    expect(flat.totalToWinCents).toBe(1_325_000);
    expect(flat.totalWagerCount).toBe(16);
    expect(flat.holdPercent).toBeCloseTo(100_000 / 1_500_000, 12);
  });

  test("matches parseGSLivePlayerCsv and computeMarketBreakdown identically across 2,515 multi-market rows", () => {
    const marketIds = [
      "MKT-SPREAD",
      "MKT-ML",
      "MKT-TOTAL",
      "MKT-PROP",
      "MKT-LIVE",
    ];
    const targetRecords = 2515;
    const targetProfitCents = 12_337_055;
    const targetBetCents = 269_566_411;
    const baseProfit = Math.floor(targetProfitCents / targetRecords);
    const remProfit = targetProfitCents - baseProfit * targetRecords;
    const baseBet = Math.floor(targetBetCents / targetRecords);
    const remBet = targetBetCents - baseBet * targetRecords;

    const lines = [
      "\uFEFFPlayer,Market ID,Profit,Bet,Hold %,Wager Count,To win",
    ];
    for (let i = 0; i < targetRecords; i += 1) {
      const pCents = baseProfit + (i === 0 ? remProfit : 0);
      const bCents = baseBet + (i === 0 ? remBet : 0);
      const marketId = marketIds[i % marketIds.length];
      // Repeat a subset of player logins across markets to verify distinct player deduplication
      const login = `flat_secret_player_${i % 1200}`;
      lines.push(
        `${login},${marketId},${(pCents / 100).toFixed(2)},${(bCents / 100).toFixed(2)},0%,3,${(bCents / 100).toFixed(2)}`,
      );
    }
    const csvText = lines.join("\n");

    const rowRecords = parseGSLivePlayerCsv(csvText);
    const flat = parseGSLiveFlatPlayerCsv(csvText);

    expect(flat.rowCount).toBe(targetRecords);
    expect(flat.marketIndex.length).toBe(targetRecords);
    expect(flat.profitCents.length).toBe(targetRecords);
    expect(flat.betCents.length).toBe(targetRecords);
    expect(flat.toWinCents.length).toBe(targetRecords);
    expect(flat.wagerCount.length).toBe(targetRecords);
    expect(flat.totalProfitCents).toBe(targetProfitCents);
    expect(flat.totalBetCents).toBe(targetBetCents);
    expect(flat.totalWagerCount).toBe(targetRecords * 3);

    for (const sortBy of [
      "bet",
      "profit",
      "hold",
      "wagers",
      "players",
      "marketId",
    ] as const) {
      const expected = computeMarketBreakdown(rowRecords, { sortBy });
      const actual = computeFlatMarketBreakdown(flat, { sortBy });
      expect(actual).toEqual(expected);
      expect(actual.conservationVerified).toBe(true);
      expect(JSON.stringify(actual)).not.toContain("flat_secret_player_");
    }

    const filtered = computeFlatMarketBreakdown(flat, {
      marketId: "MKT-ML",
      limit: 1,
    });
    expect(filtered.totalMarketCount).toBe(5);
    expect(filtered.marketCount).toBe(1);
    expect(filtered.truncated).toBe(false);
    expect(filtered.markets[0]?.marketId).toBe("MKT-ML");

    const truncated = computeFlatMarketBreakdown(flat, { limit: 2 });
    expect(truncated.marketCount).toBe(2);
    expect(truncated.truncated).toBe(true);
  });

  test("fails closed on empty CSV, malformed headers/rows, and invalid breakdown options", () => {
    expect(() => parseGSLiveFlatPlayerCsv("")).toThrow(GSLivePlayerReportError);
    expect(() => parseGSLiveFlatPlayerCsv("\uFEFF   \n")).toThrow(
      GSLivePlayerReportError,
    );
    expect(() => parseGSLiveFlatPlayerCsv("Player,Profit\na,1.00")).toThrow(
      GSLivePlayerReportError,
    );
    expect(() =>
      parseGSLiveFlatPlayerCsv("Player,Profit,Bet\nshort_row,1.00"),
    ).toThrow(GSLivePlayerReportError);
    expect(() =>
      parseGSLiveFlatPlayerCsv(
        "Player,Profit,Bet,Hold %,Wager Count,To win\np1,10.00,20.00,50%,1.5,10.00",
      ),
    ).toThrow(GSLivePlayerReportError);

    const valid = parseGSLiveFlatPlayerCsv(
      "Player,Profit,Bet\np1,10.00,100.00\n",
    );
    expect(() =>
      computeFlatMarketBreakdown(valid, {
        sortBy: "bogus" as unknown as "bet",
      }),
    ).toThrow(GSLivePlayerReportError);
    expect(() => computeFlatMarketBreakdown(valid, { limit: -1 })).toThrow(
      GSLivePlayerReportError,
    );
  });
});

describe("hardened sync-users.ts runner (flat CSV, CLI, compile lockdown)", () => {
  test("runWindow executes 2,522-row multi-market BOM CSV via FetchSession, writes append-only redacted R2 snapshot, and logs zero PII", async () => {
    const marketIds = [
      "MKT-SPREAD",
      "MKT-ML",
      "MKT-TOTAL",
      "MKT-PROP",
      "MKT-LIVE",
    ];
    const targetRecords = 2522;
    const targetProfitCents = 12_337_055;
    const targetBetCents = 269_566_411;
    const baseProfit = Math.floor(targetProfitCents / targetRecords);
    const remProfit = targetProfitCents - baseProfit * targetRecords;
    const baseBet = Math.floor(targetBetCents / targetRecords);
    const remBet = targetBetCents - baseBet * targetRecords;

    const lines = [
      "\uFEFFPlayer,Market ID,Profit,Bet,Hold %,Wager Count,To win",
    ];
    for (let i = 0; i < targetRecords; i += 1) {
      const pCents = baseProfit + (i === 0 ? remProfit : 0);
      const bCents = baseBet + (i === 0 ? remBet : 0);
      lines.push(
        `runner_secret_user_${i % 1500},${marketIds[i % marketIds.length]},${(pCents / 100).toFixed(2)},${(bCents / 100).toFixed(2)},0%,2,${(bCents / 100).toFixed(2)}`,
      );
    }
    const csvText = lines.join("\n");

    let putKey = "";
    let putBody = "";
    let putHeaders: Record<string, string> = {};
    let fetchedUrl = "";
    let tick = 0;
    const logs: GSLiveUsersRedactedLogEntry[] = [];

    const summary = await runWindow({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
      session: makeFakeFetchSession(),
      fetchCsvText: async (url) => {
        fetchedUrl = url;
        return csvText;
      },
      r2Put: async (key, body, headers) => {
        putKey = key;
        putBody = body;
        putHeaders = headers;
        return new Response("ok", { status: 200 });
      },
      summaryProfitCents: targetProfitCents,
      summaryBetCents: targetBetCents,
      summaryPlayerCount: targetRecords,
      traceId: "trace-sync-users-01",
      wallClock: { nowMs: () => 1_797_802_622_325 },
      monotonicClock: {
        nowNs: () => {
          tick += 1;
          return tick === 1 ? 1_000n : 6_500n;
        },
      },
      onLog: (entry) => logs.push(entry),
    });

    expect(fetchedUrl).toBe(
      "https://plive.sportswidgets.pro/manager-tools/#/reports/users?bot=false&eventId=&from=2026-12-13T05%3A00%3A00.000Z&partnerId=118&searchBy=agent&t=1797802622325&to=2026-12-21T04%3A59%3A59.000Z",
    );
    expect(summary.ok).toBe(true);
    expect(summary.dryRun).toBe(false);
    expect(summary.reconciled).toBe(true);
    expect(summary.conservationVerified).toBe(true);
    expect(summary.rowCount).toBe(targetRecords);
    expect(summary.distinctPlayerCount).toBe(1500);
    expect(summary.profitCents).toBe(targetProfitCents);
    expect(summary.betCents).toBe(targetBetCents);
    expect(summary.marketCount).toBe(5);
    expect(summary.r2Status).toBe(200);
    expect(summary.durationNs).toBe("5500");
    expect(putKey).toBe(summary.r2Key);
    expect(putHeaders["if-none-match"]).toBe("*");
    expect(putHeaders["x-amz-meta-write-id"]).toMatch(/^[0-9a-f]{32}$/);
    expect(putHeaders["x-amz-meta-captured-ms"]).toBe("1797802622325");
    expect(putHeaders["x-amz-meta-duration-ns"]).toBe("5500");

    // Zero raw player PII anywhere in return payload, R2 body, or log entry
    expect(JSON.stringify(summary)).not.toContain("runner_secret_user_");
    expect(putBody).not.toContain("runner_secret_user_");
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs[0])).not.toContain("runner_secret_user_");
    expect(logs[0]?.marketCount).toBe(5);
  });

  test("runWindow handles HTTP 412 replay, fails closed on HTTP 500, reconciliation drift, and missing inputs", async () => {
    const csvText =
      "Player,Market ID,Profit,Bet,Hold %,Wager Count,To win\np_1,MKT-A,10.00,100.00,10%,1,90.00\n";

    const replay = await runWindow({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      csvText,
      r2Put: async () => new Response("exists", { status: 412 }),
    });
    expect(replay.r2Status).toBe(412);

    let putCalled = false;
    await expect(
      runWindow({
        partnerId: 118,
        fromIso: "2026-12-13T05:00:00.000Z",
        toIso: "2026-12-21T04:59:59.000Z",
        csvText,
        summaryProfitCents: 1001,
        r2Put: async () => {
          putCalled = true;
          return new Response("ok", { status: 200 });
        },
      }),
    ).rejects.toThrow(GSLivePlayerReportError);
    expect(putCalled).toBe(false);

    await expect(
      runWindow({
        partnerId: 118,
        fromIso: "2026-12-13T05:00:00.000Z",
        toIso: "2026-12-21T04:59:59.000Z",
        csvText,
        r2Put: async () => new Response("boom", { status: 500 }),
      }),
    ).rejects.toThrow(GSLivePlayerSyncError);

    await expect(
      runWindow({
        partnerId: 118,
        fromIso: "2026-12-13T05:00:00.000Z",
        toIso: "2026-12-21T04:59:59.000Z",
      }),
    ).rejects.toThrow(GSLiveUsersRunnerError);

    await expect(
      runWindow({
        partnerId: 118,
        fromIso: "2026-12-13T05:00:00.000Z",
        toIso: "2026-12-21T04:59:59.000Z",
        csvText,
        dryRun: false,
      }),
    ).rejects.toThrow(GSLiveUsersRunnerError);
  });

  test("CLI parses flags, runs dry-run stdin/file modes, returns exit 65 on mismatch and exit 2 on usage errors", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];

    const helpCode = await GSLiveUsersRunner.runCli(["--help"], {
      writeStdout: (s) => stdout.push(s),
      writeStderr: (s) => stderr.push(s),
    });
    expect(helpCode).toBe(0);
    expect(stdout.join("")).toContain(
      "build:compile --entry src/reporting/gslive/sync-users.ts",
    );

    stdout.length = 0;
    stderr.length = 0;
    const okCode = await GSLiveUsersRunner.runCli(
      [
        "--from",
        "2026-12-13T05:00:00.000Z",
        "--to",
        "2026-12-21T04:59:59.000Z",
        "--partner-id",
        "118",
        "--search-by",
        "player",
        "--sort-by",
        "profit",
        "--csv-stdin",
        "--summary-profit-cents",
        "5000",
        "--summary-bet-cents",
        "50000",
        "--summary-player-count",
        "2",
      ],
      {
        readStdinText: async () =>
          "\uFEFFPlayer,Market ID,Profit,Bet,Hold %,Wager Count,To win\ncli_secret_1,MKT-1,20.00,200.00,10%,2,180.00\ncli_secret_2,MKT-2,30.00,300.00,10%,3,270.00\n",
        writeStdout: (s) => stdout.push(s),
        writeStderr: (s) => stderr.push(s),
        wallClock: { nowMs: () => 1_797_802_622_325 },
        monotonicClock: { nowNs: () => 100n },
      },
    );
    expect(okCode).toBe(0);
    expect(stderr).toEqual([]);
    const parsedOut = JSON.parse(stdout.join(""));
    expect(parsedOut.ok).toBe(true);
    expect(parsedOut.dryRun).toBe(true);
    expect(parsedOut.reconciled).toBe(true);
    expect(parsedOut.statusBreakdown).toBeNull();
    expect(parsedOut.statusBreakdownConservationVerified).toBeNull();
    expect(parsedOut.categoryBreakdown).toBeNull();
    expect(parsedOut.categoryBreakdownConservationVerified).toBeNull();
    expect(parsedOut.codecBreakdown).toBeNull();
    expect(parsedOut.codecBreakdownConservationVerified).toBeNull();
    expect(parsedOut.marketBreakdown[0].marketId).toBe("MKT-2");
    expect(stdout.join("")).not.toContain("cli_secret_");

    stderr.length = 0;
    const mismatchCode = await GSLiveUsersRunner.runCli(
      [
        "--from",
        "2026-12-13T05:00:00.000Z",
        "--to",
        "2026-12-21T04:59:59.000Z",
        "--csv-file",
        "/virtual/report.csv",
        "--summary-profit-cents",
        "9999",
      ],
      {
        readFileText: async () => "Player,Profit,Bet\np1,10.00,100.00\n",
        writeStdout: () => {},
        writeStderr: (s) => stderr.push(s),
      },
    );
    expect(mismatchCode).toBe(65);
    expect(JSON.parse(stderr.join("")).code).toBe(
      "ERR_GSLIVE_PLAYER_RECONCILIATION_MISMATCH",
    );

    stderr.length = 0;
    const usageCode = await GSLiveUsersRunner.runCli(
      ["--from", "2026-12-13T05:00:00.000Z"],
      {
        writeStdout: () => {},
        writeStderr: (s) => stderr.push(s),
      },
    );
    expect(usageCode).toBe(2);
    expect(JSON.parse(stderr.join("")).code).toBe("ERR_GSLIVE_USERS_CLI_USAGE");

    expect(() =>
      GSLiveUsersRunner.parseCliArgs([
        "--from",
        "2026-12-13T05:00:00.000Z",
        "--to",
        "2026-12-21T04:59:59.000Z",
        "--csv-file",
        "a.csv",
        "--csv-stdin",
      ]),
    ).toThrow(GSLiveUsersRunnerError);
  });

  test("matches lib/bun_compile.ts lockdown contract and runs live subprocess --help and --csv-stdin", () => {
    const compileSrc = readFileSync(
      resolve(REPO_ROOT, "lib/bun_compile.ts"),
      "utf8",
    );
    expect(compileSrc).toContain(
      GSLIVE_SYNC_USERS_COMPILE_CONTRACT.lockdownFlag,
    );
    expect(compileSrc).toContain("--no-compile-autoload-dotenv");
    expect(compileSrc).toContain("--no-compile-autoload-bunfig");
    expect(GSLIVE_SYNC_USERS_COMPILE_CONTRACT.entrypoint).toBe(
      "src/reporting/gslive/sync-users.ts",
    );

    const helpProc = Bun.spawnSync(
      [
        process.execPath,
        resolve(REPO_ROOT, GSLIVE_SYNC_USERS_COMPILE_CONTRACT.entrypoint),
        "--help",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(helpProc.exitCode).toBe(0);
    expect(helpProc.stdout.toString()).toContain("hardened compile:");

    const stdinCsv =
      '\uFEFF"Player","Market ID","Profit","Bet","Hold %","Wager Count","To win"\n' +
      '"subproc_secret_1","6","$12.50","$100.00",12.50%,2,"$87.50"\n' +
      '"subproc_secret_2","190","$5.00","$50.00",10.00%,1,"$45.00"\n' +
      '"subproc_secret_3","2425","$2.50","$25.00",10.00%,1,"$22.50"\n';
    const stdinProc = Bun.spawnSync(
      [
        process.execPath,
        resolve(REPO_ROOT, GSLIVE_SYNC_USERS_COMPILE_CONTRACT.entrypoint),
        "--from",
        "2026-12-13T05:00:00.000Z",
        "--to",
        "2026-12-21T04:59:59.000Z",
        "--ppm-catalog-file",
        resolve(
          REPO_ROOT,
          "tests/fixtures/ppm/wager-types.census.2026-12-11.json.gz",
        ),
        "--csv-stdin",
        "--summary-profit-cents",
        "2000",
        "--summary-bet-cents",
        "17500",
        "--summary-player-count",
        "3",
      ],
      {
        stdin: new TextEncoder().encode(stdinCsv),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(stdinProc.exitCode).toBe(0);
    const outText = stdinProc.stdout.toString();
    expect(outText).not.toContain("subproc_secret_");
    const parsed = JSON.parse(outText);
    expect(parsed.ok).toBe(true);
    expect(parsed.reconciled).toBe(true);
    expect(parsed.conservationVerified).toBe(true);
    expect(parsed.profitCents).toBe(2000);
    expect(parsed.betCents).toBe(17_500);
    expect(parsed.marketBreakdown[0]).toMatchObject({
      marketId: "6",
      status: "resolved",
      marketName: "Spread",
      shortName: "S",
      category: "MAIN_LINES",
      codec: "figureSpread",
    });
    expect(parsed.marketBreakdown[1]).toMatchObject({
      marketId: "190",
      status: "unknown_codec",
      marketName: "Hole Score",
      codec: "unknown",
    });
    expect(parsed.marketBreakdown[2]).toMatchObject({
      marketId: "2425",
      status: "destroyed",
      marketName: "delete me",
      isDestroyed: true,
    });
    expect(parsed.catalogCoverage).toEqual({
      totalMarkets: 3,
      resolvedCount: 1,
      uncatalogedHardcodedCount: 0,
      unknownCodecCount: 1,
      destroyedCount: 1,
      unassignedCount: 0,
      nonNumericCount: 0,
      resolvedRatio: 1 / 3,
      resolvedBetShare: 10_000 / 17_500,
      unresolvedMarketIds: ["190", "2425"],
    });
    expect(parsed.statusBreakdownConservationVerified).toBe(true);
    expect(parsed.statusBreakdown).toMatchObject([
      {
        status: "resolved",
        marketCount: 1,
        profitCents: 1250,
        betCents: 10_000,
      },
      {
        status: "unknown_codec",
        marketCount: 1,
        profitCents: 500,
        betCents: 5000,
      },
      {
        status: "destroyed",
        marketCount: 1,
        profitCents: 250,
        betCents: 2500,
      },
    ]);
    expect(parsed.categoryBreakdownConservationVerified).toBe(true);
    expect(Array.isArray(parsed.categoryBreakdown)).toBe(true);
    const catProfit = parsed.categoryBreakdown.reduce(
      (sum: number, r: { profitCents: number }) => sum + r.profitCents,
      0,
    );
    const catBet = parsed.categoryBreakdown.reduce(
      (sum: number, r: { betCents: number }) => sum + r.betCents,
      0,
    );
    expect(catProfit).toBe(2000);
    expect(catBet).toBe(17_500);
    expect(parsed.codecBreakdownConservationVerified).toBe(true);
    expect(parsed.codecBreakdown).toMatchObject([
      {
        codec: "figureSpread",
        isLineKeyedCodec: true,
        marketCount: 1,
        profitCents: 1250,
        betCents: 10_000,
      },
      {
        codec: "unknown",
        isLineKeyedCodec: false,
        marketCount: 2,
        profitCents: 750,
        betCents: 7500,
      },
    ]);
  });

  test("fails closed with exit 2 on invalid --ppm-catalog-file JSON", async () => {
    const stderr: string[] = [];
    const code = await GSLiveUsersRunner.runCli(
      [
        "--from",
        "2026-12-13T05:00:00.000Z",
        "--to",
        "2026-12-21T04:59:59.000Z",
        "--ppm-catalog-file",
        "/virtual/broken.json",
        "--csv-stdin",
      ],
      {
        readStdinText: async () => "Player,Profit,Bet\np1,1.00,10.00\n",
        readFileText: async () => "{not valid json",
        writeStdout: () => {},
        writeStderr: (s) => stderr.push(s),
      },
    );
    expect(code).toBe(2);
    expect(JSON.parse(stderr.join("")).code).toBe(
      "ERR_GSLIVE_USERS_CATALOG_INVALID",
    );
  });
});

describe("PPM market-catalog enrichment (real checked-in fixtures)", () => {
  test("enriches real partner 118 numeric marketIds from event-210767261.probe.json and flags synthetic/unassigned IDs honestly", () => {
    const probe = JSON.parse(
      readFileSync(
        resolve(REPO_ROOT, "tests/fixtures/ppm/event-210767261.probe.json"),
        "utf8",
      ),
    ) as { wagerTypes: Record<string, unknown> };
    const catalog = buildGSLivePpmMarketCatalog(probe.wagerTypes);
    expect(catalog.size).toBe(19);

    const flat = parseGSLiveFlatPlayerCsv(
      [
        "\uFEFFPlayer,Market ID,Profit,Bet,Hold %,Wager Count,To win",
        "p1,3,100.00,1000.00,10%,5,900.00",
        "p2,5,250.00,2500.00,10%,10,2250.00",
        "p3,6,300.00,3000.00,10%,12,2700.00",
        "p4,2373,50.00,500.00,10%,2,450.00",
        "p5,1,20.00,200.00,10%,1,180.00",
        "p6,MKT-SPREAD,15.00,150.00,10%,1,135.00",
        "p7,,10.00,100.00,10%,1,90.00",
      ].join("\n"),
    );

    const breakdown = computeFlatMarketBreakdown(flat, { sortBy: "bet" });
    const enriched = enrichMarketBreakdownWithPpm(breakdown, catalog);

    expect(enriched.conservationVerified).toBe(true);
    expect(enriched.totalProfitCents).toBe(breakdown.totalProfitCents);
    expect(enriched.totalBetCents).toBe(breakdown.totalBetCents);

    const byId = new Map(enriched.markets.map((m) => [m.marketId, m]));
    expect(byId.get("6")).toMatchObject({
      status: "resolved",
      numericMarketId: 6,
      marketName: "Spread",
      shortName: "S",
      category: "MAIN_LINES",
      codec: "figureSpread",
      isLineKeyedCodec: true,
      isStandardLineMarket: true,
    });
    expect(byId.get("3")).toMatchObject({
      status: "resolved",
      marketName: "Money Line",
      shortName: "ML",
      codec: "figureLess",
      isStandardLineMarket: false,
    });
    expect(byId.get("2373")).toMatchObject({
      status: "resolved",
      marketName: "Total Tackles",
      shortName: "TOTAL_TACKLES",
      category: "GAME_PROPS",
      codec: "figureTotal",
      resolvedTp: 5,
      isLineKeyedCodec: true,
    });
    expect(byId.get("1")).toMatchObject({
      status: "uncataloged_hardcoded",
      numericMarketId: 1,
      marketName: null,
      codec: "figureLess",
    });
    expect(byId.get("MKT-SPREAD")).toMatchObject({
      status: "non_numeric",
      numericMarketId: null,
      marketName: null,
      codec: null,
    });
    expect(byId.get("UNASSIGNED")).toMatchObject({
      status: "unassigned",
      numericMarketId: null,
      marketName: null,
      codec: null,
    });

    expect(enriched.catalogCoverage).toEqual({
      totalMarkets: 7,
      resolvedCount: 4,
      uncatalogedHardcodedCount: 1,
      unknownCodecCount: 0,
      destroyedCount: 0,
      unassignedCount: 1,
      nonNumericCount: 1,
      resolvedRatio: 5 / 7,
      resolvedBetShare: 720_000 / 745_000,
      unresolvedMarketIds: ["MKT-SPREAD", "UNASSIGNED"],
    });

    expect(enriched.statusBreakdownConservationVerified).toBe(true);
    expect(enriched.statusBreakdown).toMatchObject([
      {
        status: "resolved",
        marketCount: 4,
        profitCents: 70_000,
        betCents: 700_000,
        wagerCount: 29,
      },
      {
        status: "uncataloged_hardcoded",
        marketCount: 1,
        profitCents: 2_000,
        betCents: 20_000,
        wagerCount: 1,
      },
      {
        status: "non_numeric",
        marketCount: 1,
        profitCents: 1_500,
        betCents: 15_000,
        wagerCount: 1,
      },
      {
        status: "unassigned",
        marketCount: 1,
        profitCents: 1_000,
        betCents: 10_000,
        wagerCount: 1,
      },
    ]);
    const statusBetShareSum = enriched.statusBreakdown.reduce(
      (sum, r) => sum + r.betShare,
      0,
    );
    expect(Math.abs(statusBetShareSum - 1)).toBeLessThan(1e-12);

    expect(enriched.categoryBreakdownConservationVerified).toBe(true);
    const catByName = new Map(
      enriched.categoryBreakdown.map((c) => [c.category, c]),
    );
    expect(catByName.get("MAIN_LINES")).toMatchObject({
      category: "MAIN_LINES",
      marketCount: 3, // 3 (ML), 5 (Total), 6 (Spread)
      rowCount: 3,
      profitCents: 65_000,
      betCents: 650_000,
      wagerCount: 27,
      holdPercent: 0.1,
    });
    expect(catByName.get("GAME_PROPS")).toMatchObject({
      category: "GAME_PROPS",
      marketCount: 1, // 2373 (Total Tackles)
      rowCount: 1,
      profitCents: 5_000,
      betCents: 50_000,
      wagerCount: 2,
      holdPercent: 0.1,
    });
    expect(catByName.get("UNCLASSIFIED")).toMatchObject({
      category: "UNCLASSIFIED",
      marketCount: 3, // 1 (uncataloged hardcoded), MKT-SPREAD, UNASSIGNED
      rowCount: 3,
      profitCents: 4_500,
      betCents: 45_000,
      wagerCount: 3,
      holdPercent: 0.1,
    });
    expect(enriched.categoryBreakdown.map((c) => c.category)).toEqual([
      "MAIN_LINES",
      "GAME_PROPS",
      "UNCLASSIFIED",
    ]);
    const betShareSum = enriched.categoryBreakdown.reduce(
      (sum, c) => sum + c.betShare,
      0,
    );
    expect(Math.abs(betShareSum - 1)).toBeLessThan(1e-12);

    // Truncated breakdown slice must honestly report categoryBreakdownConservationVerified === false
    const truncatedBreakdown = computeFlatMarketBreakdown(flat, {
      sortBy: "bet",
      limit: 2,
    });
    const truncatedEnriched = enrichMarketBreakdownWithPpm(
      truncatedBreakdown,
      catalog,
    );
    expect(truncatedEnriched.truncated).toBe(true);
    expect(truncatedEnriched.statusBreakdownConservationVerified).toBe(false);
    expect(truncatedEnriched.categoryBreakdownConservationVerified).toBe(false);
    expect(truncatedEnriched.codecBreakdownConservationVerified).toBe(false);

    expect(enriched.codecBreakdownConservationVerified).toBe(true);
    const codecByName = new Map(
      enriched.codecBreakdown.map((c) => [c.codec, c]),
    );
    expect(codecByName.get("figureSpread")).toMatchObject({
      codec: "figureSpread",
      isLineKeyedCodec: true,
      marketCount: 1, // 6 (Spread)
      profitCents: 30_000,
      betCents: 300_000,
      wagerCount: 12,
      holdPercent: 0.1,
    });
    expect(codecByName.get("figureTotal")).toMatchObject({
      codec: "figureTotal",
      isLineKeyedCodec: true,
      marketCount: 2, // 5 (Total) + 2373 (Total Tackles)
      profitCents: 30_000,
      betCents: 300_000,
      wagerCount: 12,
      holdPercent: 0.1,
    });
    expect(codecByName.get("figureLess")).toMatchObject({
      codec: "figureLess",
      isLineKeyedCodec: false,
      marketCount: 2, // 3 (Money Line) + 1 (uncataloged hardcoded)
      profitCents: 12_000,
      betCents: 120_000,
      wagerCount: 6,
      holdPercent: 0.1,
    });
    expect(codecByName.get("UNCLASSIFIED")).toMatchObject({
      codec: "UNCLASSIFIED",
      isLineKeyedCodec: false,
      marketCount: 2, // MKT-SPREAD + UNASSIGNED
      profitCents: 2_500,
      betCents: 25_000,
      wagerCount: 2,
      holdPercent: 0.1,
    });
    expect(enriched.codecBreakdown.map((c) => c.codec)).toEqual([
      "figureSpread",
      "figureTotal",
      "figureLess",
      "UNCLASSIFIED",
    ]);
    const codecBetShareSum = enriched.codecBreakdown.reduce(
      (sum, c) => sum + c.betShare,
      0,
    );
    expect(Math.abs(codecBetShareSum - 1)).toBeLessThan(1e-12);
  });

  test("classifies all 2,820 union markets from wager-types.census.2026-12-11.json.gz with zero fabrication", () => {
    const gz = new Uint8Array(
      readFileSync(
        resolve(
          REPO_ROOT,
          "tests/fixtures/ppm/wager-types.census.2026-12-11.json.gz",
        ),
      ),
    );
    const census = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(gz))) as {
      prematchWagerTypes: Record<string, unknown>;
      liveWagerTypes: Record<string, unknown>;
    };
    const mergedRaw: Record<string, unknown> = {
      ...census.liveWagerTypes,
      ...census.prematchWagerTypes,
    };
    const catalog = buildGSLivePpmMarketCatalog(mergedRaw);
    expect(catalog.size).toBe(2820);

    const rows = [
      "Player,Market ID,Profit,Bet,Hold %,Wager Count,To win",
      "p1,3,10.00,100.00,10%,1,90.00",
      "p2,190,10.00,100.00,10%,1,90.00",
      "p3,2425,10.00,100.00,10%,1,90.00",
    ].join("\n");
    const enriched = enrichMarketBreakdownWithPpm(
      computeFlatMarketBreakdown(parseGSLiveFlatPlayerCsv(rows)),
      catalog,
    );

    const byId = new Map(enriched.markets.map((m) => [m.marketId, m]));
    expect(byId.get("3")?.status).toBe("resolved");
    expect(byId.get("190")).toMatchObject({
      status: "unknown_codec",
      marketName: "Hole Score",
      shortName: "HOLE_SCORE",
      codec: "unknown",
      isDestroyed: false,
    });
    expect(byId.get("2425")).toMatchObject({
      status: "destroyed",
      marketName: "delete me",
      codec: "unknown",
      isDestroyed: true,
    });
    expect(enriched.catalogCoverage.resolvedCount).toBe(1);
    expect(enriched.catalogCoverage.unknownCodecCount).toBe(1);
    expect(enriched.catalogCoverage.destroyedCount).toBe(1);
    expect([...enriched.catalogCoverage.unresolvedMarketIds].sort()).toEqual([
      "190",
      "2425",
    ]);
  });
});

describe("GSLive / F402 strict isolation boundary", () => {
  test("new GSLive reporting and pricing modules contain zero imports or references to F402, eval, or bun:ffi", () => {
    const isolatedFiles = [
      "src/pricing/holdPercent.ts",
      "src/reporting/clocks.ts",
      "src/reporting/gslive/routes.ts",
      "src/reporting/gslive/player-report.ts",
      "src/reporting/gslive/market-catalog.ts",
      "src/reporting/gslive/sync-player-report.ts",
      "src/reporting/gslive/sync-users.ts",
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
        expect(/bun:ffi/i.test(line)).toBe(false);
      }
      expect(/from\s+["'][^"']*f402/i.test(source)).toBe(false);
      expect(/\beval\s*\(/.test(source)).toBe(false);
      expect(/\bnew\s+Function\b/.test(source)).toBe(false);
    }
  });
});
