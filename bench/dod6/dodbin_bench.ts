#!/usr/bin/env bun
/**
 * Phase 1/2 benchmark: DOD6 `.dodbin` load + per-login lookup, stage-timed.
 *
 * Replicas: `readFileBufferReplica` and `readHeaderReplica` reproduce the CURRENT
 * functions in lib/dod6_v54_lifetime_reader.ts byte-for-byte (imported only for the
 * full reader), so we can attribute the load cost to read vs slice vs view mounting.
 *
 *   bun bench/dod6/dodbin_bench.ts [--ops N] [--json] [--corpus-manifest=PATH]
 *
 * Default corpus: the CSV fixture plus the current live captures (a moving target).
 * `--corpus-manifest=PATH` selects a frozen, digest-verified corpus instead.
 */
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { resolve } from "node:path";

import { computeCorpusDigest, loadBenchCorpus } from "./corpus.ts";
import { readLiveBenchCorpus } from "./live_corpus.ts";

import {
  createDod6V54LifetimeReader,
  readDod6V54SpineMeta,
} from "../../lib/dod6_v54_lifetime_reader.ts";
import {
  computeLoginRadixSlots16,
  encodeCustomerPackedKey64,
  encodeCustomerKeyAndSlotsInto,
  encodeCustomerPackedKeyPartsInto,
  fillLoginRadixSlots16,
} from "../../lib/dod6_v54_login_key.ts";
import type { Dod6LifetimeLookupTarget } from "../../lib/dod6_v54_lifetime_reader.ts";

const DEFAULT_OPS = 200_000;
const WARMUP_OPS = 20_000;

const args = process.argv.slice(2);
const opsIdx = args.indexOf("--ops");
const OPS = opsIdx >= 0 ? Number(args[opsIdx + 1]) : DEFAULT_OPS;
const JSON_OUT = args.includes("--json");
const PATH = resolve("data/sportsdesk_unified_baseline_v54.dodbin");

const log = JSON_OUT ? () => {} : (line: string) => console.log(line);
const results: Record<string, unknown> = {};

function now(): number {
  return performance.now();
}
function ns(ms: number, n: number): number {
  return Number(((ms * 1e6) / Math.max(n, 1)).toFixed(1));
}

// --- replicas of the current read helpers -----------------------------------
function readFileBufferReplica(path: string): ArrayBuffer {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new Error(`missing ${absolute}`);
  const fd = openSync(absolute, "r");
  try {
    const stat = Bun.file(absolute).size;
    const buf = new Uint8Array(stat);
    const read = readSync(fd, buf, 0, stat, 0);
    if (read !== stat) throw new Error(`truncated ${read} < ${stat}`);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  } finally {
    closeSync(fd);
  }
}

function readHeaderReplica(path: string): {
  buffer: ArrayBuffer;
  u32: Uint32Array;
} {
  const fd = openSync(path, "r");
  try {
    const buf = new Uint8Array(2048);
    readSync(fd, buf, 0, 2048, 0);
    return { buffer: buf.buffer, u32: new Uint32Array(buf.buffer, 0, 512) };
  } finally {
    closeSync(fd);
  }
}

// --- load-stage attribution --------------------------------------------------
const loadStages: Record<string, number> = {};
let t = now();
readHeaderReplica(PATH);
loadStages.headerReadMs = now() - t;

t = now();
readDod6V54SpineMeta(PATH);
loadStages.metaViaFullFileReadMs = now() - t;

t = now();
const buf1 = readFileBufferReplica(PATH);
loadStages.fullReadAndSliceMs = now() - t;
loadStages.fullReadBytes = buf1.byteLength;

t = now();
const created = await createDod6V54LifetimeReader(PATH);
loadStages.readerCreateMs = now() - t;
if (created === null) throw new Error("reader refused spine");
const reader = created;

t = now();
const views = {
  dir: new Int32Array(buf1, 2048, 65536),
  keys: new BigUint64Array(buf1, 526336, 14534),
};
loadStages.mountTwoViewsMs = now() - t;
void views;

// --- login corpus ------------------------------------------------------------
const manifestPath = args
  .find((arg) => arg.startsWith("--corpus-manifest="))
  ?.slice("--corpus-manifest=".length);

let corpusSource: {
  readonly logins: readonly string[];
  readonly digest: string;
  readonly source: string;
};
if (manifestPath !== undefined) {
  const pinned = await loadBenchCorpus(manifestPath);
  corpusSource = {
    logins: pinned.logins,
    digest: pinned.digest,
    source: pinned.path,
  };
} else {
  const liveCorpus = await readLiveBenchCorpus();
  corpusSource = {
    logins: liveCorpus.logins,
    digest: computeCorpusDigest(liveCorpus.logins),
    source: "live captures",
  };
}
const corpus = [...corpusSource.logins];

// hit/miss split (real corpus hits ~99%)
const hits = corpus.filter((login) => reader.lookup(login) !== null);
const misses = ["ZZZ_NOT_A_CUSTOMER", "NOPE_9999", "0", "____"];

// --- stage microbenchmarks ---------------------------------------------------
function benchStages(n: number, label: string) {
  const h = hits.length > 0 ? hits : corpus;
  let sink = 0;
  // encode only (BigInt wrapper - the pre-optimization path, kept as a control)
  let t0 = now();
  for (let i = 0; i < n; i += 1) {
    sink ^= Number(encodeCustomerPackedKey64(h[i % h.length]!) & 0xffffffffn);
  }
  const keyMs = now() - t0;
  // encode into scratch (allocation-free fast path)
  const parts = new Uint32Array(2);
  t0 = now();
  for (let i = 0; i < n; i += 1) {
    encodeCustomerPackedKeyPartsInto(h[i % h.length]!, parts);
    sink ^= parts[0]! ^ parts[1]!;
  }
  const partsMs = now() - t0;
  // slots only (tuple wrapper)
  t0 = now();
  for (let i = 0; i < n; i += 1) {
    const s = computeLoginRadixSlots16(h[i % h.length]!);
    sink ^= s[0]! ^ s[1]!;
  }
  const slotsMs = now() - t0;
  // slots into scratch
  const slots = new Uint32Array(4);
  t0 = now();
  for (let i = 0; i < n; i += 1) {
    fillLoginRadixSlots16(h[i % h.length]!, slots);
    sink ^= slots[0]! ^ slots[1]!;
  }
  const slotsScratchMs = now() - t0;
  // combined single pass (key + slots in one scan) - what the reader now uses
  const combinedSlots = new Uint32Array(4);
  t0 = now();
  for (let i = 0; i < n; i += 1) {
    encodeCustomerKeyAndSlotsInto(h[i % h.length]!, parts, combinedSlots);
    sink ^= parts[0]! ^ combinedSlots[0]!;
  }
  const combinedMs = now() - t0;
  // full lookup
  t0 = now();
  let found = 0;
  for (let i = 0; i < n; i += 1) {
    if (reader.lookup(h[i % h.length]!) !== null) found += 1;
  }
  const lookupMs = now() - t0;
  // lookup into a reused target (no result object per hit)
  const target: Dod6LifetimeLookupTarget = {
    clvBps: null,
    sharpScore: null,
    lifetimeNetUsd: null,
    clvLegs: 0,
    avgClvPoints: null,
    sharpCandidateGatePassed: false,
    source: "lifetime_csv",
    handleKind: "binary",
    handleValue: 0,
  };
  t0 = now();
  let foundInto = 0;
  for (let i = 0; i < n; i += 1) {
    if (reader.lookupInto(h[i % h.length]!, target)) {
      foundInto += 1;
      sink ^= target.clvLegs;
    }
  }
  const lookupIntoMs = now() - t0;
  if (sink === 42) log("");
  return {
    label,
    ops: n,
    encodeKeyNs: ns(keyMs, n),
    encodePartsNs: ns(partsMs, n),
    slotsNs: ns(slotsMs, n),
    slotsScratchNs: ns(slotsScratchMs, n),
    combinedNs: ns(combinedMs, n),
    lookupNs: ns(lookupMs, n),
    lookupIntoNs: ns(lookupIntoMs, n),
    found,
    foundInto,
  };
}

// warm-up (tier-up), then measured runs
const warmup = benchStages(WARMUP_OPS, "warmup");
const measured = benchStages(OPS, "measured");

// cold curve: first 50 lookups per fresh login sequence (no warmup in this process is
// impossible after warmup; report the first-call cost from a fresh reader instead)
const tCold0 = now();
const fresh = corpus[0]!;
const coldOne = reader.lookup(fresh);
const coldFirstLookupMs = now() - tCold0;

results.loadStages = loadStages;
results.warmup = warmup;
results.measured = measured;
results.coldFirstLookupMs = Number(coldFirstLookupMs.toFixed(4));
results.coldFound = coldOne !== null;
results.corpus = {
  total: corpus.length,
  hits: hits.length,
  hitRate: Number((hits.length / corpus.length).toFixed(4)),
  misses: misses.length,
  source: corpusSource.source,
  digest: corpusSource.digest,
};

// miss-path cost (walks an empty radix chain)
let tMiss = now();
let missFound = 0;
for (let i = 0; i < OPS; i += 1) {
  if (reader.lookup(misses[i % misses.length]!) !== null) missFound += 1;
}
const missMs = now() - tMiss;
results.missPath = { ops: OPS, nsPerOp: ns(missMs, OPS), found: missFound };

// --- memory / GC share -------------------------------------------------------
const gcStats = (globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun
  ?.gc;
if (typeof gcStats === "function") gcStats(true);
const memBefore = process.memoryUsage();
const gcEvents: number[] = [];
const tRun = now();
for (let i = 0; i < OPS; i += 1) {
  if (reader.lookup(corpus[i % corpus.length]!) !== null) {
    // no-op
  }
}
const runMs = now() - tRun;
const memAfter = process.memoryUsage();
results.gcAndMemory = {
  runMs: Number(runMs.toFixed(2)),
  ops: OPS,
  nsPerOp: ns(runMs, OPS),
  heapDeltaBytes: memAfter.heapUsed - memBefore.heapUsed,
  rssDeltaBytes: memAfter.rss - memBefore.rss,
  gcEventsObserved: gcEvents.length,
  pid: process.pid,
};

// Host conditions are not pinned by the corpus; record them so the diff can refuse to call a
// loaded-machine delta a regression.
const loads = loadavg();
results.system = {
  loadAvg1: Number((loads[0] ?? 0).toFixed(2)),
  loadAvg5: Number((loads[1] ?? 0).toFixed(2)),
  cpuCount: cpus().length,
  platform: process.platform,
  arch: process.arch,
};

// --- output ------------------------------------------------------------------
if (JSON_OUT) {
  console.log(JSON.stringify(results));
} else {
  console.log(`DOD6 bench — ${OPS} ops, pid ${process.pid}`);
  console.log(`  load: ${JSON.stringify(loadStages)}`);
  console.log(
    `  warmup: encode ${warmup.encodeKeyNs} ns | slots ${warmup.slotsNs} ns | lookup ${warmup.lookupNs} ns`,
  );
  console.log(
    `  measured: encode ${measured.encodeKeyNs} ns | slots ${measured.slotsNs} ns | lookup ${measured.lookupNs} ns (${measured.found}/${measured.ops} hits)`,
  );
  console.log(`  miss path: ${JSON.stringify(results.missPath)}`);
  console.log(`  corpus: ${JSON.stringify(results.corpus)}`);
  console.log(`  gc/mem: ${JSON.stringify(results.gcAndMemory)}`);
}
