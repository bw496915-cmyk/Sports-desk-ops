/**
 * @file lib/image_limits.ts
 * @description Single source for the pixel cap shared by `Bun.Image` call sites.
 */

/** Longest edge accepted by `resize()` (`Bun.Image` rejects larger values). */
export const MAX_IMAGE_EDGE = 16_384;

/**
 * Default `maxPixels` guard: `16384 × 16384` (~1 GiB decoded at 4 B/px; up to ~5 GiB peak at
 * 20 B/px for a single very wide PNG row per `Bun.Image.ConstructorOptions.maxPixels`).
 */
export const DEFAULT_MAX_PIXELS = MAX_IMAGE_EDGE * MAX_IMAGE_EDGE;

/** Conservative cap for untrusted uploads: `4096 × 4096` (~64 MiB decoded, ~320 MiB worst-case PNG row). */
export const UNTRUSTED_MAX_PIXELS = 4_096 * 4_096;
