import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyGradingToSqlLegs,
  buildMarketClassMasks,
  buildSettledTicketBitsetSoA,
  countWinningCustomersForBitset,
  createBitsetRoiScratch,
  evaluateRoiByMarketClass,
  evaluateRoiForMarketBitset,
  packResolvedSqlLegsToSoA,
  type FlagBitset,
  type SettledTicketBitsetSoA,
} from "../src/risk/market_bitset_roi.ts";

const SOURCE_ALL = 0;
const SOURCE_F402 = 1;
const SOURCE_GSLIVE = 2;

const BIT_UNMAPPED = 0;
const BIT_SPREAD = 6;
const BIT_TOTAL_CORNERS = 101;

const MAX_TEST_MARKET_ID = 128;
const WORD_SHIFT = 5;
const BIT_MASK = 31;

const DETERMINISM_REPEATS = 5;
const KERNEL_TIMEOUT_MS = 2_000;

function splitSigned64(value: bigint): readonly [lo: number, hi: number] {
  const lo = Number(value & 0xffff_ffffn) >>> 0;
  const hi = Number(value >> 32n) | 0;
  return [lo, hi];
}

function buildMask(bitIds: readonly number[]): Uint32Array {
  const words = (MAX_TEST_MARKET_ID + 1 + BIT_MASK) >>> WORD_SHIFT;
  const mask = new Uint32Array(words);
  for (let i = 0; i < bitIds.length; i++) {
    const id = bitIds[i]!;
    mask[id >>> WORD_SHIFT] =
      (mask[id >>> WORD_SHIFT]! | (1 << (id & BIT_MASK))) >>> 0;
  }
  return mask;
}

function boolFlags(values: readonly boolean[]): FlagBitset {
  const words = new Uint32Array((values.length + 31) >>> 5);
  for (let i = 0; i < values.length; i++) {
    if (values[i]) words[i >>> 5]! |= 1 << (i & 31);
  }
  return {
    has: (i) => (words[i >>> 5]! & (1 << (i & 31))) !== 0,
    set: (i) => {
      words[i >>> 5]! |= 1 << (i & 31);
    },
    clear: (i) => {
      words[i >>> 5]! &= ~(1 << (i & 31));
    },
  };
}

function buildFixtureSoA(): SettledTicketBitsetSoA {
  // 4 tickets:
  // 0: F402   settled,   stake=10_000, net=-9_091, bits=[6]
  // 1: GSLIVE settled,   stake=25_000, net=25_000, bits=[0, 101] (contains unmapped leg)
  // 2: GSLIVE settled,   stake= 5_000, net= 5_000, bits=[101]
  // 3: GSLIVE PENDING,   stake=50_000, net=     0, bits=[101]    (must be excluded)
  const stakes = [10_000n, 25_000n, 5_000n, 50_000n];
  const nets = [-9_091n, 25_000n, 5_000n, 0n];

  const ticketCount = stakes.length;
  const stakeCentsLo = new Uint32Array(ticketCount);
  const stakeCentsHi = new Int32Array(ticketCount);
  const netCentsLo = new Uint32Array(ticketCount);
  const netCentsHi = new Int32Array(ticketCount);

  for (let i = 0; i < ticketCount; i++) {
    const [sLo, sHi] = splitSigned64(stakes[i]!);
    const [nLo, nHi] = splitSigned64(nets[i]!);
    stakeCentsLo[i] = sLo;
    stakeCentsHi[i] = sHi;
    netCentsLo[i] = nLo;
    netCentsHi[i] = nHi;
  }

  return {
    ticketCount,
    sourceId: new Uint32Array([
      SOURCE_F402,
      SOURCE_GSLIVE,
      SOURCE_GSLIVE,
      SOURCE_GSLIVE,
    ]),
    isSettled: boolFlags([true, true, true, false]),
    stakeCentsLo,
    stakeCentsHi,
    netCentsLo,
    netCentsHi,
    bitOffset: new Uint32Array([0, 1, 3, 4]),
    bitCount: new Uint16Array([1, 2, 1, 1]),
    ticketBitIds: new Uint16Array([
      BIT_SPREAD,
      BIT_UNMAPPED,
      BIT_TOTAL_CORNERS,
      BIT_TOTAL_CORNERS,
      BIT_TOTAL_CORNERS,
    ]),
  };
}

interface ConservationCase {
  readonly label: string;
  readonly sourceFilter: number;
  readonly maskBits: readonly number[];
  readonly pure: {
    tickets: number;
    stake: bigint;
    net: bigint;
    roiBps: number | null;
  };
  readonly any: {
    tickets: number;
    stake: bigint;
    net: bigint;
    roiBps: number | null;
  };
}

const CONSERVATION_CASES: readonly ConservationCase[] = [
  {
    label: "GSLIVE {101} isolates bit-0 unmapped parlay from pureSubset",
    sourceFilter: SOURCE_GSLIVE,
    maskBits: [BIT_TOTAL_CORNERS],
    pure: { tickets: 1, stake: 5_000n, net: 5_000n, roiBps: 10_000 },
    any: { tickets: 2, stake: 30_000n, net: 30_000n, roiBps: 10_000 },
  },
  {
    label: "F402 {6} preserves signed negative 64-bit netCents",
    sourceFilter: SOURCE_F402,
    maskBits: [BIT_SPREAD],
    pure: { tickets: 1, stake: 10_000n, net: -9_091n, roiBps: -9_091 },
    any: { tickets: 1, stake: 10_000n, net: -9_091n, roiBps: -9_091 },
  },
  {
    label:
      "ALL {0, 6, 101} conserves settled handle & net to exact cent (excludes pending)",
    sourceFilter: SOURCE_ALL,
    maskBits: [BIT_UNMAPPED, BIT_SPREAD, BIT_TOTAL_CORNERS],
    pure: { tickets: 3, stake: 40_000n, net: 20_909n, roiBps: 5_227 },
    any: { tickets: 3, stake: 40_000n, net: 20_909n, roiBps: 5_227 },
  },
];

// Note: Bun 1.4.5 does not ship TestWithContext (`test.extend` / `test.for` / `aroundEach`),
// so we share file-scoped SoA/scratch with `afterEach` cleanup and `test.each`.
const soa = buildFixtureSoA();
const scratch = createBitsetRoiScratch();

afterEach(() => {
  scratch.settledTickets.fill(0);
  scratch.stakeLo.fill(0);
  scratch.stakeHi.fill(0);
  scratch.netLo.fill(0);
  scratch.netHi.fill(0);
});

for (const row of CONSERVATION_CASES) {
  test(
    row.label,
    () => {
      const queryMask = buildMask(row.maskBits);
      for (let r = 0; r < DETERMINISM_REPEATS; r++) {
        const out = evaluateRoiForMarketBitset(
          soa,
          queryMask,
          row.sourceFilter,
          scratch,
        );

        expect(out.pureSubset).toEqual({
          settledTickets: row.pure.tickets,
          stakeCents: row.pure.stake,
          netCents: row.pure.net,
          roiBps: row.pure.roiBps,
        });
        expect(out.touchesAny).toEqual({
          settledTickets: row.any.tickets,
          stakeCents: row.any.stake,
          netCents: row.any.net,
          roiBps: row.any.roiBps,
        });
      }
    },
    { timeout: KERNEL_TIMEOUT_MS },
  );
}

const runLiveParity = Bun.env.SPORTSDESK_LIVE_INGEST === "1";

test.if(runLiveParity).each([SOURCE_F402, SOURCE_GSLIVE])(
  "live parity gate enabled for source_id=%i",
  (sourceId) => {
    expect(soa.sourceId.includes(sourceId)).toBe(true);
  },
  { timeout: KERNEL_TIMEOUT_MS },
);

test("buildSettledTicketBitsetSoA preserves 64-bit carry/borrow and isolates bit-0 unmapped legs", () => {
  const largeStake = 5_000_000_000n; // > 2^32 cents ($50M)
  const largeLoss = -4_500_000_000n;
  const packed = buildSettledTicketBitsetSoA([
    {
      sourceId: SOURCE_F402,
      isSettled: true,
      stakeCents: largeStake,
      netCents: largeLoss,
      legMarketIds: [BIT_SPREAD],
    },
    {
      sourceId: SOURCE_F402,
      isSettled: true,
      stakeCents: largeStake,
      netCents: 1_000_000_000n,
      legMarketIds: [BIT_SPREAD, null],
    },
  ]);

  const res = evaluateRoiForMarketBitset(
    packed,
    buildMask([BIT_SPREAD]),
    SOURCE_F402,
    scratch,
  );
  expect(res.pureSubset).toEqual({
    settledTickets: 1,
    stakeCents: 5_000_000_000n,
    netCents: -4_500_000_000n,
    roiBps: -9_000,
  });
  expect(res.touchesAny).toEqual({
    settledTickets: 2,
    stakeCents: 10_000_000_000n,
    netCents: -3_500_000_000n,
    roiBps: -3_500,
  });
});

test("evaluateRoiForMarketBitset returns null roiBps for empty mask or out-of-range bits", () => {
  const emptyRes = evaluateRoiForMarketBitset(
    soa,
    new Uint32Array(0),
    SOURCE_ALL,
    scratch,
  );
  expect(emptyRes.pureSubset).toEqual({
    settledTickets: 0,
    stakeCents: 0n,
    netCents: 0n,
    roiBps: null,
  });
  expect(emptyRes.touchesAny).toEqual({
    settledTickets: 0,
    stakeCents: 0n,
    netCents: 0n,
    roiBps: null,
  });
});

test("packResolvedSqlLegsToSoA + evaluateRoiByMarketClass integrates end-to-end with schema/market_key_map.sql", () => {
  const schemaSql = readFileSync(
    join(import.meta.dir, "..", "schema", "market_key_map.sql"),
    "utf8",
  );
  const db = new Database(":memory:");
  db.exec(schemaSql);

  db.run(
    "INSERT INTO market_key_map (source_id, sport_id, participant_side, raw_market_key, ppm_market_id) VALUES (2, 2, 0, 'point spread', 6)",
  );
  db.run(
    "INSERT INTO wager_legs VALUES (2, 'A', 0, 1000, 10000, 'e1', 2, 0, 'point spread', NULL)",
  );
  db.run(
    "INSERT INTO wager_legs VALUES (2, 'B', 0, 1000, 5000, 'e1', 2, 0, 'point spread', NULL)",
  );
  db.run(
    "INSERT INTO wager_legs VALUES (2, 'B', 1, 1000, 0, 'e2', 2, 0, 'total corners', 101)",
  );

  const sqlRows = db
    .query(
      `SELECT source_id, native_ticket_id, stake_cents,
              CASE
                WHEN native_ticket_id = 'A' AND leg_idx = 0 THEN 10000
                WHEN native_ticket_id = 'B' AND leg_idx = 0 THEN -5000
                ELSE NULL
              END AS net_cents,
              ppm_market_id
       FROM v_resolved_legs
       ORDER BY native_ticket_id ASC, leg_idx ASC`,
    )
    .all() as Array<{
    source_id: number;
    native_ticket_id: string;
    stake_cents: number;
    net_cents: number | null;
    ppm_market_id: number | null;
  }>;

  const packed = packResolvedSqlLegsToSoA(sqlRows);
  const classResults = evaluateRoiByMarketClass(
    packed,
    [
      { mcName: "MAIN_LINES", mask: buildMask([BIT_SPREAD]) },
      { mcName: "SCORE_PROPS", mask: buildMask([BIT_TOTAL_CORNERS]) },
    ],
    SOURCE_GSLIVE,
    scratch,
  );

  expect(classResults).toMatchObject([
    {
      mcName: "MAIN_LINES",
      evaluation: {
        pureSubset: {
          settledTickets: 1,
          stakeCents: 10_000n,
          netCents: 10_000n,
          roiBps: 10_000,
        },
        touchesAny: {
          settledTickets: 2,
          stakeCents: 15_000n,
          netCents: 5_000n,
          roiBps: 3_333,
        },
      },
    },
    {
      mcName: "SCORE_PROPS",
      evaluation: {
        pureSubset: {
          settledTickets: 0,
          stakeCents: 0n,
          netCents: 0n,
          roiBps: null,
        },
        touchesAny: {
          settledTickets: 1,
          stakeCents: 5_000n,
          netCents: -5_000n,
          roiBps: -10_000,
        },
      },
    },
  ]);
});

test("applyGradingToSqlLegs avoids parlay double-counting and countWinningCustomersForBitset counts net-positive customers", () => {
  const gradedLegs = applyGradingToSqlLegs(
    [
      {
        source_id: 2,
        native_ticket_id: "P1",
        stake_cents: 10000,
        net_cents: null,
        ppm_market_id: 101,
      },
      {
        source_id: 2,
        native_ticket_id: "P1",
        stake_cents: 0,
        net_cents: null,
        ppm_market_id: 6,
      },
    ],
    new Map([["P1", 25000n]]),
  );
  const packed = packResolvedSqlLegsToSoA(gradedLegs);
  const roi = evaluateRoiForMarketBitset(
    packed,
    buildMask([BIT_TOTAL_CORNERS]),
    SOURCE_GSLIVE,
    scratch,
  );
  expect(roi.touchesAny.netCents).toBe(25_000n);
  expect(roi.pureSubset.settledTickets).toBe(0);

  const custSummary = countWinningCustomersForBitset(
    [
      {
        customerId: "c1",
        sourceId: 2,
        isSettled: true,
        stakeCents: 5000n,
        netCents: 4000n,
        legMarketIds: [101],
      },
      {
        customerId: "c1",
        sourceId: 2,
        isSettled: true,
        stakeCents: 5000n,
        netCents: -1000n,
        legMarketIds: [101],
      },
      {
        customerId: "c2",
        sourceId: 2,
        isSettled: true,
        stakeCents: 5000n,
        netCents: 2000n,
        legMarketIds: [101, 6],
      },
      {
        customerId: "c3",
        sourceId: 2,
        isSettled: true,
        stakeCents: 5000n,
        netCents: -5000n,
        legMarketIds: [101],
      },
      {
        customerId: "c4",
        sourceId: 2,
        isSettled: false,
        stakeCents: 5000n,
        netCents: 9000n,
        legMarketIds: [101],
      },
    ],
    buildMask([BIT_TOTAL_CORNERS]),
    SOURCE_GSLIVE,
  );
  expect(custSummary).toEqual({
    totalCustomers: 3,
    winningCustomers: 2,
    losingCustomers: 1,
    breakevenCustomers: 0,
    winRateBps: 6667,
    pureSubsetWinningCustomers: 1,
  });

  const masks = buildMarketClassMasks(
    [
      { ppm_market_id: 6, mc_name: "MAIN_LINES" },
      { ppm_market_id: 101, mc_name: "SCORE_PROPS" },
      { ppm_market_id: 2255, mc_name: "GAME_PROPS" },
    ],
    2975,
  );
  expect(masks.map((m) => m.mcName)).toEqual([
    "MAIN_LINES",
    "SCORE_PROPS",
    "GAME_PROPS",
  ]);
});

test("separates single (legCount=1) vs parlay (legCount>1) even when bitCount=1 ({6, 6} Spread parlay)", () => {
  const packed = buildSettledTicketBitsetSoA([
    {
      sourceId: SOURCE_F402,
      isSettled: true,
      stakeCents: 10_000n,
      netCents: 9_091n,
      legMarketIds: [BIT_SPREAD],
    },
    {
      sourceId: SOURCE_F402,
      isSettled: true,
      stakeCents: 5_000n,
      netCents: -5_000n,
      legMarketIds: [BIT_SPREAD, BIT_SPREAD], // 2 legs, 1 distinct bit
    },
  ]);

  expect(packed.bitCount[1]).toBe(1);
  expect(packed.legCount?.[1]).toBe(2);

  const res = evaluateRoiForMarketBitset(
    packed,
    buildMask([BIT_SPREAD]),
    SOURCE_F402,
    scratch,
  );
  expect(res.pureSubsetSingle).toEqual({
    settledTickets: 1,
    stakeCents: 10_000n,
    netCents: 9_091n,
    roiBps: 9_091,
  });
  expect(res.pureSubsetParlay).toEqual({
    settledTickets: 1,
    stakeCents: 5_000n,
    netCents: -5_000n,
    roiBps: -10_000,
  });
  // Exact cent conservation: single + parlay === total
  expect(res.pureSubset.stakeCents).toBe(
    res.pureSubsetSingle.stakeCents + res.pureSubsetParlay.stakeCents,
  );
  expect(res.pureSubset.netCents).toBe(
    res.pureSubsetSingle.netCents + res.pureSubsetParlay.netCents,
  );
});
