import { describe, expect, test } from "bun:test";
import {
  computePpmRowVersion,
  createPpmDeltaPoller,
  fetchPpmBetReportWindow,
  mapPpmBetReportRow,
  mapPpmBetStatus,
  PpmHttpError,
  summarizePpmApiTickets,
  validateIngestWsUrl,
  type PpmRawBetRow,
} from "../lib/ppm_bet_report_poller.ts";
import {
  resolvePpmManagerSession,
  type PpmSecretReader,
} from "../lib/ppm_manager_auth.ts";
import {
  LINEPROS_UPSTREAM_FILTER_QUERY,
  startLineProsMcpServer,
} from "../src/mcp_linepros_stream.ts";

function fakeReader(
  entries: Readonly<Record<string, string>>,
): PpmSecretReader {
  return {
    async get({ name }) {
      return entries[name] ?? null;
    },
  };
}

function wrapFetch(
  impl: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
): typeof fetch {
  return Object.assign(impl, { preconnect: () => {} }) as typeof fetch;
}

describe("ppm_bet_report_poller", () => {
  test("validates WS ingest URLs fail-closed (blocks ws+unix and non-loopback ws://)", () => {
    expect(validateIngestWsUrl("ws://127.0.0.1:8790/ingest/ws").hostname).toBe(
      "127.0.0.1",
    );
    expect(
      validateIngestWsUrl("wss://desk.example.test/ingest/ws").protocol,
    ).toBe("wss:");
    expect(() => validateIngestWsUrl("ws+unix:///tmp/sock")).toThrow("Unix");
    expect(() => validateIngestWsUrl("wss+unix:///tmp/sock")).toThrow("Unix");
    expect(() => validateIngestWsUrl("ws://example.com/ingest/ws")).toThrow(
      "plaintext ws://",
    );
    expect(() =>
      validateIngestWsUrl("ws://user:pass@127.0.0.1:8790/ingest/ws"),
    ).toThrow("embedded credentials");
  });

  test("maps all 7 verified PPM bet statuses including half_win and half_lose", () => {
    expect(mapPpmBetStatus({ state: "1", isWin: "0", bet: "10" })).toBe(
      "pending",
    );
    expect(
      mapPpmBetStatus({
        state: "2",
        isWin: "1",
        bet: "100",
        fVal: "1.9",
        result: "90",
      }),
    ).toBe("win");
    expect(
      mapPpmBetStatus({
        state: "2",
        isWin: "1",
        bet: "100",
        fVal: "1.9",
        result: "45",
      }),
    ).toBe("half_win");
    expect(
      mapPpmBetStatus({
        state: "2",
        isWin: "0",
        bet: "20",
        fVal: "0.866",
        result: "-2.67",
      }),
    ).toBe("half_lose");
    expect(
      mapPpmBetStatus({
        state: "2",
        isWin: "0",
        bet: "100",
        fVal: "1.9",
        result: "-100",
      }),
    ).toBe("lose");
    expect(
      mapPpmBetStatus({ state: "2", isWin: "-1", bet: "50", result: "0" }),
    ).toBe("push");
    expect(
      mapPpmBetStatus({ state: "2", isWin: "-2", bet: "20", result: "0" }),
    ).toBe("cancel");
  });

  test("maps exact cents, Free Play, and pre-masked IP without exposing raw IP", () => {
    const raw: PpmRawBetRow = {
      id: "41784366",
      betGroupId: "17166310",
      ticketNumber: "1093869483",
      eID: "212386791",
      state: "2",
      isWin: "1",
      bet: "88.34",
      fVal: "1.87365",
      result: "87.3654",
      betGroupToWin: "246.433",
      betGroupResult: "246.433",
      agent: "TESTACCT",
      partnerUserID: "DEMO_USER",
      ipAddress: "198.51.100.42",
      isFreePlay: "1",
      freeBetDetails: "Free Play (519)",
    };
    const mapped = mapPpmBetReportRow(raw)!;
    expect(mapped).toMatchObject({
      betGroup: 17166310,
      betId: 41784366,
      ticketId: 1093869483,
      eventId: 212386791,
      status: "win",
      riskCents: 8834,
      toWinCents: 24643,
      resultCents: 8737,
      groupResultCents: 24643,
      freePlay: true,
      player: "DEMO_USER",
      agent: "TESTACCT",
    });
    expect(mapped.ipMasked).toMatch(/^198\.51\.100\.0\/24#[0-9a-f]{8}$/);
    expect(JSON.stringify(mapped)).not.toContain("198.51.100.42");
  });

  test("end-to-end poller streams deltas over WS, skips unchanged rows, forwards re-grades, and summarizes compounded tickets", async () => {
    await using server = startLineProsMcpServer({
      port: 0,
      capacity: 64,
    });
    const wsUrl = `ws://127.0.0.1:${server.server.port}/ingest/ws`;
    const session = await resolvePpmManagerSession(
      { PPM_SESSION_ID: "test-gsid", PPM_GANCHROW_SESSION: "test-gate" },
      fakeReader({}),
    );
    if (session.source === "none") throw new Error("expected active session");

    let rows: PpmRawBetRow[] = [
      {
        id: "5001",
        betGroupId: "900",
        ticketNumber: "7001",
        eID: "212386791",
        state: "1",
        isWin: "0",
        bet: "100",
        fVal: "1.87365",
        result: "0",
        betGroupToWin: "246.433",
        betGroupResult: null,
        agent: "AG_1",
        partnerUserID: "U1",
        ipAddress: "203.0.113.10",
      },
      {
        id: "5002",
        betGroupId: "900",
        ticketNumber: "7001",
        eID: "212386791",
        state: "1",
        isWin: "0",
        bet: "100",
        fVal: "1.84897",
        result: "0",
        betGroupToWin: "246.433",
        betGroupResult: null,
        agent: "AG_1",
        partnerUserID: "U1",
        ipAddress: "203.0.113.10",
      },
    ];
    expect(computePpmRowVersion(rows[0]!)).not.toBe(
      computePpmRowVersion({ ...rows[0]!, state: "2", isWin: "1" }),
    );

    const mockFetch = wrapFetch(
      async () =>
        new Response(JSON.stringify({ e: 0, d: "", r: { bets: rows } }), {
          status: 200,
          headers: { "content-type": "text/html; charset=UTF-8" },
        }),
    );

    await using poller = createPpmDeltaPoller({
      session,
      wsUrl,
      fetchImpl: mockFetch,
      chunkSize: 1,
      disposeSessionOnClose: true,
    });

    // Tick 1: inserts both pending legs across 2 chunks.
    const t1 = await poller.pollOnce();
    expect(t1).toMatchObject({
      fetched: 2,
      deltasSent: 2,
      frames: 2,
      accepted: 2,
      inserted: 2,
      updated: 0,
      rejected: 0,
      apiTickets: {
        totalTickets: 1,
        gradedTickets: 0,
        pendingTickets: 1,
        totalRiskCents: 10000,
        pendingToWinCents: 24643,
      },
    });
    expect(server.stream.ring.summarize().tickets.compoundedTickets).toEqual({
      coveredTickets: 1,
      missingTickets: 0,
      gradedToWinCents: 0,
      pendingToWinCents: 24643,
      gradedResultCents: 0,
      gradedHouseProfitCents: 0,
      singleLegGradedHouseProfitCents: 0,
      multiLegGradedHouseProfitCents: 0,
    });

    // Tick 2: unchanged -> 0 deltas sent (and releaseIdleTransport keeps poller + seenVersions intact).
    poller.releaseIdleTransport();
    const t2 = await poller.pollOnce();
    expect(t2).toMatchObject({ fetched: 2, deltasSent: 0, frames: 0 });

    // Tick 3: both legs grade win -> 2 updates sent!
    rows = rows.map((r, idx) => ({
      ...r,
      state: "2",
      isWin: "1",
      result: idx === 0 ? "87.37" : "84.90",
      betGroupResult: "246.433",
      gradeTime: "2026-12-14 21:48:27.557",
    }));
    const t3 = await poller.pollOnce();
    expect(t3).toMatchObject({
      fetched: 2,
      deltasSent: 2,
      accepted: 2,
      inserted: 0,
      updated: 2,
      rejected: 0,
      apiTickets: {
        totalTickets: 1,
        gradedTickets: 1,
        pendingTickets: 0,
        gradedResultCents: 24643,
        gradedHouseProfitCents: -24643,
      },
    });
    expect(summarizePpmApiTickets(rows).gradedToWinCents).toBe(24643);
    expect(server.stream.ring.stats().uniqueRows).toBe(2);
    expect(server.stream.ring.readSince(0, "tsv").text).not.toContain(
      "203.0.113.10",
    );
    expect(LINEPROS_UPSTREAM_FILTER_QUERY).toContain("dateFilterBy=logTime");

    // Strict Bun.deepEquals parity across compounded single + multi-leg totals.
    const ringSummary = server.stream.ring.summarize();
    expect(ringSummary.tickets.compoundedTickets).not.toBeNull();
    const apiProjected = {
      totalTickets: t3.apiTickets.totalTickets,
      gradedTickets: t3.apiTickets.gradedTickets,
      pendingTickets: t3.apiTickets.pendingTickets,
      totalRiskCents: t3.apiTickets.totalRiskCents,
      cashRiskCents: t3.apiTickets.cashRiskCents,
      freePlayRiskCents: t3.apiTickets.freePlayRiskCents,
      gradedRiskCents: t3.apiTickets.gradedRiskCents,
      pendingRiskCents: t3.apiTickets.pendingRiskCents,
      gradedToWinCents: t3.apiTickets.gradedToWinCents,
      pendingToWinCents: t3.apiTickets.pendingToWinCents,
      gradedResultCents: t3.apiTickets.gradedResultCents,
      gradedHouseProfitCents: t3.apiTickets.gradedHouseProfitCents,
    };
    const ringProjected = {
      totalTickets: ringSummary.tickets.total,
      gradedTickets: ringSummary.tickets.graded,
      pendingTickets: ringSummary.tickets.pending,
      totalRiskCents: ringSummary.tickets.riskCents,
      cashRiskCents: ringSummary.tickets.cashRiskCents,
      freePlayRiskCents: ringSummary.tickets.freePlayRiskCents,
      gradedRiskCents: ringSummary.tickets.gradedRiskCents,
      pendingRiskCents: ringSummary.tickets.pendingRiskCents,
      gradedToWinCents: ringSummary.tickets.compoundedTickets!.gradedToWinCents,
      pendingToWinCents:
        ringSummary.tickets.compoundedTickets!.pendingToWinCents,
      gradedResultCents:
        ringSummary.tickets.compoundedTickets!.gradedResultCents,
      gradedHouseProfitCents:
        ringSummary.tickets.compoundedTickets!.gradedHouseProfitCents,
    };
    expect(Bun.deepEquals(apiProjected, ringProjected, true)).toBe(true);
    expect(t3.transport).toBe("custom-fetch");
    expect(t3.dateFilterBy).toBe("logTime");
    expect(t3.rowsQueried).toBe(2);
    expect(t3.testAcctQueried).toBeNull();
    expect(t3.resynced).toBe(false);
    expect(t3.ipFamilies).toEqual({ v4: 2, v6: 0, empty: 0, other: 0 });
    expect(t3.fetchMs).toBeGreaterThanOrEqual(0);
    expect(t3.mapMs).toBeGreaterThanOrEqual(0);
    expect(t3.sendMs).toBeGreaterThanOrEqual(0);
  });

  test("hardens compounded multi-leg profit, includeTestAccounts merge, 401 session refresh, 429 Retry-After, and WS resync", async () => {
    const server1 = startLineProsMcpServer({ port: 0, capacity: 64 });
    const port = server1.server.port!;
    const wsUrl = `ws://127.0.0.1:${port}/ingest/ws`;

    const s1 = await resolvePpmManagerSession(
      { PPM_SESSION_ID: "gsid-old", PPM_GANCHROW_SESSION: "gate-old" },
      fakeReader({}),
    );
    const s2 = await resolvePpmManagerSession(
      { PPM_SESSION_ID: "gsid-new", PPM_GANCHROW_SESSION: "gate-new" },
      fakeReader({}),
    );
    if (s1.source === "none" || s2.source === "none") {
      throw new Error("expected active sessions");
    }

    const bulkRows: PpmRawBetRow[] = [
      {
        id: "6001",
        betGroupId: "1001",
        ticketNumber: "8001",
        eID: "111",
        state: "2",
        isWin: "1",
        bet: "100",
        fVal: "1.9",
        result: "90",
        betGroupToWin: "90",
        betGroupResult: "90",
        agent: "AG_MAIN",
        ipAddress: "198.51.100.1",
      },
      {
        id: "6002",
        betGroupId: "1002",
        ticketNumber: "8002",
        eID: "111",
        state: "2",
        isWin: "1",
        bet: "50",
        fVal: "2.0",
        result: "50",
        betGroupToWin: "200",
        betGroupResult: "75",
        agent: "AG_MAIN",
        ipAddress: "2001:db8::1",
      },
      {
        id: "6003",
        betGroupId: "1002",
        ticketNumber: "8002",
        eID: "112",
        state: "2",
        isWin: "-2",
        bet: "50",
        fVal: "2.0",
        result: "0",
        betGroupToWin: "200",
        betGroupResult: "75",
        agent: "AG_MAIN",
        ipAddress: "2001:db8::1",
      },
    ];
    const testAcctRows: PpmRawBetRow[] = [
      {
        id: "7001",
        betGroupId: "1003",
        ticketNumber: "8003",
        eID: "212386791",
        state: "2",
        isWin: "0",
        bet: "100",
        fVal: "1.9",
        result: "-100",
        betGroupToWin: "215.89",
        betGroupResult: "-100",
        agent: "TESTACCT",
        ipAddress: "198.51.100.99",
      },
    ];

    let refreshCount = 0;
    let firstCall = true;
    const mockFetch = wrapFetch(async (_url, init) => {
      const body = new URLSearchParams(String(init?.body ?? ""));
      const agent = body.get("agent") ?? "";
      if (firstCall) {
        firstCall = false;
        return new Response("expired", { status: 401 });
      }
      return new Response(
        JSON.stringify({
          e: 0,
          d: "",
          r: { bets: agent === "TESTACCT" ? testAcctRows : bulkRows },
        }),
        { status: 200 },
      );
    });

    await using poller = createPpmDeltaPoller({
      session: s1,
      wsUrl,
      includeTestAccounts: true,
      refreshSession: async () => {
        refreshCount += 1;
        return s2;
      },
      fetchImpl: mockFetch,
      disposeSessionOnClose: true,
    });

    const t1 = await poller.pollOnce();
    expect(refreshCount).toBe(1);
    expect(t1.rowsQueried).toBe(3);
    expect(t1.testAcctQueried).toBe(1);
    expect(t1.fetched).toBe(4);
    expect(t1.ipFamilies).toEqual({ v4: 2, v6: 2, empty: 0, other: 0 });
    expect(server1.stream.ring.summarize().tickets.compoundedTickets).toEqual({
      coveredTickets: 3,
      missingTickets: 0,
      gradedToWinCents: 50589,
      pendingToWinCents: 0,
      gradedResultCents: 6500,
      gradedHouseProfitCents: -6500,
      singleLegGradedHouseProfitCents: 1000,
      multiLegGradedHouseProfitCents: -7500,
    });

    // Close server1 and replace with a fresh empty server2 on the same port -> poller resyncs!
    await server1[Symbol.asyncDispose]();
    await Bun.sleep(50);

    await using server2 = startLineProsMcpServer({ port, capacity: 64 });
    const t2 = await poller.pollOnce();
    expect(t2.resynced).toBe(true);
    expect(t2.deltasSent).toBe(4);
    expect(t2.inserted).toBe(4);
    expect(server2.stream.ring.stats().uniqueRows).toBe(4);

    // Verify 429 Retry-After parsing into PpmHttpError.
    const rateLimitedFetch = wrapFetch(
      async () =>
        new Response("slow down", {
          status: 429,
          headers: { "retry-after": "12" },
        }),
    );
    let caught: unknown;
    try {
      await fetchPpmBetReportWindow(s2, { fetchImpl: rateLimitedFetch });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PpmHttpError);
    expect((caught as PpmHttpError).status).toBe(429);
    expect((caught as PpmHttpError).retryAfterMs).toBe(12_000);
  });
});
