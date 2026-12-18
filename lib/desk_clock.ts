/**
 * @file lib/desk_clock.ts
 * @description The desk calendar (`America/Chicago`) in one place.
 *
 * Two jobs, both easy to get wrong:
 *
 *  - an instant → the desk date/hour, independent of the host zone;
 *  - a desk date → another desk date N days away, as **calendar** arithmetic.
 *
 * Subtracting `N * 86_400_000` from an instant and formatting the result is not calendar
 * arithmetic. Across a DST transition it can land on the previous date: `2026-03-14T04:30Z`
 * (00:30 EDT) minus six days formats as `2026-03-07`, while the desk date six days before
 * `2026-03-14` is `2026-03-08`. Use `deskDateAddDays` for day offsets.
 */

/** The desk's calendar zone. Schedules and daily artifacts are bucketed by this zone. */
export const DESK_TIME_ZONE = "America/Chicago";

const DESK_DATE_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: DESK_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const DESK_HOUR_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: DESK_TIME_ZONE,
  hourCycle: "h23",
  hour: "2-digit",
});

const DESK_TIMESTAMP_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: DESK_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const DESK_TIMESTAMP_ZONE_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: DESK_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  timeZoneName: "short",
});

const DESK_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** `YYYY-MM-DD` on the desk calendar for an instant. */
export function deskDateOf(instantMs: number): string {
  return DESK_DATE_FORMAT.format(new Date(instantMs));
}

/** `03/14/2026, 00:30:00` on the desk clock; `zoneName` appends the short zone (CDT/CST). */
export function deskTimestampOf(
  instantMs: number,
  options: { readonly zoneName?: boolean } = {},
): string {
  const formatter =
    options.zoneName === true
      ? DESK_TIMESTAMP_ZONE_FORMAT
      : DESK_TIMESTAMP_FORMAT;
  return formatter.format(new Date(instantMs));
}

/** Desk clock hour (`0..23`) for an instant. */
export function deskHourOf(instantMs: number): number {
  const parts = DESK_HOUR_FORMAT.formatToParts(new Date(instantMs));
  const hour = parts.find((part) => part.type === "hour")?.value;
  return hour === undefined ? Number.NaN : Number(hour);
}

/**
 * Shift a `YYYY-MM-DD` desk date by `days` on the calendar. Both endpoints are UTC midnights, so
 * month/year rollover works and DST cannot move the result by an hour or a day.
 */
export function deskDateAddDays(date: string, days: number): string {
  const match = DESK_DATE_PATTERN.exec(date.trim());
  if (match === null || !Number.isInteger(days)) {
    throw new RangeError(
      `deskDateAddDays: expected YYYY-MM-DD and an integer, got ${JSON.stringify(date)} + ${String(days)}`,
    );
  }
  const [, year = "", month = "", day = ""] = match;
  const shifted = new Date(
    Date.UTC(Number(year), Number(month) - 1, Number(day) + days),
  );
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}
