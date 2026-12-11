import { expect, test } from "bun:test";
import { capturePendingFeed } from "../lib/pending_feed.ts";

const now = Date.parse("2026-12-11T18:00:00Z");
const row = {
  Login: "SYNTHETIC",
  TicketNumber: 1000,
  WagerNumber: 1,
  WagerStatus: "P",
  AmountWagered: 10000,
  ToWinAmount: 20000,
  totalPicks: 1,
  AcceptedDateTime: "2026-12-11 10:00:00.000",
  SportType: "Football",
  PeriodDescription: "Game",
  Team1RotNum: 243,
  Team2RotNum: 244,
  Team1ID: "Home",
  Team2ID: "Away",
  ChosenTeamID: "Away",
  AdjSpread: -4,
};

test("fetches only the agreed pending request and returns a sanitized live rollup", async () => {
  let calls = 0;
  const result = await capturePendingFeed(
    " agent ",
    " owner ",
    async (body) => {
      calls++;
      expect(JSON.parse(body)).toEqual({
        agentID: "AGENT",
        agentOwner: "OWNER",
        path: "/qubic/api/Manager/getPending",
        RRO: 1,
        date: "2026-12-05",
        wagerType: "",
        sort: "1",
        typeSort: "2",
        week: 0,
        customerID: "0",
      });
      return Response.json({
        LIST: [
          { ...row, Password: "private-secret" },
          { ...row, Team1RotNum: 245 },
        ],
      });
    },
    now,
  );
  expect(calls).toBe(1);
  expect(result.rowCount).toBe(2);
  expect(result.ticketCount).toBe(1);
  expect(result.observedAt).toBe(new Date(now).toISOString());
  const artifact = JSON.parse(result.body);
  expect(artifact._meta).toEqual({
    version: now,
    asOf: result.observedAt,
    slaSeconds: 3600,
    live: true,
    complete: true,
    totalCount: 1,
    returnedCount: 1,
    producer: "f402_pending_bridge3b",
    source: "Manager/getPending",
  });
  expect(artifact).toMatchObject({
    kind: "f402-pending",
    generatedAt: result.observedAt,
    provenance: { live: true, sourceKind: "capture" },
    totals: { totalStakeCents: 10000, potentialPayoutCents: 20000 },
  });
  expect(result.body).not.toContain("private-secret");
  expect(result.body).not.toContain("SYNTHETIC");
});

test("includes open and pending statuses from the pending endpoint", async () => {
  const result = await capturePendingFeed(
    "A",
    "A",
    async () =>
      Response.json([row, { ...row, TicketNumber: 1001, WagerStatus: "O" }]),
    now,
  );
  expect(result.ticketCount).toBe(2);
});

test("accepts an explicit empty array without fabricating pending wagers", async () => {
  const result = await capturePendingFeed(
    "A",
    "A",
    async () => Response.json([]),
    now,
  );
  expect(result.ticketCount).toBe(0);
  expect(result.rowCount).toBe(0);
});

test("rejects malformed shapes and invalid financial rows", async () => {
  for (const payload of [
    {},
    { LIST: "" },
    { LIST: [null] },
    [{ ...row, AmountWagered: "10000" }],
    [{ ...row, WagerStatus: "W" }],
    [{ ...row, TicketNumber: null }],
    [{ ...row, Team1RotNum: -1, Team2RotNum: -1 }],
  ])
    await expect(
      capturePendingFeed("A", "A", async () => Response.json(payload), now),
    ).rejects.toThrow("ERR_PENDING_FEED_INVALID");
});

test("rejects failed, stale, login and malformed responses with generic errors", async () => {
  for (const response of [
    new Response("secret", { status: 403 }),
    new Response("secret", { headers: { "content-type": "text/html" } }),
    Response.json([], { headers: { age: "61" } }),
    new Response("not-json-secret"),
  ])
    await expect(
      capturePendingFeed("A", "A", async () => response, now),
    ).rejects.toThrow("ERR_PENDING_FEED_INVALID");
  await expect(
    capturePendingFeed(
      "A",
      "A",
      async () => {
        throw new Error("secret");
      },
      now,
    ),
  ).rejects.toThrow("ERR_PENDING_FEED_INVALID");
});

test("rejects missing scope before fetching", async () => {
  let calls = 0;
  await expect(
    capturePendingFeed(
      "",
      "A",
      async () => {
        calls++;
        return Response.json([]);
      },
      now,
    ),
  ).rejects.toThrow("ERR_PENDING_FEED_INVALID");
  expect(calls).toBe(0);
});
