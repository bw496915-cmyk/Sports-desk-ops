import { describe, expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import {
  countUniqueMarketIdsAcrossBuckets,
  MarketRoiAccumulator,
  popcount32,
  setMarketIdBit,
  wordCountForMaxMarketId,
} from "../src/lib/market_id_bitset.ts";

/** Deterministic 32-bit PRNG (Mulberry32) for reproducible property runs. */
function createPrng(seed: number) {
  let state = seed >>> 0;
  return {
    nextU32(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) >>> 0;
    },
    nextInt(min: number, max: number): number {
      return min + (this.nextU32() % (max - min + 1));
    },
    nextBigInt(min: bigint, max: bigint): bigint {
      const span = max - min + 1n;
      const hi = BigInt(this.nextU32());
      const lo = BigInt(this.nextU32());
      return min + (((hi << 32n) | lo) % span);
    },
  };
}

const BASE_SEED = Number(process.env.FUZZ_SEED ?? 0x5eed_2026) >>> 0;

function createTestRng(title: string) {
  const seed = (BASE_SEED ^ Bun.hash.crc32(title)) >>> 0;
  return { seed, rng: createPrng(seed) };
}

describe("Property-based fuzz invariants (Set<number> & Map<number, Oracle>)", () => {
  test.each([
    {
      label: "dense-small-id-space",
      maxId: 63,
      buckets: 7,
      opsPerBucket: 40,
      trials: 150,
    },
    {
      label: "sparse-wide-id-space",
      maxId: 8_191,
      buckets: 14,
      opsPerBucket: 80,
      trials: 150,
    },
    {
      label: "word-boundary-stress",
      maxId: 2_048,
      buckets: 30,
      opsPerBucket: 120,
      trials: 100,
    },
  ])(
    "multi-bucket bitset union matches Set<number> cardinality ($label)",
    ({ label, maxId, buckets, opsPerBucket, trials }) => {
      const { seed, rng } = createTestRng(
        `multi-bucket bitset union matches Set<number> cardinality (${label})`,
      );
      const words = wordCountForMaxMarketId(maxId);
      const scratch = new Uint32Array(words);

      for (let t = 0; t < trials; t++) {
        const oracle = new Set<number>();
        const bucketArrays: Uint32Array[] = [];

        for (let b = 0; b < buckets; b++) {
          // Vary individual bucket capacities around `words` to stress heterogeneous lengths
          const bucketCap = rng.nextInt(Math.max(1, maxId >>> 1), maxId);
          const bitset = new Uint32Array(wordCountForMaxMarketId(bucketCap));

          for (let op = 0; op < opsPerBucket; op++) {
            // Include out-of-range and <= 0 IDs 15% of the time
            const candidateId =
              rng.nextInt(1, 100) <= 15
                ? rng.nextInt(-10, maxId + 50)
                : rng.nextInt(1, maxId);

            const accepted = setMarketIdBit(bitset, candidateId);
            const expectedAccepted =
              Number.isInteger(candidateId) &&
              candidateId > 0 &&
              candidateId >>> 5 < bitset.length;

            if (accepted !== expectedAccepted) {
              throw new Error(
                `setMarketIdBit mismatch (seed=${seed}, trial=${t}, id=${candidateId}): got ${accepted}, expected ${expectedAccepted}`,
              );
            }

            // Only IDs within scratch word bounds contribute to countUniqueMarketIdsAcrossBuckets
            if (accepted && candidateId >>> 5 < words) {
              oracle.add(candidateId);
            }
          }
          bucketArrays.push(bitset);
        }

        // Dirty scratch buffer before every rollup to verify zero-state leakage
        scratch.fill(0xdeadbeef);
        const actualCount = countUniqueMarketIdsAcrossBuckets(
          bucketArrays,
          scratch,
        );

        if (actualCount !== oracle.size) {
          throw new Error(
            `Cardinality mismatch (seed=${seed}, trial=${t}): got ${actualCount}, expected ${oracle.size}`,
          );
        }
      }
    },
  );

  test("MarketRoiAccumulator SoA arrays match Map<number, OracleRow> across mixed open/settled streams", () => {
    const { seed, rng } = createTestRng(
      "MarketRoiAccumulator SoA arrays match Map<number, OracleRow> across mixed open/settled streams",
    );
    interface OracleRow {
      totalLegs: number;
      settledLegs: number;
      totalStakeCents: bigint;
      settledStakeCents: bigint;
      netCents: bigint;
    }

    for (let trial = 0; trial < 100; trial++) {
      const maxMarketId = rng.nextInt(32, 4_096);
      const acc = new MarketRoiAccumulator(maxMarketId);
      const oracle = new Map<number, OracleRow>();
      const events = rng.nextInt(50, 400);

      for (let e = 0; e < events; e++) {
        const marketId = rng.nextInt(-5, maxMarketId + 25);
        const stakeCents = rng.nextBigInt(100n, 500_000n);
        const isSettled = rng.nextInt(0, 1) === 1;
        const netCents = isSettled
          ? rng.nextBigInt(-stakeCents, stakeCents * 5n)
          : null;

        const recorded = acc.record(marketId, stakeCents, netCents);
        const valid = marketId >= 1 && marketId <= maxMarketId;
        expect(recorded).toBe(valid);

        if (!valid) continue;

        let row = oracle.get(marketId);
        if (!row) {
          row = {
            totalLegs: 0,
            settledLegs: 0,
            totalStakeCents: 0n,
            settledStakeCents: 0n,
            netCents: 0n,
          };
          oracle.set(marketId, row);
        }

        row.totalLegs += 1;
        row.totalStakeCents += stakeCents;
        if (netCents !== null) {
          row.settledLegs += 1;
          row.settledStakeCents += stakeCents;
          row.netCents += netCents;
        }
      }

      const snapshot = acc.snapshotActiveRows();
      if (snapshot.length !== oracle.size) {
        throw new Error(
          `Active row count mismatch (seed=${seed}, trial=${trial}): got ${snapshot.length}, expected ${oracle.size}`,
        );
      }

      for (let i = 0; i < snapshot.length; i++) {
        const actual = snapshot[i]!;
        const expected = oracle.get(actual.marketId)!;
        expect(expected).toBeDefined();
        expect(actual.totalLegs).toBe(expected.totalLegs);
        expect(actual.settledLegs).toBe(expected.settledLegs);
        expect(actual.totalStakeCents).toBe(expected.totalStakeCents);
        expect(actual.settledStakeCents).toBe(expected.settledStakeCents);
        expect(actual.netCents).toBe(expected.netCents);

        const expectedRoi =
          expected.settledStakeCents > 0n
            ? Math.round(
                (Number(expected.netCents) * 10_000) /
                  Number(expected.settledStakeCents),
              )
            : null;
        expect(actual.roiBps).toBe(expectedRoi);

        if (i > 0) {
          expect(
            snapshot[i - 1]!.totalStakeCents >= actual.totalStakeCents,
          ).toBe(true);
        }
      }
    }
  });

  test("popcount32 satisfies Hamming weight additivity: popcount(a | b) + popcount(a & b) === popcount(a) + popcount(b)", () => {
    const { rng } = createTestRng(
      "popcount32 satisfies Hamming weight additivity: popcount(a | b) + popcount(a & b) === popcount(a) + popcount(b)",
    );
    for (let i = 0; i < 10_000; i++) {
      const a = rng.nextU32();
      const b = rng.nextU32();
      expect(popcount32(a | b) + popcount32(a & b)).toBe(
        popcount32(a) + popcount32(b),
      );
    }
  });

  test("hot-path bitset ops incur zero object allocations (heapStats Obj Δ <= 0)", () => {
    const words = wordCountForMaxMarketId(2975);
    const scratch = new Uint32Array(words);
    const bucket = new Uint32Array(words);
    const buckets = [bucket];
    let sink = 0;

    for (let i = 1; i <= 1_000; i++) {
      setMarketIdBit(bucket, (i % 2975) + 1);
      sink += countUniqueMarketIdsAcrossBuckets(buckets, scratch);
    }

    Bun.gc(true);
    const before = heapStats().objectCount;
    for (let i = 0; i < 5_000; i++) {
      setMarketIdBit(bucket, (i % 2975) + 1);
      sink += countUniqueMarketIdsAcrossBuckets(buckets, scratch);
    }
    const after = heapStats().objectCount;
    expect(sink).toBeGreaterThan(0);
    expect(after - before).toBeLessThanOrEqual(0);
  });
});
