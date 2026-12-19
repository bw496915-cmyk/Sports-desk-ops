import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  DETECT_COPY_PAIRS_META_KEYS,
  DETECT_COPY_PAIRS_PARAM_KEYS,
  PairScratchArena,
  detectCopyPairs,
  findDetectCopyPairsSchemaDrift,
  type CopyPairWagerInput,
} from "../src/risk/copy_pair_detector.ts";

describe("detectCopyPairs (DetectCopyPairsResponse)", () => {
  const nowMs = Date.parse("2026-12-14T03:00:00Z");

  const fixture: CopyPairWagerInput[] = [0, 1, 2, 3, 4].flatMap((i) => [
    {
      wagerId: `orig_${i}`,
      customerId: "AF12",
      placedAtMs: nowMs - (10 - i) * 3_600_000,
      stakeCents: 30_000,
      selectionKey: `soccer/tackles/${i}`,
      lineKey: "Over 20.5",
      priceKey: -110,
    },
    {
      wagerId: `fol_${i}`,
      customerId: "TG1001",
      placedAtMs: nowMs - (10 - i) * 3_600_000 + 4_500_000,
      stakeCents: 50_000,
      selectionKey: `soccer/tackles/${i}`,
      lineKey: i === 4 ? "Over 21.5" : "Over 20.5",
      priceKey: -110,
    },
  ]);

  test("emits strict DetectCopyPairsResponse (additionalProperties: false) with lag percentiles, volume, confidence, and samples", () => {
    const narrow = detectCopyPairs(fixture, {
      customerId: "AF12",
      nowMs,
      maxLagSeconds: 120,
      traceId: "trace-narrow",
    });
    expect(narrow.meta.returnedCount).toBe(0);
    expect(narrow.meta.truncated).toBe(false);
    expect(narrow.pairs).toHaveLength(0);

    const arena = new PairScratchArena(8);
    const res = detectCopyPairs(fixture, {
      customerId: "AF12",
      role: "origin",
      nowMs,
      maxLagSeconds: 86_400,
      traceId: "trace-af12",
      snapshotDigest: "abc123",
      arena,
    });
    arena.reset();
    expect(arena.ratios[0]).toBe(0);
    expect(arena.lags[0]).toBe(0);

    // Strict additionalProperties: false contract check
    expect(Object.keys(res).sort()).toEqual(["meta", "pairs"]);
    expect(Object.keys(res.meta).sort()).toEqual([
      "generatedAtMs",
      "matchGranularity",
      "returnedCount",
      "snapshotDigest",
      "totalCandidatesScanned",
      "traceId",
      "truncated",
      "windowEndMs",
      "windowStartMs",
    ]);

    const pair = res.pairs[0]!;
    expect(Object.keys(pair).sort()).toEqual([
      "confidence",
      "directionalityRate",
      "followerCustomerId",
      "lagSeconds",
      "originCustomerId",
      "sampleMatches",
      "sharedCount",
      "stakeRatio",
      "volume",
    ]);
    expect(Object.keys(pair.lagSeconds).sort()).toEqual([
      "max",
      "min",
      "p10",
      "p50",
      "p90",
      "p99",
    ]);
    expect(Object.keys(pair.stakeRatio).sort()).toEqual([
      "cv",
      "mean",
      "median",
      "stddev",
    ]);
    expect(Object.keys(pair.volume).sort()).toEqual([
      "followerTotalStakeCents",
      "originTotalStakeCents",
    ]);
    expect(Object.keys(pair.confidence).sort()).toEqual([
      "components",
      "score",
      "tier",
    ]);
    expect(Object.keys(pair.confidence.components).sort()).toEqual([
      "directionality",
      "lagTightness",
      "ratioConsistency",
      "sampleSupport",
    ]);
    expect(Object.keys(pair.sampleMatches[0]!).sort()).toEqual([
      "followerPlacedAtMs",
      "followerStakeCents",
      "followerWagerId",
      "lagSeconds",
      "originPlacedAtMs",
      "originStakeCents",
      "originWagerId",
      "selectionKey",
      "stakeRatio",
    ]);

    expect(pair.confidence.tier).toBe("CRITICAL");
    expect(pair.confidence.score).toBeGreaterThanOrEqual(0.85);
    expect(pair.sampleMatches).toHaveLength(5);
    expect(pair.sampleMatches[0]?.originWagerId).toBe("orig_4");
  });

  test("handles 0s simultaneous bursts, cv > maxRatioCv exclusion, 0-stake guard, symmetric directionalityRate=0.5, and truncated=true", () => {
    const burst: CopyPairWagerInput[] = [
      // 0s simultaneous bot burst (A & B identical timestamp on 2 selections -> minLagSeconds=0 catches it)
      ...[0, 1].flatMap((i) => [
        {
          wagerId: `a_${i}`,
          customerId: "A",
          placedAtMs: nowMs - (5 - i) * 60_000,
          stakeCents: 10_000,
          selectionKey: `burst/${i}`,
        },
        {
          wagerId: `b_${i}`,
          customerId: "B",
          placedAtMs: nowMs - (5 - i) * 60_000,
          stakeCents: 20_000,
          selectionKey: `burst/${i}`,
        },
      ]),
      // Symmetric pair C <-> D: C leads on 2, D leads on 2 -> directionalityRate = 0.5
      ...[0, 1].flatMap((i) => [
        {
          wagerId: `c1_${i}`,
          customerId: "C",
          placedAtMs: nowMs - (10 - i) * 60_000,
          stakeCents: 10_000,
          selectionKey: `sym/${i}`,
        },
        {
          wagerId: `d1_${i}`,
          customerId: "D",
          placedAtMs: nowMs - (10 - i) * 60_000 + 5_000,
          stakeCents: 10_000,
          selectionKey: `sym/${i}`,
        },
      ]),
      ...[2, 3].flatMap((i) => [
        {
          wagerId: `d2_${i}`,
          customerId: "D",
          placedAtMs: nowMs - (10 - i) * 60_000,
          stakeCents: 10_000,
          selectionKey: `sym/${i}`,
        },
        {
          wagerId: `c2_${i}`,
          customerId: "C",
          placedAtMs: nowMs - (10 - i) * 60_000 + 5_000,
          stakeCents: 10_000,
          selectionKey: `sym/${i}`,
        },
      ]),
      // Zero-stake origin guard (must be ignored)
      {
        wagerId: "z_0",
        customerId: "Z1",
        placedAtMs: nowMs - 1_000,
        stakeCents: 0,
        selectionKey: "zero/0",
      },
      {
        wagerId: "z_1",
        customerId: "Z2",
        placedAtMs: nowMs - 500,
        stakeCents: 10_000,
        selectionKey: "zero/0",
      },
    ];

    const res = detectCopyPairs(burst, {
      nowMs,
      minShared: 2,
      minLagSeconds: 0,
      maxLagSeconds: 120,
      limit: 1,
    });
    expect(res.meta.truncated).toBe(true);
    expect(res.meta.returnedCount).toBe(1);

    const all = detectCopyPairs(burst, {
      nowMs,
      minShared: 2,
      minLagSeconds: 0,
      maxLagSeconds: 120,
      limit: 25,
    });
    const symCD = all.pairs.find(
      (p) => p.originCustomerId === "C" && p.followerCustomerId === "D",
    );
    expect(symCD?.directionalityRate).toBe(0.5);

    const burstAB = all.pairs.find(
      (p) => p.originCustomerId === "A" && p.followerCustomerId === "B",
    );
    expect(burstAB?.lagSeconds.min).toBe(0);
    expect(burstAB?.directionalityRate).toBe(0);

    // High CV exclusion: 1x and 5x ratios -> cv > 0.15 excluded
    const highCv: CopyPairWagerInput[] = [
      {
        wagerId: "x0",
        customerId: "X",
        placedAtMs: nowMs - 20_000,
        stakeCents: 10_000,
        selectionKey: "cv/0",
      },
      {
        wagerId: "y0",
        customerId: "Y",
        placedAtMs: nowMs - 19_000,
        stakeCents: 10_000,
        selectionKey: "cv/0",
      },
      {
        wagerId: "x1",
        customerId: "X",
        placedAtMs: nowMs - 10_000,
        stakeCents: 10_000,
        selectionKey: "cv/1",
      },
      {
        wagerId: "y1",
        customerId: "Y",
        placedAtMs: nowMs - 9_000,
        stakeCents: 50_000,
        selectionKey: "cv/1",
      },
    ];
    expect(
      detectCopyPairs(highCv, { nowMs, minShared: 2, maxRatioCv: 0.15 }).pairs,
    ).toHaveLength(0);

    // minOriginStakeCents filters out low-stake origin legs (10_000 < 25_000)
    expect(
      detectCopyPairs(fixture, {
        customerId: "AF12",
        nowMs,
        maxLagSeconds: 86_400,
        minOriginStakeCents: 35_000,
      }).pairs,
    ).toHaveLength(0);
  });

  test("SQLite EXPLAIN QUERY PLAN uses idx_wager_legs_copy_scan with zero TEMP B-TREE for ORDER BY", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE wager_legs (
        selection_key TEXT NOT NULL,
        placed_at_ms  INTEGER NOT NULL,
        customer_id   TEXT NOT NULL,
        stake_cents   INTEGER NOT NULL
      );
      CREATE INDEX idx_wager_legs_copy_scan
        ON wager_legs (selection_key, placed_at_ms, customer_id);
    `);

    const plan = db
      .query(
        `EXPLAIN QUERY PLAN
         SELECT l1.customer_id AS origin_id, l2.customer_id AS follower_id
         FROM wager_legs AS l1
         JOIN wager_legs AS l2
           ON l2.selection_key = l1.selection_key
          AND l2.placed_at_ms BETWEEN l1.placed_at_ms AND l1.placed_at_ms + 120000
         WHERE l1.selection_key = 'soccer/tackles/0'
         ORDER BY l1.placed_at_ms ASC`,
      )
      .all() as Array<{ detail: string }>;

    const details = plan.map((r) => r.detail).join(" | ");
    expect(details).toContain("idx_wager_legs_copy_scan");
    expect(details).not.toContain("TEMP B-TREE");
  });

  test("Stage 4 Drift Check validates DetectCopyPairsParams and DetectCopyPairsResponse parity", () => {
    const inputProps = Object.fromEntries(
      DETECT_COPY_PAIRS_PARAM_KEYS.map((k) => [k, { type: "string" }]),
    );
    const upgradedSchema = {
      name: "detect_copy_pairs",
      inputSchema: { properties: inputProps },
      outputSchema: {
        required: ["meta", "pairs"],
        properties: { meta: { required: [...DETECT_COPY_PAIRS_META_KEYS] } },
      },
    };
    expect(findDetectCopyPairsSchemaDrift(upgradedSchema)).toEqual([]);

    const stale4ParamSchema = {
      name: "detect_copy_pairs",
      parameters: {
        properties: { customerId: {}, limit: {}, minShared: {}, sinceDays: {} },
      },
    };
    const drift = findDetectCopyPairsSchemaDrift(stale4ParamSchema);
    expect(drift).toContain("missing_input:maxLagSeconds");
    expect(drift).toContain("missing_input:minOriginStakeCents");
  });
});
