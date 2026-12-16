/**
 * @file ticker_phase2.test.ts
 * @description Phase-2 lib contract: sender thread/reply params + thread_not_found
 * classification, destination-aware tap authz (chat+thread+message+operator),
 * service-message ingestion routing, card dest round-trip, tracker seeding.
 */
import { describe, expect, test } from "bun:test";

import type { F402TickerRow } from "../lib/f402_ingest.ts";
import {
  WatchedTickerTracker,
  closeTickerForumTopic,
  pollWatchedTickerOnce,
  reopenTickerForumTopic,
  applyTickerConfirmations,
  parseConfirmedTickerCards,
  parseOpenTickerCards,
  sendTickerTelegramMessage,
  serializeConfirmedTickerCards,
  serializeOpenTickerCards,
  type OpenTickerCard,
  type TickerIngestedUpdate,
} from "../lib/f402_ticker_telegram.ts";

function row(overrides: Partial<F402TickerRow> = {}): F402TickerRow {
  return {
    login: "G440",
    customerId: "CUST1",
    agentId: "A1",
    agentLogin: "G4T",
    ticketWriter: "Internet",
    wagerNumber: "9101",
    ticketNumber: "",
    wagerType: "S",
    shortDesc: "S.Basketball #658 Oral Roberts -6 -115 - For Game",
    insertedAt: "2026-12-15 10:00:00",
    vip: "0",
    amountWagered: 525000,
    toWinAmount: 500000,
    volumeAmount: 500000,
    ...overrides,
  };
}

interface Call {
  readonly method: string;
  readonly body: Record<string, unknown>;
}

function mockFetch(updates: unknown[], handler?: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetchFn = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    const method = url.split("/").pop() ?? "";
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const call = { method, body };
    calls.push(call);
    if (handler !== undefined) return handler(call);
    if (method === "getUpdates")
      return Response.json({ ok: true, result: updates });
    return Response.json({ ok: true, result: true });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const GROUP_CHAT = -1006061191810;
const OPERATOR = 8013171035;

function tapUpdate(updateId: number, over: Record<string, unknown> = {}) {
  return {
    update_id: updateId,
    callback_query: {
      id: `q${updateId}`,
      data: "c:r:9101",
      from: { id: OPERATOR },
      message: {
        message_id: 77,
        chat: { id: GROUP_CHAT },
        message_thread_id: 42,
        is_topic_message: true,
      },
      ...over,
    },
  };
}

describe("sender threading + classification", () => {
  test("messageThreadId and replyParameters reach the payload", async () => {
    const { calls, fetchFn } = mockFetch([], () =>
      Response.json({ ok: true, result: { message_id: 5 } }),
    );
    const r = await sendTickerTelegramMessage("hi", {
      botToken: "TESTTOKEN",
      chatId: String(GROUP_CHAT),
      messageThreadId: 42,
      replyParameters: { messageId: 77 },
      fetchFn,
    });
    expect(r.ok).toBe(true);
    const send = calls.find((c) => c.method === "sendMessage");
    expect(send?.body.message_thread_id).toBe(42);
    expect(send?.body.reply_parameters).toEqual({ message_id: 77 });
  });

  test("400 message thread not found classifies as thread_not_found", async () => {
    const { fetchFn } = mockFetch([], () =>
      Response.json(
        {
          ok: false,
          error_code: 400,
          description: "Bad Request: message thread not found",
        },
        { status: 400 },
      ),
    );
    const r = await sendTickerTelegramMessage("hi", {
      botToken: "TESTTOKEN",
      chatId: String(GROUP_CHAT),
      messageThreadId: 999,
      fetchFn,
    });
    expect(r.ok).toBe(false);
    expect(r.failureClass).toBe("thread_not_found");
  });
});

describe("forum topic lifecycle helpers", () => {
  test("close/reopen post chat_id + message_thread_id and map failures", async () => {
    const ok = mockFetch([], () => Response.json({ ok: true, result: true }));
    const closed = await closeTickerForumTopic({
      botToken: "TESTTOKEN",
      chatId: String(GROUP_CHAT),
      threadId: 42,
      fetchFn: ok.fetchFn,
    });
    expect(closed.ok).toBe(true);
    const closeCall = ok.calls.find((c) => c.method === "closeForumTopic");
    expect(closeCall?.body).toEqual({
      chat_id: String(GROUP_CHAT),
      message_thread_id: 42,
    });

    const bad = mockFetch([], () =>
      Response.json(
        {
          ok: false,
          error_code: 400,
          description: "Bad Request: not enough rights",
        },
        { status: 400 },
      ),
    );
    const reopened = await reopenTickerForumTopic({
      botToken: "TESTTOKEN",
      chatId: String(GROUP_CHAT),
      threadId: 42,
      fetchFn: bad.fetchFn,
    });
    expect(reopened.ok).toBe(false);
    if (!reopened.ok) {
      expect(reopened.httpStatus).toBe(400);
      expect(reopened.description).toContain("not enough rights");
    }
    expect(bad.calls.some((c) => c.method === "reopenForumTopic")).toBe(true);
  });
});

describe("destination-aware tap authz", () => {
  const dest = {
    chatId: String(GROUP_CHAT),
    threadId: 42,
    routeKey: "single/props",
  };
  const groupCard = (): Map<string, OpenTickerCard> =>
    new Map([["9101", { messageId: 77, row: row(), dest }]]);

  test("operator tap in the right thread confirms and edits in the group chat", async () => {
    const { calls, fetchFn } = mockFetch([tapUpdate(1)]);
    const cards = groupCard();
    let decidedBy: number | null = null;
    let confirmedDest: unknown = null;
    const applied = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "8013171035",
      cards,
      fetchFn,
      operatorUserIds: new Set([OPERATOR]),
      onConfirmed: (e) => {
        decidedBy = e.decidedByUserId;
        confirmedDest = e.dest;
      },
    });
    expect(applied.confirmed).toBe(1);
    expect(cards.size).toBe(0);
    expect(decidedBy).toBe(OPERATOR);
    expect(confirmedDest).toEqual(dest);
    const edit = calls.find((c) => c.method === "editMessageText");
    expect(edit?.body.chat_id).toBe(String(GROUP_CHAT));
  });

  test("non-operator tap is answered and ignored", async () => {
    const bad = tapUpdate(2);
    (bad.callback_query.from as { id: number }).id = 424242;
    const { calls, fetchFn } = mockFetch([bad]);
    const cards = groupCard();
    const applied = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "8013171035",
      cards,
      fetchFn,
      operatorUserIds: new Set([OPERATOR]),
    });
    expect(applied.confirmed).toBe(0);
    expect(cards.size).toBe(1);
    expect(calls.some((c) => c.method === "editMessageText")).toBe(false);
  });

  test("tap in the wrong thread is answered and ignored", async () => {
    const wrongThread = tapUpdate(3, {
      message: {
        message_id: 77,
        chat: { id: GROUP_CHAT },
        message_thread_id: 7,
        is_topic_message: true,
      },
    });
    const { calls, fetchFn } = mockFetch([wrongThread]);
    const cards = groupCard();
    const applied = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "8013171035",
      cards,
      fetchFn,
      operatorUserIds: new Set([OPERATOR]),
    });
    expect(applied.confirmed).toBe(0);
    expect(calls.some((c) => c.method === "editMessageText")).toBe(false);
  });

  test("service messages and membership updates route to onUpdate; offset still advances", async () => {
    const updates = [
      {
        update_id: 10,
        message: {
          message_id: 88,
          chat: { id: GROUP_CHAT, type: "supergroup", is_forum: true },
          message_thread_id: 42,
          is_topic_message: true,
          from: { id: OPERATOR },
          forum_topic_created: { name: "single/props", icon_color: 7322096 },
        },
      },
      {
        update_id: 11,
        my_chat_member: {
          chat: { id: GROUP_CHAT },
          from: { id: OPERATOR },
          old_chat_member: { status: "member" },
          new_chat_member: { status: "administrator" },
        },
      },
    ];
    const { fetchFn } = mockFetch(updates);
    const seen: TickerIngestedUpdate[] = [];
    const applied = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "8013171035",
      cards: new Map(),
      fetchFn,
      onUpdate: (e) => {
        seen.push(e);
      },
    });
    expect(applied.offset).toBe(12);
    expect(seen.length).toBe(2);
    expect(seen[0]?.kind).toBe("service_message");
    if (seen[0]?.kind === "service_message") {
      expect(seen[0].threadId).toBe(42);
      expect(seen[0].forumTopicCreated?.name).toBe("single/props");
    }
    expect(seen[1]?.kind).toBe("chat_member");
  });
});

describe("baseline callback", () => {
  test("onBaselinedRow fires once per baselined watched row, never for publishBaseline sends", async () => {
    const a = row({ wagerNumber: "9101" });
    const b = row({ wagerNumber: "9102", login: "OTHER9" });
    const probe = async () => ({
      endpoint: "test",
      httpStatus: 200,
      rows: 2,
      fields: [],
      ticks: [a, b],
      durationMs: 0,
      fetchedAtIso: new Date().toISOString(),
      error: null,
    });
    const baselined: string[] = [];
    const tracker = new WatchedTickerTracker(["G440"]);
    const first = await pollWatchedTickerOnce({
      probe,
      tracker,
      watermark: 0,
      send: async () => ({ ok: true, messageId: 1 }),
      onBaselinedRow: (r) => {
        baselined.push(r.wagerNumber);
      },
    });
    expect(first.status).toBe("baseline");
    expect(baselined).toEqual(["9101"]);
    const second = await pollWatchedTickerOnce({
      probe,
      tracker,
      watermark: first.watermark,
      send: async () => ({ ok: true, messageId: 1 }),
      onBaselinedRow: (r) => {
        baselined.push(r.wagerNumber);
      },
    });
    expect(second.status).toBe("noop");
    expect(baselined).toEqual(["9101"]); // not refired

    const publishTracker = new WatchedTickerTracker(["G440"], {
      publishBaseline: true,
    });
    const published: string[] = [];
    const sent: string[] = [];
    await pollWatchedTickerOnce({
      probe,
      tracker: publishTracker,
      watermark: 0,
      send: async (r) => {
        sent.push(r.wagerNumber);
        return { ok: true, messageId: 2 };
      },
      onBaselinedRow: (r) => {
        published.push(r.wagerNumber);
      },
    });
    expect(sent).toEqual(["9101"]);
    expect(published).toEqual([]);
  });

  test("onRowSeen fires for watched rows on every drain, including already-seen", async () => {
    const a = row({ wagerNumber: "9101" });
    const b = row({ wagerNumber: "9102", login: "OTHER9" });
    const probe = async () => ({
      endpoint: "test",
      httpStatus: 200,
      rows: 2,
      fields: [],
      ticks: [a, b],
      durationMs: 0,
      fetchedAtIso: new Date().toISOString(),
      error: null,
    });
    const seen: string[] = [];
    const tracker = new WatchedTickerTracker(["G440"]);
    const opts = {
      probe,
      tracker,
      send: async () => ({ ok: true, messageId: 1 }),
      onRowSeen: (r: F402TickerRow) => {
        seen.push(r.wagerNumber);
      },
    };
    const first = await pollWatchedTickerOnce({ ...opts, watermark: 0 });
    await pollWatchedTickerOnce({ ...opts, watermark: first.watermark });
    // Watched row observed on both drains; unwatched never.
    expect(seen).toEqual(["9101", "9101"]);
  });
});

describe("card destination persistence + tracker seeding", () => {
  test("open and confirmed cards round-trip dest (and decidedBy)", () => {
    const dest = {
      chatId: String(GROUP_CHAT),
      threadId: 42,
      routeKey: "single/props",
    };
    const open = new Map<string, OpenTickerCard>([
      ["9101", { messageId: 77, row: row(), dest }],
    ]);
    expect(
      parseOpenTickerCards(serializeOpenTickerCards(open)).get("9101")?.dest,
    ).toEqual(dest);
    const confirmed = new Map([
      [
        "9101",
        {
          messageId: 77,
          decision: "rebet" as const,
          confirmedAt: "2026-12-15T10:00:00.000Z",
          source: "telegram" as const,
          row: row(),
          dest,
          decidedByUserId: OPERATOR,
        },
      ],
    ]);
    const back = parseConfirmedTickerCards(
      serializeConfirmedTickerCards(confirmed),
    ).get("9101");
    expect(back?.dest).toEqual(dest);
    expect(back?.decidedByUserId).toBe(OPERATOR);
  });

  test("seeded tracker resumes without baseline: unseen rows alert on first drain", () => {
    const a = row({ wagerNumber: "9101" });
    const b = row({ wagerNumber: "9102" });
    const probeTracker = new WatchedTickerTracker(["G440"]);
    probeTracker.newWatchedRows([a]); // baseline commits A
    const seeded = new Set(probeTracker.seenKeys());
    const resumed = new WatchedTickerTracker(["G440"], { seededSeen: seeded });
    expect(resumed.baselineEstablished).toBe(true);
    const fresh = resumed.newWatchedRows([a, b]);
    expect(fresh.map((r) => r.wagerNumber)).toEqual(["9102"]);
  });
});
