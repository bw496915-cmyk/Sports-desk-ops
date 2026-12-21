import { heapStats } from "bun:jsc";
import {
  countUniqueMarketIdsAcrossBuckets,
  MarketRoiAccumulator,
  popcount32,
  setMarketIdBit,
  wordCountForMaxMarketId,
} from "../src/lib/market_id_bitset.ts";

interface BenchResult {
  readonly name: string;
  readonly iterations: number;
  readonly totalMs: number;
  readonly nsPerOp: number;
  readonly opsPerSec: number;
  readonly heapDeltaBytes: number;
  readonly objectCountDelta: number;
}

function measureBench(
  name: string,
  iterations: number,
  fn: (i: number) => void,
): BenchResult {
  // Warmup
  for (let i = 0; i < 1_000; i++) {
    fn(i);
  }
  Bun.gc(true);
  const before = heapStats();
  const t0 = Bun.nanoseconds();
  for (let i = 0; i < iterations; i++) {
    fn(i);
  }
  const elapsedNs = Bun.nanoseconds() - t0;
  const after = heapStats();

  const totalMs = Number((elapsedNs / 1_000_000).toFixed(3));
  const nsPerOp = Number((elapsedNs / iterations).toFixed(2));
  const opsPerSec = Math.round((iterations * 1_000_000_000) / elapsedNs);

  return {
    name,
    iterations,
    totalMs,
    nsPerOp,
    opsPerSec,
    heapDeltaBytes: after.heapSize - before.heapSize,
    objectCountDelta: after.objectCount - before.objectCount,
  };
}

const MAX_ID = 2975;
const WORDS = wordCountForMaxMarketId(MAX_ID);
const scratch = new Uint32Array(WORDS);
const buckets = Array.from({ length: 14 }, (_, b) => {
  const arr = new Uint32Array(WORDS);
  for (let k = 1; k <= MAX_ID; k += b + 1) {
    setMarketIdBit(arr, k);
  }
  return arr;
});
const singleBitset = new Uint32Array(WORDS);
const acc = new MarketRoiAccumulator(MAX_ID);
let sink = 0;

const results: BenchResult[] = [
  measureBench("popcount32", 1_000_000, (i) => {
    sink ^= popcount32((i * 2654435761) >>> 0);
  }),
  measureBench("setMarketIdBit", 1_000_000, (i) => {
    if (setMarketIdBit(singleBitset, (i % MAX_ID) + 1)) sink++;
  }),
  measureBench("countUniqueMarketIdsAcrossBuckets(14d)", 50_000, () => {
    sink += countUniqueMarketIdsAcrossBuckets(buckets, scratch);
  }),
  measureBench("MarketRoiAccumulator.record", 500_000, (i) => {
    acc.record((i % MAX_ID) + 1, 10_000n, i % 2 === 0 ? 5_000n : null);
  }),
];

if (sink === -1) {
  console.log(sink);
}

const keyedRows = Object.fromEntries(
  results.map((r) => [
    r.name,
    {
      Iterations: r.iterations.toLocaleString(),
      "Total (ms)": r.totalMs,
      "ns / op": r.nsPerOp,
      "ops / sec": r.opsPerSec.toLocaleString(),
      "Heap Δ (B)": r.heapDeltaBytes,
      "Obj Δ": r.objectCountDelta,
    },
  ]),
);

process.stdout.write(
  `${Bun.inspect.table(keyedRows, { colors: Bun.enableANSIColors })}\n`,
);
