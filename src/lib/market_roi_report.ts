import {
  MarketRoiAccumulator,
  countUniqueMarketIdsAcrossBuckets,
  setMarketIdBit,
  wordCountForMaxMarketId,
} from "./market_id_bitset.ts";

export const DEFAULT_MAX_MARKET_ID = 2975 as const;
const MS_PER_DAY = 86_400_000 as const;
const MAX_STORED_DAY_BUCKETS = 366 as const;

export interface WagerLegEvent {
  readonly marketId: number;
  readonly stakeCents: bigint | number | string;
  readonly netCents?: bigint | number | string | null;
  readonly epochMs: number;
}

function toBigIntCents(raw: bigint | number | string): bigint | null {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) return null;
    return BigInt(raw);
  }
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  return BigInt(trimmed);
}

/**
 * In-memory live market ROI pipeline pairing `MarketRoiAccumulator` SoA arrays
 * with per-day `Uint32Array` bitsets for exact O(1) N-day unique market counts.
 */
export class LiveMarketRoiPipeline {
  public readonly maxMarketId: number;
  public readonly acc: MarketRoiAccumulator;
  private readonly wordsPerBucket: number;
  private readonly scratch: Uint32Array;
  private readonly dayBuckets = new Map<number, Uint32Array>();
  public ingestedCount = 0;
  public rejectedCount = 0;

  constructor(maxMarketId: number = DEFAULT_MAX_MARKET_ID) {
    this.maxMarketId = maxMarketId;
    this.acc = new MarketRoiAccumulator(maxMarketId);
    this.wordsPerBucket = wordCountForMaxMarketId(maxMarketId);
    this.scratch = new Uint32Array(this.wordsPerBucket);
  }

  public ingest(event: WagerLegEvent): boolean {
    if (
      !event ||
      typeof event !== "object" ||
      !Number.isInteger(event.marketId) ||
      event.marketId <= 0 ||
      event.marketId > this.maxMarketId ||
      !Number.isFinite(event.epochMs) ||
      event.epochMs < 0
    ) {
      this.rejectedCount++;
      return false;
    }

    const stakeCents = toBigIntCents(event.stakeCents);
    if (stakeCents === null || stakeCents < 0n) {
      this.rejectedCount++;
      return false;
    }

    let netCents: bigint | null = null;
    if (event.netCents !== null && event.netCents !== undefined) {
      netCents = toBigIntCents(event.netCents);
      if (netCents === null) {
        this.rejectedCount++;
        return false;
      }
    }

    if (!this.acc.record(event.marketId, stakeCents, netCents)) {
      this.rejectedCount++;
      return false;
    }

    const dayKey = Math.floor(event.epochMs / MS_PER_DAY);
    let bucket = this.dayBuckets.get(dayKey);
    if (bucket === undefined) {
      bucket = new Uint32Array(this.wordsPerBucket);
      this.dayBuckets.set(dayKey, bucket);
      this.pruneOldBuckets(dayKey);
    }
    setMarketIdBit(bucket, event.marketId);
    this.ingestedCount++;
    return true;
  }

  private pruneOldBuckets(latestDayKey: number): void {
    if (this.dayBuckets.size <= MAX_STORED_DAY_BUCKETS) return;
    const cutoff = latestDayKey - MAX_STORED_DAY_BUCKETS;
    for (const dayKey of this.dayBuckets.keys()) {
      if (dayKey < cutoff) {
        this.dayBuckets.delete(dayKey);
      }
    }
  }

  public countUniqueMarketsLastNDays(
    days: number,
    nowEpochMs: number = Date.now(),
  ): number {
    if (!Number.isInteger(days) || days <= 0) {
      throw new RangeError(`ERR_INVALID_WINDOW_DAYS:${days}`);
    }
    const endDay = Math.floor(nowEpochMs / MS_PER_DAY);
    const startDay = endDay - (days - 1);
    const matching: Uint32Array[] = [];
    for (let d = startDay; d <= endDay; d++) {
      const b = this.dayBuckets.get(d);
      if (b !== undefined) matching.push(b);
    }
    if (matching.length === 0) return 0;
    return countUniqueMarketIdsAcrossBuckets(matching, this.scratch);
  }
}
