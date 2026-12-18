import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyGradedOutcomes,
  buildGradedWagers,
  buildLedgerCustomers,
  buildStubCustomers,
  mergeGradedRows,
  impliedAmericanOdds,
  dedupeLedgerWagers,
  mapPendingWagerRow,
  mapStreamWager,
  normalizeWagerPeriod,
  parseGradedOutcomes,
  parseJsonlValues,
  parseLedgerWindowDays,
  parseStreamFile,
  parseStreamText,
  MAX_JSONL_INPUT_BYTES,
  MAX_LEDGER_REQUEST_BYTES,
  selectionKeyFromDescription,
  classifyWagerMarket,
  computeBreakdownFillRates,
  sportOfWagerDescription,
  leagueLabelFromDescription,
  parseStructuredSegments,
  parseTicketFields,
  postLedgerBatch,
  type LedgerWagerRow,
} from "../scripts/publish_book_ledger.ts";
import type { CustomerPatternsSnapshot } from "../scripts/publish_customer_patterns.ts";

const GENERATED_AT = "2026-12-11T17:00:00.000Z";

function patternRow(
  overrides: Partial<CustomerPatternsSnapshot["rows"][number]> = {},
): CustomerPatternsSnapshot["rows"][number] {
  return {
    customerId: "C1",
    agentId: "AG1",
    masterAgentId: "M1",
    venues: ["FANTASY_402"],
    styles: ["sharp"],
    sharpAxisScore: 80,
    volumeAxisScore: 20,
    clvBps: 120,
    betCount: 50,
    handleUsd: 10000,
    netUsd: 900,
    holdPct: 9,
    liveSharePct: 40,
    topSports: ["NBA"],
    topSubSports: ["NBA_REG"],
    topMarkets: ["SPREAD"],
    ipSubnets: ["104.28.14.0/24"],
    ringClusterId: "ring-M1",
    delaySec: 3,
    lastBetAt: "2026-12-11T00:00:00Z",
    ...overrides,
  };
}

describe("parseLedgerWindowDays", () => {
  test("supports = and space forms, defaults, and propagates invalid values", () => {
    expect(parseLedgerWindowDays(["--window-days=1"])).toBe(1);
    expect(parseLedgerWindowDays(["--window-days", "1"])).toBe(1);
    expect(parseLedgerWindowDays(["--window-days", "7"], 1)).toBe(7);
    expect(parseLedgerWindowDays([], 1)).toBe(1);
    expect(parseLedgerWindowDays([])).toBe(7);
    expect(Number.isNaN(parseLedgerWindowDays(["--window-days"]))).toBe(true);
    expect(Number.isNaN(parseLedgerWindowDays(["--window-days=abc"]))).toBe(
      true,
    );
  });
});

describe("ledger wager mapping", () => {
  test("stream wager: wire cents become USD, Login fields never copied", () => {
    const mapped = mapStreamWager({
      WagerNumber: 772349325,
      AgentID: "LAKEVIEW",
      CustomerID: "LV20      ",
      Login: "should-never-appear",
      AgentLogin: "agent-secret",
      WagerType: "M",
      AmountWagered: 11471,
      ToWinAmount: 9576,
      InsertDateTime: "2026-12-11 12:29:50.597",
      TicketWriter: "GSLIVE",
      ShortDesc:
        "M.G325\nBasketball - Rice W vs Houston W / 1st Half / Total / Under 53.5 -120",
    });
    expect(mapped).not.toBeNull();
    expect(mapped!.wagerId).toBe("772349325");
    expect(mapped!.customerId).toBe("LV20");
    expect(mapped!.agentId).toBe("LAKEVIEW");
    expect(mapped!.stakeUsd).toBe(114.71);
    expect(mapped!.toWinUsd).toBe(95.76);
    expect(mapped!.sport).toBe("Basketball");
    expect(mapped!.subSport).toBe("1st Half");
    expect(mapped!.market).toBe("Total");
    expect(mapped!.placedAt).toBe("2026-12-11T12:29:50.597");
    const json = JSON.stringify(mapped);
    expect(json).not.toContain("should-never-appear");
    expect(json).not.toContain("agent-secret");
    expect(Object.keys(mapped!)).not.toContain("Login");
    expect(Object.keys(mapped!)).not.toContain("AgentLogin");
  });

  test("pending wager mapping and live-precedence dedupe by wager id", () => {
    const pending = mapPendingWagerRow({
      ticketNumber: "T9",
      wagerNumber: "W9",
      customerID: "C9",
      sport: "Soccer",
      wagerType: "TOTAL",
      description: "Soccer - Peru vs Chile / Match / Total / Over 2.5",
      wagered: 7500,
      toWin: 7000,
      acceptedAt: "2026-12-11 08:00:00.000",
    });
    expect(pending).not.toBeNull();
    expect(pending!.source).toBe("pending");
    expect(pending!.stakeUsd).toBe(75);
    expect(pending!.toWinUsd).toBe(70);

    const liveDup: LedgerWagerRow = {
      ...pending!,
      source: "live",
      stakeUsd: 999,
    };
    const deduped = dedupeLedgerWagers([liveDup], [pending!]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.source).toBe("live");
    expect(deduped[0]?.stakeUsd).toBe(999);
  });

  test("pending mapper extracts ticket id, nested agent id and description rotation", () => {
    const a = mapPendingWagerRow({
      ticketNumber: "772852098",
      wagerNumber: "1",
      ticketKey: "772852098-1",
      agent: { key: "RODDY", id: "1RODDY.", level: 4, agentType: "A" },
      customerID: "TTN97",
      sport: "Football",
      subSport: "PREGAME",
      period: "Game",
      wagerType: "S",
      description: "S.Football #199 N Texas -13 -110 - For Game",
      wagered: 1650,
      toWin: 1500,
      acceptedAt: "2026-12-15 13:25:15.110",
    });
    const b = mapPendingWagerRow({
      ticketNumber: "772852099",
      wagerNumber: "1",
      agent: { key: "", id: "", level: null, agentType: null },
      customerID: "TTN97",
      description: "S.Football #200 Utah -3 -110 - For Game",
      wagered: 100,
      toWin: 90,
    });
    expect(a?.wagerId).toBe("772852098");
    expect(a?.agentId).toBe("1RODDY.");
    expect(a?.rotation).toBe("#199");
    expect(b?.wagerId).toBe("772852099");
    expect(b?.agentId).toBeNull();
    expect(b?.rotation).toBe("#200");
    expect(dedupeLedgerWagers([], [a!, b!])).toHaveLength(2);
  });

  test("empty preferred aliases fall through and ticketKey-only rows normalize", () => {
    const stream = mapStreamWager({
      WagerNumber: 772852098,
      CustomerID: "   ",
      customerID: "LV20",
      AgentID: "",
      agentID: "LAKEVIEW",
      WagerType: "S",
      AmountWagered: 10000,
      ToWinAmount: 9000,
      InsertDateTime: "",
      insertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "Internet",
      ShortDesc: "S.Football #190 Mississippi St +6 -110 - For Game",
    });
    expect(stream?.customerId).toBe("LV20");
    expect(stream?.agentId).toBe("LAKEVIEW");
    expect(stream?.placedAt).toBe("2026-12-11T12:00:00.000");

    const pending = mapPendingWagerRow({
      ticketKey: "772852098-1",
      description: "S.Football #199 N Texas -13 -110 - For Game",
      wagerType: "S",
      wagered: 1650,
      toWin: 1500,
      acceptedAt: "",
      placed_at: "2026-12-15 13:25:15.110",
      rotation: 199,
      customerID: "",
      customerId: "TTN97",
    });
    expect(pending?.wagerId).toBe("772852098");
    expect(pending?.rotation).toBe("#199");
    expect(pending?.placedAt).toBe("2026-12-15T13:25:15.110");
    expect(pending?.customerId).toBe("TTN97");
    const deduped = dedupeLedgerWagers([stream!], [pending!]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.wagerId).toBe("772852098");
    expect(deduped[0]?.source).toBe("live");
  });

  test("pending mapper extends raw Report/Pending and artifact legs/rotation fields", () => {
    const raw = mapPendingWagerRow({
      TicketNumber: "1072983884",
      WagerNumber: "2",
      AgentID: "AG1",
      CustomerID: "H1716",
      SportType: "Soccer",
      SportSubType: "ENG PREM",
      PeriodDescription: "Game",
      WagerType: "S",
      TotalPicks: "2",
      Description: "Soccer #200153 Arsenal PK,-&#189; +100 - For Game",
      AmountWagered: "6500",
      ToWinAmount: "6500",
      AcceptedDateTime: "2026-10-31 21:26:44.917",
      Team1ID: "Arsenal",
      Team2ID: "Liverpool",
      Team1RotNum: "200153",
      Team2RotNum: "200154",
      ChosenTeamID: "Liverpool",
    });
    expect(raw?.wagerId).toBe("1072983884");
    expect(raw?.customerId).toBe("H1716");
    expect(raw?.agentId).toBe("AG1");
    expect(raw?.sport).toBe("Soccer");
    expect(raw?.subSport).toBe("ENG PREM");
    expect(raw?.placedAt).toBe("2026-10-31T21:26:44.917");
    expect(raw?.legCount).toBe(2);
    expect(raw?.rotNum).toBe(200153);
    expect(raw?.rotation).toBe("#200153");
    expect(raw?.stakeUsd).toBe(65);
    expect(raw?.toWinUsd).toBe(65);

    const artifact = mapPendingWagerRow({
      ticketNumber: "772852098",
      wagerNumber: "1",
      agent: { key: "RODDY", id: "1RODDY." },
      customerID: "TTN97",
      sport: "Soccer",
      period: "1st Half",
      picks: 2,
      description:
        "Soccer - Wadi Degla vs Ceramika Cleopatra / 1st Half / Total / Over 0.5 +144",
      wagered: 5000,
      toWin: 7200,
      acceptedAt: "2026-12-15 13:24:41.710",
      chosenTeam: "Over 0.5 +144",
      team1: {
        name: "Wadi Degla",
        shortName: "Wadi Degla",
        rotationNumber: 326414285,
      },
      team2: {
        name: "Ceramika Cleopatra",
        shortName: "Ceramika Cleopatra",
        rotationNumber: 326414286,
      },
    });
    expect(artifact?.legCount).toBe(2);
    expect(artifact?.rotNum).toBe(326414285);
    expect(artifact?.rotation).toBe("#326414285");
    expect(artifact?.eventLabel).toBe("Wadi Degla vs Ceramika Cleopatra");
  });

  test("pending mapper maps raw Report/Pending rows incl. PlacedOn writer and Adj line/price fallback", () => {
    const spread = mapPendingWagerRow({
      agentID: "BREHERB50",
      customerID: "WALFIN1739",
      NameFirst: "",
      Password: "1739",
      TicketNumber: 1094476012,
      WagerNumber: 1,
      WagerStatus: "P",
      AmountWagered: 22000,
      ToWinAmount: 20000,
      WagerType: "S",
      Description: "Football #287 Fresno St -3 -110 - For Game",
      AcceptedDateTime: "2026-12-16 12:04:53.803",
      totalPicks: 1,
      ChosenTeamID: "Fresno St",
      AdjSpread: -3,
      FinalMoney: -110,
      AdjTotalPoints: 0,
      PeriodDescription: "Game                ",
      PlacedOn: "Internet",
      Team1ID: "Fresno St",
      Team1RotNum: 287,
      Team2ID: "South Alabama",
      Team2RotNum: 288,
      ShortName1: "Fresno St",
      ShortName2: "So Alabama",
      SportType: "Football            ",
      SportSubType: "College             ",
      Login: "WALFIN1739",
      AgentLogin: "BREHERB50 ",
    });
    expect(spread).toMatchObject({
      wagerId: "1094476012",
      customerId: "WALFIN1739",
      agentId: "BREHERB50",
      sport: "Football",
      subSport: "College",
      writer: "Internet",
      period: "GAME",
      line: -3,
      price: -110,
      rotNum: 287,
      rotation: "#287",
      legCount: 1,
      stakeUsd: 220,
      toWinUsd: 200,
    });
    expect(JSON.stringify(spread)).not.toContain("Password");
    expect(JSON.stringify(spread)).not.toContain("NameFirst");
    expect(JSON.stringify(spread)).not.toContain("AgentLogin");

    const total = mapPendingWagerRow({
      agentID: "BREHERB50",
      customerID: "WALFIN1739",
      TicketNumber: 1094280290,
      WagerNumber: 1,
      AmountWagered: 27500,
      ToWinAmount: 25000,
      WagerType: "L",
      Description:
        "Football #288 Fresno St/So Alabama U 55&#189; -110 - For Game",
      AcceptedDateTime: "2026-12-15 19:34:08.363",
      totalPicks: 1,
      ChosenTeamID: "Fresno St/South Alabama",
      FinalMoney: -110,
      TotalPointsOU: "U",
      AdjTotalPoints: 55.5,
      PeriodDescription: "Game                ",
      PlacedOn: "Internet",
      Team1RotNum: 287,
      Team2RotNum: 288,
      SportType: "Football            ",
      SportSubType: "College             ",
    });
    expect(total?.line).toBe(55.5);
    expect(total?.price).toBe(-110);
    expect(total?.rotation).toBe("#288");
    expect(total?.writer).toBe("Internet");

    const noDescription = mapPendingWagerRow({
      TicketNumber: 1094280291,
      WagerNumber: 1,
      AmountWagered: 11000,
      ToWinAmount: 10000,
      WagerType: "L",
      FinalMoney: -105,
      TotalPointsOU: "U",
      AdjTotalPoints: 47.5,
      Team1RotNum: 301,
      PlacedOn: "GSLIVE",
    });
    expect(noDescription?.line).toBe(47.5);
    expect(noDescription?.price).toBe(-105);
    expect(noDescription?.writer).toBe("GSLIVE");
    expect(noDescription?.isLive).toBe(1);

    const moneyline = mapPendingWagerRow({
      TicketNumber: 1094280292,
      WagerNumber: 1,
      WagerType: "M",
      Description: "Football #287 Fresno St -110 - For Game",
      FinalMoney: -110,
      AdjSpread: 0,
      OrigSpread: 0,
      AdjTotalPoints: 0,
      PlacedOn: "Internet",
    });
    expect(moneyline?.marketType).toBe("moneyline");
    expect(moneyline?.line).toBeNull();
    expect(moneyline?.price).toBe(-110);

    const moneylineNoDesc = mapPendingWagerRow({
      TicketNumber: 1094280293,
      WagerNumber: 1,
      WagerType: "M",
      FinalMoney: -110,
      AdjSpread: 0,
      OrigSpread: 0,
      AdjTotalPoints: 0,
      PlacedOn: "Internet",
    });
    expect(moneylineNoDesc?.line).toBeNull();

    const invalidFinalMoney = mapPendingWagerRow({
      TicketNumber: 1094280294,
      WagerNumber: 1,
      WagerType: "S",
      Description: "Football #287 Fresno St -3",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      FinalMoney: 5,
      AdjSpread: -3,
      PlacedOn: "Internet",
    });
    expect(invalidFinalMoney?.price).toBe(-110);

    const zeroAdjTotalSpread = mapPendingWagerRow({
      TicketNumber: 1094280295,
      WagerNumber: 1,
      WagerType: "S",
      AdjSpread: null,
      AdjTotalPoints: 0,
      FinalMoney: -110,
      PlacedOn: "Internet",
    });
    expect(zeroAdjTotalSpread?.line).toBeNull();

    const settledCases = [
      ["W", "WON"],
      ["L", "LOST"],
      ["X", "VOID"],
      ["T", "PUSH"],
      ["WagerStatus", "PENDING"],
    ] as const;
    for (const [code, expected] of settledCases) {
      const row = mapPendingWagerRow({
        TicketNumber: 1094280296,
        WagerNumber: 1,
        WagerType: "S",
        ...(code === "WagerStatus"
          ? { WagerStatus: "P", Outcome: "P" }
          : { WagerStatus: code }),
        Description: "Football #287 Fresno St -3 -110 - For Game",
        PlacedOn: "Internet",
      });
      expect(row?.status).toBe(expected);
    }
  });

  test("enhance: untrusted pending fields are bounded, control-stripped and oversized descriptions fail closed", () => {
    const huge =
      "x".repeat(9000) + " Football #287 Fresno St -3 -110 - For Game";
    expect(parseTicketFields(huge, "S")).toEqual({
      period: null,
      line: null,
      price: null,
      legCount: null,
      isLive: 0,
      rotNum: null,
      sport: null,
    });
    expect(selectionKeyFromDescription(huge)).toBeNull();

    const row = mapPendingWagerRow({
      ticketNumber: "9".repeat(100),
      customerID: "C".repeat(100) + "\u0000\n",
      agent: { id: "A".repeat(100) + "\u0007" },
      SportType: "Football" + " ".repeat(300) + "\u0001",
      Description:
        "Football - Fresno St vs South Alabama / Game / Point spread / Fresno St -3 -110",
      PlacedOn: "GSLIVE" + " ".repeat(200) + "\u0002",
      WagerType: "S".repeat(100),
      WagerStatus: "W".repeat(100) + "\u0003",
      Team1RotNum: 0x1_0000_0000,
      FinalMoney: -110,
    });
    expect(row?.wagerId.length).toBeLessThanOrEqual(64);
    expect(row?.customerId?.length).toBeLessThanOrEqual(64);
    expect(row?.agentId?.length).toBeLessThanOrEqual(64);
    expect(row?.sport?.length).toBeLessThanOrEqual(160);
    expect(row?.writer?.length).toBeLessThanOrEqual(64);
    expect(row?.wagerType?.length).toBeLessThanOrEqual(16);
    expect(row?.status?.length).toBeLessThanOrEqual(16);
    expect(row?.rotNum).toBeNull();
    expect(JSON.stringify(row)).not.toMatch(
      // oxlint-disable-next-line eslint/no-control-regex -- intentional control-char assertion
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/,
    );
  });
});

describe("buildStubCustomers (wagers-only tick)", () => {
  const wager = (over: Partial<LedgerWagerRow>): LedgerWagerRow => ({
    wagerId: "W1",
    customerId: "NEW1",
    agentId: "AGNEW",
    source: "live",
    sport: null,
    subSport: null,
    market: null,
    description: null,
    stakeUsd: 10,
    toWinUsd: 9,
    placedAt: null,
    writer: null,
    rotation: null,
    period: null,
    line: null,
    price: null,
    wagerType: null,
    legCount: 1,
    isLive: 0,
    rotNum: null,
    selectionKey: null,
    marketType: null,
    subjectKind: null,
    statLabel: null,
    sideKind: null,
    leagueLabel: null,
    eventLabel: null,
    venue: "FANTASY_402",
    status: "PENDING",
    netUsd: null,
    gradedAt: null,
    ...over,
  });

  test("dedupes by customer, keeps first agent, skips SYNTH/blank, stays null-honest", () => {
    const stubs = buildStubCustomers([
      wager({ wagerId: "W1", customerId: "NEW1", agentId: "AGNEW" }),
      wager({ wagerId: "W2", customerId: "new1", agentId: "OTHER" }),
      wager({ wagerId: "W3", customerId: "SYNTH_X", agentId: "AG" }),
      wager({ wagerId: "W4", customerId: "  ", agentId: "AG" }),
      wager({ wagerId: "W5", customerId: null }),
    ]);
    expect(stubs).toHaveLength(1);
    expect(stubs[0]?.customerId).toBe("NEW1");
    expect(stubs[0]?.agentId).toBe("AGNEW");
    expect(stubs[0]?.clvBps).toBeNull();
    expect(stubs[0]?.netUsd).toBeNull();
    expect(stubs[0]?.handleUsd).toBeNull();
    expect(stubs[0]?.styles).toEqual([]);
  });
});

describe("postLedgerBatch acknowledgement validation", () => {
  test("HTTP 200 HTML (Access intercept) is a loud failure, not a silent success", async () => {
    const htmlFetch = (async () =>
      new Response("<!DOCTYPE html><title>Sign in</title>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;
    await expect(
      postLedgerBatch("tok", { customers: [] }, { fetchImpl: htmlFetch }),
    ).rejects.toThrow(/not acknowledged/);
  });

  test("HTTP 200 JSON without ok:true is a failure; ok:true resolves with stats", async () => {
    const noOkFetch = (async () =>
      Response.json({ error: "nope" })) as unknown as typeof fetch;
    await expect(
      postLedgerBatch("tok", {}, { fetchImpl: noOkFetch }),
    ).rejects.toThrow(/not acknowledged/);

    const okFetch = (async () =>
      Response.json({
        ok: true,
        stats: { customers: 58020, wagers: 127047 },
      })) as unknown as typeof fetch;
    const res = await postLedgerBatch("tok", {}, { fetchImpl: okFetch });
    expect(res.ok).toBe(true);
  });

  test("non-2xx still fails with status", async () => {
    const unauthorized = (async () =>
      new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch;
    await expect(
      postLedgerBatch("tok", {}, { fetchImpl: unauthorized }),
    ).rejects.toThrow(/HTTP 401/);
  });

  test("oversized HTML acknowledgement is bounded and rejected", async () => {
    const hugeFetch = (async () =>
      new Response("x".repeat(2 * 1024 * 1024), {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;
    let message = "";
    try {
      await postLedgerBatch("tok", {}, { fetchImpl: hugeFetch });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("not acknowledged");
    expect(message).toContain("response truncated at 262144 bytes");
    expect(message.length).toBeLessThan(1_000);
  });

  test("Blob chunk decoding preserves split UTF-8 response bytes", async () => {
    const body = new TextEncoder().encode("bad ✓ response");
    const checkIndex = body.indexOf(0xe2);
    const split = checkIndex + 1; // split inside the 3-byte check mark
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(body.slice(0, split));
        controller.enqueue(body.slice(split));
        controller.close();
      },
    });
    const chunkedFetch = (async () =>
      new Response(stream, { status: 200 })) as unknown as typeof fetch;
    let message = "";
    try {
      await postLedgerBatch("tok", {}, { fetchImpl: chunkedFetch });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("not acknowledged");
    expect(message).toContain("bad ✓ response");
  });

  test("oversized request body fails closed before fetch", async () => {
    let fetched = false;
    const failFetch = (async () => {
      fetched = true;
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const huge = "x".repeat(MAX_LEDGER_REQUEST_BYTES + 1);
    await expect(
      postLedgerBatch("tok", { data: huge }, { fetchImpl: failFetch }),
    ).rejects.toThrow(/ERR_LEDGER_BATCH_TOO_LARGE/);
    expect(fetched).toBe(false);
  });
});

describe("stream JSONL parsing", () => {
  test("skips partial/corrupt lines and resumes from the next record", () => {
    const row = (id: number, placedAt: string) =>
      JSON.stringify({
        WagerNumber: id,
        WagerType: "S",
        AmountWagered: 10000,
        ToWinAmount: 9000,
        InsertDateTime: placedAt,
        TicketWriter: "Internet",
        ShortDesc: "S.Football #190 Mississippi St +6 -110 - For Game",
      });
    const bytes = new TextEncoder().encode(
      `${row(1, "2026-12-11 10:00:00.000").slice(0, 40)}\n` +
        `${row(2, "2026-12-11 10:01:00.000")}\n` +
        "{broken\n" +
        `${row(3, "2026-12-11 10:02:00.000")}\n`,
    );
    const parsed = parseStreamText(bytes);
    expect(parsed.mapped.map((w) => w.wagerId)).toEqual(["2", "3"]);
    expect(parsed.skippedRecords).toBe(2);
    expect(Number.isFinite(parsed.minMs)).toBe(true);
    expect(Number.isFinite(parsed.maxMs)).toBe(true);
    expect(parseStreamText("").mapped).toEqual([]);
  });

  test("parseStreamFile matches buffered parse across chunk boundaries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-stream-"));
    try {
      const rows: string[] = [];
      for (let i = 0; i < 1200; i++) {
        rows.push(
          JSON.stringify({
            WagerNumber: 800_000 + i,
            WagerType: "S",
            AmountWagered: 10000,
            ToWinAmount: 9000,
            InsertDateTime: "2026-12-11 10:00:00.000",
            TicketWriter: "Internet",
            ShortDesc: `S.Football #${i} Mississippi St +6 -110 - For Game ${"x".repeat(120)}`,
          }),
        );
        if (i === 600) rows.push("{broken");
      }
      const bytes = new TextEncoder().encode(`${rows.join("\n")}\n`);
      const path = join(dir, "stream.jsonl");
      await Bun.write(path, bytes);
      const buffered = parseStreamText(bytes);
      const streamed = await parseStreamFile(Bun.file(path));
      expect(streamed.mapped).toEqual(buffered.mapped);
      expect(streamed.mapped).toHaveLength(1200);
      expect(streamed.skippedRecords).toBe(1);
      expect(streamed.minMs).toBe(buffered.minMs);
      expect(streamed.maxMs).toBe(buffered.maxMs);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("malformed-record recovery is capped fail-closed", () => {
    const bad = `${Array.from({ length: 1001 }, () => "{broken").join("\n")}\n`;
    expect(() => parseJsonlValues(bad)).toThrow(
      /ERR_JSONL_MALFORMED_RECORD_LIMIT/,
    );
  });

  test("stream recovery keeps error lines across chunk boundaries without duplicating prior rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-stream-boundary-"));
    try {
      const row = (id: number) =>
        JSON.stringify({
          WagerNumber: id,
          WagerType: "S",
          AmountWagered: 10000,
          ToWinAmount: 9000,
          InsertDateTime: "2026-12-11 10:00:00.000",
          TicketWriter: "Internet",
          ShortDesc: "S.Football #190 Mississippi St +6 -110 - For Game",
        });
      // A control-character line larger than a stream chunk forces chunk.error
      // with no newline, then completion across later chunks.
      const badLine = `\u0001${"x".repeat(200_000)}`;
      const payload = `${row(1)}\n${row(2)}\n${badLine}\n${row(3)}\n`;
      const path = join(dir, "boundary.jsonl");
      await Bun.write(path, payload);
      const parsed = await parseStreamFile(Bun.file(path));
      expect(parsed.mapped.map((w) => w.wagerId)).toEqual(["1", "2", "3"]);
      expect(parsed.skippedRecords).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("JSONL input bound measures UTF-8 bytes for strings", () => {
    const nonAscii = "\u0800";
    const chars = Math.floor(MAX_JSONL_INPUT_BYTES / 3) + 1;
    expect(chars).toBeLessThan(MAX_JSONL_INPUT_BYTES);
    expect(() => parseJsonlValues(nonAscii.repeat(chars))).toThrow(
      /ERR_JSONL_INPUT_TOO_LARGE/,
    );
  });

  test("string JSONL strips a leading UTF-8 BOM like Uint8Array input", () => {
    const text = '\uFEFF{"a":1}\n{"b":2}\n';
    expect(parseJsonlValues(text)).toEqual([{ a: 1 }, { b: 2 }]);
    expect(parseJsonlValues(new TextEncoder().encode(text))).toEqual([
      { a: 1 },
      { b: 2 },
    ]);
    const row = (id: number) =>
      JSON.stringify({
        WagerNumber: id,
        WagerType: "S",
        AmountWagered: 100,
        ToWinAmount: 90,
        ShortDesc: "S.Football #1 Team +1 -110",
      });
    const streamText = `\uFEFF${row(1)}\n${row(2)}\n`;
    const fromString = parseStreamText(streamText);
    const fromBytes = parseStreamText(new TextEncoder().encode(streamText));
    expect(fromString.mapped.map((w) => w.wagerId)).toEqual(["1", "2"]);
    expect(fromString.skippedRecords).toBe(0);
    expect(fromBytes.mapped.map((w) => w.wagerId)).toEqual(["1", "2"]);
    expect(fromBytes.skippedRecords).toBe(0);
  });
});

describe("period/line/price extraction", () => {
  test("structured GSLIVE row with &#x0D; entity parses period/line/price", () => {
    const w = mapStreamWager({
      WagerNumber: 9001,
      AgentID: "AG1",
      CustomerID: "C1",
      WagerType: "M",
      AmountWagered: 10000,
      ToWinAmount: 9091,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "GSLIVE",
      ShortDesc:
        "M.G325\r\nBasketball - Rice W vs Houston W / 1st Half / Total / Under 53.5 -120&#x0D;\n",
    });
    expect(w?.period).toBe("1H");
    expect(w?.line).toBe(53.5);
    expect(w?.price).toBe(-120);
  });

  test("compact row with &#189; half-point entity parses signed line", () => {
    const w = mapStreamWager({
      WagerNumber: 9002,
      AgentID: "AG1",
      CustomerID: "C1",
      WagerType: "S",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "ALERT",
      ShortDesc: "S:Football #107 Pittsburgh +&#189; -110 - For 1st Half ",
    });
    expect(w?.period).toBe("1H");
    expect(w?.line).toBe(0.5);
    expect(w?.price).toBe(-110);
  });

  test("moneyline carries price but null line; parlay type nulls all three", () => {
    const ml = mapStreamWager({
      WagerNumber: 9003,
      AgentID: "AG1",
      CustomerID: "C1",
      WagerType: "M",
      AmountWagered: 5000,
      ToWinAmount: 5150,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "GSLIVE",
      ShortDesc:
        "M.G314860138\r\nHockey - Herlev Eagles vs Rodovre / Match (Including OT) / Winner (2 way) / Herlev Eagles +103&#x0D;\n",
    });
    expect(ml?.line).toBeNull();
    expect(ml?.price).toBe(103);

    const parlay = parseTicketFields(
      "P.G1\r\nSoccer - A vs B / Match / Total / Over 2.5 -140&#x0D;\nSoccer - C vs D / Match / Total / Under 3.5 -110&#x0D;\n",
      "P",
    );
    expect(parlay.period).toBe("MULTI");
    expect(parlay.line).toBeNull();
    expect(parlay.price).toBeNull();

    const multiRotation = parseTicketFields(
      "Football #107 Pittsburgh +2.5 -115 - For Game Football #111 Penn St -2.5 -110 - For Game",
      "S",
    );
    expect(multiRotation.period).toBe("MULTI");
    expect(multiRotation.line).toBeNull();
    expect(multiRotation.price).toBeNull();
  });

  test("EVEN token prices at +100; 1st Qtr / 1st 5 / SET 1 period tokens normalize", () => {
    const ev = parseTicketFields(
      "Football #190 Mississippi St +6 EV - For Game",
      "S",
    );
    expect(ev.price).toBe(100);
    expect(ev.line).toBe(6);
    expect(ev.period).toBe("GAME");

    expect(normalizeWagerPeriod("1st Qtr")).toBe("1Q");
    expect(normalizeWagerPeriod("2nd Qtr")).toBe("2Q");
    expect(normalizeWagerPeriod("1st 5")).toBe("F5");
    expect(normalizeWagerPeriod("Set 1")).toBe("S1");
    expect(normalizeWagerPeriod("3rd Set")).toBe("S3");
  });

  test("single-leg full-game bets default to GAME; live-in-play without token stays null", () => {
    const compact = parseTicketFields(
      "S.Football #190 Mississippi St +6 -110 - For Game",
      "S",
    );
    expect(compact.period).toBe("GAME");
    const noToken = parseTicketFields(
      "Football #190 Mississippi St +6 -110",
      "S",
    );
    expect(noToken.period).toBe("GAME");
    // GSLIVE structured live row with a bare Match segment: parser flags
    // the period segment when present; here it is absent -> GAME only when
    // not live-flagged. Structured period segment still wins when present.
    const live = parseTicketFields(
      "M.G314860138\r\nHockey - Herlev Eagles vs Rodovre / Match (Including OT) / Winner (2 way) / Herlev Eagles +103&#x0D;\n",
      "M",
    );
    expect(live.price).toBe(103);
    expect(live.line).toBeNull();
  });

  test("implied American odds from stake/toWin, bounded, incl. parlays via mapper", () => {
    expect(impliedAmericanOdds(100, 250)).toBe(250);
    expect(impliedAmericanOdds(250, 100)).toBe(-250);
    expect(impliedAmericanOdds(100, 100)).toBe(100);
    expect(impliedAmericanOdds(0, 100)).toBeNull();
    expect(impliedAmericanOdds(100, 0)).toBeNull();
    expect(impliedAmericanOdds(null, 100)).toBeNull();
    expect(impliedAmericanOdds(1, 2000)).toBeNull();

    // Parlay: explicit fields stay null, price is implied from amounts.
    const parlay = mapStreamWager({
      WagerNumber: 9100,
      AgentID: "AG1",
      CustomerID: "C9",
      WagerType: "P",
      AmountWagered: 10000,
      ToWinAmount: 25000,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "GSBUILDER",
      ShortDesc:
        "P.G12625176\r\nSoccer - France vs Italy / Match / Total / Over 2.5 -140&#x0D;\nSoccer - Belgium vs Turkiye / Match / Total / Over 2.5 -168&#x0D;\n",
    });
    expect(parlay?.period).toBe("MULTI");
    expect(parlay?.line).toBeNull();
    expect(parlay?.price).toBe(250);
  });

  test("selectionKeyFromDescription keys structured and compact shapes identically", () => {
    expect(
      selectionKeyFromDescription(
        "M.G1\r\nBasketball - Utah Jazz vs Los Angeles Lakers / Game / Total Points / Collin Sexton Over 13.5 -107&#x0D;\n",
      ),
    ).toBe("total points/collin sexton over 13.5 -107");
    expect(
      selectionKeyFromDescription(
        "S.Football #190 Mississippi St +6 -110 - For Game",
      ),
    ).toBe("mississippi st +6 -110 - for game");
    expect(selectionKeyFromDescription("")).toBeNull();
    expect(selectionKeyFromDescription(null)).toBeNull();
    // Mapper carries the key through.
    const w = mapStreamWager({
      WagerNumber: 9400,
      AgentID: "AG1",
      CustomerID: "C1",
      WagerType: "S",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "Internet",
      ShortDesc: "S.Football #190 Mississippi St +6 -110 - For Game",
    });
    expect(w?.selectionKey).toBe("mississippi st +6 -110 - for game");
  });

  test("classifyWagerMarket breaks structured GSBUILDER stat props down by subject+stat", () => {
    expect(
      classifyWagerMarket(
        "M.G16892836 Top Soccer - Slovan Bratislava vs Shakhtar Donetsk (Ukr) / Match / Slovan Bratislava total tackles / Over 16.5 -128",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "team_total",
      subjectKind: "team",
      statLabel: "tackles",
      sideKind: "over",
      eventLabel: "Slovan Bratislava vs Shakhtar Donetsk (Ukr)",
    });
    expect(
      classifyWagerMarket(
        "M.G16892874 Top Soccer - Liverpool (Eng) vs Porto (Prt) / Match / total tackles / Over 30.5 -125",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "total",
      subjectKind: "event",
      statLabel: "tackles",
      sideKind: "over",
      eventLabel: "Liverpool (Eng) vs Porto (Prt)",
    });
    expect(
      classifyWagerMarket(
        "M.G16892946 Top Soccer - Lens vs Bodo/Glimt / Match / Lens total throw-ins / Over 17.5 +101",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "team_total",
      subjectKind: "team",
      statLabel: "throw-ins",
      sideKind: "over",
      eventLabel: "Lens vs Bodo/Glimt",
    });
    expect(
      classifyWagerMarket(
        "M.G16927307 Basketball - Utah Jazz vs Los Angeles Lakers / Game / Total Points / Collin Sexton Over 13.5 -107",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "player_prop",
      subjectKind: "player",
      statLabel: "points",
      sideKind: "over",
      eventLabel: "Utah Jazz vs Los Angeles Lakers",
    });
    expect(
      classifyWagerMarket(
        "M.G16748596 Football - Detroit Lions vs Atlanta Falcons / Game / total player touchdowns / Brock Wright Over 0.5 +800",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "player_prop",
      subjectKind: "player",
      statLabel: "touchdowns",
      sideKind: "over",
      eventLabel: "Detroit Lions vs Atlanta Falcons",
    });
  });

  test("classifyWagerMarket keeps parser types for spread/ML/game-total; parlay is multi; unknown is null", () => {
    expect(
      classifyWagerMarket(
        "S.Football #190 Mississippi St +6 -110 - For Game",
        "S",
        1,
      ),
    ).toEqual({
      marketType: "spread",
      subjectKind: "team",
      statLabel: null,
      sideKind: "pick",
      eventLabel: "Mississippi St",
    });
    expect(
      classifyWagerMarket(
        "M.G325\nBasketball - Rice W vs Houston W / 1st Half / Total / Under 53.5 -120",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "total",
      subjectKind: "event",
      statLabel: null,
      sideKind: "under",
      eventLabel: "Rice W vs Houston W",
    });
    expect(
      classifyWagerMarket(
        "S.Hockey - Uta Mammoth vs St. Louis Blues / Game / Winner (2 way) / Uta Mammoth +111",
        "S",
        1,
      ),
    ).toMatchObject({
      marketType: "moneyline",
      subjectKind: "team",
      sideKind: "pick",
    });
    expect(
      classifyWagerMarket("S.Football #190 X -3 -110 - For Game", "P", 3),
    ).toEqual({
      marketType: "multi",
      subjectKind: null,
      statLabel: null,
      sideKind: null,
      eventLabel: null,
    });
    expect(classifyWagerMarket("", "M", 1).marketType).toBeNull();
    expect(classifyWagerMarket("garbage text", "M", 1).marketType).toBeNull();

    // "total team throw-ins" segment normalizes to team_total/throw-ins (not a
    // duplicate "team throw-ins" bucket), and compact slash game totals keep
    // statLabel null instead of leaking a team name as a fake stat.
    expect(
      classifyWagerMarket(
        "M.G16892946 Top Soccer - Lens vs Bodo/Glimt / Match / Lens total team throw-ins / Over 17.5 +101",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "team_total",
      subjectKind: "team",
      statLabel: "throw-ins",
      sideKind: "over",
      eventLabel: "Lens vs Bodo/Glimt",
    });
    expect(
      classifyWagerMarket(
        "L.Basketball #541 Bulls/Magic O 108 -110 - For 1st Half",
        "L",
        1,
      ),
    ).toEqual({
      marketType: "total",
      subjectKind: "event",
      statLabel: null,
      sideKind: "over",
      eventLabel: "Bulls/Magic",
    });
    // "<Team> team total" (soccer goals) is a team total with no stat label,
    // not a "total" stat bucket.
    expect(
      classifyWagerMarket(
        "M.G314861001 Soccer - England U21 vs Slovakia U21 / Match / England U21 team total / Over 2.5 -116",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "team_total",
      subjectKind: "team",
      statLabel: null,
      sideKind: "over",
      eventLabel: "England U21 vs Slovakia U21",
    });

    // Mapper carries the breakdown through (AF12 prop shape).
    const mapped = mapStreamWager({
      WagerNumber: 772170003,
      AgentID: "TESTACCT",
      CustomerID: "AF12",
      WagerType: "M",
      AmountWagered: 38400,
      ToWinAmount: 30000,
      InsertDateTime: "2026-12-08 22:05:30.133",
      TicketWriter: "GSBUILDER",
      ShortDesc:
        "M.G16892836 Top Soccer - Slovan Bratislava vs Shakhtar Donetsk (Ukr) / Match / Slovan Bratislava total tackles / Over 16.5 -128",
    });
    expect(mapped?.marketType).toBe("team_total");
    expect(mapped?.subjectKind).toBe("team");
    expect(mapped?.statLabel).toBe("tackles");
    expect(mapped?.sideKind).toBe("over");
    expect(mapped?.eventLabel).toBe(
      "Slovan Bratislava vs Shakhtar Donetsk (Ukr)",
    );
    expect(mapped?.leagueLabel).toBe("Top Soccer");
  });

  test("leagueLabelFromDescription takes structured sport prefixes only", () => {
    expect(
      leagueLabelFromDescription(
        "M.G16892836 Top Soccer - Slovan Bratislava vs Shakhtar Donetsk (Ukr) / Match / Slovan Bratislava total tackles / Over 16.5 -128",
      ),
    ).toBe("Top Soccer");
    expect(
      leagueLabelFromDescription(
        "M.G16927307 Basketball - Utah Jazz vs Los Angeles Lakers / Game / Total Points / Collin Sexton Over 13.5 -107&#x0D;\n",
      ),
    ).toBe("Basketball");
    expect(
      leagueLabelFromDescription(
        "C:FOOTBALL - Detroit Lions vs Atlanta Falcons / Game / Winner / Detroit Lions -110",
      ),
    ).toBe("Football");
    expect(
      leagueLabelFromDescription(
        "M.G1 Fifa Women's World Cup - England vs Spain / Match / Total / Over 2.5 -110",
      ),
    ).toBe("Fifa Women's World Cup");
    // Compact rows carry no competition prefix.
    expect(
      leagueLabelFromDescription(
        "S.Football #190 Mississippi St +6 -110 - For Game",
      ),
    ).toBeNull();
    // Draw-prop picks with vs/digits are not sport prefixes.
    expect(
      leagueLabelFromDescription(
        "#224519 Draw ( OFI vs Hapoel Beer Sheva ) +130",
      ),
    ).toBeNull();
    expect(leagueLabelFromDescription("")).toBeNull();
    expect(leagueLabelFromDescription(null)).toBeNull();
  });

  test("polish: canonical sport for minor sports and MMA; segment-aligned classifier", () => {
    expect(
      sportOfWagerDescription("C:MARTIAL ARTS - #UFC Fight Night Props"),
    ).toBe("Martial Arts");
    expect(
      sportOfWagerDescription(
        "MMA - Ciryl Gane vs Josh Hokit / Match / Winner / Gane -200",
      ),
    ).toBe("Martial Arts");
    expect(
      sportOfWagerDescription(
        "Cricket - India vs West Indies / Match / Winner / India -150",
      ),
    ).toBe("Cricket");
    expect(
      sportOfWagerDescription(
        "Top Soccer - France vs Italy / Match / Total / Over 2.5 -110",
      ),
    ).toBe("Soccer");

    // Structured minor-sport row carries parser sport through the mapper.
    const cricket = mapStreamWager({
      WagerNumber: 9101,
      AgentID: "AG1",
      CustomerID: "C1",
      WagerType: "M",
      AmountWagered: 10000,
      ToWinAmount: 9000,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "GSLIVE",
      ShortDesc:
        "M.G1 Cricket - India vs West Indies / Match / Winner (2 way) / West Indies +290",
    });
    expect(cricket?.sport).toBe("Cricket");

    // Tennis doubles slashes shift segments: period-anchored alignment keeps
    // market/stat honest and drops the leaked event label.
    expect(
      classifyWagerMarket(
        "M.G314860552 Tennis - Anastasia Tikhonova / Elena Pridankina vs Lara Salden / Dalila Jakupovic / Match / Total / Over 17.5 -160",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "total",
      subjectKind: "event",
      statLabel: null,
      sideKind: "over",
      eventLabel: null,
    });
    // No-period structured rows: market segment follows the head directly.
    expect(
      classifyWagerMarket(
        "S.Hockey - Uta Mammoth vs St. Louis Blues / Winner (2 way) / Uta Mammoth +111",
        "S",
        1,
      ),
    ).toEqual({
      marketType: "moneyline",
      subjectKind: "team",
      statLabel: null,
      sideKind: "pick",
      eventLabel: "Uta Mammoth vs St. Louis Blues",
    });
  });

  test("enhance: shifted doubles segments drop event label; MMA league stays verbatim", () => {
    // Tennis doubles names shift segments (period lands at index 3): the
    // parser event label is a single player, not the matchup — must be null.
    expect(
      classifyWagerMarket(
        "M.G321499004\r\nTennis - Erik Grevelius / Adam Heinonen vs Constantin Frantzen / Bart Stevens / Match / Winner (2 way) / Erik Grevelius / Adam Heinonen -280&#x0D;\n",
        "M",
        1,
      ),
    ).toEqual({
      marketType: "moneyline",
      subjectKind: "team",
      statLabel: null,
      sideKind: "pick",
      eventLabel: null,
    });
    // Board-verbatim league labels: MMA is its own wire prefix (like Top
    // Soccer vs Soccer); sport canonicalizes to Martial Arts separately.
    expect(
      leagueLabelFromDescription(
        "M.G1 MMA - Ciryl Gane vs Josh Hokit / Match / Winner (2 way) / Ciryl Gane -200",
      ),
    ).toBe("MMA");
    expect(
      sportOfWagerDescription(
        "MMA - Ciryl Gane vs Josh Hokit / Match / Winner / Gane -200",
      ),
    ).toBe("Martial Arts");
  });

  test("mapper stores anchored market/period segments (slash-named teams)", () => {
    const mapped = mapStreamWager({
      WagerNumber: 772170612,
      AgentID: "TESTACCT",
      CustomerID: "AF12",
      WagerType: "M",
      AmountWagered: 30000,
      ToWinAmount: 30300,
      InsertDateTime: "2026-12-08 22:16:31.157",
      TicketWriter: "GSBUILDER",
      ShortDesc:
        "M.G16892946 Top Soccer - Lens vs Bodo/Glimt / Match / Lens total throw-ins / Over 17.5 +101",
    });
    expect(mapped?.market).toBe("Lens total throw-ins");
    expect(mapped?.subSport).toBe("Match");
    expect(mapped?.leagueLabel).toBe("Top Soccer");
    expect(mapped?.eventLabel).toBe("Lens vs Bodo/Glimt");
  });

  test("parseStructuredSegments anchors on the period segment", () => {
    expect(
      parseStructuredSegments(
        "M.G16892946 Top Soccer - Lens vs Bodo/Glimt / Match / Lens total throw-ins / Over 17.5 +101",
      ),
    ).toEqual({
      sportPrefix: "Top Soccer",
      eventText: "Lens vs Bodo/Glimt",
      periodSegment: "Match",
      marketSegment: "Lens total throw-ins",
      selectionSegment: "Over 17.5 +101",
      periodIdx: 1,
    });
    // Doubles: extra " / " name pieces live in the head; period anchors at 3.
    const doubles = parseStructuredSegments(
      "M.G321499004\r\nTennis - Erik Grevelius / Adam Heinonen vs Constantin Frantzen / Bart Stevens / Match / Winner (2 way) / Erik Grevelius / Adam Heinonen -280&#x0D;\n",
    );
    expect(doubles?.sportPrefix).toBe("Tennis");
    expect(doubles?.eventText).toBe(
      "Erik Grevelius / Adam Heinonen vs Constantin Frantzen / Bart Stevens",
    );
    expect(doubles?.periodSegment).toBe("Match");
    expect(doubles?.marketSegment).toBe("Winner (2 way)");
    expect(doubles?.periodIdx).toBe(3);
    // No period segment: market directly follows the head.
    const noPeriod = parseStructuredSegments(
      "S.Hockey - Uta Mammoth vs St. Louis Blues / Winner (2 way) / Uta Mammoth +111",
    );
    expect(noPeriod?.periodSegment).toBeNull();
    expect(noPeriod?.marketSegment).toBe("Winner (2 way)");
    expect(noPeriod?.periodIdx).toBe(-1);
    // Period last: market segment empty, selection empty.
    const periodLast = parseStructuredSegments(
      "M.G1 Tennis - Player A vs Player B / Something / Match",
    );
    expect(periodLast?.periodSegment).toBe("Match");
    expect(periodLast?.marketSegment).toBe("");
    // Compact rows and junk are not structured.
    expect(
      parseStructuredSegments(
        "S.Football #190 Mississippi St +6 -110 - For Game",
      ),
    ).toBeNull();
    expect(parseStructuredSegments(null)).toBeNull();
  });

  test("harden: oversized event labels and inputs fail closed", () => {
    const longTeamA = "A".repeat(100);
    const longTeamB = "B".repeat(100);
    const longEvent = classifyWagerMarket(
      `M.G1 Tennis - ${longTeamA} vs ${longTeamB} / Match / Winner (2 way) / ${longTeamA} -110`,
      "M",
      1,
    );
    expect(longEvent.eventLabel).toBeNull();

    const padded =
      "M.G1 Tennis - Player A vs Player B / Match / Winner (2 way) / Player A -110 " +
      "x".repeat(9000);
    const huge = classifyWagerMarket(padded, "M", 1);
    expect(huge.marketType).toBeNull();
    expect(huge.eventLabel).toBeNull();
  });

  test("computeBreakdownFillRates reports non-null rates; empty input is 0", () => {
    expect(computeBreakdownFillRates([])).toEqual({
      period: 0,
      marketType: 0,
      subjectKind: 0,
      statLabel: 0,
      sideKind: 0,
      leagueLabel: 0,
      eventLabel: 0,
    });
    const full = {
      period: "GAME",
      marketType: "total",
      subjectKind: "event",
      statLabel: "tackles",
      sideKind: "over",
      leagueLabel: "Top Soccer",
      eventLabel: "A vs B",
    };
    const sparse = {
      period: null,
      marketType: null,
      subjectKind: null,
      statLabel: null,
      sideKind: null,
      leagueLabel: null,
      eventLabel: null,
    };
    expect(computeBreakdownFillRates([full, sparse])).toEqual({
      period: 0.5,
      marketType: 0.5,
      subjectKind: 0.5,
      statLabel: 0.5,
      sideKind: 0.5,
      leagueLabel: 0.5,
      eventLabel: 0.5,
    });
  });

  test("harden: oversized descriptions fail closed in sport detection", () => {
    // Sport word buried past the head slice must not be found.
    expect(sportOfWagerDescription("x".repeat(5000) + " Football")).toBeNull();
    // Graded builder: oversized desc skips the shared parser entirely, so a
    // structured tail past the cap cannot set the sport.
    const hugeDesc =
      "x".repeat(9000) + "Hockey - A vs B / Match / Winner (2 way) / A +100";
    const rows = buildGradedWagers(
      [
        {
          CustomerID: "GP300",
          TicketNumber: "9087000001",
          WagerNumber: "1",
          WagerType: "M",
          WagerStatus: "W",
          AmountWagered: 10000,
          AmountWon: 9000,
          AmountLost: 0,
          AmountRefunded: 0,
          Description: hugeDesc,
          AcceptedDateTime: "2026-12-11 10:00:00.000",
          TicketWriter: "GSLIVE",
        },
      ],
      new Map(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sport).toBeNull();
  });

  test("normalizeWagerPeriod canonical tokens incl. F5/hockey/null cases", () => {
    expect(normalizeWagerPeriod("Game")).toBe("GAME");
    expect(normalizeWagerPeriod("1st Half")).toBe("1H");
    expect(normalizeWagerPeriod("2nd Half")).toBe("2H");
    expect(normalizeWagerPeriod("1st Quarter")).toBe("1Q");
    expect(normalizeWagerPeriod("4th Quarter")).toBe("4Q");
    expect(normalizeWagerPeriod("1st Period")).toBe("1P");
    expect(normalizeWagerPeriod("3rd Period")).toBe("3P");
    expect(normalizeWagerPeriod("F5")).toBe("F5");
    expect(normalizeWagerPeriod("live")).toBeNull();
    expect(normalizeWagerPeriod("3rd Set")).toBe("S3");
    expect(normalizeWagerPeriod("")).toBeNull();
    expect(normalizeWagerPeriod(null)).toBeNull();
  });
});

describe("graded outcome join + enrichment fields", () => {
  test("stream mapper fills wagerType/legCount/isLive/rotNum/venue with PENDING defaults", () => {
    const w = mapStreamWager({
      WagerNumber: 9200,
      AgentID: "AG1",
      CustomerID: "C9",
      WagerType: "S",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "GSLIVE",
      ShortDesc: "S.Football #190 Mississippi St +6 -110 - For Game",
    });
    expect(w?.wagerType).toBe("S");
    expect(w?.legCount).toBe(1);
    expect(w?.isLive).toBe(1);
    expect(w?.rotNum).toBe(190);
    expect(w?.venue).toBe("FANTASY_402");
    expect(w?.status).toBe("PENDING");
    expect(w?.netUsd).toBeNull();
    expect(w?.gradedAt).toBeNull();
  });

  test("parseGradedOutcomes aggregates per ticket (cents -> USD, mixed status)", () => {
    const outcomes = parseGradedOutcomes([
      { TicketNumber: "T1", WagerStatus: "W", AmountWon: 2000, AmountLost: 0 },
      { TicketNumber: "T1", WagerStatus: "W", AmountWon: 500, AmountLost: 0 },
      { TicketNumber: "T2", WagerStatus: "L", AmountWon: 0, AmountLost: 1500 },
      {
        TicketNumber: "T3",
        WagerStatus: "X",
        AmountWon: 0,
        AmountLost: 0,
        AmountRefunded: 900,
      },
      { TicketNumber: "T4", WagerStatus: "W", AmountWon: 1000, AmountLost: 0 },
      { TicketNumber: "T4", WagerStatus: "L", AmountWon: 0, AmountLost: 400 },
      { WagerStatus: "W", AmountWon: 999 },
    ]);
    expect(outcomes.get("T1")).toEqual({ status: "WON", netUsd: 25 });
    expect(outcomes.get("T2")).toEqual({ status: "LOST", netUsd: -15 });
    expect(outcomes.get("T3")).toEqual({ status: "VOID", netUsd: 0 });
    expect(outcomes.get("T4")).toEqual({ status: "MIXED", netUsd: 6 });
    expect(outcomes.size).toBe(4);

    // graded-today shape: float-string cent amounts + PUSH status code.
    const todayShape = parseGradedOutcomes([
      {
        TicketNumber: "T9",
        WagerStatus: "P",
        AmountWon: "0.0",
        AmountLost: "0.0",
        AmountRefunded: "5000.0",
      },
      {
        TicketNumber: "T10",
        WagerStatus: "W",
        AmountWon: "585000.0",
        AmountLost: "0.0",
      },
    ]);
    expect(todayShape.get("T9")).toEqual({ status: "PUSH", netUsd: 0 });
    expect(todayShape.get("T10")).toEqual({ status: "WON", netUsd: 5850 });
  });

  test("applyGradedOutcomes leaves unmatched wagers PENDING/null-honest", () => {
    const w = mapStreamWager({
      WagerNumber: 9300,
      AgentID: "AG1",
      CustomerID: "C9",
      WagerType: "S",
      AmountWagered: 11000,
      ToWinAmount: 10000,
      InsertDateTime: "2026-12-11 12:00:00.000",
      TicketWriter: "Internet",
      ShortDesc: "S.Football #190 Mississippi St +6 -110 - For Game",
    })!;
    const outcomes = new Map([["9300", { status: "WON", netUsd: 12.5 }]]);
    const { wagers, matched } = applyGradedOutcomes([w], outcomes);
    expect(matched).toBe(1);
    expect(wagers[0]?.status).toBe("WON");
    expect(wagers[0]?.netUsd).toBe(12.5);
    expect(wagers[0]?.gradedAt).toBeNull();

    const unmatched = applyGradedOutcomes([w], new Map());
    expect(unmatched.matched).toBe(0);
    expect(unmatched.wagers[0]?.status).toBe("PENDING");
    expect(unmatched.wagers[0]?.netUsd).toBeNull();
  });
});

describe("buildLedgerCustomers", () => {
  test("roster union: pattern enrichment wins, tree master resolves, SYNTH excluded, subnets clamped", () => {
    const snapshot: CustomerPatternsSnapshot = {
      schemaVersion: 1,
      generatedAt: GENERATED_AT,
      windowDays: 30,
      rowCount: 2,
      rows: [
        patternRow(),
        patternRow({
          customerId: "PATONLY1",
          agentId: "AGP",
          masterAgentId: null,
          ringClusterId: null,
          ipSubnets: [],
        }),
      ],
    };
    const { customers, subnets } = buildLedgerCustomers({
      roster: [
        { customerId: "C1", agentId: "AG1" },
        { customerId: "ROSTERONLY", agentId: "AGX" },
        { customerId: "SYNTH_1", agentId: "AGX" },
      ],
      snapshot,
      treeNodes: {
        AG1: { p: "MID1", t: "A" },
        MID1: { p: "TOPMASTER", t: "M" },
        TOPMASTER: { p: null, t: "M" },
        AGX: { p: "TOPMASTER", t: "A" },
        AGP: { p: "TOPMASTER", t: "A" },
      },
    });
    const byId = new Map(customers.map((c) => [c.customerId, c]));
    expect(byId.has("SYNTH_1")).toBe(false);
    expect(customers).toHaveLength(3);

    const c1 = byId.get("C1")!;
    expect(c1.masterAgentId).toBe("TOPMASTER");
    expect(c1.clvBps).toBe(120);
    expect(c1.ringClusterId).toBe("ring-M1");
    expect(c1.styles).toEqual(["sharp"]);

    const rosterOnly = byId.get("ROSTERONLY")!;
    expect(rosterOnly.agentId).toBe("AGX");
    expect(rosterOnly.masterAgentId).toBe("TOPMASTER");
    expect(rosterOnly.clvBps).toBeNull();
    expect(rosterOnly.venues).toEqual(["FANTASY_402"]);

    const patOnly = byId.get("PATONLY1")!;
    expect(patOnly.masterAgentId).toBe("TOPMASTER");

    expect(subnets).toEqual([{ customerId: "C1", subnet: "104.28.14.0/24" }]);
  });

  test("duplicate roster entries collapse by upper-cased id", () => {
    const snapshot: CustomerPatternsSnapshot = {
      schemaVersion: 1,
      generatedAt: GENERATED_AT,
      windowDays: 30,
      rowCount: 0,
      rows: [],
    };
    const { customers } = buildLedgerCustomers({
      roster: [
        { customerId: "dup1", agentId: "A1" },
        { customerId: "DUP1", agentId: "A1" },
      ],
      snapshot,
      treeNodes: null,
    });
    expect(customers).toHaveLength(1);
  });
});

describe("graded table builder (merge + map)", () => {
  const todayRows = [
    {
      CustomerID: "GP300",
      TicketNumber: "1078846973",
      WagerNumber: "1",
      WagerType: "M",
      AmountWagered: "100000.0",
      AmountWon: "0.0",
      AmountLost: "100000.0",
      WagerStatus: "L",
      Description:
        "G321451043\r\nHockey - Uta Mammoth vs St. Louis Blues / Match (Including OT) / Winner (2 way) / Uta Mammoth +111&#x0D;\n",
      AcceptedDateTime: "2026-11-12 22:42:57.603",
      TicketWriter: "GSLIVE",
    },
    {
      CustomerID: "SYNTH_9",
      TicketNumber: "999",
      WagerType: "S",
      AmountWagered: "5000.0",
      AmountWon: "4500.0",
      AmountLost: "0.0",
      WagerStatus: "W",
      Description: "Football #120 Pittsburgh -3 -117 - For Game",
      AcceptedDateTime: "2026-11-12 10:00:00.000",
    },
  ];
  const scheduledRows = [
    {
      CustomerID: "GP300",
      TicketNumber: "1078846973",
      WagerNumber: "1",
      WagerStatus: "L",
      AmountWagered: 100000,
      AmountWon: 0,
      AmountLost: 100000,
      AmountRefunded: 0,
      AcceptedDateTime: "2026-11-12 22:42:57.603",
      TicketWriter: "GSLIVE",
    },
    {
      CustomerID: "GP300",
      TicketNumber: "1079000001",
      WagerNumber: "1",
      WagerStatus: "W",
      AmountWagered: 2200,
      AmountWon: 2000,
      AmountLost: 0,
      AmountRefunded: 0,
      AcceptedDateTime: "2026-11-20 10:00:00.000",
      TicketWriter: "Internet",
    },
  ];

  test("mergeGradedRows: scheduled wins amounts/status, today description survives, deduped by ticket", () => {
    const merged = mergeGradedRows(todayRows, scheduledRows);
    expect(merged).toHaveLength(3);
    const t1 = merged.find((r) => r.TicketNumber === "1078846973");
    expect(t1?.Description).toContain("Hockey");
    expect(t1?.AmountLost).toBe(100000);
  });

  test("buildGradedWagers: cents->USD, status canonical, SYNTH excluded, agent from roster map", () => {
    const merged = mergeGradedRows(todayRows, scheduledRows);
    const rows = buildGradedWagers(merged, new Map([["GP300", "AGGP"]]));
    expect(rows.map((r) => r.ticketNumber)).toEqual([
      "1078846973",
      "1079000001",
    ]);
    const loss = rows[0]!;
    expect(loss.customerId).toBe("GP300");
    expect(loss.agentId).toBe("AGGP");
    expect(loss.sport).toBe("Hockey");
    expect(loss.wagerType).toBe("M");
    expect(loss.status).toBe("LOST");
    expect(loss.stakeUsd).toBe(1000);
    expect(loss.netUsd).toBe(-1000);
    expect(loss.acceptedAt).toBe("2026-11-12T22:42:57.603");
    const win = rows[1]!;
    expect(win.status).toBe("WON");
    expect(win.netUsd).toBe(20);
    expect(win.sport).toBeNull();
  });
});
