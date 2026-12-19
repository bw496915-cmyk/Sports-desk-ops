#!/usr/bin/env bun
/**
 * Snapshot diff CLI for SportsDesk performance benchmarks (`bun diff.b`).
 *
 * - Compares JSON / JSONL benchmark snapshots by median across runs
 * - Separates compute-path gates (`hot.*`, `load.readerCreateMs`, `load.metaViaFullFileReadMs`,
 *   `miss.*`, `gc.*`) from disk-cache/replica I/O metrics (`load.headerReadMs`,
 *   `load.fullReadAndSliceMs`) so cold OS page caches never mask compute wins
 * - Flags confounding `corpus.total` / `corpus.hitRate` drift explicitly
 * - Supports Markdown tables (default), `--json`, `--unified` (native `Bun.diff` when available,
 *   zero-dep LCS fallback on Bun `1.4.5`), `--matrix`, `--fresh`, and `--promote`
 *
 * Usage:
 *   bun diff.b [base] [target] [--fresh] [--runs=5] [--drop-cold=1] [--unified|-u] [--json] [--matrix] [--promote] [--out=path]
 *                [--warn-pct=10] [--fail-pct=25] [--load-abs=1.5] [--load-ratio=1.5]
 *                [--corpus-manifest=path]   (forwarded to --fresh children)
 */

import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, resolve } from "node:path";

/**
 * Gate policy, not measurements. Both are CLI-overridable (`--warn-pct`, `--fail-pct`); the
 * defaults are a historical convention from the audit and should be tuned per metric class.
 */
export const DEFAULT_WARN_PCT = 10;
export const DEFAULT_FAIL_PCT = 25;

/**
 * Host-load drift policy. Heuristic: a 1m load delta of 1.5, or a 1.5x ratio, marks a non-OK gate
 * INCONCLUSIVE. Override with `--load-abs` / `--load-ratio` when a host has different baseline
 * noise. This is not derived from a model of CPU contention.
 */
export const DEFAULT_LOAD_DRIFT_ABS = 1.5;
export const DEFAULT_LOAD_DRIFT_RATIO = 1.5;

/** Absolute movements below these are treated as measurement noise, not a status change. */
const NOISE_FLOOR_MS = 0.02;
const NOISE_FLOOR_NS = 2.0;

/** `sha256:` plus this many hex chars is enough to identify a corpus in a report line. */
const DIGEST_DISPLAY_HEX = 12;

export interface BenchSnapshotRow {
  readonly loadStages?: {
    readonly headerReadMs?: number;
    readonly metaViaFullFileReadMs?: number;
    readonly fullReadAndSliceMs?: number;
    readonly readerCreateMs?: number;
    readonly mountTwoViewsMs?: number;
  };
  readonly measured?: {
    readonly ops?: number;
    readonly encodeKeyNs?: number;
    readonly encodePartsNs?: number;
    readonly slotsNs?: number;
    readonly slotsScratchNs?: number;
    readonly combinedNs?: number;
    readonly lookupNs?: number;
    readonly lookupIntoNs?: number;
  };
  readonly coldFirstLookupMs?: number;
  readonly corpus?: {
    readonly total?: number;
    readonly hits?: number;
    readonly hitRate?: number;
    readonly misses?: number;
    readonly source?: string;
    readonly digest?: string;
  };
  readonly missPath?: {
    readonly nsPerOp?: number;
  };
  readonly system?: {
    readonly loadAvg1?: number;
    readonly loadAvg5?: number;
    readonly cpuCount?: number;
    readonly platform?: string;
    readonly arch?: string;
  };
  readonly gcAndMemory?: {
    readonly runMs?: number;
    readonly nsPerOp?: number;
    readonly heapDeltaBytes?: number;
    readonly rssDeltaBytes?: number;
    readonly gcEventsObserved?: number;
  };
}

interface MetricSpec {
  readonly id: string;
  readonly label: string;
  readonly group: "compute" | "io-replica" | "memory";
  readonly unit: "ms" | "ns/op" | "KiB" | "count";
  readonly decimals: number;
  readonly extract: (row: BenchSnapshotRow) => number | undefined;
}

export interface MetricDiffRow {
  readonly id: string;
  readonly label: string;
  readonly group: "compute" | "io-replica" | "memory";
  readonly unit: string;
  readonly baseMedian: number | null;
  readonly targetMedian: number | null;
  readonly delta: number | null;
  readonly deltaPct: number | null;
  readonly speedupX: number | null;
  readonly status: "OK" | "WARN" | "FAIL" | "N/A";
}

export interface CorpusSummary {
  readonly total: number | null;
  readonly hitRate: number | null;
  readonly source: string | null;
  readonly digest: string | null;
}

export interface SystemSummary {
  readonly loadAvg1: number | null;
  readonly loadAvg5: number | null;
  readonly cpuCount: number | null;
}

export type LoadConfidence = "COMPARABLE" | "LOAD_CONFOUNDED" | "UNKNOWN";

export interface SnapshotDiffReport {
  readonly generatedAtIso: string;
  readonly bunVersion: string;
  readonly baseFile: string;
  readonly targetFile: string;
  readonly baseRuns: number;
  readonly targetRuns: number;
  readonly baseCorpus: CorpusSummary;
  readonly targetCorpus: CorpusSummary;
  readonly corpusDrift: boolean;
  readonly baseSystem: SystemSummary;
  readonly targetSystem: SystemSummary;
  readonly loadDrift: boolean;
  readonly loadConfidence: LoadConfidence;
  /** `INCONCLUSIVE` when a non-OK gate ran under materially different host load. */
  readonly computeVerdict: "OK" | "WARN" | "FAIL" | "INCONCLUSIVE";
  readonly overallVerdict: "OK" | "WARN" | "FAIL" | "INCONCLUSIVE";
  readonly warnPct: number;
  readonly failPct: number;
  readonly computeStatus: "OK" | "WARN" | "FAIL";
  readonly overallStatus: "OK" | "WARN" | "FAIL";
  readonly rows: readonly MetricDiffRow[];
}

const METRICS: readonly MetricSpec[] = [
  {
    id: "load.metaViaFullFileReadMs",
    label: "Spine Meta Read",
    group: "compute",
    unit: "ms",
    decimals: 4,
    extract: (r) => r.loadStages?.metaViaFullFileReadMs,
  },
  {
    id: "load.readerCreateMs",
    label: "Reader Create",
    group: "compute",
    unit: "ms",
    decimals: 2,
    extract: (r) => r.loadStages?.readerCreateMs,
  },
  {
    id: "load.mountTwoViewsMs",
    label: "Mount Views",
    group: "compute",
    unit: "ms",
    decimals: 4,
    extract: (r) => r.loadStages?.mountTwoViewsMs,
  },
  {
    id: "hot.encodeKeyNs",
    label: "Encode Key64",
    group: "compute",
    unit: "ns/op",
    decimals: 1,
    extract: (r) => r.measured?.encodeKeyNs,
  },
  {
    id: "hot.encodePartsNs",
    label: "Encode Parts",
    group: "compute",
    unit: "ns/op",
    decimals: 1,
    extract: (r) => r.measured?.encodePartsNs,
  },
  {
    id: "hot.slotsNs",
    label: "Radix Slots16",
    group: "compute",
    unit: "ns/op",
    decimals: 1,
    extract: (r) => r.measured?.slotsNs,
  },
  {
    id: "hot.slotsScratchNs",
    label: "Slots16 Scratch",
    group: "compute",
    unit: "ns/op",
    decimals: 1,
    extract: (r) => r.measured?.slotsScratchNs,
  },
  {
    id: "hot.combinedNs",
    label: "Encode + Slots",
    group: "compute",
    unit: "ns/op",
    decimals: 1,
    extract: (r) => r.measured?.combinedNs,
  },
  {
    id: "hot.lookupNs",
    label: "Lookup Hit",
    group: "compute",
    unit: "ns/op",
    decimals: 1,
    extract: (r) => r.measured?.lookupNs,
  },
  {
    id: "hot.lookupIntoNs",
    label: "Lookup Into",
    group: "compute",
    unit: "ns/op",
    decimals: 1,
    extract: (r) => r.measured?.lookupIntoNs,
  },
  {
    id: "cold.firstLookupMs",
    label: "Cold First Lookup",
    group: "compute",
    unit: "ms",
    decimals: 4,
    extract: (r) => r.coldFirstLookupMs,
  },
  {
    id: "miss.nsPerOp",
    label: "Lookup Miss",
    group: "compute",
    unit: "ns/op",
    decimals: 1,
    extract: (r) => r.missPath?.nsPerOp,
  },
  {
    id: "gc.nsPerOp",
    label: "Sustained Loop",
    group: "compute",
    unit: "ns/op",
    decimals: 1,
    extract: (r) => r.gcAndMemory?.nsPerOp,
  },
  {
    id: "load.headerReadMs",
    label: "Header Read",
    group: "io-replica",
    unit: "ms",
    decimals: 4,
    extract: (r) => r.loadStages?.headerReadMs,
  },
  {
    id: "load.fullReadAndSliceMs",
    label: "Full Read 88 MB",
    group: "io-replica",
    unit: "ms",
    decimals: 2,
    extract: (r) => r.loadStages?.fullReadAndSliceMs,
  },
  {
    id: "gc.rssDeltaKiB",
    label: "RSS Delta",
    group: "memory",
    unit: "KiB",
    decimals: 0,
    extract: (r) =>
      r.gcAndMemory?.rssDeltaBytes !== undefined
        ? r.gcAndMemory.rssDeltaBytes / 1024
        : undefined,
  },
  {
    id: "gc.events",
    label: "GC Events",
    group: "memory",
    unit: "count",
    decimals: 0,
    extract: (r) => r.gcAndMemory?.gcEventsObserved,
  },
];

export async function readSnapshotRows(
  filePath: string,
): Promise<BenchSnapshotRow[]> {
  const text = (await Bun.file(filePath).text()).trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    return JSON.parse(text) as BenchSnapshotRow[];
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as BenchSnapshotRow);
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function summarizeCorpus(rows: readonly BenchSnapshotRow[]): CorpusSummary {
  const totals = rows
    .map((r) => r.corpus?.total)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const rates = rows
    .map((r) => r.corpus?.hitRate)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const corpus = rows.find((r) => r.corpus !== undefined)?.corpus;
  return {
    total: median(totals),
    hitRate: median(rates) !== null ? round(median(rates)!, 4) : null,
    source: corpus?.source ?? null,
    digest: corpus?.digest ?? null,
  };
}

function summarizeSystem(rows: readonly BenchSnapshotRow[]): SystemSummary {
  const load1 = rows
    .map((r) => r.system?.loadAvg1)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const load5 = rows
    .map((r) => r.system?.loadAvg5)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const first = rows.find((r) => r.system !== undefined)?.system;
  return {
    loadAvg1: median(load1) !== null ? round(median(load1)!, 2) : null,
    loadAvg5: median(load5) !== null ? round(median(load5)!, 2) : null,
    cpuCount:
      typeof first?.cpuCount === "number" && Number.isFinite(first.cpuCount)
        ? first.cpuCount
        : null,
  };
}

/**
 * Host load is a second unpinned input. A non-OK gate is only a regression candidate when the two
 * captures ran under comparable load; otherwise the verdict is INCONCLUSIVE.
 */
export interface LoadDriftPolicy {
  readonly abs: number;
  readonly ratio: number;
}

function assessLoad(
  base: SystemSummary,
  target: SystemSummary,
  policy: LoadDriftPolicy = {
    abs: DEFAULT_LOAD_DRIFT_ABS,
    ratio: DEFAULT_LOAD_DRIFT_RATIO,
  },
): { readonly drift: boolean; readonly confidence: LoadConfidence } {
  if (base.loadAvg1 === null || target.loadAvg1 === null) {
    return { drift: false, confidence: "UNKNOWN" };
  }
  const delta = Math.abs(target.loadAvg1 - base.loadAvg1);
  const ratio = base.loadAvg1 > 0 ? target.loadAvg1 / base.loadAvg1 : null;
  const inverse = 1 / policy.ratio;
  const drift =
    delta >= policy.abs ||
    (ratio !== null && (ratio >= policy.ratio || ratio <= inverse));
  return { drift, confidence: drift ? "LOAD_CONFOUNDED" : "COMPARABLE" };
}

function verdictFor(
  status: "OK" | "WARN" | "FAIL",
  confidence: LoadConfidence,
): "OK" | "WARN" | "FAIL" | "INCONCLUSIVE" {
  return confidence === "LOAD_CONFOUNDED" && status !== "OK"
    ? "INCONCLUSIVE"
    : status;
}

export interface FreshCaptureSummary {
  readonly rows: readonly string[];
  readonly corpusTotal: number;
  readonly digest: string;
  readonly loadAvg1: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readFreshRow(
  raw: string,
  index: number,
): {
  readonly digest: string;
  readonly total: number;
  readonly loadAvg1: number | null;
} {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (cause) {
    throw new Error(`fresh run ${index + 1} did not emit JSON`, { cause });
  }
  if (!isRecord(value)) {
    throw new Error(`fresh run ${index + 1}: result is not an object`);
  }
  const corpus = value["corpus"];
  if (!isRecord(corpus)) {
    throw new Error(`fresh run ${index + 1}: missing corpus metadata`);
  }
  const digest = corpus["digest"];
  const total = corpus["total"];
  if (typeof digest !== "string" || typeof total !== "number") {
    throw new Error(`fresh run ${index + 1}: corpus digest/total missing`);
  }
  const system = value["system"];
  const loadAvg1 =
    isRecord(system) && typeof system["loadAvg1"] === "number"
      ? system["loadAvg1"]
      : null;
  return { digest, total, loadAvg1 };
}

/**
 * Validate the raw child outputs before they become a snapshot. A capture that spans a live-corpus
 * update would otherwise mix workloads under one file; the diff reads only the first row's digest,
 * so this check is what makes the mixture visible and refuses to write it.
 */
export function summarizeFreshRows(
  rawRows: readonly string[],
): FreshCaptureSummary {
  if (rawRows.length === 0) throw new Error("fresh capture produced no rows");

  const parsed = rawRows.map((raw, index) => readFreshRow(raw, index));
  const first = parsed[0];
  if (first === undefined) throw new Error("fresh capture produced no rows");

  for (const [index, row] of parsed.entries()) {
    if (row.digest !== first.digest) {
      throw new Error(
        `corpus changed during capture: run ${index + 1} has ${row.digest}, run 1 has ${first.digest}; use --corpus-manifest for a fixed workload`,
      );
    }
  }

  return {
    rows: [...rawRows],
    corpusTotal: first.total,
    digest: first.digest,
    loadAvg1: first.loadAvg1,
  };
}

export async function diffBenchSnapshots(
  basePath: string,
  targetPath: string,
  options: {
    readonly warnPct?: number;
    readonly failPct?: number;
    readonly loadDriftAbs?: number;
    readonly loadDriftRatio?: number;
  } = {},
): Promise<SnapshotDiffReport> {
  const warnPct = options.warnPct ?? DEFAULT_WARN_PCT;
  const failPct = options.failPct ?? DEFAULT_FAIL_PCT;
  const [baseRows, targetRows] = await Promise.all([
    readSnapshotRows(basePath),
    readSnapshotRows(targetPath),
  ]);
  const baseCorpus = summarizeCorpus(baseRows);
  const targetCorpus = summarizeCorpus(targetRows);
  const baseSystem = summarizeSystem(baseRows);
  const targetSystem = summarizeSystem(targetRows);
  const load = assessLoad(baseSystem, targetSystem, {
    abs: options.loadDriftAbs ?? DEFAULT_LOAD_DRIFT_ABS,
    ratio: options.loadDriftRatio ?? DEFAULT_LOAD_DRIFT_RATIO,
  });
  const digestDrift =
    baseCorpus.digest !== null &&
    targetCorpus.digest !== null &&
    baseCorpus.digest !== targetCorpus.digest;
  const corpusDrift =
    digestDrift ||
    (baseCorpus.total !== null &&
      targetCorpus.total !== null &&
      (baseCorpus.total !== targetCorpus.total ||
        baseCorpus.hitRate !== targetCorpus.hitRate));

  const rows: MetricDiffRow[] = METRICS.map((spec) => {
    const baseVals = baseRows
      .map(spec.extract)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const targetVals = targetRows
      .map(spec.extract)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const bMed = median(baseVals);
    const tMed = median(targetVals);

    if (bMed === null || tMed === null) {
      return {
        id: spec.id,
        label: spec.label,
        group: spec.group,
        unit: spec.unit,
        baseMedian: bMed !== null ? round(bMed, spec.decimals) : null,
        targetMedian: tMed !== null ? round(tMed, spec.decimals) : null,
        delta: null,
        deltaPct: null,
        speedupX: null,
        status: "N/A",
      };
    }

    const delta = tMed - bMed;
    const isLatency = spec.unit === "ms" || spec.unit === "ns/op";
    const deltaPct = isLatency && bMed > 0 ? (delta / bMed) * 100 : null;
    const speedupX = isLatency && tMed > 0 && bMed > 0 ? bMed / tMed : null;

    let status: MetricDiffRow["status"] = "OK";
    if (isLatency && deltaPct !== null) {
      const noiseFloor = spec.unit === "ms" ? NOISE_FLOOR_MS : NOISE_FLOOR_NS;
      if (Math.abs(delta) >= noiseFloor) {
        if (deltaPct >= failPct) status = "FAIL";
        else if (deltaPct >= warnPct) status = "WARN";
      }
    }

    return {
      id: spec.id,
      label: spec.label,
      group: spec.group,
      unit: spec.unit,
      baseMedian: round(bMed, spec.decimals),
      targetMedian: round(tMed, spec.decimals),
      delta: round(delta, spec.decimals),
      deltaPct: deltaPct !== null ? round(deltaPct, 1) : null,
      speedupX: speedupX !== null ? round(speedupX, 2) : null,
      status,
    };
  });

  const computeRows = rows.filter((r) => r.group === "compute");
  const computeStatus: SnapshotDiffReport["computeStatus"] = computeRows.some(
    (r) => r.status === "FAIL",
  )
    ? "FAIL"
    : computeRows.some((r) => r.status === "WARN")
      ? "WARN"
      : "OK";
  const overallStatus: SnapshotDiffReport["overallStatus"] = rows.some(
    (r) => r.status === "FAIL",
  )
    ? "FAIL"
    : rows.some((r) => r.status === "WARN")
      ? "WARN"
      : "OK";
  const computeVerdict = verdictFor(computeStatus, load.confidence);
  const overallVerdict = verdictFor(overallStatus, load.confidence);

  return {
    generatedAtIso: new Date().toISOString(),
    bunVersion: Bun.version,
    baseFile: basename(basePath),
    targetFile: basename(targetPath),
    baseRuns: baseRows.length,
    targetRuns: targetRows.length,
    baseCorpus,
    targetCorpus,
    corpusDrift,
    baseSystem,
    targetSystem,
    loadDrift: load.drift,
    loadConfidence: load.confidence,
    computeVerdict,
    overallVerdict,
    warnPct,
    failPct,
    computeStatus,
    overallStatus,
    rows,
  };
}

function formatNum(value: number | null, unit: string): string {
  if (value === null) return "N/A";
  if (unit === "ms" && Math.abs(value) < 1) return value.toFixed(4);
  if (unit === "ms") return value.toFixed(2);
  if (unit === "ns/op") return value.toFixed(1);
  return Math.round(value).toLocaleString("en-US");
}

function formatSigned(value: number | null, suffix = ""): string {
  if (value === null) return "N/A";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}${suffix}`;
}

function renderAlignedTable(
  headers: readonly string[],
  aligns: readonly ("left" | "right")[],
  tableRows: readonly (readonly string[])[],
): string[] {
  const widths = headers.map((h, i) =>
    Math.max(
      Bun.stringWidth(h),
      ...tableRows.map((row) => Bun.stringWidth(row[i]!)),
    ),
  );
  const pad = (
    cell: string,
    width: number,
    align: "left" | "right",
  ): string => {
    const gap = Math.max(0, width - Bun.stringWidth(cell));
    return align === "right"
      ? `${" ".repeat(gap)}${cell}`
      : `${cell}${" ".repeat(gap)}`;
  };
  const renderRow = (cells: readonly string[]) =>
    `| ${cells.map((c, i) => pad(c, widths[i]!, aligns[i]!)).join(" | ")} |`;
  const sepRow = `| ${widths
    .map((w, i) =>
      aligns[i] === "right"
        ? `${"-".repeat(Math.max(3, w - 1))}:`
        : `:${"-".repeat(Math.max(3, w - 1))}`,
    )
    .join(" | ")} |`;
  return [renderRow(headers), sepRow, ...tableRows.map(renderRow)];
}

export function formatSnapshotDiffMarkdown(
  report: SnapshotDiffReport,
  options: { readonly wide?: boolean } = {},
): string {
  const wide = options.wide === true;
  const headers = wide
    ? ["Metric", "Unit", "Base", "Target", "Delta", "Speedup", "Status"]
    : ["Metric", "Base", "Target", "Delta", "Status"];
  const aligns: readonly ("left" | "right")[] = wide
    ? ["left", "left", "right", "right", "right", "right", "left"]
    : ["left", "right", "right", "right", "left"];

  const toCells = (r: MetricDiffRow) =>
    wide
      ? [
          r.label,
          r.unit,
          formatNum(r.baseMedian, r.unit),
          formatNum(r.targetMedian, r.unit),
          formatSigned(r.deltaPct, "%"),
          r.speedupX !== null ? `${r.speedupX.toFixed(2)}×` : "N/A",
          r.status,
        ]
      : [
          `${r.label} (${r.unit})`,
          formatNum(r.baseMedian, r.unit),
          formatNum(r.targetMedian, r.unit),
          formatSigned(r.deltaPct, "%"),
          r.status,
        ];

  const computeTable = renderAlignedTable(
    headers,
    aligns,
    report.rows.filter((r) => r.group === "compute").map(toCells),
  );
  const ioMemTable = renderAlignedTable(
    headers,
    aligns,
    report.rows.filter((r) => r.group !== "compute").map(toCells),
  );

  const formatLoad = (value: number | null): string =>
    value === null ? "N/A" : value.toFixed(2);

  const lines = [
    `### Performance Benchmark Snapshot Diff (\`${report.baseFile}\` -> \`${report.targetFile}\`)`,
    "",
    `- Runtime: Bun \`${report.bunVersion}\` · Runs: base \`n=${report.baseRuns}\`, target \`n=${report.targetRuns}\` · Compute Gate: \`${report.computeStatus}\` · Overall: \`${report.overallStatus}\``,
    `- Host load (1m): base \`${formatLoad(report.baseSystem.loadAvg1)}\` · target \`${formatLoad(report.targetSystem.loadAvg1)}\` · Load: \`${report.loadConfidence}\` · Verdict: \`${report.computeVerdict}\``,
  ];
  if (report.corpusDrift) {
    const baseDigest = report.baseCorpus.digest;
    const targetDigest = report.targetCorpus.digest;
    const shortDigest = (digest: string): string =>
      digest.slice(0, "sha256:".length + DIGEST_DISPLAY_HEX);
    const digestNote =
      baseDigest !== null &&
      targetDigest !== null &&
      baseDigest !== targetDigest
        ? `, digest \`${shortDigest(baseDigest)}...\` -> \`${shortDigest(targetDigest)}...\``
        : "";
    lines.push(
      `- WARN [CORPUS_DRIFT]: corpus changed from \`${report.baseCorpus.total ?? "?"}\` logins (hitRate \`${report.baseCorpus.hitRate ?? "?"}\`) to \`${report.targetCorpus.total ?? "?"}\` logins (hitRate \`${report.targetCorpus.hitRate ?? "?"}\`)${digestNote}`,
    );
  }
  if (report.loadDrift) {
    lines.push(
      `- WARN [LOAD_DRIFT]: host load 1m \`${formatLoad(report.baseSystem.loadAvg1)}\` -> \`${formatLoad(report.targetSystem.loadAvg1)}\`; a non-OK gate is \`INCONCLUSIVE\`, not a regression`,
    );
  }
  lines.push(
    "",
    "#### Compute & Production Reader",
    "",
    ...computeTable,
    "",
    "#### I/O Replicas & Memory (Informational)",
    "",
    ...ioMemTable,
    "",
  );
  return lines.join("\n");
}

export function computeLineUnifiedDiff(
  baseLabel: string,
  targetLabel: string,
  baseText: string,
  targetText: string,
  contextLines = 3,
): string {
  const bunDiff = (
    Bun as unknown as {
      diff?: ((
        a: string,
        b: string,
        opts?: Record<string, unknown>,
      ) => unknown) & {
        createPatch?: (name: string, a: string, b: string) => string;
      };
    }
  ).diff;
  if (typeof bunDiff?.createPatch === "function") {
    return bunDiff.createPatch(targetLabel, baseText, targetText);
  }
  if (typeof bunDiff === "function") {
    const res = bunDiff(baseText, targetText, {
      unified: true,
      context: contextLines,
    });
    if (typeof res === "string") return res;
  }

  const a = baseText.split(/\r?\n/);
  const b = targetText.split(/\r?\n/);
  const m = a.length;
  const n = b.length;
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOff = i * stride;
    const nextOff = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[rowOff + j] =
        a[i] === b[j]
          ? dp[nextOff + j + 1]! + 1
          : Math.max(dp[nextOff + j]!, dp[rowOff + j + 1]!);
    }
  }

  type Op = {
    readonly tag: " " | "-" | "+";
    readonly line: string;
    readonly aLine: number;
    readonly bLine: number;
  };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ tag: " ", line: a[i]!, aLine: i + 1, bLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      ops.push({ tag: "-", line: a[i]!, aLine: i + 1, bLine: j + 1 });
      i += 1;
    } else {
      ops.push({ tag: "+", line: b[j]!, aLine: i + 1, bLine: j + 1 });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ tag: "-", line: a[i]!, aLine: i + 1, bLine: j + 1 });
    i += 1;
  }
  while (j < n) {
    ops.push({ tag: "+", line: b[j]!, aLine: i + 1, bLine: j + 1 });
    j += 1;
  }

  const changedIdx: number[] = [];
  for (let k = 0; k < ops.length; k += 1) {
    if (ops[k]!.tag !== " ") changedIdx.push(k);
  }
  if (changedIdx.length === 0) {
    return `--- a/${baseLabel}\n+++ b/${targetLabel}\n# No differences\n`;
  }

  const out: string[] = [`--- a/${baseLabel}`, `+++ b/${targetLabel}`];
  let idx = 0;
  while (idx < changedIdx.length) {
    const start = Math.max(0, changedIdx[idx]! - contextLines);
    let end = Math.min(ops.length - 1, changedIdx[idx]! + contextLines);
    while (
      idx + 1 < changedIdx.length &&
      changedIdx[idx + 1]! - contextLines <= end + 1
    ) {
      idx += 1;
      end = Math.min(ops.length - 1, changedIdx[idx]! + contextLines);
    }
    const slice = ops.slice(start, end + 1);
    const aStart = slice[0]!.aLine;
    const bStart = slice[0]!.bLine;
    const aCount = slice.filter((o) => o.tag !== "+").length;
    const bCount = slice.filter((o) => o.tag !== "-").length;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of slice) out.push(`${op.tag}${op.line}`);
    idx += 1;
  }
  return `${out.join("\n")}\n`;
}

export function formatSnapshotUnifiedDiff(report: SnapshotDiffReport): string {
  const baseObj = Object.fromEntries(
    report.rows.map((r) => [
      r.id,
      { metric: r.label, unit: r.unit, median: r.baseMedian },
    ]),
  );
  const targetObj = Object.fromEntries(
    report.rows.map((r) => [
      r.id,
      { metric: r.label, unit: r.unit, median: r.targetMedian },
    ]),
  );
  const engine =
    typeof (Bun as unknown as { diff?: unknown }).diff === "function"
      ? "Bun.diff (native)"
      : "LCS fallback (Bun.diff absent in Bun 1.4.5)";
  const patch = computeLineUnifiedDiff(
    report.baseFile,
    report.targetFile,
    JSON.stringify(baseObj, null, 2),
    JSON.stringify(targetObj, null, 2),
  );
  return `# Engine: ${engine} · Bun ${report.bunVersion} · Compute Gate: ${report.computeStatus} (${report.computeVerdict})\n${patch}`;
}

export function resolveSnapshotPath(arg: string, cwd = process.cwd()): string {
  const candidates = [
    resolve(cwd, arg),
    resolve(cwd, "bench/snapshots", arg),
    resolve(cwd, "bench/snapshots", `${arg}.jsonl`),
    resolve(cwd, "bench/snapshots", `dod6-${arg}.jsonl`),
    resolve(cwd, "Scratch/perf", arg),
    resolve(cwd, "Scratch/perf", `${arg}_bench.json`),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return candidates[0]!;
}

async function renderMatrix(cwd: string): Promise<string> {
  const snapshotDir = resolve(cwd, "bench/snapshots");
  const files: string[] = [];
  if (existsSync(snapshotDir)) {
    for (const name of readdirSync(snapshotDir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort()) {
      files.push(resolve(snapshotDir, name));
    }
  }
  const live = resolve(cwd, "Scratch/perf/live_bench.json");
  if (existsSync(live)) files.push(live);

  const loaded = await Promise.all(
    files.map(async (f) => ({
      name: basename(f).replace(/\.jsonl$|_bench\.json$/, ""),
      rows: await readSnapshotRows(f),
    })),
  );

  const headers = ["Metric", "Unit", ...loaded.map((l) => l.name)];
  const aligns: readonly ("left" | "right")[] = [
    "left",
    "left",
    ...loaded.map(() => "right" as const),
  ];

  const matrixRows: string[][] = [
    [
      "Corpus Logins",
      "count",
      ...loaded.map((l) => formatNum(summarizeCorpus(l.rows).total, "count")),
    ],
    ...METRICS.filter(
      (m) => m.group === "compute" || m.id === "gc.rssDeltaKiB",
    ).map((spec) => [
      spec.label,
      spec.unit,
      ...loaded.map((l) => {
        const vals = l.rows
          .map(spec.extract)
          .filter(
            (v): v is number => typeof v === "number" && Number.isFinite(v),
          );
        const med = median(vals);
        return formatNum(
          med !== null ? round(med, spec.decimals) : null,
          spec.unit,
        );
      }),
    ]),
  ];

  return [
    `### Performance Benchmark Matrix (Bun \`${Bun.version}\`)`,
    "",
    ...renderAlignedTable(headers, aligns, matrixRows),
    "",
  ].join("\n");
}

function cliFail(message: string): never {
  console.error(message);
  process.exit(1);
}

function integerFlag(
  argv: readonly string[],
  name: string,
  fallback: number,
  minimum: number,
): number {
  const prefix = `--${name}=`;
  const arg = argv.find((value) => value.startsWith(prefix));
  if (arg === undefined) return fallback;
  const parsed = Number(arg.slice(prefix.length));
  if (!Number.isInteger(parsed) || parsed < minimum) {
    cliFail(`--${name} must be an integer >= ${minimum}`);
  }
  return parsed;
}

function numericFlag(
  argv: readonly string[],
  name: string,
  fallback: number,
): number {
  const prefix = `--${name}=`;
  const arg = argv.find((value) => value.startsWith(prefix));
  if (arg === undefined) return fallback;
  const parsed = Number(arg.slice(prefix.length));
  if (!Number.isFinite(parsed) || parsed <= 0) {
    cliFail(`--${name} must be a positive number`);
  }
  return parsed;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const positional = argv.filter((a) => !a.startsWith("-"));
  const fresh = argv.includes("--fresh");
  const promote = argv.includes("--promote");
  const matrix = argv.includes("--matrix");
  const asJson = argv.includes("--json");
  const asUnified = argv.includes("--unified") || argv.includes("-u");
  const asWide = argv.includes("--wide");
  const outArg = argv.find((a) => a.startsWith("--out="));

  // Validate every numeric flag before any capture work, not only when a diff is reached.
  const warnPct = numericFlag(argv, "warn-pct", DEFAULT_WARN_PCT);
  const failPct = numericFlag(argv, "fail-pct", DEFAULT_FAIL_PCT);
  const loadDriftAbs = numericFlag(argv, "load-abs", DEFAULT_LOAD_DRIFT_ABS);
  const loadDriftRatio = numericFlag(
    argv,
    "load-ratio",
    DEFAULT_LOAD_DRIFT_RATIO,
  );

  const livePath = resolve("Scratch/perf/live_bench.json");
  let captureSummary: FreshCaptureSummary | null = null;
  if (fresh) {
    const runs = integerFlag(argv, "runs", 5, 1);
    const dropCold = integerFlag(argv, "drop-cold", 1, 0);
    if (dropCold >= runs) {
      cliFail("--drop-cold must be less than --runs");
    }

    const corpusManifestArg = argv.find((arg) =>
      arg.startsWith("--corpus-manifest="),
    );
    const childArgs = [
      process.execPath,
      "bench/dod6/dodbin_bench.ts",
      "--json",
      ...(corpusManifestArg === undefined ? [] : [corpusManifestArg]),
    ];

    mkdirSync(resolve("Scratch/perf"), { recursive: true });
    const captured: string[] = [];
    for (let i = 0; i < runs; i += 1) {
      const proc = Bun.spawnSync(childArgs, {
        env: process.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        maxBuffer: 64 * 1024 * 1024,
      });
      if (!proc.success) {
        const stderrText = proc.stderr.toString("utf8").trim();
        const reason =
          proc.signalCode != null
            ? `killed by signal ${proc.signalCode} (exitCode=${String(proc.exitCode)}; check maxBuffer/timeout)`
            : `exited with code ${String(proc.exitCode)}`;
        throw new Error(
          `bench/dod6/dodbin_bench.ts ${reason}${stderrText ? `: ${stderrText}` : ""}`,
        );
      }
      if (i >= dropCold) {
        captured.push(proc.stdout.toString("utf8").trim());
      }
    }
    captureSummary = summarizeFreshRows(captured);
    if (captureSummary.rows.length !== runs - dropCold) {
      throw new Error(
        `expected ${runs - dropCold} rows after dropping ${dropCold} cold run(s), got ${captureSummary.rows.length}`,
      );
    }
    await Bun.write(livePath, `${captureSummary.rows.join("\n")}\n`);
  }

  if (promote) {
    if (!existsSync(livePath)) {
      throw new Error(
        `No live snapshot found at ${livePath}; run \`bun diff.b --fresh\` first.`,
      );
    }
    const targetSnap = resolve("bench/snapshots/dod6-main.jsonl");
    await Bun.write(targetSnap, Bun.file(livePath));
    console.log(
      `Promoted Scratch/perf/live_bench.json -> bench/snapshots/dod6-main.jsonl`,
    );
    process.exit(0);
  }

  if (
    fresh &&
    captureSummary !== null &&
    positional.length === 0 &&
    !existsSync(resolve("bench/snapshots/dod6-main.jsonl"))
  ) {
    const shortDigest = captureSummary.digest.slice(
      0,
      "sha256:".length + DIGEST_DISPLAY_HEX,
    );
    const message = `Captured ${captureSummary.rows.length} runs (corpus ${captureSummary.corpusTotal}, ${shortDigest}..., load ${captureSummary.loadAvg1 ?? "N/A"}) -> ${livePath}. No baseline exists; pass a base snapshot or use --promote to create one.`;
    const text = asJson
      ? `${JSON.stringify(
          {
            captured: captureSummary.rows.length,
            corpus: captureSummary.corpusTotal,
            digest: captureSummary.digest,
            loadAvg1: captureSummary.loadAvg1,
            livePath,
            baseline: null,
          },
          null,
          2,
        )}\n`
      : `${message}\n`;
    if (outArg !== undefined) {
      await Bun.write(resolve(outArg.slice("--out=".length)), text);
    }
    process.stdout.write(text);
    process.exit(0);
  }

  if (matrix) {
    const rendered = await renderMatrix(process.cwd());
    if (outArg)
      await Bun.write(resolve(outArg.slice("--out=".length)), rendered);
    process.stdout.write(rendered);
    process.exit(0);
  }

  const baseArg = positional[0] ?? "main";
  const targetArg = positional[1] ?? "live";
  const basePath = resolveSnapshotPath(baseArg);
  const targetPath = resolveSnapshotPath(targetArg);

  if (!existsSync(basePath)) {
    console.error(
      `No baseline snapshot found for "${baseArg}". Pass a snapshot name/path, or create one explicitly with \`bun diff.b --promote\` after a controlled capture.`,
    );
    process.exit(1);
  }
  if (!existsSync(targetPath)) {
    console.error(
      `No target snapshot found for "${targetArg}". Run \`bun diff.b --fresh\` first, or pass a path.`,
    );
    process.exit(1);
  }

  let rendered: string;
  if (
    asUnified &&
    !basePath.endsWith(".json") &&
    !basePath.endsWith(".jsonl") &&
    !targetPath.endsWith(".json") &&
    !targetPath.endsWith(".jsonl")
  ) {
    const [baseText, targetText] = await Promise.all([
      Bun.file(basePath).text(),
      Bun.file(targetPath).text(),
    ]);
    rendered = computeLineUnifiedDiff(
      basename(basePath),
      basename(targetPath),
      baseText,
      targetText,
    );
  } else {
    const report = await diffBenchSnapshots(basePath, targetPath, {
      warnPct,
      failPct,
      loadDriftAbs,
      loadDriftRatio,
    });
    rendered = asJson
      ? `${JSON.stringify(report, null, 2)}\n`
      : asUnified
        ? formatSnapshotUnifiedDiff(report)
        : formatSnapshotDiffMarkdown(report, { wide: asWide });
  }

  if (outArg) {
    await Bun.write(resolve(outArg.slice("--out=".length)), rendered);
  }
  process.stdout.write(rendered);
}
