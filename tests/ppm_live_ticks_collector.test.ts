import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import {
  PPM_LIVE_EVENT_DATA_TOPIC,
  PpmLiveTicksCollector,
  applyJsonPatchInPlace,
  decodeSpandoraFrame,
  liveCoefficientsTopic,
  parseBinaryAttachmentTopic,
} from "../lib/ppm_live_ticks_collector.ts";
import { PpmLiveTickStore } from "../lib/ppm_live_ticks_store.ts";
import type { PpmSocketLike } from "../lib/ppm_socket_feed.ts";

class FakeSocket implements PpmSocketLike {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<
    string,
    Array<
      (event: {
        data?: unknown;
        message?: unknown;
        error?: { code?: unknown } | undefined;
      }) => void
    >
  >();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  addEventListener(
    type: string,
    handler: (event: {
      data?: unknown;
      message?: unknown;
      error?: { code?: unknown } | undefined;
    }) => void,
  ): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(handler);
    this.listeners.set(type, arr);
  }

  emit(
    type: string,
    event: {
      data?: unknown;
      message?: unknown;
      error?: { code?: unknown } | undefined;
    },
  ): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

function gzipJson(value: unknown): Uint8Array<ArrayBuffer> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return Bun.gzipSync(bytes) as Uint8Array<ArrayBuffer>;
}

describe("ppm_live_ticks_collector wire helpers", () => {
  test("decodeSpandoraFrame preserves both snapshot objects and RFC-6902 patch arrays", () => {
    const snap = decodeSpandoraFrame(
      gzipJson({
        isDiff: false,
        ti: { t: 1_795_615_000_000, h: "abc" },
        payload: { s: {} },
      }),
    );
    expect(snap.isDiff).toBe(false);
    expect(snap.payload).toEqual({ s: {} });
    expect(snap.patch).toBeNull();
    expect(snap.rawSha256).toHaveLength(64);

    const diff = decodeSpandoraFrame(
      gzipJson({
        isDiff: true,
        ti: { t: 1_795_615_005_000 },
        payload: [
          { op: "replace", path: "/s/5/170/3056/210157911/12/l", value: true },
        ],
      }),
    );
    expect(diff.isDiff).toBe(true);
    expect(diff.payload).toBeNull();
    expect(diff.patch).toEqual([
      { op: "replace", path: "/s/5/170/3056/210157911/12/l", value: true },
    ]);
  });

  test("applyJsonPatchInPlace mutates nested arrays/objects per RFC-6902", () => {
    const doc: Record<string, unknown> = {
      m: [2, 1],
      gp: 2,
      t: 4800,
      ht: false,
    };
    applyJsonPatchInPlace(doc, [
      { op: "replace", path: "/m/0", value: 3 },
      { op: "replace", path: "/t", value: 5100 },
      { op: "add", path: "/tu", value: 1_795_615_127_172 },
    ]);
    expect(doc).toEqual({
      m: [3, 1],
      gp: 2,
      t: 5100,
      ht: false,
      tu: 1_795_615_127_172,
    });
  });

  test("parseBinaryAttachmentTopic extracts Socket.IO 451- topic names", () => {
    expect(
      parseBinaryAttachmentTopic(
        `451-["${liveCoefficientsTopic(209377851)}",{"_placeholder":true,"num":0}]`,
      ),
    ).toBe("live.main.U0VWU1NWUkJSMFU9.eventCoefficients.209377851");
    expect(parseBinaryAttachmentTopic('42["subscribed",[]]')).toBeNull();
  });
});

describe("PpmLiveTicksCollector end-to-end state + anomaly evaluation", () => {
  test("handles Engine.IO heartbeat, auto-subscribes live eIDs, ingests score + lock patches, and triggers snipe anomalies", () => {
    const db = new Database(":memory:");
    try {
      const store = new PpmLiveTickStore({ db });
      const fake = new FakeSocket();
      let readyCalled = false;

      const collector = new PpmLiveTicksCollector({
        store,
        reconnect: false,
        socketFactory: () => fake,
        onReady: () => {
          readyCalled = true;
        },
      });
      collector.start();

      // 1. Handshake + Engine.IO heartbeat ping -> pong
      fake.emit("message", { data: '0{"sid":"s1","pingInterval":25000}' });
      fake.emit("message", { data: '40{"sid":"ns1"}' });
      fake.emit("message", {
        data: '42["setSocketMetadata",{"event":"socketMetadataSet"}]',
      });
      fake.emit("message", {
        data: `42["subscribed",["${PPM_LIVE_EVENT_DATA_TOPIC}"]]`,
      });
      fake.emit("message", { data: "2" });

      expect(readyCalled).toBe(true);
      expect(fake.sent).toContain("40");
      expect(fake.sent).toContain(
        '42["setSocketMetadata",{"partnerId":"118","flavor":"live"}]',
      );
      expect(fake.sent).toContain(
        `42["subscribe",["${PPM_LIVE_EVENT_DATA_TOPIC}"]]`,
      );
      expect(fake.sent).toContain("3");

      // 2. eventData snapshot with 1 live event (209377851, ip: true, l: false) + 1 prematch event (ip: false)
      const base = 1_795_615_000_000;
      fake.emit("message", {
        data: `451-["${PPM_LIVE_EVENT_DATA_TOPIC}",{"_placeholder":true,"num":0}]`,
      });
      fake.emit("message", {
        data: gzipJson({
          isDiff: false,
          ti: { t: base - 5_000 },
          payload: {
            s: {
              "5": {
                "4": {
                  "23538": {
                    "209377851": [
                      ["Persib"],
                      ["FC Seoul"],
                      1_795_608_900,
                      { ip: true, l: false, ht: false },
                    ],
                    "209377001": [
                      ["Inter U19"],
                      ["Stuttgart U19"],
                      1_795_615_200,
                      { ip: false, l: false },
                    ],
                  },
                },
              },
            },
          },
        }),
      });

      const coeffTopic = liveCoefficientsTopic(209377851);
      expect(fake.sent).toContain(`42["subscribe",["${coeffTopic}"]]`);

      // 3. Initial eventCoefficients snapshot (score 2-1 at base - 2000ms)
      fake.emit("message", {
        data: `451-["${coeffTopic}",{"_placeholder":true,"num":0}]`,
      });
      fake.emit("message", {
        data: gzipJson({
          isDiff: false,
          ti: { t: base - 2_000 },
          payload: {
            id: "209377851",
            m: { m: [2, 1], gp: 2, t: 5050, ht: false, tu: base - 2_000 },
            c: {},
          },
        }),
      });

      // 4. Real-time market lock patch on eventData at base + 2500ms + score flip patch (3-1) at base + 3000ms
      fake.emit("message", {
        data: `451-["${PPM_LIVE_EVENT_DATA_TOPIC}",{"_placeholder":true,"num":0}]`,
      });
      fake.emit("message", {
        data: gzipJson({
          isDiff: true,
          ti: { t: base + 2_500 },
          payload: [
            { op: "replace", path: "/s/5/4/23538/209377851/12/l", value: true },
          ],
        }),
      });

      fake.emit("message", {
        data: `451-["${coeffTopic}",{"_placeholder":true,"num":0}]`,
      });
      fake.emit("message", {
        data: gzipJson({
          isDiff: true,
          ti: { t: base + 3_000 },
          payload: [
            { op: "replace", path: "/m/m/0", value: 3 },
            { op: "replace", path: "/m/t", value: 5055 },
            { op: "replace", path: "/m/tu", value: base + 3_000 },
          ],
        }),
      });

      // 5. Evaluate a bet placed at `base` and accepted at `base + 6000ms` against live collected ticks!
      const evalResult = store.evaluateBet({
        betId: "1085085020",
        eventId: 209377851,
        partnerUserId: "WC9380_0",
        agent: "ADAM",
        endpoint: "p118-bet-report",
        channel: "gslive",
        placedAtMs: base,
        acceptedAtMs: base + 6_000,
      });

      expect(evalResult.scoreAtPlacement).toEqual([2, 1]);
      expect(evalResult.timeUntilNextScoreSec).toBe(3);
      expect(evalResult.scoreChangedDuringDelay).toBe(true);
      expect(evalResult.blockedAtAcceptance).toBe(true);
      expect(evalResult.anomalies).toContain("SCORE_DURING_DELAY_WINDOW");
      expect(evalResult.anomalies).toContain("SUB_5S_SCORE_SNIPE");
      expect(evalResult.anomalies).toContain("ACCEPTED_WHILE_BLOCKED");

      const stats = collector.getStats();
      expect(stats.ticksIngested).toBe(3);
      expect(stats.scoreChanges).toBe(1);
      expect(stats.lockTransitions).toBe(1);
      expect(stats.subscribedEventCount).toBe(1);

      // 6. Finished event removed from eventData -> auto-unsubscribes and frees slot
      fake.emit("message", {
        data: `451-["${PPM_LIVE_EVENT_DATA_TOPIC}",{"_placeholder":true,"num":0}]`,
      });
      fake.emit("message", {
        data: gzipJson({
          isDiff: true,
          ti: { t: base + 12_000 },
          payload: [{ op: "remove", path: "/s/5/4/23538/209377851" }],
        }),
      });
      expect(fake.sent).toContain(`42["unsubscribe",["${coeffTopic}"]]`);
      expect(collector.getStats().subscribedEventCount).toBe(0);
      expect(collector.getStats().unsubscribedCount).toBe(1);

      collector.close();
    } finally {
      db.close();
    }
  });

  test("rejects ws+unix: URLs on default factory and sanitizes socket errors", () => {
    const db = new Database(":memory:");
    try {
      const store = new PpmLiveTickStore({ db });
      const unixErrors: string[] = [];
      const unixCollector = new PpmLiveTicksCollector({
        store,
        url: "wss+unix:///tmp/ppm-nope.sock:/socket.io/?token=UNIX_SECRET",
        reconnect: false,
        onError: (err) => unixErrors.push(err.message),
      });
      unixCollector.start();
      expect(unixErrors).toHaveLength(1);
      expect(unixErrors[0]).toContain("ws: or wss:");
      expect(unixErrors[0]).not.toContain("UNIX_SECRET");
      expect(unixCollector.getStats().errorCount).toBe(1);
      expect(unixCollector.getStats().url).not.toContain("UNIX_SECRET");
      unixCollector.close();

      const statsCollector = new PpmLiveTicksCollector({
        store,
        url: "wss://user:pass@pandora.example/socket.io/?EIO=4&transport=websocket&token=STATS_SECRET#frag",
        reconnect: false,
        socketFactory: () => new FakeSocket(),
      });
      expect(statsCollector.getStats().url).toBe(
        "wss://pandora.example/socket.io/?EIO=4&transport=websocket",
      );

      const fake = new FakeSocket();
      const errors: string[] = [];
      const collector = new PpmLiveTicksCollector({
        store,
        reconnect: false,
        socketFactory: () => fake,
        onError: (err) => errors.push(err.message),
      });
      collector.start();
      fake.emit("error", {
        message:
          "fail \x1b[31mwss://u:p@pandora.example/socket.io/?token=TOK_SECRET\x1b[0m Basic YWJjOjEyMw==",
        error: { code: "ECONN_FAIL" },
      });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("pandora socket error (ECONN_FAIL):");
      expect(errors[0]).toContain("wss://pandora.example/socket.io/ Basic");
      expect(errors[0]).toContain("Basic <redacted>");
      expect(errors[0]).not.toContain("TOK_SECRET");
      expect(errors[0]).not.toContain("YWJjOjEyMw==");
      collector.close();
    } finally {
      db.close();
    }
  });
});
