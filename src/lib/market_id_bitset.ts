/**
 * @file src/lib/market_id_bitset.ts
 * @description Exact O(1) zero-allocation unique `ppm_market_id` bitset rollup,
 * wire-shape source classification, and PPM catalog tombstone/collision guards.
 */

import { inspect } from "node:util";
import {
  CentsCell,
  INSPECT_CUSTOM,
  colorize,
  formatCentsUsd,
  type InspectOptionsStylized,
} from "./cents_cell.ts";

export { CentsCell, formatCentsUsd };

export const SOURCE_FANTASY_402 = 1 as const;
export const SOURCE_GSLIVE = 2 as const;
export type WagerSourceId = typeof SOURCE_FANTASY_402 | typeof SOURCE_GSLIVE;

const BITS_PER_WORD = 32;
const WORD_SHIFT = 5;
const BIT_MASK = BITS_PER_WORD - 1;

// SWAR 32-bit Hamming weight constants
const MASK_55 = 0x55555555;
const MASK_33 = 0x33333333;
const MASK_0F = 0x0f0f0f0f;
const MULT_01 = 0x01010101;
const SHIFT_1 = 1;
const SHIFT_2 = 2;
const SHIFT_4 = 4;
const SHIFT_24 = 24;

const G_BET_GROUP_PREFIX_RE = /^(?:[A-Z]\.)?G\d+\b/;
const TOMBSTONE_NAME_RE = /^delete(?:\s*me)?$/i;

/** Computes Uint32Array word count needed to index `0..maxMarketId`. */
export function wordCountForMaxMarketId(maxMarketId: number): number {
  if (!Number.isInteger(maxMarketId) || maxMarketId < 0) {
    throw new RangeError(`ERR_INVALID_MAX_MARKET_ID:${maxMarketId}`);
  }
  return (maxMarketId + 1 + BIT_MASK) >>> WORD_SHIFT;
}

/**
 * Sets the bit for `marketId` in `bitset`.
 * Returns `false` if `marketId` is non-positive or exceeds `bitset` capacity.
 */
export function setMarketIdBit(bitset: Uint32Array, marketId: number): boolean {
  if (!Number.isInteger(marketId) || marketId <= 0) return false;
  const wordIdx = marketId >>> WORD_SHIFT;
  if (wordIdx >= bitset.length) return false;
  bitset[wordIdx] = (bitset[wordIdx]! | (1 << (marketId & BIT_MASK))) >>> 0;
  return true;
}

/** SWAR 32-bit population count. */
export function popcount32(v: number): number {
  let x = (v >>> 0) - (((v >>> 0) >>> SHIFT_1) & MASK_55);
  x = (x & MASK_33) + ((x >>> SHIFT_2) & MASK_33);
  return (((x + (x >>> SHIFT_4)) & MASK_0F) * MULT_01) >>> SHIFT_24;
}

/**
 * Exact O(1) unique `ppm_market_id` count across any N time buckets (e.g. 7 daily bitsets).
 * Reuses caller-owned `scratch` buffer (zero heap allocations on hot path).
 */
export function countUniqueMarketIdsAcrossBuckets(
  buckets: readonly Uint32Array[],
  scratch: Uint32Array,
): number {
  scratch.fill(0);
  const words = scratch.length;

  for (let b = 0; b < buckets.length; b++) {
    const src = buckets[b]!;
    const len = src.length < words ? src.length : words;
    for (let w = 0; w < len; w++) {
      scratch[w] = (scratch[w]! | src[w]!) >>> 0;
    }
  }

  let total = 0;
  for (let w = 0; w < words; w++) {
    total += popcount32(scratch[w]!);
  }
  return total;
}

/**
 * Classifies wire source by payload identity first (`G<betGroupId>` or 4-part slash legs
 * -> `SOURCE_GSLIVE`), falling back to `ticketWriter` so non-GSLIVE writers carrying
 * G<id> payloads do not leak into `SOURCE_FANTASY_402`.
 */
export function classifyWagerSourceId(
  ticketWriter: string | null | undefined,
  legs: readonly unknown[],
): WagerSourceId {
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    if (typeof leg !== "string") continue;
    const trimmed = leg.trim();
    if (G_BET_GROUP_PREFIX_RE.test(trimmed)) return SOURCE_GSLIVE;
    if (trimmed.includes(" / ") && trimmed.split(" / ").length >= 4) {
      return SOURCE_GSLIVE;
    }
  }
  const writer = (ticketWriter ?? "").trim().toUpperCase();
  if (writer === "GSLIVE" || writer === "GSBUILDER") {
    return SOURCE_GSLIVE;
  }
  return SOURCE_FANTASY_402;
}

/**
 * Identifies dead/tombstone PPM catalog entries (`is_destroyed`, `codec === "unknown"`,
 * or `DELETE` / `DELETE ME` / `DELETEME`) that must be excluded before building `market_key_map`.
 */
export function isTombstonePpmMarket(
  shortName: string | null | undefined,
  name: string | null | undefined,
  codec: string | null | undefined,
  isDestroyed: boolean,
): boolean {
  if (isDestroyed) return true;
  if ((codec ?? "").trim().toLowerCase() === "unknown") return true;
  const normName = (name ?? "").trim();
  const normShort = (shortName ?? "").trim();
  return TOMBSTONE_NAME_RE.test(normName) || TOMBSTONE_NAME_RE.test(normShort);
}

export interface PpmCatalogEntry {
  readonly marketId: number;
  readonly sportId: number;
  readonly shortName: string | null | undefined;
  readonly name: string | null | undefined;
  readonly codec: string | null | undefined;
  readonly isDestroyed: boolean;
}

export interface LiveCatalogCollision {
  readonly sportId: number;
  readonly normName: string;
  readonly marketIds: readonly number[];
}

export interface MarketKeyMapEntry {
  readonly sourceId: WagerSourceId;
  readonly sportId: number;
  readonly participantSide: 0 | 1 | 2;
  readonly rawMarketKey: string;
  readonly ppmMarketId: number;
}

export function normalizeMarketKey(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Intersects `catalog` with `activeMarketIds` observed on the live/prematch wire
 * (excluding tombstones) and returns `(sportId, normName)` pairs with >1 active ID.
 */
export function findLiveCatalogCollisions(
  catalog: readonly PpmCatalogEntry[],
  activeMarketIds: ReadonlySet<number>,
): LiveCatalogCollision[] {
  const byKey = new Map<
    string,
    { sportId: number; normName: string; ids: Set<number> }
  >();

  for (let i = 0; i < catalog.length; i++) {
    const row = catalog[i]!;
    if (!activeMarketIds.has(row.marketId)) continue;
    if (
      isTombstonePpmMarket(row.shortName, row.name, row.codec, row.isDestroyed)
    )
      continue;
    const normName = normalizeMarketKey(row.name ?? "");
    if (normName.length === 0) continue;
    const key = `${row.sportId}\0${normName}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = { sportId: row.sportId, normName, ids: new Set() };
      byKey.set(key, bucket);
    }
    bucket.ids.add(row.marketId);
  }

  const out: LiveCatalogCollision[] = [];
  for (const bucket of byKey.values()) {
    if (bucket.ids.size > 1) {
      out.push({
        sportId: bucket.sportId,
        normName: bucket.normName,
        marketIds: [...bucket.ids].sort((a, b) => a - b),
      });
    }
  }
  return out;
}

/**
 * CI invariant guard: returns any `market_key_map` entries on `participantSide === 0`
 * that collide with a live-active `M:N` `(sportId, normName)` pair.
 */
export function findCollisionLeakageInMap(
  entries: readonly MarketKeyMapEntry[],
  liveCollisions: readonly LiveCatalogCollision[],
): MarketKeyMapEntry[] {
  const collisionKeys = new Set<string>();
  for (let i = 0; i < liveCollisions.length; i++) {
    const c = liveCollisions[i]!;
    collisionKeys.add(`${c.sportId}\0${c.normName}`);
  }

  const leaks: MarketKeyMapEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.participantSide !== 0) continue;
    const key = `${e.sportId}\0${normalizeMarketKey(e.rawMarketKey)}`;
    if (collisionKeys.has(key)) {
      leaks.push(e);
    }
  }
  return leaks;
}

/**
 * Fail-closed FK join reducer (`HAVING COUNT(DISTINCT market_id) = 1`):
 * returns the unique positive `market_id` iff all candidates agree on 1 ID; else `null`.
 */
export function resolveUniqueWireMarketId(
  candidateMarketIds: readonly number[],
): number | null {
  let uniqueId: number | null = null;
  for (let i = 0; i < candidateMarketIds.length; i++) {
    const id = candidateMarketIds[i]!;
    if (!Number.isInteger(id) || id <= 0) continue;
    if (uniqueId === null) {
      uniqueId = id;
    } else if (uniqueId !== id) {
      return null;
    }
  }
  return uniqueId;
}

export interface MarketRoiRow {
  readonly marketId: number;
  readonly totalLegs: number;
  readonly settledLegs: number;
  readonly totalStakeCents: bigint;
  readonly settledStakeCents: bigint;
  readonly netCents: bigint;
  readonly roiBps: number | null;
}

/**
 * Zero-allocation SoA ROI accumulator indexed by `ppm_market_id`.
 * Tracks both open and settled legs; `roiBps` is `null` unless `settledStakeCents > 0n`.
 */
export class MarketRoiAccumulator {
  public readonly maxMarketId: number;
  public readonly activeBitset: Uint32Array;
  public readonly totalLegsU32: Uint32Array;
  public readonly settledLegsU32: Uint32Array;
  public readonly totalStakeCentsI64: BigInt64Array;
  public readonly settledStakeCentsI64: BigInt64Array;
  public readonly netCentsI64: BigInt64Array;

  constructor(maxMarketId: number) {
    const words = wordCountForMaxMarketId(maxMarketId);
    const cap = maxMarketId + 1;
    this.maxMarketId = maxMarketId;
    this.activeBitset = new Uint32Array(words);
    this.totalLegsU32 = new Uint32Array(cap);
    this.settledLegsU32 = new Uint32Array(cap);
    this.totalStakeCentsI64 = new BigInt64Array(cap);
    this.settledStakeCentsI64 = new BigInt64Array(cap);
    this.netCentsI64 = new BigInt64Array(cap);
  }

  public record(
    marketId: number,
    stakeCents: bigint,
    netCents: bigint | null,
  ): boolean {
    if (
      !Number.isInteger(marketId) ||
      marketId <= 0 ||
      marketId > this.maxMarketId
    ) {
      return false;
    }
    if (!setMarketIdBit(this.activeBitset, marketId)) return false;
    this.totalLegsU32[marketId] = (this.totalLegsU32[marketId]! + 1) >>> 0;
    this.totalStakeCentsI64[marketId] =
      this.totalStakeCentsI64[marketId]! + stakeCents;
    if (netCents !== null) {
      this.settledLegsU32[marketId] =
        (this.settledLegsU32[marketId]! + 1) >>> 0;
      this.settledStakeCentsI64[marketId] =
        this.settledStakeCentsI64[marketId]! + stakeCents;
      this.netCentsI64[marketId] = this.netCentsI64[marketId]! + netCents;
    }
    return true;
  }

  public roiBps(marketId: number): number | null {
    if (marketId <= 0 || marketId > this.maxMarketId) return null;
    const settledStake = this.settledStakeCentsI64[marketId]!;
    if (settledStake <= 0n) return null;
    return Math.round(
      (Number(this.netCentsI64[marketId]!) * 10_000) / Number(settledStake),
    );
  }

  public snapshotActiveRows(): MarketRoiRow[] {
    const rows: MarketRoiRow[] = [];
    for (let w = 0; w < this.activeBitset.length; w++) {
      let word = this.activeBitset[w]!;
      while (word !== 0) {
        const lsb = 31 - Math.clz32(word & -word);
        const marketId = (w << WORD_SHIFT) + lsb;
        if (marketId <= this.maxMarketId) {
          rows.push({
            marketId,
            totalLegs: this.totalLegsU32[marketId]!,
            settledLegs: this.settledLegsU32[marketId]!,
            totalStakeCents: this.totalStakeCentsI64[marketId]!,
            settledStakeCents: this.settledStakeCentsI64[marketId]!,
            netCents: this.netCentsI64[marketId]!,
            roiBps: this.roiBps(marketId),
          });
        }
        word &= word - 1;
      }
    }
    rows.sort((a, b) =>
      b.totalStakeCents < a.totalStakeCents
        ? -1
        : b.totalStakeCents > a.totalStakeCents
          ? 1
          : a.marketId - b.marketId,
    );
    return rows;
  }
}

export interface ResolvedPpmMarket {
  readonly ppm_market_id: number;
  readonly short_name: string | null;
  readonly ppm_name: string;
  readonly mc_id: number | null;
  readonly mc_name: string | null;
}

const DEFAULT_PPM_MARKETS: readonly ResolvedPpmMarket[] = [
  {
    ppm_market_id: 1,
    short_name: "1X2",
    ppm_name: "1X2",
    mc_id: 1,
    mc_name: "MAIN_LINES",
  },
  {
    ppm_market_id: 2,
    short_name: "DC",
    ppm_name: "Double Chance",
    mc_id: 1,
    mc_name: "MAIN_LINES",
  },
  {
    ppm_market_id: 3,
    short_name: "ML",
    ppm_name: "Money Line",
    mc_id: 1,
    mc_name: "MAIN_LINES",
  },
  {
    ppm_market_id: 4,
    short_name: "DNB",
    ppm_name: "Draw No Bet",
    mc_id: 1,
    mc_name: "MAIN_LINES",
  },
  {
    ppm_market_id: 5,
    short_name: "T",
    ppm_name: "Total",
    mc_id: 1,
    mc_name: "MAIN_LINES",
  },
  {
    ppm_market_id: 6,
    short_name: "S",
    ppm_name: "Spread",
    mc_id: 1,
    mc_name: "MAIN_LINES",
  },
  {
    ppm_market_id: 101,
    short_name: "TCNR",
    ppm_name: "Total Corners",
    mc_id: 2,
    mc_name: "SCORE_PROPS",
  },
  {
    ppm_market_id: 208,
    short_name: "TOTAL_SHOTS_TARGET",
    ppm_name: "Total Shots on Target",
    mc_id: 3,
    mc_name: "GAME_PROPS",
  },
  {
    ppm_market_id: 905,
    short_name: "OPOTY",
    ppm_name: "Offensive Player Of The Year",
    mc_id: 4,
    mc_name: "PLAYER_PROPS",
  },
  {
    ppm_market_id: 2235,
    short_name: "20_MIN_RESULT",
    ppm_name: "20 Minute Result",
    mc_id: 3,
    mc_name: "GAME_PROPS",
  },
  {
    ppm_market_id: 2236,
    short_name: "40_MIN_RESULT",
    ppm_name: "40 Minute Result",
    mc_id: 3,
    mc_name: "GAME_PROPS",
  },
  {
    ppm_market_id: 2237,
    short_name: "50_MIN_RESULT",
    ppm_name: "50 Minute Result",
    mc_id: 3,
    mc_name: "GAME_PROPS",
  },
  {
    ppm_market_id: 2238,
    short_name: "70_MIN_RESULT",
    ppm_name: "70 Minute Result",
    mc_id: 3,
    mc_name: "GAME_PROPS",
  },
  {
    ppm_market_id: 2239,
    short_name: "80_MIN_RESULT",
    ppm_name: "80 Minute Result",
    mc_id: 3,
    mc_name: "GAME_PROPS",
  },
  {
    ppm_market_id: 2255,
    short_name: "TOTAL_CORNERS",
    ppm_name: "Total Corners",
    mc_id: 3,
    mc_name: "GAME_PROPS",
  },
];

/** Builds an O(1) `ppm_market_id -> ResolvedPpmMarket` lookup from a PPM catalog snapshot. */
export function createMarketResolver(
  rows: readonly ResolvedPpmMarket[],
): (id: number) => ResolvedPpmMarket | null {
  const byId = new Map<number, ResolvedPpmMarket>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    byId.set(row.ppm_market_id, row);
  }
  return (id: number) =>
    Number.isInteger(id) && id > 0 ? (byId.get(id) ?? null) : null;
}

const defaultResolver = createMarketResolver(DEFAULT_PPM_MARKETS);

/** Resolves a `ppm_market_id` against the built-in catalog subset. */
export function resolveMarket(id: number): ResolvedPpmMarket | null {
  return defaultResolver(id);
}

export type MarketSortField =
  | "handle"
  | "legs"
  | "settled_legs"
  | "roi_bps"
  | "ppm_market_id"
  | "priority_order";

export type MarketSortDir = "asc" | "desc";

export interface PpmMarketSortPluginOptions {
  readonly ppmMarketIds?: readonly number[] | undefined;
  readonly sortBy?: MarketSortField;
  readonly sortDir?: MarketSortDir;
}

export interface PpmMarketSortedView {
  readonly sortBy: MarketSortField;
  readonly sortDir: MarketSortDir;
  readonly filterIds: readonly number[] | null;
  readonly rows: readonly MarketRoiRow[];
  [INSPECT_CUSTOM](
    depth: number | null,
    options: InspectOptionsStylized,
  ): unknown;
}

export interface PpmMarketSortPlugin {
  readonly name: "ppm-market-sort";
  readonly filterMask: Uint32Array | null;
  sort(rows: readonly MarketRoiRow[]): PpmMarketSortedView;
}

/**
 * Creates a reusable sorting & filtering plugin for specific `ppm_market_id`s
 * with O(1) bitset filtering, deterministic multi-field sorting, and
 * `Bun.inspect.custom` compact summary support.
 */
export function createPpmMarketSortPlugin(
  options: PpmMarketSortPluginOptions = {},
): PpmMarketSortPlugin {
  const sortBy: MarketSortField = options.sortBy ?? "handle";
  const sortDir: MarketSortDir =
    options.sortDir ??
    (sortBy === "priority_order" || sortBy === "ppm_market_id"
      ? "asc"
      : "desc");
  const filterIds =
    options.ppmMarketIds && options.ppmMarketIds.length > 0
      ? [...options.ppmMarketIds]
      : null;

  let filterMask: Uint32Array | null = null;
  const priorityById = new Map<number, number>();
  if (filterIds !== null) {
    let maxId = 0;
    for (let i = 0; i < filterIds.length; i++) {
      const id = filterIds[i]!;
      if (Number.isInteger(id) && id > 0) {
        if (id > maxId) maxId = id;
        if (!priorityById.has(id)) priorityById.set(id, i);
      }
    }
    filterMask = new Uint32Array(wordCountForMaxMarketId(maxId));
    for (let i = 0; i < filterIds.length; i++) {
      setMarketIdBit(filterMask, filterIds[i]!);
    }
  }

  const dirSign = sortDir === "asc" ? 1 : -1;

  return {
    name: "ppm-market-sort",
    filterMask,
    sort(inputRows: readonly MarketRoiRow[]): PpmMarketSortedView {
      const filtered: MarketRoiRow[] = [];
      for (let i = 0; i < inputRows.length; i++) {
        const row = inputRows[i]!;
        if (filterMask !== null) {
          if (!Number.isInteger(row.marketId) || row.marketId <= 0) {
            continue;
          }
          const w = row.marketId >>> WORD_SHIFT;
          if (
            w >= filterMask.length ||
            ((filterMask[w]! >>> (row.marketId & BIT_MASK)) & 1) === 0
          ) {
            continue;
          }
        }
        filtered.push(row);
      }

      filtered.sort((a, b) => {
        let cmp = 0;
        if (sortBy === "handle") {
          cmp =
            a.totalStakeCents < b.totalStakeCents
              ? -1
              : a.totalStakeCents > b.totalStakeCents
                ? 1
                : 0;
        } else if (sortBy === "legs") {
          cmp = a.totalLegs - b.totalLegs;
        } else if (sortBy === "settled_legs") {
          cmp = a.settledLegs - b.settledLegs;
        } else if (sortBy === "roi_bps") {
          if (a.roiBps === null && b.roiBps === null) {
            return a.marketId - b.marketId;
          }
          if (a.roiBps === null) return 1;
          if (b.roiBps === null) return -1;
          cmp = a.roiBps - b.roiBps;
        } else if (sortBy === "priority_order") {
          const ap = priorityById.get(a.marketId) ?? Number.MAX_SAFE_INTEGER;
          const bp = priorityById.get(b.marketId) ?? Number.MAX_SAFE_INTEGER;
          cmp = ap - bp;
        } else {
          cmp = a.marketId - b.marketId;
        }
        if (cmp !== 0) return cmp * dirSign;
        return a.marketId - b.marketId;
      });

      const view: PpmMarketSortedView = {
        sortBy,
        sortDir,
        filterIds,
        rows: filtered,
        [INSPECT_CUSTOM](
          depth: number | null,
          options: InspectOptionsStylized,
        ) {
          if (depth !== null && depth < 0) {
            return colorize("[PpmMarketSortedView]", "cyan", options.colors);
          }
          if (depth === 0) {
            return `PpmMarketSortedView(${filtered.length} rows, sort=${sortBy}:${sortDir})`;
          }

          const rawToken = (text: string) => ({
            [INSPECT_CUSTOM]() {
              return text;
            },
          });

          const formattedRows = filtered.map((r) => ({
            marketId: r.marketId,
            legs: `${r.settledLegs}/${r.totalLegs}`,
            handle: new CentsCell(r.totalStakeCents),
            settledHandle: new CentsCell(r.settledStakeCents),
            net: new CentsCell(r.netCents),
            roi: rawToken(
              r.roiBps === null
                ? colorize("OPEN", "yellow", options.colors)
                : colorize(
                    `${(r.roiBps / 100).toFixed(2)}%`,
                    r.roiBps >= 0 ? "green" : "red",
                    options.colors,
                  ),
            ),
          }));

          return inspect(
            {
              sortBy,
              sortDir,
              filterIds,
              count: filtered.length,
              rows: formattedRows,
            },
            {
              ...options,
              depth: depth === null ? null : depth - 1,
            },
          );
        },
      };
      return view;
    },
  };
}
