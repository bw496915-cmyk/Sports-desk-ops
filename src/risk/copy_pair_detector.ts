/**
 * @file src/risk/copy_pair_detector.ts
 * @description Directed origin->follower copy-pair detector emitting the
 * `DetectCopyPairsResponse` contract (lag percentiles, stake-ratio CV,
 * directionality rate, bounded confidence components, and audit samples).
 */

export type CopyPairRole = "either" | "origin" | "follower";
export type MatchGranularity =
  "selection" | "selection_and_line" | "exact_price";
export type CopyPairSortBy =
  "confidence" | "shared_count" | "ratio_consistency" | "median_lag";
export type ConfidenceTier = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface CopyPairDetectOptions {
  readonly customerId?: string;
  readonly role?: CopyPairRole;
  readonly sinceDays?: number;
  readonly minShared?: number;
  readonly minLagSeconds?: number;
  readonly maxLagSeconds?: number;
  readonly maxRatioCv?: number;
  readonly matchGranularity?: MatchGranularity;
  readonly minOriginStakeCents?: number;
  readonly sortBy?: CopyPairSortBy;
  readonly limit?: number;
  readonly nowMs?: number;
  readonly traceId?: string;
  readonly snapshotDigest?: string | null;
  readonly arena?: PairScratchArena;
}

/**
 * Reusable pre-allocated Float64Array slabs for zero-reallocation percentile/CV
 * computation across multi-thousand-pair scans.
 */
export class PairScratchArena {
  public ratios: Float64Array;
  public lags: Float64Array;

  constructor(initialCapacity = 256) {
    this.ratios = new Float64Array(initialCapacity);
    this.lags = new Float64Array(initialCapacity);
  }

  public ensureCapacity(needed: number): void {
    if (needed <= this.ratios.length) return;
    let nextCap = this.ratios.length;
    while (nextCap < needed) nextCap *= 2;
    this.ratios = new Float64Array(nextCap);
    this.lags = new Float64Array(nextCap);
  }

  public reset(): void {
    this.ratios.fill(0);
    this.lags.fill(0);
  }
}

export interface CopyPairWagerInput {
  readonly wagerId: string;
  readonly customerId: string;
  readonly placedAtMs: number;
  readonly stakeCents: number;
  readonly selectionKey: string;
  readonly lineKey?: string | null;
  readonly priceKey?: string | number | null;
}

export interface CopyPairLagStats {
  readonly min: number;
  readonly p10: number;
  readonly p50: number;
  readonly p90: number;
  readonly p99: number;
  readonly max: number;
}

export interface CopyPairStakeRatioStats {
  readonly mean: number;
  readonly median: number;
  readonly stddev: number;
  readonly cv: number;
}

export interface CopyPairConfidence {
  readonly score: number;
  readonly tier: ConfidenceTier;
  readonly components: {
    readonly ratioConsistency: number;
    readonly lagTightness: number;
    readonly sampleSupport: number;
    readonly directionality: number;
  };
}

export interface CopyPairSampleMatch {
  readonly selectionKey: string;
  readonly originWagerId: string;
  readonly followerWagerId: string;
  readonly originPlacedAtMs: number;
  readonly followerPlacedAtMs: number;
  readonly lagSeconds: number;
  readonly originStakeCents: number;
  readonly followerStakeCents: number;
  readonly stakeRatio: number;
}

export interface DetectedCopyPair {
  readonly originCustomerId: string;
  readonly followerCustomerId: string;
  readonly sharedCount: number;
  readonly directionalityRate: number;
  readonly lagSeconds: CopyPairLagStats;
  readonly stakeRatio: CopyPairStakeRatioStats;
  readonly volume: {
    readonly originTotalStakeCents: number;
    readonly followerTotalStakeCents: number;
  };
  readonly confidence: CopyPairConfidence;
  readonly sampleMatches: readonly CopyPairSampleMatch[];
}

export interface DetectCopyPairsResponse {
  readonly meta: {
    readonly traceId: string;
    readonly generatedAtMs: number;
    readonly windowStartMs: number;
    readonly windowEndMs: number;
    readonly snapshotDigest: string | null;
    readonly matchGranularity: MatchGranularity;
    readonly totalCandidatesScanned: number;
    readonly returnedCount: number;
    readonly truncated: boolean;
  };
  readonly pairs: readonly DetectedCopyPair[];
}

const MS_PER_SEC = 1_000;
const MS_PER_DAY = 86_400_000;
const MAX_SAMPLES = 5;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function buildGranularKey(
  w: CopyPairWagerInput,
  granularity: MatchGranularity,
): string {
  if (granularity === "selection") return w.selectionKey;
  const line = w.lineKey ?? "";
  if (granularity === "selection_and_line") return `${w.selectionKey}|${line}`;
  const price = w.priceKey ?? "";
  return `${w.selectionKey}|${line}|${String(price)}`;
}

function percentileSorted(
  sorted: Float64Array,
  length: number,
  p: number,
): number {
  if (length === 0) return 0;
  if (length === 1) return sorted[0]!;
  const idx = (p * (length - 1)) / 100;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

function tierForScore(score: number): ConfidenceTier {
  if (score >= 0.85) return "CRITICAL";
  if (score >= 0.7) return "HIGH";
  if (score >= 0.45) return "MEDIUM";
  return "LOW";
}

export function detectCopyPairs(
  wagers: readonly CopyPairWagerInput[],
  options: CopyPairDetectOptions = {},
): DetectCopyPairsResponse {
  const focalId = options.customerId?.trim() || undefined;
  const role: CopyPairRole = options.role ?? "either";
  const sinceDays = Math.min(365, Math.max(1, options.sinceDays ?? 30));
  const minShared = Math.max(2, options.minShared ?? 5);
  const minLagSec = Math.max(0, options.minLagSeconds ?? 0);
  const maxLagSec = Math.min(86_400, Math.max(1, options.maxLagSeconds ?? 120));
  const maxRatioCv = Math.min(1, Math.max(0, options.maxRatioCv ?? 0.15));
  const granularity: MatchGranularity = options.matchGranularity ?? "selection";
  const minOriginStakeCents = Math.max(
    0,
    Math.trunc(options.minOriginStakeCents ?? 0),
  );
  const sortBy: CopyPairSortBy = options.sortBy ?? "confidence";
  const limit = Math.min(200, Math.max(1, options.limit ?? 25));

  const nowMs = Math.max(0, Math.trunc(options.nowMs ?? Date.now()));
  const windowStartMs = Math.max(0, nowMs - sinceDays * MS_PER_DAY);
  const minLagMs = minLagSec * MS_PER_SEC;
  const maxLagMs = maxLagSec * MS_PER_SEC;

  const byKey = new Map<string, CopyPairWagerInput[]>();
  let totalCandidatesScanned = 0;

  for (let i = 0; i < wagers.length; i++) {
    const w = wagers[i]!;
    if (
      w.placedAtMs < windowStartMs ||
      w.placedAtMs > nowMs ||
      w.stakeCents <= 0
    )
      continue;
    totalCandidatesScanned++;
    const key = buildGranularKey(w, granularity);
    let list = byKey.get(key);
    if (!list) {
      list = [];
      byKey.set(key, list);
    }
    list.push(w);
  }

  interface PairAccum {
    readonly origin: string;
    readonly follower: string;
    readonly matches: CopyPairSampleMatch[];
    readonly seenKeys: Set<string>;
    strictOriginFirstCount: number;
    originTotalStakeCents: number;
    followerTotalStakeCents: number;
  }

  // Track undirected shared selections to compute directionalityRate accurately
  const undirectedCounts = new Map<string, number>();
  const pairs = new Map<string, PairAccum>();

  for (const [key, list] of byKey.entries()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.placedAtMs - b.placedAtMs);

    const seenUndirectedInKey = new Set<string>();
    for (let i = 0; i < list.length; i++) {
      const orig = list[i]!;
      for (let j = i + 1; j < list.length; j++) {
        const fol = list[j]!;
        if (fol.customerId === orig.customerId) continue;

        const uKey =
          orig.customerId < fol.customerId
            ? `${orig.customerId}\0${fol.customerId}`
            : `${fol.customerId}\0${orig.customerId}`;
        if (!seenUndirectedInKey.has(uKey)) {
          seenUndirectedInKey.add(uKey);
          undirectedCounts.set(uKey, (undirectedCounts.get(uKey) ?? 0) + 1);
        }

        const lagMs = fol.placedAtMs - orig.placedAtMs;
        if (lagMs > maxLagMs) break;
        if (lagMs < minLagMs) continue;
        if (orig.stakeCents < minOriginStakeCents) continue;

        if (focalId !== undefined) {
          if (role === "origin" && orig.customerId !== focalId) continue;
          if (role === "follower" && fol.customerId !== focalId) continue;
          if (
            role === "either" &&
            orig.customerId !== focalId &&
            fol.customerId !== focalId
          ) {
            continue;
          }
        }

        const pairKey = `${orig.customerId}\0${fol.customerId}`;
        let acc = pairs.get(pairKey);
        if (!acc) {
          acc = {
            origin: orig.customerId,
            follower: fol.customerId,
            matches: [],
            seenKeys: new Set(),
            strictOriginFirstCount: 0,
            originTotalStakeCents: 0,
            followerTotalStakeCents: 0,
          };
          pairs.set(pairKey, acc);
        }

        if (!acc.seenKeys.has(key)) {
          acc.seenKeys.add(key);
          const lagSec = lagMs / MS_PER_SEC;
          const stakeRatio = fol.stakeCents / orig.stakeCents;
          if (fol.placedAtMs > orig.placedAtMs) {
            acc.strictOriginFirstCount++;
          }
          acc.originTotalStakeCents += orig.stakeCents;
          acc.followerTotalStakeCents += fol.stakeCents;
          acc.matches.push({
            selectionKey: orig.selectionKey,
            originWagerId: orig.wagerId,
            followerWagerId: fol.wagerId,
            originPlacedAtMs: orig.placedAtMs,
            followerPlacedAtMs: fol.placedAtMs,
            lagSeconds: Number(lagSec.toFixed(3)),
            originStakeCents: orig.stakeCents,
            followerStakeCents: fol.stakeCents,
            stakeRatio: Number(stakeRatio.toFixed(4)),
          });
        }
      }
    }
  }

  const qualifying: DetectedCopyPair[] = [];
  const arena = options.arena ?? new PairScratchArena();

  for (const acc of pairs.values()) {
    const n = acc.matches.length;
    if (n < minShared) continue;

    arena.ensureCapacity(n);
    const ratios = arena.ratios;
    const lags = arena.lags;
    let sumRatio = 0;
    for (let i = 0; i < n; i++) {
      const m = acc.matches[i]!;
      ratios[i] = m.stakeRatio;
      lags[i] = m.lagSeconds;
      sumRatio += m.stakeRatio;
    }

    const meanRatio = sumRatio / n;
    let varSum = 0;
    for (let i = 0; i < n; i++) {
      const d = ratios[i]! - meanRatio;
      varSum += d * d;
    }
    const stddev = Math.sqrt(varSum / n);
    const cv = meanRatio > 0 ? stddev / meanRatio : 1;
    if (cv > maxRatioCv) continue;

    const ratioView = ratios.subarray(0, n).sort();
    const lagView = lags.subarray(0, n).sort();

    const uKey =
      acc.origin < acc.follower
        ? `${acc.origin}\0${acc.follower}`
        : `${acc.follower}\0${acc.origin}`;
    const totalShared = Math.max(n, undirectedCounts.get(uKey) ?? n);
    const directionalityRate = clamp01(
      acc.strictOriginFirstCount / totalShared,
    );

    const p50Lag = percentileSorted(lagView, n, 50);
    const ratioConsistency = clamp01(1 - cv / Math.max(0.01, maxRatioCv));
    const lagTightness = clamp01(1 - p50Lag / Math.max(1, maxLagSec));
    const sampleSupport = clamp01(Math.log2(n + 1) / Math.log2(21));
    const score = Number(
      clamp01(
        0.35 * ratioConsistency +
          0.25 * lagTightness +
          0.2 * sampleSupport +
          0.2 * directionalityRate,
      ).toFixed(4),
    );

    const recentSamples = [...acc.matches]
      .sort((a, b) => b.followerPlacedAtMs - a.followerPlacedAtMs)
      .slice(0, MAX_SAMPLES);

    qualifying.push({
      originCustomerId: acc.origin,
      followerCustomerId: acc.follower,
      sharedCount: n,
      directionalityRate: Number(directionalityRate.toFixed(4)),
      lagSeconds: {
        min: Number(lagView[0]!.toFixed(3)),
        p10: Number(percentileSorted(lagView, n, 10).toFixed(3)),
        p50: Number(p50Lag.toFixed(3)),
        p90: Number(percentileSorted(lagView, n, 90).toFixed(3)),
        p99: Number(percentileSorted(lagView, n, 99).toFixed(3)),
        max: Number(lagView[n - 1]!.toFixed(3)),
      },
      stakeRatio: {
        mean: Number(meanRatio.toFixed(4)),
        median: Number(percentileSorted(ratioView, n, 50).toFixed(4)),
        stddev: Number(stddev.toFixed(4)),
        cv: Number(cv.toFixed(4)),
      },
      volume: {
        originTotalStakeCents: acc.originTotalStakeCents,
        followerTotalStakeCents: acc.followerTotalStakeCents,
      },
      confidence: {
        score,
        tier: tierForScore(score),
        components: {
          ratioConsistency: Number(ratioConsistency.toFixed(4)),
          lagTightness: Number(lagTightness.toFixed(4)),
          sampleSupport: Number(sampleSupport.toFixed(4)),
          directionality: Number(directionalityRate.toFixed(4)),
        },
      },
      sampleMatches: recentSamples,
    });
  }

  qualifying.sort((a, b) => {
    if (sortBy === "shared_count") return b.sharedCount - a.sharedCount;
    if (sortBy === "ratio_consistency")
      return a.stakeRatio.cv - b.stakeRatio.cv;
    if (sortBy === "median_lag") return a.lagSeconds.p50 - b.lagSeconds.p50;
    return (
      b.confidence.score - a.confidence.score || b.sharedCount - a.sharedCount
    );
  });

  const truncated = qualifying.length > limit;
  const pairsOut = qualifying.slice(0, limit);

  return {
    meta: {
      traceId: options.traceId ?? crypto.randomUUID(),
      generatedAtMs: nowMs,
      windowStartMs,
      windowEndMs: nowMs,
      snapshotDigest: options.snapshotDigest ?? null,
      matchGranularity: granularity,
      totalCandidatesScanned,
      returnedCount: pairsOut.length,
      truncated,
    },
    pairs: pairsOut,
  };
}

export const DETECT_COPY_PAIRS_PARAM_KEYS = [
  "customerId",
  "role",
  "sinceDays",
  "minShared",
  "minLagSeconds",
  "maxLagSeconds",
  "maxRatioCv",
  "matchGranularity",
  "minOriginStakeCents",
  "sortBy",
  "limit",
] as const;

export const DETECT_COPY_PAIRS_META_KEYS = [
  "traceId",
  "generatedAtMs",
  "windowStartMs",
  "windowEndMs",
  "snapshotDigest",
  "matchGranularity",
  "totalCandidatesScanned",
  "returnedCount",
  "truncated",
] as const;

export interface McpToolSchemaLike {
  readonly name?: string;
  readonly inputSchema?: {
    readonly properties?: Readonly<Record<string, unknown>>;
  };
  readonly parameters?: {
    readonly properties?: Readonly<Record<string, unknown>>;
  };
  readonly outputSchema?: {
    readonly required?: readonly string[];
    readonly properties?: {
      readonly meta?: { readonly required?: readonly string[] };
    };
  };
}

/**
 * Stage 4 Drift Check: asserts an MCP tool definition (`detect_copy_pairs.json`)
 * exposes all `DetectCopyPairsParams` and, when `outputSchema` is present,
 * `DetectCopyPairsResponse.meta` required fields.
 */
export function findDetectCopyPairsSchemaDrift(
  toolDef: McpToolSchemaLike,
): string[] {
  const drift: string[] = [];
  if (toolDef.name !== "detect_copy_pairs") {
    drift.push(`name=${String(toolDef.name)}`);
  }
  const inputProps =
    toolDef.inputSchema?.properties ?? toolDef.parameters?.properties ?? {};
  for (const key of DETECT_COPY_PAIRS_PARAM_KEYS) {
    if (!Object.hasOwn(inputProps, key)) {
      drift.push(`missing_input:${key}`);
    }
  }
  if (toolDef.outputSchema) {
    const outReq = new Set(toolDef.outputSchema.required ?? []);
    if (!outReq.has("meta")) drift.push("missing_output:meta");
    if (!outReq.has("pairs")) drift.push("missing_output:pairs");
    const metaReq = new Set(
      toolDef.outputSchema.properties?.meta?.required ?? [],
    );
    for (const key of DETECT_COPY_PAIRS_META_KEYS) {
      if (!metaReq.has(key)) drift.push(`missing_meta:${key}`);
    }
  }
  return drift;
}
