#!/usr/bin/env bun
/**
 * @file scripts/bench_syndicate_ring_similarity.ts
 * @description Nanosecond microbenchmark for TicketStreamSoA, CustomerProfileSoA, and the
 * syndicate-ring scorer at a configurable row count (default 100,000 tickets).
 *
 * Measures:
 *   - append ns/op + ops/sec
 *   - steady-state heap delta (post-GC) and per-op delta
 *   - fixed construction footprint (typed columns)
 *   - score() ns/ticket and ns/call over a 100k-ticket stream
 *
 * Usage:
 *   bun run bench:syndicate-ring
 *   bun run bench:syndicate-ring --tickets 100000 --profiles 100000
 *   bun run bench:syndicate-ring --json
 */

import { heapStats } from "bun:jsc";
import { parseArgs } from "node:util";

import {
  ARCHETYPE_KEY_NUMBER_BUYER,
  CustomerProfileSoA,
  type CustomerProfileSoARow,
  KEY_TOUCH_14,
  KEY_TOUCH_21,
  KEY_TOUCH_3,
  KEY_TOUCH_7,
  KEY_TOUCH_10,
  SyndicateRingSimilarityArena,
  TicketStreamSoA,
} from "../src/lib/syndicate_ring_similarity.ts";

const KEY_CYCLE = [0, 3, 7, 10, 14, 21] as const;
const KEY_TOUCH_CYCLE = [
  KEY_TOUCH_3,
  KEY_TOUCH_7,
  KEY_TOUCH_10,
  KEY_TOUCH_14,
  KEY_TOUCH_21,
] as const;
const BASE_EPOCH_MS = 1_700_000_000_000;

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    tickets: { type: "string", default: "100000" },
    profiles: { type: "string", default: "100000" },
    customers: { type: "string", default: "256" },
    iterations: { type: "string", default: "5" },
    "window-ms": { type: "string", default: "5000" },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: true,
});

if (values.help) {
  console.log(`Usage: bun run scripts/bench_syndicate_ring_similarity.ts [flags]

Flags:
  --tickets <n>     Ticket rows (default: 100000)
  --profiles <n>    Profile rows (default: 100000)
  --customers <n>   Distinct customers for score() (default: 256)
  --iterations <n>  score() iterations (default: 5)
  --window-ms <n>   Co-occurrence window for score() (default: 5000)
  --json            Emit JSON
  -h, --help        Show this help
`);
  process.exit(0);
}

function positiveInt(
  name: string,
  raw: string | undefined,
  fallback: number,
): number {
  const value = Number(raw ?? fallback);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`--${name} must be a positive integer (got ${raw})`);
  }
  return value;
}

const tickets = positiveInt("tickets", values.tickets, 100_000);
const profiles = positiveInt("profiles", values.profiles, 100_000);
const customers = positiveInt("customers", values.customers, 256);
const iterations = positiveInt("iterations", values.iterations, 5);
const windowMs = positiveInt("window-ms", values["window-ms"], 5_000);

function forceGc(): void {
  if (typeof Bun.gc === "function") Bun.gc(true);
}

interface HeapSnapshot {
  readonly heapUsed: number;
  readonly external: number;
  readonly arrayBuffers: number;
  readonly rss: number;
  readonly heapSize: number;
  readonly extraMemorySize: number;
  readonly objectCount: number;
}

function snapshot(): HeapSnapshot {
  const memory = process.memoryUsage();
  const jsc = heapStats();
  return {
    heapUsed: memory.heapUsed,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers,
    rss: memory.rss,
    heapSize: jsc.heapSize,
    extraMemorySize: jsc.extraMemorySize,
    objectCount: jsc.objectCount,
  };
}

function delta(before: HeapSnapshot, after: HeapSnapshot) {
  return {
    heapUsed: after.heapUsed - before.heapUsed,
    external: after.external - before.external,
    arrayBuffers: after.arrayBuffers - before.arrayBuffers,
    rss: after.rss - before.rss,
    heapSize: after.heapSize - before.heapSize,
    extraMemorySize: after.extraMemorySize - before.extraMemorySize,
    objectCount: after.objectCount - before.objectCount,
  };
}

interface TicketInput {
  customerRow: number;
  placedAtMs: number;
  keyNumber: number;
  eventKey32: number;
  marketKey32: number;
  sideCode: number;
  lineHundredths: number;
  ticketKey32: number;
}

const TICKET_INPUT: TicketInput = {
  customerRow: 0,
  placedAtMs: 0,
  keyNumber: 0,
  eventKey32: 1,
  marketKey32: 7,
  sideCode: 0,
  lineHundredths: 0,
  ticketKey32: 1,
};

/** Mutates one reusable input object; the measured loops do not allocate per ticket. */
function fillTicketInput(index: number, customerRows: number): TicketInput {
  TICKET_INPUT.customerRow = index % customerRows;
  TICKET_INPUT.placedAtMs = BASE_EPOCH_MS + index * 1_000;
  TICKET_INPUT.keyNumber = KEY_CYCLE[index % KEY_CYCLE.length]!;
  TICKET_INPUT.eventKey32 = 1 + (index % 8_192);
  TICKET_INPUT.marketKey32 = 7 + (index % 5);
  TICKET_INPUT.sideCode = index % 3;
  TICKET_INPUT.lineHundredths = (index % 21) * 100;
  TICKET_INPUT.ticketKey32 = index + 1;
  return TICKET_INPUT;
}

/** Groups of eight tickets share an event/key/market so score() has real pair edges. */
function fillScoreTicketInput(
  index: number,
  customerRows: number,
): TicketInput {
  const group = Math.floor(index / 8);
  TICKET_INPUT.customerRow = index % customerRows;
  TICKET_INPUT.placedAtMs = BASE_EPOCH_MS + group * 2_000 + (index % 8) * 100;
  TICKET_INPUT.keyNumber = KEY_CYCLE[(group % 5) + 1]!;
  TICKET_INPUT.eventKey32 = 1 + group;
  TICKET_INPUT.marketKey32 = 7;
  TICKET_INPUT.sideCode = index % 3;
  TICKET_INPUT.lineHundredths = TICKET_INPUT.keyNumber * 100;
  TICKET_INPUT.ticketKey32 = index + 1;
  return TICKET_INPUT;
}

function measureFootprint(
  rows: number,
  construct: (count: number) => { readonly bytes: number },
): { bytes: number; delta: ReturnType<typeof delta> } {
  forceGc();
  const before = snapshot();
  const result = construct(rows);
  forceGc();
  const after = snapshot();
  return { bytes: result.bytes, delta: delta(before, after) };
}

function measureTicketAppend(count: number): {
  readonly nsPerOp: number;
  readonly opsPerSec: number;
  readonly elapsedNs: number;
  readonly heapDelta: ReturnType<typeof delta>;
} {
  const stream = new TicketStreamSoA(count);
  const warm = Math.min(10_000, count);
  for (let i = 0; i < warm; i += 1) {
    const input = fillTicketInput(i, 256);
    stream.append(
      input.customerRow,
      input.placedAtMs,
      input.keyNumber,
      input.eventKey32,
      input.marketKey32,
      input.sideCode,
      input.lineHundredths,
      input.ticketKey32,
    );
  }
  stream.reset();
  forceGc();
  const before = snapshot();
  const start = Bun.nanoseconds();
  for (let i = 0; i < count; i += 1) {
    const input = fillTicketInput(i, 256);
    stream.append(
      input.customerRow,
      input.placedAtMs,
      input.keyNumber,
      input.eventKey32,
      input.marketKey32,
      input.sideCode,
      input.lineHundredths,
      input.ticketKey32,
    );
  }
  const elapsedNs = Bun.nanoseconds() - start;
  forceGc();
  const after = snapshot();
  return {
    nsPerOp: elapsedNs / count,
    opsPerSec: count / (elapsedNs / 1e9),
    elapsedNs,
    heapDelta: delta(before, after),
  };
}

function measureProfileAppend(count: number): {
  readonly nsPerOp: number;
  readonly opsPerSec: number;
  readonly elapsedNs: number;
  readonly heapDelta: ReturnType<typeof delta>;
} {
  const ids = Array.from({ length: count }, (_, i) => `SYNTH_${i}`);
  const row: {
    -readonly [K in keyof CustomerProfileSoARow]: CustomerProfileSoARow[K];
  } = {
    customerId: "",
    ticketCount: 10,
    keyNumberBuyRatioBps: 9_000,
    onKeySpreadCount: 9,
    totalSpreadCount: 10,
    avgPriceVsCloseCents: 120,
    sharpScoreBps: 8_500,
    clvBps: 150,
    churnHazardBps: 1_000,
    delaySeconds: 5,
    wagerLimitCents: 100_000,
    keyTouchMask: KEY_TOUCH_3 | KEY_TOUCH_7,
    archetypeCode: ARCHETYPE_KEY_NUMBER_BUYER,
  };

  const warm = Math.min(10_000, count);
  const warmSoa = new CustomerProfileSoA(warm);
  for (let i = 0; i < warm; i += 1) {
    row.customerId = ids[i]!;
    warmSoa.appendRow(row);
  }

  const soa = new CustomerProfileSoA(count);
  forceGc();
  const before = snapshot();
  const start = Bun.nanoseconds();
  for (let i = 0; i < count; i += 1) {
    row.customerId = ids[i]!;
    soa.appendRow(row);
  }
  const elapsedNs = Bun.nanoseconds() - start;
  forceGc();
  const after = snapshot();
  return {
    nsPerOp: elapsedNs / count,
    opsPerSec: count / (elapsedNs / 1e9),
    elapsedNs,
    heapDelta: delta(before, after),
  };
}

function measureScore(
  ticketCount: number,
  customerCount: number,
  scoreIterations: number,
): {
  readonly nsPerTicket: number;
  readonly nsPerCall: number;
  readonly opsPerSec: number;
  readonly elapsedNs: number;
  readonly heapDelta: ReturnType<typeof delta>;
  readonly edges: number;
  readonly rings: number;
  readonly truncated: boolean;
} {
  const arena = new SyndicateRingSimilarityArena(
    customerCount,
    ticketCount,
    {
      windowMs,
      minCoOccurrences: 1,
      minSameEventOccurrences: 1,
      minProfileSimilarity: 0,
      minScore: 0,
      topK: 64,
    },
    Math.max(1_024, customerCount * customerCount),
  );
  for (let i = 0; i < customerCount; i += 1) {
    arena.profile.appendRow({
      customerId: `C${i}`,
      ticketCount: 1_000,
      keyNumberBuyRatioBps: 5_000 + (i % 5_000),
      onKeySpreadCount: 50,
      totalSpreadCount: 100,
      avgPriceVsCloseCents: i % 200,
      sharpScoreBps: 5_000 + (i % 5_000),
      clvBps: i % 500,
      churnHazardBps: i % 1_000,
      delaySeconds: i % 10,
      wagerLimitCents: 100_000,
      keyTouchMask: KEY_TOUCH_CYCLE[i % KEY_TOUCH_CYCLE.length]!,
      archetypeCode: ARCHETYPE_KEY_NUMBER_BUYER,
    });
  }
  for (let i = 0; i < ticketCount; i += 1) {
    const input = fillScoreTicketInput(i, customerCount);
    arena.appendTicket(
      input.customerRow,
      input.placedAtMs,
      input.keyNumber,
      input.eventKey32,
      input.marketKey32,
      input.sideCode,
      input.lineHundredths,
      input.ticketKey32,
    );
  }

  arena.score();
  forceGc();
  const before = snapshot();
  const start = Bun.nanoseconds();
  for (let i = 0; i < scoreIterations; i += 1) arena.score();
  const elapsedNs = Bun.nanoseconds() - start;
  forceGc();
  const after = snapshot();
  const rings = arena.detectRings(3, 0);
  return {
    nsPerTicket: elapsedNs / (ticketCount * scoreIterations),
    nsPerCall: elapsedNs / scoreIterations,
    opsPerSec: (ticketCount * scoreIterations) / (elapsedNs / 1e9),
    elapsedNs,
    heapDelta: delta(before, after),
    edges: arena.topCount,
    rings,
    truncated: arena.edgeTruncated,
  };
}

const ticketFootprint = measureFootprint(tickets, (count) => {
  const stream = new TicketStreamSoA(count);
  for (let i = 0; i < count; i += 1) {
    const input = fillTicketInput(i, customers);
    stream.append(
      input.customerRow,
      input.placedAtMs,
      input.keyNumber,
      input.eventKey32,
      input.marketKey32,
      input.sideCode,
      input.lineHundredths,
      input.ticketKey32,
    );
  }
  return { bytes: stream.capacity * (4 + 8 + 1 + 4 + 4 + 1 + 4 + 4) };
});

const footprintIds = Array.from({ length: profiles }, (_, i) => `SYNTH_${i}`);

const profileFootprint = measureFootprint(profiles, (count) => {
  const soa = new CustomerProfileSoA(count);
  const row: {
    -readonly [K in keyof CustomerProfileSoARow]: CustomerProfileSoARow[K];
  } = {
    customerId: "",
    ticketCount: 10,
    keyNumberBuyRatioBps: 9_000,
    onKeySpreadCount: 9,
    totalSpreadCount: 10,
    avgPriceVsCloseCents: 120,
    sharpScoreBps: 8_500,
    clvBps: 150,
    churnHazardBps: 1_000,
    delaySeconds: 5,
    wagerLimitCents: 100_000,
    keyTouchMask: KEY_TOUCH_3 | KEY_TOUCH_7,
    archetypeCode: ARCHETYPE_KEY_NUMBER_BUYER,
  };
  for (let i = 0; i < count; i += 1) {
    row.customerId = footprintIds[i]!;
    soa.appendRow(row);
  }
  return {
    bytes: count * (8 + 4 + 2 + 4 + 4 + 4 + 4 + 4 + 2 + 2 + 8 + 4 + 1),
  };
});

const ticketAppend = measureTicketAppend(tickets);
const profileAppend = measureProfileAppend(profiles);
const score = measureScore(tickets, customers, iterations);

const result = {
  config: { tickets, profiles, customers, iterations, windowMs },
  ticketStream: {
    rows: tickets,
    nsPerOp: ticketAppend.nsPerOp,
    opsPerSec: ticketAppend.opsPerSec,
    elapsedMs: ticketAppend.elapsedNs / 1e6,
    heapDelta: ticketAppend.heapDelta,
    heapDeltaPerOpBytes: ticketAppend.heapDelta.heapUsed / tickets,
    fixedBytes: ticketFootprint.bytes,
    footprintDelta: ticketFootprint.delta,
  },
  customerProfiles: {
    rows: profiles,
    nsPerOp: profileAppend.nsPerOp,
    opsPerSec: profileAppend.opsPerSec,
    elapsedMs: profileAppend.elapsedNs / 1e6,
    heapDelta: profileAppend.heapDelta,
    heapDeltaPerOpBytes: profileAppend.heapDelta.heapUsed / profiles,
    fixedBytes: profileFootprint.bytes,
    footprintDelta: profileFootprint.delta,
  },
  score: {
    tickets,
    customers,
    iterations,
    nsPerTicket: score.nsPerTicket,
    nsPerCall: score.nsPerCall,
    opsPerSec: score.opsPerSec,
    elapsedMs: score.elapsedNs / 1e6,
    heapDelta: score.heapDelta,
    edges: score.edges,
    rings: score.rings,
    edgeTableTruncated: score.truncated,
  },
};

if (values.json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const fmtInt = (value: number): string =>
    Number.isFinite(value) ? Math.round(value).toLocaleString("en-US") : "n/a";
  const fmtBytes = (value: number): string => {
    const sign = value < 0 ? "-" : value > 0 ? "+" : "";
    const abs = Math.abs(value);
    if (abs >= 1024 * 1024)
      return `${sign}${(abs / (1024 * 1024)).toFixed(2)} MiB`;
    if (abs >= 1024) return `${sign}${(abs / 1024).toFixed(1)} KiB`;
    return `${sign}${abs.toFixed(0)} B`;
  };
  const row = (
    label: string,
    rows: number,
    nsPerOp: number,
    opsPerSec: number,
    heapDeltaBytes: number,
  ): string =>
    `${label.padEnd(28)} ${fmtInt(rows).padStart(9)}  ${nsPerOp.toFixed(1).padStart(8)}  ${fmtInt(opsPerSec).padStart(12)}  ${fmtBytes(heapDeltaBytes).padStart(11)}  ${(heapDeltaBytes / rows).toFixed(2).padStart(7)}`;

  console.log(
    "================================================================================",
  );
  console.log(
    `  SYNDICATE SOA MICROBENCHMARK  (${fmtInt(tickets)} tickets, ${fmtInt(profiles)} profiles, ${customers} customers)`,
  );
  console.log(
    "================================================================================",
  );
  console.log(
    "  operation                       rows     ns/op      ops/sec   heap delta   B/op",
  );
  console.log(
    "  --------------------------------------------------------------------------",
  );
  console.log(
    row(
      "TicketStreamSoA.append",
      tickets,
      ticketAppend.nsPerOp,
      ticketAppend.opsPerSec,
      ticketAppend.heapDelta.heapUsed,
    ),
  );
  console.log(
    row(
      "CustomerProfileSoA.appendRow",
      profiles,
      profileAppend.nsPerOp,
      profileAppend.opsPerSec,
      profileAppend.heapDelta.heapUsed,
    ),
  );
  console.log(
    row(
      "score() ns/ticket",
      tickets * iterations,
      score.nsPerTicket,
      score.opsPerSec,
      score.heapDelta.heapUsed,
    ),
  );
  console.log(
    "  --------------------------------------------------------------------------",
  );
  console.log(
    `  score(): ${score.nsPerCall.toFixed(1)} ns/call, ${fmtInt(score.edges)} top edges, ${score.rings} ring(s), truncated=${score.truncated}`,
  );
  console.log(
    `  fixed footprint: TicketStream ${fmtBytes(ticketFootprint.bytes)} (heap delta ${fmtBytes(ticketFootprint.delta.heapUsed)}, arrayBuffers ${fmtBytes(ticketFootprint.delta.arrayBuffers)})`,
  );
  console.log(
    `  fixed footprint: CustomerProfile ${fmtBytes(profileFootprint.bytes)} (heap delta ${fmtBytes(profileFootprint.delta.heapUsed)}, arrayBuffers ${fmtBytes(profileFootprint.delta.arrayBuffers)})`,
  );
  console.log(
    `  post-GC steady-state heap deltas are noisy; per-op B/op is the useful zero-allocation signal.`,
  );
  console.log(
    "================================================================================",
  );
}
