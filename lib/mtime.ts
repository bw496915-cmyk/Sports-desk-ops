/**
 * @file mtime.ts
 * @description Age math for filesystem timestamps shared by freshness checks.
 *
 * `bun test` runs in UTC by default (`TZ` overrides it, and `process.env.TZ` may be
 * reassigned at runtime), but that only changes wall-clock formatting: the epoch
 * milliseconds compared here are time-zone independent.
 */

/**
 * A timestamp this far ahead of the clock is skew, not a file that was just written.
 * One minute tolerates a small NTP correction without hiding a real clock problem.
 */
export const FUTURE_MTIME_TOLERANCE_MS = 60_000;

/** Elapsed milliseconds, clamped at 0 so a future timestamp never reads as an age. */
export function ageMs(nowMs: number, thenMs: number): number {
  // A non-finite value has no age; 0 keeps arithmetic out of NaN.
  if (!Number.isFinite(nowMs) || !Number.isFinite(thenMs)) return 0;
  return Math.max(0, nowMs - thenMs);
}

/**
 * True when `thenMs` is far enough in the future that "age 0" would be a lie.
 * Callers report skew (stale / alert) instead of freshness. A non-finite value
 * cannot be shown to be in the past, so it counts as skew and fails closed.
 */
export function isFutureTimestamp(nowMs: number, thenMs: number): boolean {
  if (!Number.isFinite(nowMs) || !Number.isFinite(thenMs)) return true;
  return thenMs - nowMs > FUTURE_MTIME_TOLERANCE_MS;
}
