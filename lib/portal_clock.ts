/**
 * @file lib/portal_clock.ts
 * @description The single reading of the Fantasy402 "portal clock".
 *
 * The portal's timestamps (`InsertDateTime`, `AccessDateTime`, `logTime`, `acceptTime`,
 * `placedAtUtc`, the pending `acceptedAt`) carry no zone. They are wall-clock strings written in
 * `America/New_York`; reading one as UTC is ~5 h early, as the desk's Central clock ~56 min in the
 * future (measured 2026-11-04).
 *
 * This module is the only place that turns such a string into an instant, so the three consumers
 * cannot drift apart:
 *
 *  - `lib/bet_flags.ts` `portalIso()` — rule engine, customer profile, wagers snapshot;
 *  - `lib/watchlist_signal_engine.ts` — ticker and pending activity;
 *  - `lib/f402_bet_ticker_delta.ts` / `lib/f402_weblog.ts` — ticker snapshot and weblog rollup.
 *
 * The conversion is `Temporal` (built into Bun, no flag): a bare wall clock becomes a
 * `PlainDateTime`, and `toZonedDateTime(PORTAL_TIME_ZONE)` applies the IANA rules, including the
 * spring-forward gap (02:30 → 07:30Z) and the fall-back fold (01:30 → 05:30Z).
 *
 * Two parses are exported on purpose. `portalEpochMs` is lenient (an unrecognised string falls
 * through to `Date.parse`, which is host-local), `portalEpochMsStrict` rejects it with `NaN`. A
 * string that *is* a wall clock but not a real one (`2026-02-31`, `24:00:00`) is rejected by both:
 * `Date.parse` normalizes it to a different day (measured 2026-12-05: `2026-02-31 10:00` became
 * 2026-03-03), which would invent an instant rather than report a malformed payload.
 */

/** The portal's wall-clock zone. */
export const PORTAL_TIME_ZONE = "America/New_York";

/** `Z` or `±HH:MM` / `±HHMM` at the end: the string already names an instant. */
const EXPLICIT_ZONE_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** `YYYY-MM-DD HH:mm[:ss[.fraction]]`, with `T` accepted as the separator. */
const WALL_CLOCK_RE =
  /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/;

/** An explicit-zone string as an instant; `null` when it does not name a valid one. */
function explicitZoneMs(text: string): number | null {
  if (!EXPLICIT_ZONE_RE.test(text)) return null;
  try {
    return Temporal.Instant.from(text.replace(" ", "T")).epochMilliseconds;
  } catch {
    // Keep the legacy acceptance of non-ISO offsets such as `+0200`.
    const parsed = Date.parse(text);
    return Number.isNaN(parsed) ? null : parsed;
  }
}

/** A bare portal wall clock in `PORTAL_TIME_ZONE`; `null` when it is not one. */
function wallClockMs(text: string): number | null {
  if (!WALL_CLOCK_RE.test(text)) return null;
  try {
    return Temporal.PlainDateTime.from(text.replace(" ", "T")).toZonedDateTime(
      PORTAL_TIME_ZONE,
    ).epochMilliseconds;
  } catch {
    // ignore: fail-closed fallback return (null) when the guarded operation throws
    return null;
  }
}

/**
 * Portal timestamp → epoch milliseconds, leniently. Explicit-zone strings are taken verbatim; a
 * bare wall clock is read in `PORTAL_TIME_ZONE`; anything else is left to `Date.parse` (host-local,
 * a legacy fallback). A wall-clock-shaped string that is not a real date or time returns `null`
 * instead of being normalized by `Date.parse`. `null` when the value is not a string either.
 */
export function portalEpochMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "") return null;
  const explicit = explicitZoneMs(text);
  if (explicit !== null) return explicit;
  const wall = wallClockMs(text);
  if (wall !== null) return wall;
  // `Date.parse("2026-02-31 10:00")` silently returns 2026-03-03, and `24:00` rolls into the next
  // day. That is a malformed payload, not an unrecognised format, so it does not get the fallback.
  if (WALL_CLOCK_RE.test(text)) return null;
  const fallback = Date.parse(text);
  return Number.isNaN(fallback) ? null : fallback;
}

/**
 * Portal timestamp → epoch milliseconds, strictly. Same zone rules as `portalEpochMs`, but a bare
 * wall clock is validated by `Temporal` instead of normalised and anything unparseable is `NaN`,
 * never a host-local guess.
 */
export function portalEpochMsStrict(value: string): number {
  const text = value.trim();
  if (text === "") return Number.NaN;
  const explicit = explicitZoneMs(text);
  if (explicit !== null) return explicit;
  return wallClockMs(text) ?? Number.NaN;
}

/** Portal timestamp → UTC ISO-8601, or `null`. */
export function portalIso(value: unknown): string | null {
  const ms = portalEpochMs(value);
  if (ms === null || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}
