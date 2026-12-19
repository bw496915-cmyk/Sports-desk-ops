import { describe, expect, test } from "bun:test";
import { inspect as nodeInspect } from "node:util";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CentsCell,
  SOURCE_FANTASY_402,
  SOURCE_GSLIVE,
  MarketRoiAccumulator,
  classifyWagerSourceId,
  countUniqueMarketIdsAcrossBuckets,
  createPpmMarketSortPlugin,
  findCollisionLeakageInMap,
  findLiveCatalogCollisions,
  formatCentsUsd,
  isTombstonePpmMarket,
  normalizeMarketKey,
  popcount32,
  resolveMarket,
  resolveUniqueWireMarketId,
  setMarketIdBit,
  wordCountForMaxMarketId,
  type MarketKeyMapEntry,
  type PpmCatalogEntry,
} from "../src/lib/market_id_bitset.ts";

describe("market_id_bitset", () => {
  test("wordCountForMaxMarketId and setMarketIdBit handle boundaries", () => {
    expect(wordCountForMaxMarketId(2975)).toBe(93);
    expect(() => wordCountForMaxMarketId(-1)).toThrow(
      "ERR_INVALID_MAX_MARKET_ID",
    );

    const bitset = new Uint32Array(wordCountForMaxMarketId(2975));
    expect(setMarketIdBit(bitset, 0)).toBe(false);
    expect(setMarketIdBit(bitset, -5)).toBe(false);
    expect(setMarketIdBit(bitset, 2975)).toBe(true);
    expect(setMarketIdBit(bitset, 3100)).toBe(false);
  });

  test("popcount32 and countUniqueMarketIdsAcrossBuckets compute exact union", () => {
    expect(popcount32(0)).toBe(0);
    expect(popcount32(0xffffffff)).toBe(32);
    expect(popcount32(0b101101)).toBe(4);

    const words = wordCountForMaxMarketId(3000);
    const day1 = new Uint32Array(words);
    const day2 = new Uint32Array(words);
    const day3 = new Uint32Array(words);
    const scratch = new Uint32Array(words);

    setMarketIdBit(day1, 3);
    setMarketIdBit(day1, 5);
    setMarketIdBit(day1, 101);
    setMarketIdBit(day2, 5); // overlaps day1
    setMarketIdBit(day2, 2255);
    setMarketIdBit(day3, 2630);
    setMarketIdBit(day3, 2975);

    expect(countUniqueMarketIdsAcrossBuckets([day1, day2, day3], scratch)).toBe(
      6,
    );
  });

  test("classifyWagerSourceId routes G<id> payloads to GSLIVE even under Internet writer", () => {
    expect(
      classifyWagerSourceId("Internet", [
        "G325782722",
        "Soccer - Cruz Azul vs Chivas / Match / Point spread / Cruz Azul -0.5 -110",
      ]),
    ).toBe(SOURCE_GSLIVE);

    expect(
      classifyWagerSourceId("Internet", [
        "S.Football #129 Bills -2 -140 - For Game",
      ]),
    ).toBe(SOURCE_FANTASY_402);

    expect(classifyWagerSourceId("GSLIVE", [])).toBe(SOURCE_GSLIVE);
  });

  test("isTombstonePpmMarket filters destroyed, unknown-codec, and DELETE* rows", () => {
    expect(
      isTombstonePpmMarket("DELETE ME", "DELETE ME", "figureLess", false),
    ).toBe(true);
    expect(
      isTombstonePpmMarket("DELETEME", "DELETEME", "figureContest", false),
    ).toBe(true);
    expect(
      isTombstonePpmMarket(
        "LAST_PLAY_GAME",
        "Last Play Of The Game",
        "unknown",
        false,
      ),
    ).toBe(true);
    expect(
      isTombstonePpmMarket("TCNR", "Total Corners", "figureTotal", true),
    ).toBe(true);
    expect(
      isTombstonePpmMarket("TCNR", "Total Corners", "figureTotal", false),
    ).toBe(false);
  });

  test("findLiveCatalogCollisions and findCollisionLeakageInMap enforce 1:1 invariant", () => {
    const catalog = [
      {
        marketId: 1,
        sportId: 2,
        shortName: "1X2",
        name: "1X2",
        codec: "figureLess",
        isDestroyed: false,
      },
      {
        marketId: 531,
        sportId: 2,
        shortName: "1X2",
        name: "1X2",
        codec: "figureLess",
        isDestroyed: false,
      },
      {
        marketId: 101,
        sportId: 2,
        shortName: "TCNR",
        name: "Total Corners",
        codec: "figureTotal",
        isDestroyed: false,
      },
      {
        marketId: 2255,
        sportId: 2,
        shortName: "TOTAL_CORNERS",
        name: "Total Corners",
        codec: "figureContest",
        isDestroyed: false,
      },
      {
        marketId: 638,
        sportId: 3,
        shortName: "T1_4TH",
        name: "To Convert A 4th Down",
        codec: "figureLess",
        isDestroyed: false,
      },
      {
        marketId: 639,
        sportId: 3,
        shortName: "T2_4TH",
        name: "To Convert A 4th Down",
        codec: "figureLess",
        isDestroyed: false,
      },
    ];
    const active = new Set([1, 101, 2255, 638, 639]);
    const collisions = findLiveCatalogCollisions(catalog, active);
    expect(collisions).toEqual([
      { sportId: 2, normName: "total corners", marketIds: [101, 2255] },
      { sportId: 3, normName: "to convert a 4th down", marketIds: [638, 639] },
    ]);

    const leaks = findCollisionLeakageInMap(
      [
        {
          sourceId: SOURCE_GSLIVE,
          sportId: 2,
          participantSide: 0,
          rawMarketKey: "1X2",
          ppmMarketId: 1,
        },
        {
          sourceId: SOURCE_GSLIVE,
          sportId: 3,
          participantSide: 1,
          rawMarketKey: "To Convert A 4th Down",
          ppmMarketId: 638,
        },
        {
          sourceId: SOURCE_GSLIVE,
          sportId: 2,
          participantSide: 0,
          rawMarketKey: "Total Corners",
          ppmMarketId: 101,
        },
      ],
      collisions,
    );
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.rawMarketKey).toBe("Total Corners");
  });

  test("resolveUniqueWireMarketId fails closed unless exactly 1 distinct positive ID matches", () => {
    expect(resolveUniqueWireMarketId([])).toBeNull();
    expect(resolveUniqueWireMarketId([0, -1])).toBeNull();
    expect(resolveUniqueWireMarketId([101, 101])).toBe(101);
    expect(resolveUniqueWireMarketId([101, 2255])).toBeNull();
  });

  test("MarketRoiAccumulator tracks open vs settled legs and computes ROI bps via bitset", () => {
    const acc = new MarketRoiAccumulator(2975);
    expect(acc.record(6, 10000n, -10000n)).toBe(true);
    expect(acc.record(6, 10000n, 9091n)).toBe(true);
    expect(acc.record(6, 5000n, null)).toBe(true); // pending leg excluded from settledStake
    expect(acc.record(101, 20000n, null)).toBe(true); // all pending -> roiBps = null

    expect(acc.roiBps(6)).toBe(-454); // Math.round(-454.5) === -454 bps
    expect(acc.roiBps(101)).toBeNull();
    expect(acc.snapshotActiveRows()).toEqual([
      {
        marketId: 6,
        totalLegs: 3,
        settledLegs: 2,
        totalStakeCents: 25000n,
        settledStakeCents: 20000n,
        netCents: -909n,
        roiBps: -454,
      },
      {
        marketId: 101,
        totalLegs: 1,
        settledLegs: 0,
        totalStakeCents: 20000n,
        settledStakeCents: 0n,
        netCents: 0n,
        roiBps: null,
      },
    ]);
  });

  test.each([
    [2239, "80 Minute Result", "GAME_PROPS"],
    [208, "Total Shots on Target", "GAME_PROPS"],
    [905, "Offensive Player Of The Year", "PLAYER_PROPS"],
  ])("resolves market %i (%s)", (id, name, mc) => {
    expect(resolveMarket(id)).toMatchObject({
      ppm_market_id: id,
      ppm_name: name,
      mc_name: mc,
    });
  });

  test.concurrent("renders resolved market snapshot", () => {
    const value = [2239, 208, 905].map((id) => resolveMarket(id));
    expect(value).toMatchSnapshot();
  });

  test("exposes test.only (and TestWithContext.only when test.extend is available)", () => {
    expect(typeof test.only).toBe("function");
    expect(typeof test.concurrent).toBe("function");
    const maybeExtend = (
      test as {
        extend?: (fixtures: Record<string, unknown>) => { only?: unknown };
      }
    ).extend;
    if (typeof maybeExtend === "function") {
      expect(typeof maybeExtend({}).only).toBe("function");
    }
  });

  test("createPpmMarketSortPlugin filters and sorts specific ppm_market_ids with inspect support", () => {
    const acc = new MarketRoiAccumulator(2975);
    acc.record(6, 50_000n, 5_000n); // +1000 bps
    acc.record(101, 20_000n, -4_000n); // -2000 bps
    acc.record(208, 10_000n, 5_000n); // +5000 bps
    acc.record(905, 80_000n, null); // ungraded -> null roiBps

    const rows = acc.snapshotActiveRows();

    // 1. Sort specific IDs by priority_order
    const byPriority = createPpmMarketSortPlugin({
      ppmMarketIds: [208, 6, 101],
      sortBy: "priority_order",
    }).sort(rows);
    expect(byPriority.rows.map((r) => r.marketId)).toEqual([208, 6, 101]);

    // 2. Sort specific IDs by roi_bps desc
    const byRoi = createPpmMarketSortPlugin({
      ppmMarketIds: [6, 101, 208, 905],
      sortBy: "roi_bps",
      sortDir: "desc",
    }).sort(rows);
    expect(byRoi.rows.map((r) => r.marketId)).toEqual([208, 6, 101, 905]);

    // 3. Bun.inspect.custom compact summary (depth <= 0)
    expect(Bun.inspect(byPriority, { depth: 0 })).toContain(
      "PpmMarketSortedView(3 rows, sort=priority_order:asc)",
    );
  });
});

describe("schema/market_key_map.sql", () => {
  const schemaSql = readFileSync(
    join(import.meta.dir, "..", "schema", "market_key_map.sql"),
    "utf8",
  );

  test("enforces 1:1 PK, supports participant_side disambiguation, and prioritizes wire_market_id", () => {
    const db = new Database(":memory:");
    db.exec(schemaSql);

    // 1. Insert 1:1 mappings including Team 1 vs Team 2 disambiguation
    db.run(
      "INSERT INTO market_key_map (source_id, sport_id, participant_side, raw_market_key, ppm_market_id) VALUES (2, 2, 0, 'point spread', 6)",
    );
    db.run(
      "INSERT INTO market_key_map (source_id, sport_id, participant_side, raw_market_key, ppm_market_id) VALUES (2, 3, 1, 'to convert a 4th down', 638)",
    );
    db.run(
      "INSERT INTO market_key_map (source_id, sport_id, participant_side, raw_market_key, ppm_market_id) VALUES (2, 3, 2, 'to convert a 4th down', 639)",
    );

    // Duplicate PK (attempting M:N insert) must fail
    expect(() =>
      db.run(
        "INSERT INTO market_key_map (source_id, sport_id, participant_side, raw_market_key, ppm_market_id) VALUES (2, 2, 0, 'point spread', 999)",
      ),
    ).toThrow();

    // 2. Insert wager_legs: one resolved via map, one via wire_market_id (101 vs 2255), one unmapped
    db.run(
      "INSERT INTO wager_legs (source_id, native_ticket_id, leg_idx, placed_at_ms, stake_cents, event_id, sport_id, participant_side, raw_market_key, wire_market_id) VALUES (2, 't1', 0, 1000, 10000, 'e1', 2, 0, 'point spread', NULL)",
    );
    db.run(
      "INSERT INTO wager_legs (source_id, native_ticket_id, leg_idx, placed_at_ms, stake_cents, event_id, sport_id, participant_side, raw_market_key, wire_market_id) VALUES (2, 't2', 0, 1000, 25000, 'e2', 2, 0, 'total corners', 101)",
    );
    db.run(
      "INSERT INTO wager_legs (source_id, native_ticket_id, leg_idx, placed_at_ms, stake_cents, event_id, sport_id, participant_side, raw_market_key, wire_market_id) VALUES (2, 't3', 0, 1000, 50000, 'e3', 8, 0, 'last to score', NULL)",
    );

    const resolved = db
      .query(
        "SELECT native_ticket_id, ppm_market_id FROM v_resolved_legs ORDER BY native_ticket_id ASC",
      )
      .all() as Array<{
      native_ticket_id: string;
      ppm_market_id: number | null;
    }>;

    expect(resolved).toEqual([
      { native_ticket_id: "t1", ppm_market_id: 6 },
      { native_ticket_id: "t2", ppm_market_id: 101 },
      { native_ticket_id: "t3", ppm_market_id: null },
    ]);

    // 3. Unmapped-by-handle query returns only t3
    const unmapped = db
      .query(
        `SELECT l.source_id, l.sport_id, l.participant_side, l.raw_market_key,
                COUNT(*) AS leg_count, SUM(l.stake_cents) AS handle_cents
         FROM wager_legs AS l
         LEFT JOIN market_key_map AS m
           ON m.source_id = l.source_id AND m.sport_id = l.sport_id
          AND m.participant_side = l.participant_side AND m.raw_market_key = l.raw_market_key
         WHERE l.stake_cents > 0 AND l.wire_market_id IS NULL AND m.ppm_market_id IS NULL
         GROUP BY l.source_id, l.sport_id, l.participant_side, l.raw_market_key
         ORDER BY handle_cents DESC`,
      )
      .all() as Array<{ raw_market_key: string; handle_cents: number }>;

    expect(unmapped).toHaveLength(1);
    expect(unmapped[0]?.raw_market_key).toBe("last to score");
    expect(unmapped[0]?.handle_cents).toBe(50000);
  });
});

describe("market_id_bitset edge invariants", () => {
  test("popcount32 matches oracle across walking-bit and prefix patterns and dirty scratch resets", () => {
    const oraclePopcount = (n: number): number => {
      let u = n >>> 0;
      let c = 0;
      while (u !== 0) {
        c += u & 1;
        u >>>= 1;
      }
      return c;
    };

    for (const v of [
      0x00000000, 0xffffffff, -1, -2147483648, 0x55555555, 0xaaaaaaaa,
      0x80000001,
    ]) {
      expect(popcount32(v)).toBe(oraclePopcount(v));
    }

    for (let bit = 0; bit < 32; bit++) {
      const single = (1 << bit) >>> 0;
      expect(popcount32(single)).toBe(1);
      const prefix = bit === 31 ? 0xffffffff : ((1 << (bit + 1)) - 1) >>> 0;
      expect(popcount32(prefix)).toBe(bit + 1);
    }

    const b1 = new Uint32Array(1);
    const b2 = new Uint32Array(3);
    const b3 = new Uint32Array(10);
    setMarketIdBit(b1, 1);
    setMarketIdBit(b1, 5);
    setMarketIdBit(b2, 5);
    setMarketIdBit(b2, 65);
    setMarketIdBit(b3, 1);
    setMarketIdBit(b3, 95);
    setMarketIdBit(b3, 250);

    const scratch = new Uint32Array(3);
    scratch.fill(0xffffffff);
    expect(countUniqueMarketIdsAcrossBuckets([b1, b2, b3], scratch)).toBe(4);
  });

  test("findCollisionLeakageInMap permits sided splits and flags participantSide=0 leaks", () => {
    const catalog: readonly PpmCatalogEntry[] = [
      {
        marketId: 101,
        sportId: 1,
        shortName: "TCNR",
        name: "Total Corners",
        codec: "total",
        isDestroyed: false,
      },
      {
        marketId: 2255,
        sportId: 1,
        shortName: "TOTAL_CORNERS",
        name: "  Total   Corners ",
        codec: "total",
        isDestroyed: false,
      },
    ];

    const collisions = findLiveCatalogCollisions(catalog, new Set([101, 2255]));
    expect(collisions).toEqual([
      {
        sportId: 1,
        normName: normalizeMarketKey("Total Corners"),
        marketIds: [101, 2255],
      },
    ]);

    const entries: readonly MarketKeyMapEntry[] = [
      {
        sourceId: SOURCE_GSLIVE,
        sportId: 1,
        participantSide: 1,
        rawMarketKey: "Total Corners",
        ppmMarketId: 101,
      },
      {
        sourceId: SOURCE_GSLIVE,
        sportId: 1,
        participantSide: 0,
        rawMarketKey: "  total   corners ",
        ppmMarketId: 2255,
      },
    ];

    const leaks = findCollisionLeakageInMap(entries, collisions);
    expect(leaks).toHaveLength(1);
    expect(leaks[0]!.ppmMarketId).toBe(2255);
  });

  test("MarketRoiAccumulator fails closed out-of-bounds and sorts snapshotActiveRows by stake", () => {
    const acc = new MarketRoiAccumulator(2500);
    expect(acc.record(0, 10_000n, 5_000n)).toBe(false);
    expect(acc.record(2501, 10_000n, 5_000n)).toBe(false);
    expect(acc.record(1, 5_000n, null)).toBe(true);
    expect(acc.record(1, 10_000n, 9_091n)).toBe(true);
    expect(acc.record(6, 20_000n, null)).toBe(true);
    expect(acc.record(2255, 10_000n, -10_000n)).toBe(true);

    expect(acc.roiBps(1)).toBe(9091);
    expect(acc.roiBps(6)).toBeNull();
    expect(acc.roiBps(2255)).toBe(-10000);

    const rows = acc.snapshotActiveRows();
    expect(rows.map((r) => r.marketId)).toEqual([6, 1, 2255]);
  });

  test("formatCentsUsd and PpmMarketSortedView[INSPECT_CUSTOM] respect colors, depth, and null roi_bps asc sort", () => {
    expect(formatCentsUsd(0n)).toBe("$0.00");
    expect(formatCentsUsd(5n)).toBe("$0.05");
    expect(formatCentsUsd(-123_405n)).toBe("-$1,234.05");
    expect(formatCentsUsd(100_000_000n)).toBe("$1,000,000.00");

    const posCell = new CentsCell(12_500n, { colorSign: true, showPlus: true });
    expect(posCell.value).toBe(12_500n);
    expect(posCell.format()).toBe("+$125.00");
    expect(posCell.toString()).toBe("+$125.00");
    expect(Bun.inspect(posCell, { colors: false })).toBe("+$125.00");
    expect(Bun.inspect(posCell, { colors: true })).toContain("\x1b[92m");

    const acc = new MarketRoiAccumulator(2975);
    acc.record(6, 50_000n, 5_000n); // +10.00%
    acc.record(101, 20_000n, -4_000n); // -20.00%
    acc.record(905, 80_000n, null); // OPEN, $0.00 settled/net
    acc.record(906, 10_000n, null); // second OPEN to verify no Infinity-Infinity NaN
    const rows = [
      ...acc.snapshotActiveRows(),
      {
        marketId: 0,
        totalLegs: 1,
        settledLegs: 0,
        totalStakeCents: 100n,
        settledStakeCents: 0n,
        netCents: 0n,
        roiBps: null,
      },
      {
        marketId: -1,
        totalLegs: 1,
        settledLegs: 0,
        totalStakeCents: 100n,
        settledStakeCents: 0n,
        netCents: 0n,
        roiBps: null,
      },
    ];

    const view = createPpmMarketSortPlugin({
      ppmMarketIds: [6, 101, 905, 906],
      sortBy: "roi_bps",
      sortDir: "asc",
    }).sort(rows);

    // Filter rejects 0 and -1; null roiBps sorts last ascending by marketId
    expect(view.rows.map((r) => r.marketId)).toEqual([101, 6, 905, 906]);

    const plainNeg = nodeInspect({ wrap: view }, { depth: 0, colors: false });
    const colorNeg = nodeInspect({ wrap: view }, { depth: 0, colors: true });
    expect(plainNeg).toContain("[PpmMarketSortedView]");
    expect(plainNeg).not.toContain("\x1b[");
    expect(colorNeg).toContain("\x1b[36m");
    expect(colorNeg).toContain("[PpmMarketSortedView]");

    expect(Bun.inspect(view, { depth: 0, colors: false })).toBe(
      "PpmMarketSortedView(4 rows, sort=roi_bps:asc)",
    );

    const plainFull = Bun.inspect(view, { depth: 3, colors: false });
    expect(plainFull).not.toContain("\x1b[");
    expect(plainFull).toContain("$500.00");
    expect(plainFull).toContain("-$40.00");
    expect(plainFull).toContain("$0.00");
    expect(plainFull).toContain("OPEN");
    expect(plainFull).toContain("10.00%");
    expect(plainFull).toContain("-20.00%");

    const colorFull = Bun.inspect(view, { depth: 3, colors: true });
    expect(colorFull).toContain("\x1b[");
    expect(colorFull).toContain("\x1b[92m"); // greenBright
    expect(colorFull).toContain("\x1b[91m"); // redBright
    expect(colorFull).toContain("\x1b[1m"); // bold
    expect(colorFull).toContain("\x1b[2m"); // dim
    expect(colorFull).toContain("\x1b[33m"); // yellow
    expect(colorFull).toContain("\x1b[32m"); // green
    expect(colorFull).toContain("\x1b[31m"); // red
  });
});
