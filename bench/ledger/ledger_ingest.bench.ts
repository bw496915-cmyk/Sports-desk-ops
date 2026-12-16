#!/usr/bin/env bun
/**
 * Ledger ingest description-analysis benchmark.
 *
 * Measures the producer hot path in `scripts/publish_book_ledger.ts`:
 *  - mapPendingWagerRow over the live `data/live-bets.json` corpus
 *  - mapStreamWager over a bounded `f402-bets.jsonl` tail (or a synthetic
 *    stream-shaped projection of the pending corpus when the file is absent)
 *  - dedupeLedgerWagers over the mapped pending rows
 *
 * Usage:
 *   bun bench/ledger/ledger_ingest.bench.ts
 *   bun bench/ledger/ledger_ingest.bench.ts --json
 *   bun bench/ledger/ledger_ingest.bench.ts --iterations=3
 *   F402_BETS_JSONL=/path/to/f402-bets.jsonl bun bench/ledger/ledger_ingest.bench.ts
 */
import { heapStats } from "bun:jsc";

import {
  dedupeLedgerWagers,
  mapPendingWagerRow,
  mapStreamWager,
  parseStreamFile,
  parseStreamText,
  type LedgerWagerRow,
} from "../../scripts/publish_book_ledger.ts";
import { resolveF402BetsJsonlPath } from "../../lib/f402_bets_corpus_path.ts";

const STREAM_TAIL_BYTES = 4 * 1024 * 1024;
const WINDOW_MS = 60 * 60 * 1000;
const MAX_BENCH_ITERATIONS = 1_000;
const DEFAULT_ITERATIONS = 2;

const USAGE = `Ledger ingest description-analysis benchmark

Usage:
  bun bench/ledger/ledger_ingest.bench.ts [options]

Options:
  --iterations=N, --iterations N
                     Measured iterations per case (default: ${DEFAULT_ITERATIONS} when omitted; range: 1..${MAX_BENCH_ITERATIONS})
  --json             Print machine-readable JSON instead of a table
  -h, --help         Show this help

Environment:
  F402_BETS_JSONL   Override the f402-bets.jsonl corpus path
`;

interface BenchResult {
  readonly name: string;
  readonly iterations: number;
  readonly rowCount: number;
  readonly totalMs: number;
  readonly nsPerOp: number;
  readonly opsPerSec: number;
  readonly heapDeltaBytes: number;
  readonly objectCountDelta: number;
}

function argValue(name: string): string | null {
  const prefix = `--${name}=`;
  const args = Bun.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === `--${name}`) return args[i + 1] ?? null;
  }
  return null;
}

function parseIterations(): number {
  const raw = argValue("iterations");
  if (raw === null) return DEFAULT_ITERATIONS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_BENCH_ITERATIONS) {
    console.error(
      `error: --iterations must be an integer in 1..${MAX_BENCH_ITERATIONS} (got ${JSON.stringify(raw)})`,
    );
    process.exit(2);
  }
  return value;
}

function resultFor(
  name: string,
  iterations: number,
  rowCount: number,
  elapsedNs: number,
  before: ReturnType<typeof heapStats>,
  after: ReturnType<typeof heapStats>,
): BenchResult {
  const totalMs = Number((elapsedNs / 1_000_000).toFixed(3));
  const ops = iterations * Math.max(rowCount, 1);
  const nsPerOp = Number((elapsedNs / ops).toFixed(2));
  const opsPerSec = Math.round((ops * 1_000_000_000) / elapsedNs);
  return {
    name,
    iterations,
    rowCount,
    totalMs,
    nsPerOp,
    opsPerSec,
    heapDeltaBytes: after.heapSize - before.heapSize,
    objectCountDelta: after.objectCount - before.objectCount,
  };
}

function measureBench(
  name: string,
  iterations: number,
  rowCount: number,
  fn: (i: number) => void,
): BenchResult {
  // Warmup once, then force a clean heap baseline for the measured loop.
  fn(0);
  Bun.gc(true);
  const before = heapStats();
  const t0 = Bun.nanoseconds();
  for (let i = 0; i < iterations; i++) fn(i);
  const elapsedNs = Bun.nanoseconds() - t0;
  const after = heapStats();
  return resultFor(name, iterations, rowCount, elapsedNs, before, after);
}

async function measureAsyncBench(
  name: string,
  iterations: number,
  rowCount: number,
  fn: (i: number) => Promise<void>,
): Promise<BenchResult> {
  await fn(0);
  Bun.gc(true);
  const before = heapStats();
  const t0 = Bun.nanoseconds();
  for (let i = 0; i < iterations; i++) await fn(i);
  const elapsedNs = Bun.nanoseconds() - t0;
  const after = heapStats();
  return resultFor(name, iterations, rowCount, elapsedNs, before, after);
}

async function loadPendingGames(): Promise<Record<string, unknown>[]> {
  const path = new URL("../../data/live-bets.json", import.meta.url);
  const file = Bun.file(path);
  if (await file.exists()) {
    const doc = (await file.json()) as { games?: unknown };
    if (Array.isArray(doc.games) && doc.games.length > 0) {
      return doc.games.filter(
        (row): row is Record<string, unknown> =>
          row !== null && typeof row === "object",
      );
    }
  }
  const fallback = new URL(
    "../../tests/fixtures/live-bets.partial.json",
    import.meta.url,
  );
  const doc = (await Bun.file(fallback).json()) as { games?: unknown };
  return Array.isArray(doc.games)
    ? doc.games.filter(
        (row): row is Record<string, unknown> =>
          row !== null && typeof row === "object",
      )
    : [];
}

function syntheticStreamRows(
  games: Record<string, unknown>[],
): Record<string, unknown>[] {
  return games.map((game, index) => ({
    WagerNumber: game["ticketNumber"] ?? 900_000_000 + index,
    AgentID: (game["agent"] as { id?: unknown } | undefined)?.id ?? "AGENT",
    CustomerID: game["customerID"] ?? "CUSTOMER",
    WagerType: game["wagerType"] ?? "S",
    AmountWagered: game["wagered"] ?? 0,
    ToWinAmount: game["toWin"] ?? 0,
    InsertDateTime: game["acceptedAt"] ?? null,
    TicketWriter: game["writer"] ?? "Internet",
    ShortDesc: game["description"] ?? "",
  }));
}

async function loadStreamRows(games: Record<string, unknown>[]): Promise<{
  source: string;
  rows: Record<string, unknown>[];
  tailBytes: Uint8Array<ArrayBufferLike> | null;
  tailFile: ReturnType<typeof Bun.file> | null;
}> {
  try {
    const path = resolveF402BetsJsonlPath();
    const file = Bun.file(path);
    if (await file.exists()) {
      const size = file.size;
      const start = Math.max(0, size - STREAM_TAIL_BYTES);
      const tailFile = file.slice(start, size);
      // BunFile.bytes() returns Uint8Array directly; no ArrayBuffer wrapper or
      // Array.from conversion needed, matching the Bun binary-data guidance.
      const tailBytes = await tailFile.bytes();
      const rows: Record<string, unknown>[] = [];
      const values = parseStreamJsonlValuesForBench(tailBytes);
      for (const value of values) {
        if (value !== null && typeof value === "object") {
          rows.push(value as Record<string, unknown>);
        }
      }
      if (rows.length > 0) {
        return {
          source: "f402-bets.jsonl tail (4 MiB)",
          rows,
          tailBytes,
          tailFile,
        };
      }
    }
  } catch {
    // Fall through to the synthetic projection when the corpus is unavailable.
  }
  return {
    source: "synthetic stream rows from pending corpus",
    rows: syntheticStreamRows(games),
    tailBytes: null,
    tailFile: null,
  };
}

function parseStreamJsonlValuesForBench(
  tailBytes: Uint8Array<ArrayBufferLike>,
): unknown[] {
  // Reuse the same chunk parser contract as the production stream loader while
  // skipping the partial first record when the slice began mid-file.
  const values: unknown[] = [];
  let offset = 0;
  while (offset < tailBytes.length) {
    const chunk = Bun.JSONL.parseChunk(tailBytes, offset);
    for (const value of chunk.values) values.push(value);
    if (chunk.error) {
      let next = -1;
      for (let i = chunk.read; i < tailBytes.length; i++) {
        if (tailBytes[i] === 0x0a) {
          next = i + 1;
          break;
        }
      }
      if (next === -1) break;
      offset = next;
      continue;
    }
    if (chunk.done) break;
    if (chunk.read <= offset) break;
    offset = chunk.read;
  }
  return values;
}

if (Bun.argv.includes("-h") || Bun.argv.includes("--help")) {
  process.stdout.write(USAGE);
  process.exit(0);
}
const iterations = parseIterations();
const json = Bun.argv.includes("--json");

const games = await loadPendingGames();
const stream = await loadStreamRows(games);
const pendingRows: LedgerWagerRow[] = [];
for (const game of games) {
  const mapped = mapPendingWagerRow(game);
  if (mapped !== null) pendingRows.push(mapped);
}

const streamBytes =
  stream.tailBytes ??
  new TextEncoder().encode(
    `${stream.rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );

// Bounded-window probe: the cutoff is anchored to the latest mapped stream
// timestamp so the window is deterministic regardless of wall-clock time.
const baseStreamProbe = parseStreamText(streamBytes);
const sinceMs = baseStreamProbe.maxMs - WINDOW_MS;
const windowProbe = parseStreamText(streamBytes, { sinceMs });
const windowRows = windowProbe.mapped.length;
const windowDropped = windowProbe.outOfWindow;
const expectsDropped =
  Number.isFinite(baseStreamProbe.minMs) && baseStreamProbe.minMs < sinceMs;

function assertWindowDropped(label: string, outOfWindow: number): void {
  if (expectsDropped && !(outOfWindow > 0)) {
    throw new Error(
      `window invariant violated for ${label}: expected outOfWindow > 0 ` +
        `(minMs=${baseStreamProbe.minMs}, maxMs=${baseStreamProbe.maxMs}, ` +
        `sinceMs=${sinceMs}), got ${outOfWindow}`,
    );
  }
}
assertWindowDropped("parseStreamText(window) probe", windowDropped);

let sink = 0;
let textWindowOutOfWindow = 0;
let fileWindowOutOfWindow = 0;
const results: BenchResult[] = [
  measureBench("mapPendingWagerRow", iterations, games.length, () => {
    let count = 0;
    for (const game of games) {
      if (mapPendingWagerRow(game) !== null) count += 1;
    }
    sink += count;
  }),
  measureBench("mapStreamWager", iterations, stream.rows.length, () => {
    let count = 0;
    for (const row of stream.rows) {
      if (mapStreamWager(row) !== null) count += 1;
    }
    sink += count;
  }),
  measureBench("parseStreamText", iterations, stream.rows.length, () => {
    sink += parseStreamText(streamBytes).mapped.length;
  }),
  measureBench("parseStreamText(window)", iterations, windowRows, () => {
    const parsed = parseStreamText(streamBytes, { sinceMs });
    textWindowOutOfWindow = parsed.outOfWindow;
    sink += parsed.mapped.length;
  }),
  measureBench("dedupeLedgerWagers", iterations, pendingRows.length, () => {
    sink += dedupeLedgerWagers([], pendingRows).length;
  }),
];

if (stream.tailFile !== null) {
  const tailFile = stream.tailFile;
  results.splice(
    3,
    0,
    await measureAsyncBench(
      "parseStreamFile",
      iterations,
      stream.rows.length,
      async () => {
        sink += (await parseStreamFile(tailFile)).mapped.length;
      },
    ),
  );
  results.splice(
    5,
    0,
    await measureAsyncBench(
      "parseStreamFile(window)",
      iterations,
      windowRows,
      async () => {
        const parsed = await parseStreamFile(tailFile, { sinceMs });
        fileWindowOutOfWindow = parsed.outOfWindow;
        sink += parsed.mapped.length;
      },
    ),
  );
}
assertWindowDropped("parseStreamText(window)", textWindowOutOfWindow);
if (stream.tailFile !== null) {
  assertWindowDropped("parseStreamFile(window)", fileWindowOutOfWindow);
}

if (json) {
  console.log(
    JSON.stringify(
      {
        bun: Bun.version,
        platform: `${process.platform}/${process.arch}`,
        iterations,
        pendingRows: games.length,
        streamRows: stream.rows.length,
        windowRows,
        windowDropped,
        streamSource: stream.source,
        checksum: sink,
        results,
      },
      null,
      2,
    ),
  );
} else {
  const table = Object.fromEntries(
    results.map((result) => [
      result.name,
      {
        Rows: result.rowCount.toLocaleString(),
        Iterations: result.iterations.toLocaleString(),
        "Total (ms)": result.totalMs,
        "ns / row": result.nsPerOp,
        "rows / sec": result.opsPerSec.toLocaleString(),
        "Heap Δ (B)": result.heapDeltaBytes,
        "Obj Δ": result.objectCountDelta,
      },
    ]),
  );
  process.stdout.write(
    `${Bun.inspect.table(table, { colors: Bun.enableANSIColors })}\n`,
  );
  console.log(
    `Bun ${Bun.version} · ${process.platform}/${process.arch} · iterations=${iterations} · pending=${games.length} · stream=${stream.rows.length} (${stream.source}) · windowRows=${windowRows} dropped=${windowDropped} · checksum=${sink}`,
  );
}
