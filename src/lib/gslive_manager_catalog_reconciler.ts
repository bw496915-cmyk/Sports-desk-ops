import type {
  DisjointZcachedCatalogs,
  ZcachedMarketEntry,
} from "./zcached_codec";

export const DEFAULT_PPM_MAX_MARKET_ID = 2975 as const;
const WORD_SHIFT = 5 as const;
const BIT_MASK = 31 as const;

export interface PpmCatalogRow {
  readonly marketId: number;
  readonly name: string;
}

export interface CatalogNameDrift {
  readonly marketId: number;
  readonly zcachedName: string;
  readonly ppmName: string;
}

export interface ManagerCatalogReconcileReport {
  readonly zcachedCount: number;
  readonly ppmCount: number;
  readonly matchedCount: number;
  readonly managerOnlyIds: readonly number[];
  readonly ppmOnlyIds: readonly number[];
  readonly nameDrift: readonly CatalogNameDrift[];
  readonly bitsetWords: Uint32Array;
}

/**
 * Checks whether `marketId` is present in the reconciled `Uint32Array` bitset.
 */
export function hasReconciledMarket(
  bitsetWords: Uint32Array,
  marketId: number,
): boolean {
  if (!Number.isInteger(marketId) || marketId <= 0) return false;
  const wordIdx = marketId >>> WORD_SHIFT;
  if (wordIdx >= bitsetWords.length) return false;
  return ((bitsetWords[wordIdx]! >>> (marketId & BIT_MASK)) & 1) === 1;
}

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase().replaceAll(/\s+/g, " ");
}

/**
 * Reconciles disjoint GS Manager Tools `zcached-*` markets against a PPM
 * catalog (`1..maxMarketId`) and returns a `Uint32Array` presence bitset
 * plus drift diagnostics.
 */
export function reconcileManagerZCacheWithPpmCatalog(
  catalogs: DisjointZcachedCatalogs,
  ppmRows: readonly PpmCatalogRow[],
  maxMarketId: number = DEFAULT_PPM_MAX_MARKET_ID,
): ManagerCatalogReconcileReport {
  const wordsLen = (maxMarketId + 1 + BIT_MASK) >>> WORD_SHIFT;
  const bitsetWords = new Uint32Array(wordsLen);

  const ppmById = new Map<number, string>();
  for (let i = 0; i < ppmRows.length; i++) {
    const row = ppmRows[i]!;
    if (Number.isInteger(row.marketId) && row.marketId > 0) {
      ppmById.set(row.marketId, row.name);
    }
  }

  let matchedCount = 0;
  const managerOnlyIds: number[] = [];
  const nameDrift: CatalogNameDrift[] = [];

  for (const [marketId, entry] of catalogs.markets as ReadonlyMap<
    number,
    ZcachedMarketEntry
  >) {
    if (marketId > 0 && marketId <= maxMarketId) {
      const wordIndex = marketId >>> WORD_SHIFT;
      const word = bitsetWords[wordIndex];
      if (word !== undefined) {
        bitsetWords[wordIndex] = word | (1 << (marketId & BIT_MASK));
      }
    }
    const ppmName = ppmById.get(marketId);
    if (ppmName === undefined) {
      managerOnlyIds.push(marketId);
      continue;
    }
    matchedCount++;
    if (normalizeLabel(entry.name) !== normalizeLabel(ppmName)) {
      nameDrift.push({
        marketId,
        zcachedName: entry.name,
        ppmName,
      });
    }
  }

  const ppmOnlyIds: number[] = [];
  for (const marketId of ppmById.keys()) {
    if (!catalogs.markets.has(marketId)) {
      ppmOnlyIds.push(marketId);
    }
  }

  managerOnlyIds.sort((a, b) => a - b);
  ppmOnlyIds.sort((a, b) => a - b);
  nameDrift.sort((a, b) => a.marketId - b.marketId);

  return {
    zcachedCount: catalogs.markets.size,
    ppmCount: ppmById.size,
    matchedCount,
    managerOnlyIds,
    ppmOnlyIds,
    nameDrift,
    bitsetWords,
  };
}
