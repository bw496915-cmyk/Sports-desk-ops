import { describe, expect, test } from "bun:test";

import type { CustomerProfile } from "../lib/customer_profile.ts";
import {
  ARCHETYPE_KEY_NUMBER_BUYER,
  ARCHETYPE_RECREATIONAL,
  CustomerProfileSoA,
  KEY_TOUCH_3,
  KEY_TOUCH_7,
  KEY_TOUCH_10,
  SyndicateRingSimilarityArena,
  TicketStreamSoA,
  type CustomerProfileSoARow,
} from "../src/lib/syndicate_ring_similarity.ts";

const MODULE_PATH = "src/lib/syndicate_ring_similarity.ts";

function addProfile(
  arena: SyndicateRingSimilarityArena,
  customerId: string,
  overrides: Partial<CustomerProfileSoARow> = {},
): number {
  return arena.profile.appendRow({
    customerId,
    ticketCount: 10,
    keyNumberBuyRatioBps: 9000,
    onKeySpreadCount: 9,
    totalSpreadCount: 10,
    avgPriceVsCloseCents: 120,
    sharpScoreBps: 8500,
    clvBps: 150,
    churnHazardBps: 1000,
    delaySeconds: 5,
    wagerLimitCents: 100_000,
    keyTouchMask: KEY_TOUCH_3 | KEY_TOUCH_7,
    archetypeCode: ARCHETYPE_KEY_NUMBER_BUYER,
    ...overrides,
  });
}

let nextTicketKey = 1;

function addTicket(
  arena: SyndicateRingSimilarityArena,
  customerRow: number,
  placedAtEpochMs: number,
  keyNumber: number,
  eventKey32 = 42,
  marketKey32 = 7,
  sideCode = 0,
): number {
  return arena.appendTicket(
    customerRow,
    placedAtEpochMs,
    keyNumber,
    eventKey32,
    marketKey32,
    sideCode,
    keyNumber * 100,
    nextTicketKey++,
  );
}

function buildRingScenario(): SyndicateRingSimilarityArena {
  const arena = new SyndicateRingSimilarityArena(
    8,
    64,
    {
      windowMs: 5_000,
      minCoOccurrences: 2,
      minProfileSimilarity: 0.6,
      minScore: 0.6,
      topK: 16,
    },
    256,
  );
  const a = addProfile(arena, "A");
  const b = addProfile(arena, "B", {
    keyNumberBuyRatioBps: 8800,
    onKeySpreadCount: 8,
    avgPriceVsCloseCents: 140,
    sharpScoreBps: 8300,
    clvBps: 140,
    churnHazardBps: 1200,
  });
  const c = addProfile(arena, "C", {
    keyNumberBuyRatioBps: 9100,
    avgPriceVsCloseCents: 110,
    sharpScoreBps: 8600,
    clvBps: 160,
    churnHazardBps: 900,
  });
  const d = addProfile(arena, "D"); // same event/time, different key number
  const e = addProfile(arena, "E"); // same key/event, outside the window
  const f = addProfile(arena, "F"); // same key/time, different event
  const g = addProfile(arena, "G", {
    keyNumberBuyRatioBps: 1000,
    onKeySpreadCount: 0,
    avgPriceVsCloseCents: 4500,
    sharpScoreBps: 1000,
    clvBps: -800,
    churnHazardBps: 9000,
    keyTouchMask: KEY_TOUCH_10,
    archetypeCode: ARCHETYPE_RECREATIONAL,
  });

  for (const [row, times, key, event] of [
    [a, [1_000, 1_100], 7, 42],
    [b, [1_200, 1_300], 7, 42],
    [c, [1_400, 1_500], 7, 42],
    [d, [1_000, 1_100], 10, 42],
    [e, [600_000, 600_100], 7, 42],
    [f, [1_000, 1_100], 7, 99],
    [g, [1_000, 1_100], 7, 42],
  ] as const) {
    for (const time of times) addTicket(arena, row, time, key, event);
  }
  return arena;
}

describe("CustomerProfileSoA", () => {
  test("stores metrics in fixed columns and resolves logins without retaining strings", () => {
    const soa = new CustomerProfileSoA(8);
    const row = soa.appendRow({
      customerId: "alpha",
      ticketCount: 10,
      keyNumberBuyRatioBps: 9000,
      onKeySpreadCount: 9,
      totalSpreadCount: 10,
      avgPriceVsCloseCents: 120,
      sharpScoreBps: 8000,
      clvBps: 100,
      churnHazardBps: 500,
      delaySeconds: 5,
      wagerLimitCents: 100_000,
      keyTouchMask: KEY_TOUCH_3 | KEY_TOUCH_7,
      archetypeCode: ARCHETYPE_KEY_NUMBER_BUYER,
    });

    expect(soa.length).toBe(1);
    expect(soa.find("ALPHA")).toBe(row);
    expect(soa.find("missing")).toBe(-1);
    expect(soa.keyNumberBuyRatioBps[row]).toBe(9000);
    expect(soa.avgPriceVsCloseCents[row]).toBe(120);
    expect(soa.keyTouchMask[row]).toBe(KEY_TOUCH_3 | KEY_TOUCH_7);
    expect(soa.archetypeCode[row]).toBe(ARCHETYPE_KEY_NUMBER_BUYER);
    expect(soa.customerKey32(row)).toBeGreaterThan(0);
    expect(() => soa.appendRow({ customerId: "ALPHA" })).toThrow(
      /duplicate customer/,
    );
  });

  test("maps the canonical CustomerProfile book and ticket fields", () => {
    const soa = new CustomerProfileSoA(4);
    const profile = {
      customerId: "mapped",
      book: {
        sharpScore: 0.8,
        clvBps: 120,
        churnHazard: 0.1,
        delaySeconds: 3,
        wagerLimitUsd: 500,
      },
      tickets: { n: 7 },
    } as unknown as CustomerProfile;
    const row = soa.appendCustomerProfile(profile, {
      keyNumberBuyRatioBps: 8800,
      keyTouchMask: KEY_TOUCH_7,
      archetype: "key_number_buyer",
    });
    expect(soa.ticketCount[row]).toBe(7);
    expect(soa.sharpScoreBps[row]).toBe(8000);
    expect(soa.clvBps[row]).toBe(120);
    expect(soa.churnHazardBps[row]).toBe(1000);
    expect(soa.delaySeconds[row]).toBe(3);
    expect(soa.wagerLimitCents[row]).toBe(50_000);
    expect(soa.keyNumberBuyRatioBps[row]).toBe(8800);
    expect(soa.archetypeCode[row]).toBe(ARCHETYPE_KEY_NUMBER_BUYER);
  });
});

describe("TicketStreamSoA", () => {
  test("appends timestamp/key columns in place and resets the length", () => {
    const stream = new TicketStreamSoA(2);
    expect(stream.append(0, 1_000, 7, 42, 7, 0, 700, 1)).toBe(0);
    expect(stream.length).toBe(1);
    expect(stream.customerRow[0]).toBe(0);
    expect(stream.placedAtMs[0]).toBe(1_000);
    expect(stream.keyNumber[0]).toBe(7);
    expect(stream.eventKey32[0]).toBe(42);
    expect(stream.marketKey32[0]).toBe(7);
    expect(stream.sideCode[0]).toBe(0);
    expect(stream.lineHundredths[0]).toBe(700);
    expect(stream.ticketKey32[0]).toBe(1);
    expect(() => stream.append(0, 2_000, 5, 42, 7, 0, 700, 2)).toThrow(
      /keyNumber/,
    );
    stream.reset();
    expect(stream.length).toBe(0);
  });
});

describe("SyndicateRingSimilarityArena", () => {
  test("finds the coordinated key-number ring and excludes key/time/event/profile decoys", () => {
    const arena = buildRingScenario();
    const scored = arena.score();
    expect(scored).toBe(3);

    const rings = new Set<number>();
    for (let index = 0; index < scored; index += 1) {
      const edge = arena.edgeAt(index);
      rings.add(edge.customerRowA);
      rings.add(edge.customerRowB);
      expect(edge.coOccurrences).toBe(4);
      expect(edge.sameEventCount).toBe(4);
      expect(edge.sameSideCount).toBe(4);
      expect(edge.scoreBps).toBeGreaterThanOrEqual(6_000);
      expect(edge.keyTouchMask & (KEY_TOUCH_3 | KEY_TOUCH_7)).not.toBe(0);
      expect(edge.avgLagMs).toBeGreaterThan(0);
    }
    expect([...rings].sort((a, b) => a - b)).toEqual([0, 1, 2]);
    expect(arena.edgeTruncated).toBe(false);

    expect(arena.detectRings(3, 6_000)).toBe(1);
    const ringId = arena.ringIdOf(0);
    expect(ringId).toBeGreaterThan(0);
    expect(arena.ringIdOf(1)).toBe(ringId);
    expect(arena.ringIdOf(2)).toBe(ringId);
    expect(arena.ringSizeOf(ringId)).toBe(3);
    expect(arena.ringIdOf(3)).toBe(0); // key-number decoy
    expect(arena.ringIdOf(4)).toBe(0); // outside window
    expect(arena.ringIdOf(5)).toBe(0); // different event
    expect(arena.ringIdOf(6)).toBe(0); // profile-similarity decoy
    expect(arena.readRing(0).memberCount).toBe(3);
    expect(arena.readRing(0).totalEdgeScoreBps).toBeGreaterThan(0);
    expect(arena.detectRings(3, 11_000)).toBe(0);
  });

  test("respects the timestamp window and the same-key/same-event gates", () => {
    const tight = new SyndicateRingSimilarityArena(4, 16, {
      windowMs: 100,
      minCoOccurrences: 1,
      minProfileSimilarity: 0,
      minScore: 0,
    });
    const a = addProfile(tight, "A");
    const b = addProfile(tight, "B");
    addTicket(tight, a, 1_000, 7);
    addTicket(tight, b, 1_200, 7);
    expect(tight.score()).toBe(0);

    const differentKey = new SyndicateRingSimilarityArena(4, 16, {
      windowMs: 5_000,
      minCoOccurrences: 1,
      minProfileSimilarity: 0,
      minScore: 0,
    });
    const c = addProfile(differentKey, "C");
    const d = addProfile(differentKey, "D");
    addTicket(differentKey, c, 1_000, 7);
    addTicket(differentKey, d, 1_100, 10);
    expect(differentKey.score()).toBe(0);
  });

  test("reuses the edge/ring views and keeps its buffers stable across scoring", () => {
    const arena = buildRingScenario();
    arena.score();
    const edgeView = arena.edgeAt(0);
    const loginWords = arena.profile.loginKey32Words;
    const ticketTimes = arena.tickets.placedAtMs;
    const edgeAcopy = edgeView.customerRowA;

    arena.score();
    expect(arena.edgeAt(0)).toBe(edgeView);
    expect(arena.profile.loginKey32Words).toBe(loginWords);
    expect(arena.tickets.placedAtMs).toBe(ticketTimes);
    expect(arena.edgeAt(0).customerRowA).toBe(edgeAcopy);
    arena.detectRings(3, 6_000);
    const ringView = arena.readRing(0);
    arena.detectRings(3, 6_000);
    expect(arena.readRing(0)).toBe(ringView);
  });

  test("fails closed on capacity, identifier, timestamp, and edge range errors", () => {
    expect(() => new CustomerProfileSoA(0)).toThrow(/capacity/);
    expect(() => new SyndicateRingSimilarityArena(0, 4)).toThrow(/capacity/);
    expect(() => new SyndicateRingSimilarityArena(2, 0)).toThrow(
      /ticketCapacity/,
    );

    const arena = new SyndicateRingSimilarityArena(2, 1);
    const row = addProfile(arena, "A");
    expect(() => addTicket(arena, row, 1_000, 5)).toThrow(/keyNumber/);
    expect(() => addTicket(arena, row, 0, 7)).toThrow(/placedAtEpochMs/);
    expect(() => addTicket(arena, row, 1_000, 7, 0)).toThrow(/eventKey32/);
    expect(() => arena.appendTicket(row, 1_000, 7, 42, 7, 3, 0, 1)).toThrow(
      /sideCode/,
    );
    addTicket(arena, row, 1_000, 7);
    expect(() => addTicket(arena, row, 1_100, 7)).toThrow(/capacity overflow/);
    expect(() => arena.edgeAt(0)).toThrow(/edgeAt/);
    expect(() => arena.readRing(0)).toThrow(/readRing/);
  });

  test("keeps the hot module collection-free", async () => {
    const source = await Bun.file(MODULE_PATH).text();
    expect(source).not.toMatch(/\bnew\s+(Map|Set|WeakMap|WeakSet)\b/);
    expect(source).not.toMatch(/\bArray\.from\b/);
    expect(source).not.toMatch(/\bnew\s+Array\b/);
    expect(source).not.toMatch(/\b\.(map|filter|reduce)\s*\(/);
  });
});
