/**
 * @file lib/ppm_market_shape.ts
 * @description Shared template-parent (`tp`) shape rules for Pandora / PPM markets.
 *
 * The Pandora `eventCoefficients.<eventId>` stream and HTTP `getUpdates`
 * bootstrap both format each market's `o` outcomes map by the wagerType's
 * template parent (`tp`), not by its `marketId`. Root templates (`5`, `6`, `7`,
 * `8`, `30`, ...) omit `tp` in `prematch.wagerTypes` / `live.wagerTypes` /
 * `eventsMetadata.wagertypes` because they are their own root; derivative
 * markets (`2373` Total Tackles -> `tp: 5`, `2377/2378` Team Total Tackles ->
 * `tp: 7/8`, `975` Cards Spread -> `tp: 6`, ...) carry `tp` explicitly.
 *
 * Zero runtime/Bun/Node dependencies so both Bun tooling (`lib/ppm_bootstrap.ts`)
 * and Cloudflare Workers (`workers/ppm-live-ticks/src/spandora_wire.ts`) share
 * one source of truth.
 */

/** Template-parent (`tp`) ids whose `o` map is keyed by line rather than selection id. */
export const PPM_LINE_KEYED_TP: ReadonlySet<number> = new Set([5, 6, 7, 8]);

export interface PpmWagerTypeEntry {
  readonly tp?: number | undefined;
  readonly mcId?: number | undefined;
  readonly bId?: number | undefined;
  readonly name?: string | undefined;
}

export type PpmWagerTypeCatalog = ReadonlyMap<number, PpmWagerTypeEntry>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns true strictly when `wagerType.tp` belongs to {@link PPM_LINE_KEYED_TP}.
 * Never falls back to a `marketId` allowlist.
 */
export function isLineKeyedMarket(
  wagerType: { readonly tp?: number | undefined } | null | undefined,
): boolean {
  return wagerType?.tp !== undefined && PPM_LINE_KEYED_TP.has(wagerType.tp);
}

/**
 * Parses a Pandora/PPM wagerType catalog object (`prematch.wagerTypes`,
 * `live.wagerTypes`, or `eventsMetadata.wagertypes`) into a `Map<marketId, entry>`.
 * Root template entries that omit `tp` on the wire resolve `tp = marketId`.
 */
export function parsePpmWagerTypeCatalog(
  payload: unknown,
): Map<number, PpmWagerTypeEntry> {
  const catalog = new Map<number, PpmWagerTypeEntry>();
  if (!isPlainObject(payload)) return catalog;

  for (const [key, raw] of Object.entries(payload)) {
    const marketId = Number(key);
    if (
      !Number.isSafeInteger(marketId) ||
      marketId <= 0 ||
      !isPlainObject(raw)
    ) {
      continue;
    }
    const tp =
      typeof raw.tp === "number" && Number.isSafeInteger(raw.tp)
        ? raw.tp
        : marketId;
    const mcId =
      typeof raw.mcId === "number" && Number.isSafeInteger(raw.mcId)
        ? raw.mcId
        : undefined;
    const bId =
      typeof raw.bId === "number" && Number.isSafeInteger(raw.bId)
        ? raw.bId
        : undefined;
    const trimmedName = typeof raw.n === "string" ? raw.n.trim() : "";
    const name = trimmedName.length > 0 ? trimmedName : undefined;

    catalog.set(marketId, {
      tp,
      ...(mcId !== undefined ? { mcId } : {}),
      ...(bId !== undefined ? { bId } : {}),
      ...(name !== undefined ? { name } : {}),
    });
  }

  return catalog;
}
