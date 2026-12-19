# DOD6 v5.4 `.dodbin` reader — measured layout audit

Status: executed on this machine (macOS arm64, Bun 1.4.4 / JSC, Node 26.11.1 / V8 as the
comparison engine). Every number below is a measured counter from the scripts listed at the end;
nothing is estimated except the explicit "≈" arithmetic combinations.

**The program.** `lib/dod6_v54_lifetime_reader.ts` + `lib/dod6_v54_login_key.ts`: a read-only
reader over the real 88,198,656-byte `data/sportsdesk_unified_baseline_v54.dodbin` spine, with a
per-login radix lookup used by the weight-tier enrichment path (`lib/weight_tier_signal_enrichment.ts`,
`lib/weight_tier_stream_signals.ts`). Input: the spine + a login string. Output: `Dod6LifetimeLookup`
or `null`.

**Baseline vs after.** Baseline = `HEAD` (`7de5f5f`, the pre-audit code). "After" = the frozen
snapshot in `Scratch/perf/snapshot/` (sha256 in `SHA256.txt`), because a parallel workstream was
editing the same live modules during the audit. A stable-hash run of the live tree is reported
separately; it moved past the snapshot.

**Concurrency caveat.** The live `lib/dod6_v54_*` files changed during the session (another agent
optimizing the same hot path). The snapshot isolates a coherent state: reader
`d2b74cf3170587fb1fd45acdd36e4ff35c8dc3e9`, key `13feb6518f8094f2160c0c771a44724a8ee45511`,
frozen 2026-11-04T20:26:33Z. Correctness was proven on the snapshot (17/17 tests); the live tree
also passes the same tests plus its own refactor (27/27 across dod6 + weight-tier depth).

---

## Phase 0 — byte schema (measured from the file, not from prose)

Header (2048 B, little-endian; `p` = packed scalar via `Uint32Array`, not `DataView`):

| Field                       |   Offset |                                                  Width | Align | Endian | Access               | Storage form                                            |
| :-------------------------- | -------: | -----------------------------------------------------: | ----: | :----- | :------------------- | :------------------------------------------------------ |
| magic `0x444f4436`          |        0 |                                                    u32 |     4 | LE     | 1× cold              | `Uint32Array` word                                      |
| version = 54                |        4 |                                                    u32 |     4 | LE     | 1× cold              | word                                                    |
| customerCount = 14,534      |        8 |                                                    u32 |     4 | LE     | 1× cold              | word                                                    |
| rowCapacity = 14,534        |       12 |                                                    u32 |     4 | LE     | 1× cold              | word                                                    |
| unknown words               | 16,20,24 |                                                  u32×3 |     4 | LE     | 1× cold              | word (`98,686 / 348,816 / 1`; not decoded, not guessed) |
| asOfEpochDays = 20,760      |       28 |                                                    u32 |     4 | LE     | 1× cold              | word                                                    |
| totalFileBytes = 88,198,656 |       32 |                                                    u32 |     4 | LE     | 1× cold (validation) | word                                                    |
| sectionCount = 88           |       36 |                                                    u32 |     4 | LE     | 1× cold              | word                                                    |
| padding                     |    40–63 |                                                   24 B |     — | —      | —                    | zero                                                    |
| section table               |       64 | 88 × (u32 offset, u32 byteLength, u32 crc32-candidate) |     4 | LE     | 1× mount             | words                                                   |

Sections (offset / byteLength / element view) as measured; all offsets are 8-byte aligned
(`offset % 8 === 0` for every one of the 24 inspected triples):

|   Sec | Contents                                           |     Offset |          Len | View / hot access                                             |
| ----: | :------------------------------------------------- | ---------: | -----------: | :------------------------------------------------------------ |
|     0 | radix directory (65,536 i32)                       |      2,048 |      262,144 | `Int32Array`                                                  |
|     1 | radix head row per slot (65,536 i32)               |    264,192 |      262,144 | `Int32Array`, 1–4 random reads/hit                            |
|     2 | `loginKey64` (14,534 u64 LE)                       |    526,336 |      116,272 | **2× `Uint32Array` words** (was `BigUint64Array`), chain walk |
|     3 | packedHandle64                                     |    642,624 |      116,272 | not read by lookup                                            |
|   4–6 | staked / settled / net (i64)                       |   758,912… | 116,272 each | net read as **2× i32 words** (was `BigInt64Array`)            |
|     7 | packedHandle (u32)                                 |  1,107,776 |       58,136 | not read                                                      |
|     8 | next-in-bucket (i32)                               |  1,165,952 |       58,136 | `Int32Array`, chain random read                               |
|  9–14 | counters (u32)                                     | 1,224,128… |  58,136 each | not read by this reader                                       |
|    15 | `roiBasisPoints` (i32)                             |  1,573,184 |       58,136 | 1 random i32/hit                                              |
|    16 | `clvLegsCount` (u32)                               |  1,631,360 |       58,136 | 1 random u32/hit                                              |
|    17 | `avgClvLineHundredths` (i32)                       |  1,689,536 |       58,136 | 1 random i32/hit                                              |
| 18–21 | post-lifetime columns                              | 1,747,712… | 29,068/1,824 | not decoded                                                   |
|   22+ | 128-byte-per-row blocks (14,534 × 128 = 1,860,352) | 3,697,280… |            — | not decoded                                                   |

Hot-loop access trace per successful lookup: 4 slot probes → 1–4 random i32 reads (head) + a
short chain of random u64-word pairs and random i32 next pointers + 4 random column reads
(roi/clv/avg/net). Contiguous, aligned, base pointer owned; no per-element `DataView` getter, no
`Array.from`, no `number[]` conversion on this path.

Layout violations flagged before measuring (from the pre-audit schema/code):

- `readFileBuffer` did `buf.buffer.slice(...)` — a full **88 MB copy** of a buffer it already owned.
- `readDod6V54SpineMeta` read the **whole 88 MB file** to parse a 2 KB header, and
  `createDod6V54LifetimeReader` then read the whole file **again** (2 reads + 2 copies).
- per-element BigInt: per-char `BigInt()` in the base-40 loop, `BigInt(c)` + `asUintN` in FNV,
  `BigUint64Array` element reads in the chain walk, `BigInt64Array` net read, `Number(toFixed())`.
- per-lookup allocations: `computeLoginRadixSlots16` tuple, the `loginBounds` object, the result
  object in `rowToLookup`.
- no `Array<boolean>` / `boolean[]` / 0-1 `Uint8Array` flag set exists in this program; no
  `[]`/`{}`/`push` in the hot loop beyond the result object. (So no bitset proposal is justified
  here; the graded-wager module has its own bitset already.)

---

## Phase 1 — baseline on this machine (HEAD, pre-audit)

Workload: 200,000 lookups over 1,500 decoded real logins (98% hits), 5 discarded warmup runs;
medians of 3 process runs. Counters, not estimates:

| Counter                  |                                                                                                                                                                                       Baseline (HEAD) |
| :----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
| lookup hit path          |                                                                                                                                                                              304.4 ns p50 (min 278.9) |
| lookup miss path         |                                                                                                                                                                              360.7 ns p50 (min 281.8) |
| reader create (one load) |                                                                                                                                                                      37.3 ms p50 (min 32.9, max 61.4) |
| header→meta read         |                                                                                                                                                               18.7 ms p50 (min 16.4) — full-file read |
| peak RSS after load      |                                                                                                                                                                  259.5 MiB (control process: 4.2 MiB) |
| CPU profile self-time    | `encodeCustomerPackedKey64` 27.0% (+6.1/2.8/1.9/0.8% at its other lines), `slice` 17.3%, `BigInt` 7.9%, `readSync` 5.5%, `toFixed` 5.4%, `gc` 4.0%, `asUintN` 2.5%, `roiBasisPointsToSharpScore` 3.1% |
| GC share                 |                                                                                                                                                            4.0% self (12.5 ms of the profiled 312 ms) |

**JIT tier.** JSC exposes no per-function LLInt/Baseline/DFG/FTL attribution and macOS has no
`perf`. Tier was established by disabling tiers and measuring the same loop (`BUN_JSC_useJIT`,
`BUN_JSC_useDFGJIT`, `BUN_JSC_useFTLJIT`):

| Configuration                   |   lookup |
| :------------------------------ | -------: |
| interpreter (`useJIT=0`)        | 2,019 ns |
| baseline JIT only (DFG+FTL off) |   757 ns |
| LLInt+Baseline+DFG (FTL off)    |   332 ns |
| default                         |   286 ns |

Monotone tier-up and the fastest result in the default configuration: the hot loop is compiled and
the default fastest tier is FTL. It is **not** interpreted, so the audit proceeded to layout.

---

## Phase 2 — trace analysis

- **Dominant cost: the key encoder, not the binary reads.** BigInt encode is ~35–39% incl.
  `BigInt` + `asUintN` natives; per-lookup encode measured 153–227 ns of a 286–304 ns lookup in the
  stage bench (the profiler's larger total includes load). What it does per call: per-char
  `BigInt(code)` + `BigInt` multiply + `BigInt` add (≈3 heap objects/char), plus a BigInt column
  read per chain node.
- **Load path cost is a copy, not a read.** `slice` 17.3% self and `readSync` 5.5% in the same
  profile; the reader did 2×88 MB reads and 2×88 MB `slice` copies for one logical load. Peak RSS
  259.5 MiB confirms the duplicate live buffers.
- **Per-hit formatting.** `toFixed` 5.4% self (`Number((roiBps/100).toFixed(1))`), a string
  allocation per scoring row.
- **Allocation/GC.** Result object + tuple + per-char BigInts; `gc` 4.0% self in the baseline
  profile, and `rowToLookup` 4.4% incl. children. The heap-sampling file Bun writes is a live-heap
  snapshot (Chrome flat-node format, `samples: []`), not an allocation-site sample profile, so
  allocation counts per iteration are inferred from self-time share and from the allocating vs
  allocation-free loop deltas below — not from a counter this runtime exposes.
- **Alignment/ownership.** All 8-byte columns are 8-aligned in the real spine; views mount with
  zero copy. The ownership violation was the `slice` copy, not alignment.

---

## Phase 3 — layout changes permitted by the schema (and what they moved)

1. **Header-only meta read (2,048 B) instead of a full-file read.** The header is self-contained
   for meta; `totalFileBytes` is a validation field. Counter moved: header→meta **18.7 ms → 0.07 ms
   p50** (−99.6%).
2. **One owned whole-buffer read, no `ArrayBuffer.slice`.** A fresh `Uint8Array(size)` has
   `byteOffset 0` and `byteLength === buffer.byteLength`, which is exactly the ownership invariant
   the reader needs; the copy was redundant. Counters moved: reader create **37.3 → 12.2 ms p50**
   (−67%); peak RSS **259.5 → 90.8 MiB** (−168.7 MiB); `slice`/`readSync` leave the hot profile.
3. **Packed key as two LE u32 halves; compare the u64 key column as two u32 words.** The schema
   stores the key little-endian, so the low/high words are directly addressable and no BigInt is
   created: base-40 is accumulated modulo 2^62 in 32-bit lanes (truncating each step is equal to
   the frozen final mask), FNV-1a uses `prime = 2^40 + 0x1b3` so one 64-bit multiply becomes
   shifts + a small multiply. Counters moved: encode **153–227 ns → 30–43 ns** (parts path);
   lookup **304.4 → 70.7 ns p50** (−77%, min 278.9 → 70.5); `BigInt`/`asUintN` self-time removed
   from the profile. Correctness: proven value-identical to the frozen BigInt encoder on 7,000+
   curated/random logins including the 12/13-char mode boundary.
4. **Compute the trim bounds once per lookup and pass `[start, end]`.** Both encoders scanned and
   trimmed the same string; the profile attributed ~30% of lookup self time to `loginBounds`
   before reuse. Range variants take the precomputed bounds. (The reader uses the range pair that
   the workstream finalized; a single-pass key+slots encoder is also exported and tested equal.)
5. **`lookupInto(login, target)` fills a caller-reused object.** Removes the one result object per
   hit; the same row values are written. Counter: **70.7 → 65.2 ns p50** on the snapshot; a
   2 M-op allocating vs allocation-free loop measured **122.4 vs 110.0 ns/op**, and `rowToLookup`
   plus `gc` leave the no-alloc profile's top-10 (GC share falls from 4.0% to below the ~1.6%
   top-10 cutoff; the allocation-free loop shows no GC samples at all).
6. **ROI score without `toFixed` where it is provably equal (partial).** For every integer whose
   residue mod 10 is not 5, half-away-from-zero tenths rounding equals
   `Number((v/100).toFixed(1))` (verified over −200,000…200,000). Residue 5 keeps `toFixed`: a
   pure-numeric candidate mismatched 160,000 of 4,000,001 integers because the double product
   rounds onto a false tie (`-1999985`), so exact ties need bit-exact decimal decomposition.
   Measured across runs on the shared host: residue-5 call **52.9–102.1 ns** vs fast path
   **3.3–5.9 ns**, residue-5 share **7.9–9.6%** of decoded rows → residual ≈ **4–10 ns/lookup
   (~5–9%)**, reported rather than hidden.

**Not proposed here, with reasons:** bitset/`Uint32Array` flags — this program has no boolean
collection to replace; `Float16Array` — there are no float columns (ROI is integer basis points);
removing `DataView` — it is used only for the cold 64-byte header in `dod6_spine_overlay.ts`, not
per element; adding a cache — no measured layout reason, and the brief forbids it (none exists).

---

## Phase 4 — verification

Correctness (`tests/dod6_binary_spine.test.ts`, 17 tests; snapshot copy 17/17, live 27/27 with the
weight-tier depth suite):

- BigInt encoder = frozen reference on 5,000 random + 21 curated logins (whitespace, dots, `_N`
  suffix, control chars, 12/13-char mode boundary).
- parts ↔ BigInt pack/unpack, scratch path == object path, mode bits == trimmed-length mode.
- single-pass encoder == separate key + slots on 3,000 logins; radix slots == frozen reference;
  all slots stay in the 16-bit domain.
- header pack→unpack byte-identical on a synthetic 2,048-byte header; header-only read of a
  2,048-byte file; non-DOD6/truncated → null; misaligned section offset and section-overrun →
  explicit throw (not an opaque RangeError).
- real spine: meta from header == full-file facts; `lookup` == `lookupInto` on every corpus login;
  200 decoded base-40 logins resolve to their own row with column-equal `clvLegs`/net; signed
  64-bit net read as two i32 words == `Number(BigInt64Array[row])`; unknown logins → null.
- ROI rounding == `toFixed(1)` over ±200,000 integers; NULL sentinel → null.

Before/after, identical machine, identical file, identical corpus:

| Counter             |      HEAD |                                     Snapshot |         Delta |
| :------------------ | --------: | -------------------------------------------: | ------------: |
| lookup hit p50      |  304.4 ns |                                      70.7 ns |   −77% (4.3×) |
| lookup min          |  278.9 ns |                                      70.5 ns |          −75% |
| miss p50            |  360.7 ns |                                      86.9 ns |          −76% |
| reader create p50   |   37.3 ms |                                      12.2 ms |          −67% |
| header→meta p50     |   18.7 ms |                                      0.07 ms |        −99.6% |
| peak RSS (load)     | 259.5 MiB |                                     90.8 MiB |    −168.7 MiB |
| GC self share       |      4.0% | <1.6% (top-10 cutoff), none in no-alloc loop | measured drop |
| BigInt/asUintN self |     10.4% |                            0% in hot profile |       removed |

JIT tier on the snapshot, same toggle method: interpreter 2,461.6 ns → no DFG/FTL 762.2 ns → no
FTL 201.9 ns → default 122.2 ns (default is FTL; the comparisons were taken while the parallel
workstream loaded the machine, so absolute values run high).

Engine comparison (identical `.mjs` harness, same file/corpus; min of 3 runs):
Node/V8 baseline **91.4 ns** → optimized **57.7 ns** (1.58×); Bun/JSC baseline **243.3 ns** →
optimized **56.8 ns** (4.28× on min-of-3, with Bun variance under host contention). The direction is
engine-independent; JSC pays a larger BigInt baseline, V8 a smaller one.

Live-tree check (stable sha during the run, after the snapshot): lookup min 102.6 / p50 108.0 ns;
`lookupInto` min 78.9 / p50 83.7 ns; create min 11.3 / p50 11.7 ms. Slower than the snapshot run
because the parallel workstream was active; recorded as a range, not a claim of regression.

---

## Artifacts / reproduce

| Path                                     | What                                                       |
| :--------------------------------------- | :--------------------------------------------------------- |
| `Scratch/perf/dodbin_probe.ts`           | header/section/alignment census + first lookup timing      |
| `Scratch/perf/dodbin_bench.ts`           | stage bench (HEAD vs live library)                         |
| `Scratch/perf/dodbin_bench_snapshot.ts`  | same bench against the frozen snapshot                     |
| `Scratch/perf/dodbin_final_measure.ts`   | final min/p50 counters on the snapshot                     |
| `Scratch/perf/dodbin_engine_compare.mjs` | identical harness under Node and Bun                       |
| `Scratch/perf/snapshot/`                 | frozen modules + `SHA256.txt` + snapshot test copy         |
| `Scratch/perf/prof/`                     | Bun `--cpu-prof --cpu-prof-md` profiles (baseline + after) |
| `tests/dod6_binary_spine.test.ts`        | round-trip/property tests (17)                             |

Commands: `bun Scratch/perf/dodbin_probe.ts`; `bun Scratch/perf/dodbin_bench.ts [--json]`;
`bun --cpu-prof --cpu-prof-md --cpu-prof-dir Scratch/perf/prof Scratch/perf/dodbin_bench.ts`;
`node|bun Scratch/perf/dodbin_engine_compare.mjs`; `bun test tests/dod6_binary_spine.test.ts tests/weight_tier_depth.test.ts`.
`--trace-gc` / `--heap-prof` were tried; Bun 1.4.4 has no `--trace-gc`, and its `.heapprofile` is a
live-heap snapshot (empty `samples`), so GC share is reported from the CPU profile and allocation
impact from the allocating vs allocation-free loop deltas as stated above.

## Addendum — Buffer read/write inlining (measured 2026-11-04 on Bun 1.4.4)

The v1.4.x release notes report `Buffer` `read*/write*` methods inlined into bounds-checked
loads/stores (up to 9×). That changes the primitive comparison, so it was re-measured here on the
same 88 MB spine:

| Access                                  | cache-hot 64 KiB, median ns/op | random over 88 MB, median ns/op |
| :-------------------------------------- | -----------------------------: | ------------------------------: |
| `Uint32Array[i]`                        |     **0.68 read / 0.31 write** |                            14.1 |
| `Buffer.readUInt32LE` / `writeUInt32LE` |                    1.43 / 0.61 |                            14.8 |
| `DataView.getUint32` / `setUint32`      |                    0.80 / 0.43 |                            31.5 |

Read: `Buffer` methods are no longer a performance trap after the inlining; typed arrays remain
the fastest accessor; `DataView` is still behind for per-element access, and at the spine's
scattered column offsets every accessor collapses to ~14–15 ns because the load is cache-miss
bound (DataView ~2× worse there because its call shape blocks the same optimization). This does
not change the audit's conclusion: on the DOD6 reader the wins came from removing BigInt work,
per-lookup allocations and the duplicate load copies — not from the accessor choice. It does mean
an unaligned/heterogeneous protocol field no longer needs a hand-rolled reassembly just to avoid
`Buffer` methods; use `Buffer` there, keep typed arrays for the columnar hot path, and keep
`DataView` for cold headers.

## Measurement variance

The host was shared with a concurrent workstream for the whole session. Each reported figure is a
min/p50 over 3–5 process runs; the stable snapshot numbers (70.7 ns lookup p50, 12.2 ms create)
were the best observed. Re-running `dodbin_final_measure.ts` under peak contention produced lookup
p50 132.5 ns and residue-5 scoring p50 93.4 ns — same code, same file, different host load. Read
the deltas as monotone and reproducible in direction and in the load/memory counters (which are
load-insensitive); not as absolute constants.

## Limits

- JIT tier is established by tier-disabling, not by per-function code-range attribution (JSC does
  not expose it); the conclusion is "default fastest = FTL", not a byte-range signature.
- The parallel workstream edited the same modules during the audit; the frozen snapshot sha is the
  reproducible state, the live tree was moving. No cache was added; none was removed because none
  existed in this program.
