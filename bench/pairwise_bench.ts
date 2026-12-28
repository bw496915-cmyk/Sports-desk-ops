/**
 * @file bench/pairwise_bench.ts
 * Falsification bench for the same-rotation quadratic-pairing hypothesis in
 * evaluateColumnarPairwiseCrossRef (audit F1). Times a SINGLE evaluate per
 * size; quadratic => ~4x per doubling of per-customer rows.
 * Run: bun bench/pairwise_bench.ts
 */
import {
  PairwiseWagerColumnStore,
  evaluateColumnarPairwiseCrossRef,
} from "../src/lib/customer_pairwise_cross_ref.ts";
import {
  asLineHundredths,
  SOURCE_BRIDGE_IDS,
} from "../design/domain-branded-types.ts";

const T0 = 1_763_262_000_000;
const KEY = 17410 as never;
const SAME_ROT = 889598;

type Scenario = "same-rot-interleaved" | "same-rot-b-first" | "distinct-rot";

function buildStore(
  nPer: number,
  scenario: Scenario,
): PairwiseWagerColumnStore {
  const store = new PairwiseWagerColumnStore(2 * nPer);
  const rotFor = (pairIndex: number) =>
    scenario === "distinct-rot" ? 800000 + pairIndex : SAME_ROT;
  if (scenario === "same-rot-b-first") {
    for (let i = 0; i < nPer; i++) {
      store.appendLeg(
        "CUST_B",
        BigInt(1_000_000 + i),
        SAME_ROT,
        KEY,
        asLineHundredths(-350),
        -110,
        10_000n,
        T0 + i * 1_000,
        SOURCE_BRIDGE_IDS.FANTASY_402_BRIDGE_3AB,
        1,
      );
    }
    for (let i = 0; i < nPer; i++) {
      store.appendLeg(
        "CUST_A",
        BigInt(2_000_000 + i),
        SAME_ROT,
        KEY,
        asLineHundredths(-350),
        -110,
        10_000n,
        T0 + (nPer + i) * 1_000,
        SOURCE_BRIDGE_IDS.FANTASY_402_BRIDGE_3AB,
        1,
      );
    }
    return store;
  }
  for (let i = 0; i < 2 * nPer; i++) {
    store.appendLeg(
      i % 2 === 0 ? "CUST_A" : "CUST_B",
      BigInt(i + 1),
      rotFor(i >> 1),
      KEY,
      asLineHundredths(-350),
      -110,
      10_000n,
      T0 + i * 1_000,
      SOURCE_BRIDGE_IDS.FANTASY_402_BRIDGE_3AB,
      1,
    );
  }
  return store;
}

function timeOneEval(nPer: number, scenario: Scenario): number {
  const store = buildStore(nPer, scenario);
  const start = performance.now();
  const res = evaluateColumnarPairwiseCrossRef(store, "CUST_A", "CUST_B");
  const ms = performance.now() - start;
  if (res.sharedEventsCount === 0)
    throw new Error(`no shared events for ${scenario} n=${nPer}`);
  return ms;
}

// Warmup so JIT tier-up cost does not land on the smallest measured size.
for (const s of [
  "same-rot-interleaved",
  "same-rot-b-first",
  "distinct-rot",
] as const) {
  timeOneEval(500, s);
  timeOneEval(500, s);
}

function timeMin(nPer: number, scenario: Scenario): number {
  const reps = nPer <= 1000 ? 5 : 3;
  let best = Infinity;
  for (let r = 0; r < reps; r++)
    best = Math.min(best, timeOneEval(nPer, scenario));
  return best;
}

const scenarios: Array<{ name: Scenario; sizes: number[] }> = [
  { name: "same-rot-interleaved", sizes: [250, 500, 1000, 2000, 4000] },
  { name: "same-rot-b-first", sizes: [250, 500, 1000, 2000] },
  { name: "distinct-rot", sizes: [1000, 4000] },
];

for (const { name, sizes } of scenarios) {
  console.log(`=== ${name} (single evaluate, min-of-k ms) ===`);
  let prev: { n: number; ms: number } | null = null;
  const pts: Array<{ ln: number; lt: number }> = [];
  for (const n of sizes) {
    const ms = timeMin(n, name);
    const ratio =
      prev === null ? "  - " : `${(ms / prev.ms).toFixed(2)}x vs n=${prev.n}`;
    console.log(
      `n=${String(n).padStart(5)}  ${ms.toFixed(2).padStart(10)} ms  ${ratio}`,
    );
    pts.push({ ln: Math.log(n), lt: Math.log(ms) });
    prev = { n, ms };
  }
  // Least-squares log-log slope: ~2 => quadratic, ~1 => linear.
  const meanX = pts.reduce((s, p) => s + p.ln, 0) / pts.length;
  const meanY = pts.reduce((s, p) => s + p.lt, 0) / pts.length;
  const num = pts.reduce((s, p) => s + (p.ln - meanX) * (p.lt - meanY), 0);
  const den = pts.reduce((s, p) => s + (p.ln - meanX) ** 2, 0);
  console.log(`fitted exponent: ${(num / den).toFixed(2)}`);
}
