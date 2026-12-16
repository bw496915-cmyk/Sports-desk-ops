/**
 * Ledger + queue contract (phase 2): write-ahead ensure state machine under a
 * fake createFn (success / definitive 400 / timeout-after-create / concurrent
 * ensure), tombstones, reconcile, dedupe persistence, and queue pacing/
 * priority/aging under a fake clock.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TickerLedger,
  classifyCreateError,
  ensureTopicFlow,
  type CreateTopicOutcome,
} from "../lib/ticker_ledger.ts";
import { ChatSendQueue } from "../lib/ticker_queue.ts";

async function tempLedger(): Promise<{ ledger: TickerLedger; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "ticker-ledger-"));
  return { ledger: new TickerLedger(join(dir, "ledger.sqlite")), dir };
}

const CHAT = "-100999";
const flow = (
  ledger: TickerLedger,
  createFn: (s: AbortSignal) => Promise<CreateTopicOutcome>,
) =>
  ensureTopicFlow(ledger, {
    chatId: CHAT,
    slug: "single/props",
    name: "Props",
    iconColor: 7322096,
    timeoutMs: 50,
    createFn,
  });

describe("ticker ledger ensure protocol", () => {
  test("success: one create call, topic confirmed, second ensure is a no-op read", async () => {
    const { ledger } = await tempLedger();
    let calls = 0;
    const created = (s: AbortSignal): Promise<CreateTopicOutcome> => {
      calls += 1;
      void s;
      return Promise.resolve({ ok: true, threadId: 42 });
    };
    const first = await flow(ledger, created);
    expect(first.status).toBe("confirmed");
    if (first.status === "confirmed") expect(first.topic.threadId).toBe(42);
    const second = await flow(ledger, created);
    expect(second.status).toBe("exists");
    expect(calls).toBe(1);
    ledger.close();
  });

  test("naming standard enforced before any API call", async () => {
    const { ledger } = await tempLedger();
    let calls = 0;
    const createFn = async () => {
      calls += 1;
      return { ok: true as const, threadId: 1 };
    };
    await expect(
      ensureTopicFlow(ledger, {
        chatId: CHAT,
        slug: "Bad Slug",
        name: "x",
        iconColor: null,
        createFn,
      }),
    ).rejects.toThrow(/invalid topic slug/u);
    await expect(
      ensureTopicFlow(ledger, {
        chatId: CHAT,
        slug: "single/props",
        name: "Bad/Name",
        iconColor: null,
        createFn,
      }),
    ).rejects.toThrow(/must not contain "\/"/u);
    expect(calls).toBe(0);
    ledger.close();
  });

  test("definitive 400: op failed, no topic row, retry allowed as new op", async () => {
    const { ledger } = await tempLedger();
    const rejected = (): Promise<CreateTopicOutcome> =>
      Promise.resolve({
        ok: false,
        httpStatus: 400,
        description: "Bad Request: not enough rights to create a topic",
      });
    const r = await flow(ledger, rejected);
    expect(r.status).toBe("failed");
    expect(ledger.getTopicBySlug(CHAT, "single/props")).toBeNull();
    const good = (): Promise<CreateTopicOutcome> =>
      Promise.resolve({ ok: true, threadId: 7 });
    expect((await flow(ledger, good)).status).toBe("confirmed");
    ledger.close();
  });

  test("timeout after server-side create: uncertain, never auto-retried, reconcile confirms", async () => {
    const { ledger } = await tempLedger();
    let calls = 0;
    // Simulates a lost response: server created the topic, client sees only the abort.
    const lost = (signal: AbortSignal): Promise<CreateTopicOutcome> =>
      new Promise((_resolve, reject) => {
        calls += 1;
        signal.addEventListener("abort", () =>
          reject(new Error("aborted (timeout)")),
        );
      });
    const r = await flow(ledger, lost);
    expect(r.status).toBe("uncertain");
    if (r.status !== "uncertain") throw new Error("expected uncertain");
    const again = await flow(ledger, lost);
    expect(again.status).toBe("uncertain");
    expect(calls).toBe(1); // second ensure must NOT call the API again
    const topic = ledger.reconcile(
      r.opId,
      99,
      "single/props",
      7322096,
      Date.now(),
    );
    expect(topic.threadId).toBe(99);
    expect((await flow(ledger, lost)).status).toBe("exists");
    ledger.close();
  });

  test("5xx is uncertain; 429 is a clean failure", () => {
    expect(classifyCreateError(500, "Internal Server Error")).toBe("uncertain");
    expect(classifyCreateError(undefined, undefined)).toBe("uncertain");
    expect(classifyCreateError(429, "Too Many Requests")).toBe("failed");
    expect(classifyCreateError(400, "not enough rights")).toBe("failed");
    expect(classifyCreateError(403, "blocked")).toBe("failed");
  });

  test("concurrent ensure for one slug makes exactly one create call", async () => {
    const { ledger } = await tempLedger();
    let calls = 0;
    let release: (() => void) | null = null;
    const slow = (): Promise<CreateTopicOutcome> =>
      new Promise((resolve) => {
        calls += 1;
        release = () => resolve({ ok: true, threadId: 55 });
      });
    const p1 = flow(ledger, slow);
    const p2 = flow(ledger, slow);
    await Bun.sleep(10);
    const callsWhileInFlight = calls;
    release?.();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(callsWhileInFlight).toBe(1);
    expect(calls).toBe(1);
    const statuses = [r1.status, r2.status].sort();
    // One caller confirms; the other observed the claim (pending) or the row.
    expect(statuses.some((s) => s === "confirmed")).toBe(true);
    ledger.close();
  });

  test("tombstone: deleted slug cannot be silently reused", async () => {
    const { ledger } = await tempLedger();
    await flow(ledger, () => Promise.resolve({ ok: true, threadId: 10 }));
    ledger.markTopicDeleted(CHAT, 10, Date.now());
    const r = await flow(ledger, () =>
      Promise.resolve({ ok: true, threadId: 11 }),
    );
    expect(r.status).toBe("tombstoned");
    ledger.close();
  });

  test("observed + service-message application (created/edited/closed)", async () => {
    const { ledger } = await tempLedger();
    const now = Date.now();
    ledger.observeTopic({
      chatId: CHAT,
      threadId: 77,
      name: null,
      source: "message",
      confidence: "observed",
      nowMs: now,
    });
    expect(ledger.getTopicByThread(CHAT, 77)?.name).toBeNull();
    ledger.applyTopicEdited(CHAT, 77, "nba", undefined, now + 1);
    expect(ledger.getTopicByThread(CHAT, 77)?.name).toBe("nba");
    ledger.applyTopicClosed(CHAT, 77, true, now + 2);
    expect(ledger.getTopicByThread(CHAT, 77)?.isClosed).toBe(true);
    ledger.applyTopicClosed(CHAT, 77, false, now + 3);
    expect(ledger.getTopicByThread(CHAT, 77)?.isClosed).toBe(false);
    ledger.close();
  });

  test("snapshotTo writes a reopenable copy with the same data", async () => {
    const { ledger, dir } = await tempLedger();
    ledger.markSeen(["snap-key"], 42);
    ledger.setMeta("k", "v");
    const snap = join(dir, "snap.sqlite");
    ledger.snapshotTo(snap);
    ledger.close();
    const copy = new TickerLedger(snap);
    expect(copy.hasSeen("snap-key")).toBe(true);
    expect(copy.getMeta("k")).toBe("v");
    copy.close();
  });

  test("dedupe + meta persist across reopen; prune honours horizon", async () => {
    const { ledger, dir } = await tempLedger();
    ledger.markSeen(["a", "b"], 1000);
    ledger.setMeta("offset", "12345");
    ledger.close();
    const reopened = new TickerLedger(join(dir, "ledger.sqlite"));
    expect(reopened.hasSeen("a")).toBe(true);
    expect(reopened.hasSeen("zzz")).toBe(false);
    expect(reopened.getMeta("offset")).toBe("12345");
    expect(reopened.pruneSeen(2000)).toBe(2);
    expect(reopened.hasSeen("a")).toBe(false);
    reopened.close();
  });
});

describe("per-ticket lifecycle state", () => {
  test("baselined → alerted → reminded → confirmed transitions preserve frozen facts", async () => {
    const { ledger } = await tempLedger();
    const key = "9101-9101|Internet";
    ledger.noteTicketBaselined({
      rowKey: key,
      wagerNumber: "9101",
      login: "G440",
      nowMs: 1000,
    });
    expect(ledger.getTicketByKey(key)?.state).toBe("baselined");
    ledger.noteTicketAlerted({
      rowKey: key,
      wagerNumber: "9101",
      login: "G440",
      routeKey: "single/props",
      destChatId: "-100999",
      destThreadId: 42,
      messageId: 77,
      family: "single",
      subtype: "prop",
      sport: "Football",
      leagues: "NFL",
      period: "Game",
      structure: "single",
      market: "prop",
      amountCents: 45445,
      nowMs: 2000,
    });
    let t = ledger.getTicketByKey(key);
    expect(t?.state).toBe("alerted");
    expect(t?.firstSeenAt).toBe(1000);
    expect(t?.alertedAt).toBe(2000);
    expect(t?.routeKey).toBe("single/props");
    expect(t?.period).toBe("Game"); // frozen at alert time
    expect(t?.structure).toBe("single");
    expect(t?.market).toBe("prop");
    ledger.noteTicketReminder({
      rowKey: key,
      wagerNumber: "9101",
      login: "G440",
      reminderCount: 2,
      nowMs: 3000,
    });
    t = ledger.getTicketByKey(key);
    expect(t?.reminderCount).toBe(2);
    expect(t?.state).toBe("alerted"); // reminder must not resurrect/lose state
    expect(t?.routeKey).toBe("single/props"); // frozen facts preserved
    expect(t?.period).toBe("Game"); // period survives reminder upserts
    ledger.noteTicketConfirmed({
      rowKey: key,
      wagerNumber: "9101",
      login: "G440",
      decision: "rebet",
      source: "telegram",
      decidedByUserId: 8013171035,
      destChatId: "-100999",
      destThreadId: 42,
      nowMs: 4000,
    });
    t = ledger.getTicketByKey(key);
    expect(t?.state).toBe("confirmed");
    expect(t?.decision).toBe("rebet");
    expect(t?.decidedByUserId).toBe(8013171035);
    expect(t?.confirmedAt).toBe(4000);
    expect(ledger.getTicketsByWager("9101").length).toBe(1);
    ledger.close();
  });

  test("backfillTicketFacts fills only missing display facts, never overwrites", async () => {
    const { ledger } = await tempLedger();
    const key = "9102-9102|Internet";
    ledger.noteTicketAlerted({
      rowKey: key,
      wagerNumber: "9102",
      login: "G440",
      routeKey: "dm",
      destChatId: "555",
      destThreadId: null,
      messageId: 5,
      family: "single",
      subtype: "spread",
      sport: "Hockey",
      leagues: null,
      amountCents: 100,
      nowMs: 1000,
    });
    expect(ledger.getTicketByKey(key)?.period).toBeNull();
    expect(ledger.getTicketByKey(key)?.structure).toBeNull();
    expect(ledger.getTicketByKey(key)?.market).toBeNull();
    expect(
      ledger.backfillTicketFacts({
        rowKey: key,
        wagerNumber: "9102",
        login: "G440",
        period: "Game",
        structure: "single",
        market: "spread",
        nowMs: 2000,
      }),
    ).toBe(true);
    expect(ledger.getTicketByKey(key)?.period).toBe("Game");
    expect(ledger.getTicketByKey(key)?.structure).toBe("single");
    expect(ledger.getTicketByKey(key)?.market).toBe("spread");
    expect(ledger.getTicketByKey(key)?.state).toBe("alerted"); // state preserved
    expect(
      ledger.backfillTicketFacts({
        rowKey: key,
        wagerNumber: "9102",
        login: "G440",
        period: "1H",
        structure: "parlay",
        market: "prop",
        nowMs: 3000,
      }),
    ).toBe(false); // nothing left to fill
    expect(ledger.getTicketByKey(key)?.period).toBe("Game"); // not overwritten
    expect(ledger.getTicketByKey(key)?.structure).toBe("single");
    expect(ledger.getTicketByKey(key)?.market).toBe("spread");
    ledger.backfillTicketFacts({
      rowKey: "missing-key",
      wagerNumber: "9999",
      login: "G440",
      period: "Game",
      nowMs: 3000,
    });
    expect(ledger.getTicketByKey("missing-key")).toBeNull(); // no phantom ticket
    ledger.close();
  });

  test("migration: pre-period schema upgrades in place, legacy row preserved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ticker-ledger-migration-"));
    const path = join(dir, "ledger.sqlite");
    // DB shaped like the schema before period/structure/market/last_seen_at.
    const raw = new Database(path, { create: true });
    raw.exec(`CREATE TABLE tickets (
      row_key TEXT PRIMARY KEY,
      wager_number TEXT NOT NULL,
      login TEXT NOT NULL,
      state TEXT NOT NULL,
      route_key TEXT,
      dest_chat_id TEXT,
      dest_thread_id INTEGER,
      message_id INTEGER,
      family TEXT,
      subtype TEXT,
      sport TEXT,
      leagues TEXT,
      amount_cents INTEGER,
      decision TEXT,
      decision_source TEXT,
      decided_by_user_id INTEGER,
      reminder_count INTEGER NOT NULL DEFAULT 0,
      send_failures INTEGER NOT NULL DEFAULT 0,
      first_seen_at INTEGER NOT NULL,
      alerted_at INTEGER,
      last_reminder_at INTEGER,
      confirmed_at INTEGER,
      updated_at INTEGER NOT NULL
    )`);
    raw
      .query(
        "INSERT INTO tickets (row_key, wager_number, login, state, sport, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("legacy-1", "9103", "G440", "alerted", "Hockey", 1000, 1000);
    raw.close();

    const ledger = new TickerLedger(path);
    const legacy = ledger.getTicketByKey("legacy-1");
    expect(legacy?.sport).toBe("Hockey");
    expect(legacy?.period).toBeNull();
    expect(legacy?.structure).toBeNull();
    expect(legacy?.market).toBeNull();
    expect(legacy?.lastSeenAt).toBeNull();

    ledger.noteTicketAlerted({
      rowKey: "9103-9103|Internet",
      wagerNumber: "9103",
      login: "G440",
      routeKey: "single/props",
      destChatId: "-100999",
      destThreadId: null,
      messageId: 9,
      family: "single",
      subtype: "prop",
      sport: "Hockey",
      leagues: "NHL",
      period: "Game",
      structure: "single",
      market: "prop",
      amountCents: 500,
      nowMs: 2000,
    });
    const upgraded = ledger.getTicketByKey("9103-9103|Internet");
    expect(upgraded?.period).toBe("Game");
    expect(upgraded?.structure).toBe("single");
    expect(upgraded?.market).toBe("prop");
    ledger.close();
  });

  test("send failures increment, poisoned sticks, prune keeps confirmed", async () => {
    const { ledger } = await tempLedger();
    const base = { rowKey: "k1", wagerNumber: "9201", login: "G440" };
    ledger.noteTicketSendFailed({ ...base, nowMs: 1000 });
    ledger.noteTicketSendFailed({ ...base, nowMs: 2000 });
    expect(ledger.getTicketByKey("k1")?.sendFailures).toBe(2);
    expect(ledger.getTicketByKey("k1")?.state).toBe("send_failed");
    ledger.noteTicketPoisoned({ ...base, nowMs: 3000 });
    expect(ledger.getTicketByKey("k1")?.state).toBe("poisoned");
    ledger.noteTicketConfirmed({
      rowKey: "k2",
      wagerNumber: "9202",
      login: "G440",
      decision: "passed",
      source: "desk",
      decidedByUserId: null,
      nowMs: 1000,
    });
    const pruned = ledger.pruneTickets(5000);
    expect(pruned).toBe(1); // poisoned k1 pruned, confirmed k2 kept
    expect(ledger.getTicketByKey("k2")).not.toBeNull();
    expect(ledger.listTickets("confirmed").length).toBe(1);
    ledger.close();
  });
});

describe("per-ticket last-seen, aligned prune, expiry", () => {
  test("noteTicketSeen touches lastSeenAt without regressing state", async () => {
    const { ledger } = await tempLedger();
    const key = "k-seen";
    ledger.noteTicketSeen({
      rowKey: key,
      wagerNumber: "9301",
      login: "G440",
      nowMs: 1000,
    });
    expect(ledger.getTicketByKey(key)?.state).toBe("seen");
    expect(ledger.getTicketByKey(key)?.lastSeenAt).toBe(1000);
    ledger.noteTicketAlerted({
      rowKey: key,
      wagerNumber: "9301",
      login: "G440",
      routeKey: "dm",
      destChatId: "123",
      destThreadId: null,
      messageId: 9,
      family: "single",
      subtype: "spread",
      sport: "Basketball",
      leagues: null,
      amountCents: 100,
      nowMs: 2000,
    });
    ledger.noteTicketSeen({
      rowKey: key,
      wagerNumber: "9301",
      login: "G440",
      nowMs: 5000,
    });
    const t = ledger.getTicketByKey(key);
    expect(t?.state).toBe("alerted");
    expect(t?.lastSeenAt).toBe(5000);
    ledger.close();
  });

  test("reminder after confirmation never downgrades confirmed state", async () => {
    const { ledger } = await tempLedger();
    const key = "k-conf";
    ledger.noteTicketConfirmed({
      rowKey: key,
      wagerNumber: "9302",
      login: "G440",
      decision: "passed",
      source: "telegram",
      decidedByUserId: 1,
      nowMs: 1000,
    });
    ledger.noteTicketReminder({
      rowKey: key,
      wagerNumber: "9302",
      login: "G440",
      reminderCount: 1,
      nowMs: 2000,
    });
    expect(ledger.getTicketByKey(key)?.state).toBe("confirmed");
    ledger.close();
  });

  test("aligned prune keeps seen keys whose ticket is live on tape", async () => {
    const { ledger } = await tempLedger();
    // Future bet: seen long ago, ticket last seen recently → key must survive.
    ledger.markSeen(["future-key", "dead-key"], 1000);
    ledger.noteTicketSeen({
      rowKey: "future-key",
      wagerNumber: "9303",
      login: "G440",
      nowMs: 900_000,
    });
    const pruned = ledger.pruneSeen(500_000);
    expect(pruned).toBe(1); // only dead-key (no ticket) pruned
    expect(ledger.hasSeen("future-key")).toBe(true);
    expect(ledger.hasSeen("dead-key")).toBe(false);
    ledger.close();
  });

  test("expireStaleTickets expires only stale unconfirmed tickets and returns wagers", async () => {
    const { ledger } = await tempLedger();
    ledger.noteTicketSeen({
      rowKey: "k-old",
      wagerNumber: "9304",
      login: "G440",
      nowMs: 1000,
    });
    ledger.noteTicketAlerted({
      rowKey: "k-old",
      wagerNumber: "9304",
      login: "G440",
      routeKey: "dm",
      destChatId: "123",
      destThreadId: null,
      messageId: 3,
      family: "single",
      subtype: "spread",
      sport: null,
      leagues: null,
      amountCents: 1,
      nowMs: 2000,
    });
    ledger.noteTicketSeen({
      rowKey: "k-old",
      wagerNumber: "9304",
      login: "G440",
      nowMs: 3000,
    });
    ledger.noteTicketConfirmed({
      rowKey: "k-done",
      wagerNumber: "9305",
      login: "G440",
      decision: "rebet",
      source: "desk",
      decidedByUserId: null,
      nowMs: 1000,
    });
    const expired = ledger.expireStaleTickets(10_000, 20_000);
    expect(expired).toEqual([{ rowKey: "k-old", wagerNumber: "9304" }]);
    expect(ledger.getTicketByKey("k-old")?.state).toBe("expired");
    expect(ledger.getTicketByKey("k-done")?.state).toBe("confirmed");
    ledger.close();
  });
});

describe("chat send queue", () => {
  function fakeClock() {
    let now = 0;
    return {
      now: () => now,
      sleep: (ms: number) => {
        now += ms;
        return Promise.resolve();
      },
      get: () => now,
    };
  }

  test("pacing: spacing and token bucket bound send starts", async () => {
    const clock = fakeClock();
    const q = new ChatSendQueue({ now: clock.now, sleep: clock.sleep });
    const starts: number[] = [];
    const tasks = Array.from({ length: 8 }, (_, i) =>
      q.enqueue("chat1", "normal", async () => {
        starts.push(clock.get());
        return i;
      }),
    );
    await Promise.all(tasks);
    // capacity 3, refill 1/3s, spacing 1s: starts at 0,1,2 then 3,4,5... (token at 3s, spacing)
    expect(starts.length).toBe(8);
    for (let i = 1; i < starts.length; i++)
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(1000);
    expect(starts.filter((t) => t < 3000).length).toBeLessThanOrEqual(3);
    expect(starts[7]).toBeGreaterThanOrEqual(7000);
  });

  test("priority: big jumps normal while first send is blocked", async () => {
    const clock = fakeClock();
    const q = new ChatSendQueue({ now: clock.now, sleep: clock.sleep });
    const order: string[] = [];
    let release: (() => void) | null = null;
    const blocker = q.enqueue("c", "critical", async () => {
      order.push("blocker-start");
      await new Promise<void>((r) => {
        release = r;
      });
      order.push("blocker-end");
    });
    await Bun.sleep(5);
    const normal = q.enqueue("c", "normal", async () => {
      order.push("normal");
    });
    const big = q.enqueue("c", "big", async () => {
      order.push("big");
    });
    await Bun.sleep(5);
    release?.();
    await Promise.all([blocker, normal, big]);
    expect(order).toEqual(["blocker-start", "blocker-end", "big", "normal"]);
  });

  test("aging: a starved normal task is promoted ahead of fresh reminders (and big)", async () => {
    const clock = fakeClock();
    const q = new ChatSendQueue({
      now: clock.now,
      sleep: clock.sleep,
      starveMs: 1000,
    });
    const order: string[] = [];
    let release: (() => void) | null = null;
    const blocker = q.enqueue("c", "critical", async () => {
      await new Promise<void>((r) => {
        release = r;
      });
    });
    await Bun.sleep(5);
    const aged = q.enqueue("c", "normal", async () => {
      order.push("aged-normal");
    });
    clock.sleep(1500); // advance fake now beyond starveMs (sleep is the clock)
    const big = q.enqueue("c", "big", async () => {
      order.push("big");
    });
    await Bun.sleep(5);
    release?.();
    await Promise.all([blocker, aged, big]);
    expect(order).toEqual(["aged-normal", "big"]);
  });

  test("separate chats pace independently", async () => {
    const clock = fakeClock();
    const q = new ChatSendQueue({ now: clock.now, sleep: clock.sleep });
    const startsA: number[] = [];
    const startsB: number[] = [];
    const a = Promise.all(
      Array.from({ length: 4 }, () =>
        q.enqueue("A", "normal", async () => {
          startsA.push(clock.get());
        }),
      ),
    );
    const b = Promise.all(
      Array.from({ length: 4 }, () =>
        q.enqueue("B", "normal", async () => {
          startsB.push(clock.get());
        }),
      ),
    );
    await Promise.all([a, b]);
    expect(startsA.length).toBe(4);
    expect(startsB.length).toBe(4);
    // Each chat got its own capacity-3 burst: 4th send in each waits for refill.
    expect(startsA[3]).toBeGreaterThanOrEqual(3000);
    expect(startsB[3]).toBeGreaterThanOrEqual(3000);
  });
});
