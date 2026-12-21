/**
 * @file src/reporting/gslive/market-catalog.ts
 * @description Pure, fail-honest enrichment of GSLive per-`marketId` breakdown
 * rows against real Pandora / PPM `wagerTypes` wire catalogs and the 9-codec
 * resolver in `lib/ppm_market_codec.ts`.
 *
 * Strictly isolated from `F402*` and zero runtime/Bun/Node dependencies so it
 * compiles cleanly inside `scripts/compile_binary.ts` hardened binaries.
 * Never fabricates names or codecs: non-numeric, `UNASSIGNED`, destroyed
 * (`tp === -1`), and unmapped IDs are surfaced explicitly in coverage counts.
 */

import {
  PPM_MARKET_CATEGORY_NAMES,
  resolvePpmMarketCodec,
  type PpmMarketCategoryName,
  type PpmMarketCodec,
} from "../../../lib/ppm_market_codec.ts";
import { parsePpmWagerTypeCatalog } from "../../../lib/ppm_market_shape.ts";
import {
  GSLIVE_UNASSIGNED_MARKET_ID,
  type GSLiveMarketBreakdownRow,
  type GSLiveMarketBreakdownSummary,
  type GSLiveMarketKey,
} from "./player-report.ts";

export type GSLiveMarketCatalogStatus =
  | "resolved"
  | "unknown_codec"
  | "destroyed"
  | "uncataloged_hardcoded"
  | "unassigned"
  | "non_numeric";

export interface GSLivePpmMarketMeta {
  readonly numericMarketId: number;
  readonly name: string | null;
  readonly shortName: string | null;
  readonly mcId: number | null;
  readonly category: PpmMarketCategoryName | null;
  readonly tp: number | null;
  readonly resolvedTp: number | null;
  readonly codec: PpmMarketCodec;
  readonly isDestroyed: boolean;
  readonly isLineKeyedCodec: boolean;
  readonly isStandardLineMarket: boolean;
}

export interface GSLiveEnrichedMarketBreakdownRow extends GSLiveMarketBreakdownRow {
  readonly status: GSLiveMarketCatalogStatus;
  readonly numericMarketId: number | null;
  readonly marketName: string | null;
  readonly shortName: string | null;
  readonly category: PpmMarketCategoryName | null;
  readonly codec: PpmMarketCodec | null;
  readonly resolvedTp: number | null;
  readonly isDestroyed: boolean;
  readonly isLineKeyedCodec: boolean;
  readonly isStandardLineMarket: boolean;
}

export interface GSLiveMarketCatalogCoverage {
  readonly totalMarkets: number;
  readonly resolvedCount: number;
  readonly uncatalogedHardcodedCount: number;
  readonly unknownCodecCount: number;
  readonly destroyedCount: number;
  readonly unassignedCount: number;
  readonly nonNumericCount: number;
  /** Fraction of breakdown markets with a known non-destroyed codec (`0..1`). */
  readonly resolvedRatio: number;
  readonly unresolvedMarketIds: readonly GSLiveMarketKey[];
}

export interface GSLiveEnrichedMarketBreakdownSummary extends Omit<
  GSLiveMarketBreakdownSummary,
  "markets"
> {
  readonly markets: readonly GSLiveEnrichedMarketBreakdownRow[];
  readonly catalogCoverage: GSLiveMarketCatalogCoverage;
}

const POSITIVE_INT_RE = /^[1-9]\d*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

const CATEGORY_NAME_BY_MC_ID: Readonly<Record<number, PpmMarketCategoryName>> =
  PPM_MARKET_CATEGORY_NAMES;

function readOptionalCategory(value: unknown): {
  mcId: number | null;
  category: PpmMarketCategoryName | null;
} {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return { mcId: null, category: null };
  }
  const category = CATEGORY_NAME_BY_MC_ID[value] ?? null;
  return { mcId: value, category };
}

export class GSLiveMarketCatalog {
  /**
   * Build a read-only `Map<numericMarketId, GSLivePpmMarketMeta>` from a raw
   * Pandora / PPM `wagerTypes` wire object (e.g. `prematchWagerTypes`,
   * `liveWagerTypes`, or `event-210767261.probe.json`'s `wagerTypes`).
   */
  static fromWireCatalog(
    rawWagerTypes: Readonly<Record<string, unknown>>,
  ): ReadonlyMap<number, GSLivePpmMarketMeta> {
    const parsedCatalog = parsePpmWagerTypeCatalog(rawWagerTypes);
    const out = new Map<number, GSLivePpmMarketMeta>();

    for (const [numericMarketId, entry] of parsedCatalog) {
      const rawEntry = rawWagerTypes[String(numericMarketId)];
      const rawObj = isPlainObject(rawEntry) ? rawEntry : null;
      const { mcId, category } = readOptionalCategory(rawObj?.mcId);
      const resolved = resolvePpmMarketCodec(numericMarketId, entry);

      out.set(numericMarketId, {
        numericMarketId,
        name: readOptionalString(rawObj?.n),
        shortName: readOptionalString(rawObj?.sn),
        mcId,
        category,
        tp: entry.tp ?? null,
        resolvedTp: resolved.resolvedTp,
        codec: resolved.codec,
        isDestroyed: resolved.isDestroyed,
        isLineKeyedCodec: resolved.isLineKeyedCodec,
        isStandardLineMarket: resolved.isStandardLineMarket,
      });
    }

    return out;
  }

  /**
   * Enrich one breakdown row against an optional PPM catalog map and the
   * 278 hardcoded base codecs in `lib/ppm_market_codec.ts`.
   * Preserves all signed integer-cent fields untouched.
   */
  static enrichRow(
    row: GSLiveMarketBreakdownRow,
    catalog: ReadonlyMap<number, GSLivePpmMarketMeta>,
  ): GSLiveEnrichedMarketBreakdownRow {
    if (row.marketId === GSLIVE_UNASSIGNED_MARKET_ID) {
      return {
        ...row,
        status: "unassigned",
        numericMarketId: null,
        marketName: null,
        shortName: null,
        category: null,
        codec: null,
        resolvedTp: null,
        isDestroyed: false,
        isLineKeyedCodec: false,
        isStandardLineMarket: false,
      };
    }

    if (!POSITIVE_INT_RE.test(row.marketId)) {
      return {
        ...row,
        status: "non_numeric",
        numericMarketId: null,
        marketName: null,
        shortName: null,
        category: null,
        codec: null,
        resolvedTp: null,
        isDestroyed: false,
        isLineKeyedCodec: false,
        isStandardLineMarket: false,
      };
    }

    const numericMarketId = Number(row.marketId);
    if (!Number.isSafeInteger(numericMarketId)) {
      return {
        ...row,
        status: "non_numeric",
        numericMarketId: null,
        marketName: null,
        shortName: null,
        category: null,
        codec: null,
        resolvedTp: null,
        isDestroyed: false,
        isLineKeyedCodec: false,
        isStandardLineMarket: false,
      };
    }

    const meta = catalog.get(numericMarketId);
    if (meta !== undefined) {
      const status: GSLiveMarketCatalogStatus = meta.isDestroyed
        ? "destroyed"
        : meta.codec === "unknown"
          ? "unknown_codec"
          : "resolved";
      return {
        ...row,
        status,
        numericMarketId,
        marketName: meta.name,
        shortName: meta.shortName,
        category: meta.category,
        codec: meta.codec,
        resolvedTp: meta.resolvedTp,
        isDestroyed: meta.isDestroyed,
        isLineKeyedCodec: meta.isLineKeyedCodec,
        isStandardLineMarket: meta.isStandardLineMarket,
      };
    }

    // Fallback: check the 278 hardcoded base codecs when absent from the wire catalog
    const fallback = resolvePpmMarketCodec(numericMarketId);
    if (fallback.codec !== "unknown") {
      return {
        ...row,
        status: "uncataloged_hardcoded",
        numericMarketId,
        marketName: null,
        shortName: null,
        category: null,
        codec: fallback.codec,
        resolvedTp: fallback.resolvedTp,
        isDestroyed: fallback.isDestroyed,
        isLineKeyedCodec: fallback.isLineKeyedCodec,
        isStandardLineMarket: fallback.isStandardLineMarket,
      };
    }

    return {
      ...row,
      status: "unknown_codec",
      numericMarketId,
      marketName: null,
      shortName: null,
      category: null,
      codec: "unknown",
      resolvedTp: fallback.resolvedTp,
      isDestroyed: fallback.isDestroyed,
      isLineKeyedCodec: false,
      isStandardLineMarket: false,
    };
  }

  /**
   * Enrich an entire `GSLiveMarketBreakdownSummary` with real PPM metadata
   * and return explicit fail-honest catalog coverage metrics.
   */
  static enrichBreakdown(
    summary: GSLiveMarketBreakdownSummary,
    catalog: ReadonlyMap<number, GSLivePpmMarketMeta>,
  ): GSLiveEnrichedMarketBreakdownSummary {
    let resolvedCount = 0;
    let uncatalogedHardcodedCount = 0;
    let unknownCodecCount = 0;
    let destroyedCount = 0;
    let unassignedCount = 0;
    let nonNumericCount = 0;
    const unresolvedMarketIds: GSLiveMarketKey[] = [];

    const markets = summary.markets.map((row) => {
      const enriched = GSLiveMarketCatalog.enrichRow(row, catalog);
      switch (enriched.status) {
        case "resolved":
          resolvedCount += 1;
          break;
        case "uncataloged_hardcoded":
          uncatalogedHardcodedCount += 1;
          break;
        case "unknown_codec":
          unknownCodecCount += 1;
          unresolvedMarketIds.push(row.marketId);
          break;
        case "destroyed":
          destroyedCount += 1;
          unresolvedMarketIds.push(row.marketId);
          break;
        case "unassigned":
          unassignedCount += 1;
          unresolvedMarketIds.push(row.marketId);
          break;
        case "non_numeric":
          nonNumericCount += 1;
          unresolvedMarketIds.push(row.marketId);
          break;
      }
      return enriched;
    });

    const totalMarkets = markets.length;
    const usableCount = resolvedCount + uncatalogedHardcodedCount;

    return {
      ...summary,
      markets,
      catalogCoverage: {
        totalMarkets,
        resolvedCount,
        uncatalogedHardcodedCount,
        unknownCodecCount,
        destroyedCount,
        unassignedCount,
        nonNumericCount,
        resolvedRatio: totalMarkets === 0 ? 0 : usableCount / totalMarkets,
        unresolvedMarketIds,
      },
    };
  }
}

export function buildGSLivePpmMarketCatalog(
  rawWagerTypes: Readonly<Record<string, unknown>>,
): ReadonlyMap<number, GSLivePpmMarketMeta> {
  return GSLiveMarketCatalog.fromWireCatalog(rawWagerTypes);
}

export function enrichMarketBreakdownWithPpm(
  summary: GSLiveMarketBreakdownSummary,
  catalog: ReadonlyMap<number, GSLivePpmMarketMeta>,
): GSLiveEnrichedMarketBreakdownSummary {
  return GSLiveMarketCatalog.enrichBreakdown(summary, catalog);
}
