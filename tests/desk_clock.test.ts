import { describe, expect, test } from "bun:test";

import { deskDateAddDays, deskDateOf, deskHourOf } from "../lib/desk_clock.ts";
import { defaultPendingDate } from "../lib/f402_pending_fetch.ts";

describe("desk clock", () => {
  test("resolves the desk date and hour independently of the host zone", () => {
    // 05:30Z is 00:30 CDT; 04:30Z is 23:30 CST the previous desk day.
    expect(deskDateOf(Date.parse("2026-03-14T05:30:00Z"))).toBe("2026-03-14");
    expect(deskHourOf(Date.parse("2026-03-14T05:30:00Z"))).toBe(0);
    expect(deskDateOf(Date.parse("2026-03-14T04:30:00Z"))).toBe("2026-03-13");
    expect(deskHourOf(Date.parse("2026-03-14T04:30:00Z"))).toBe(23);
    // 06:30Z is 00:30 CST after the fall-back; 05:30Z is 23:30 CDT the day before.
    expect(deskDateOf(Date.parse("2026-11-08T06:30:00Z"))).toBe("2026-11-08");
    expect(deskHourOf(Date.parse("2026-11-08T06:30:00Z"))).toBe(0);
    expect(deskDateOf(Date.parse("2026-11-08T05:30:00Z"))).toBe("2026-11-07");
    expect(deskHourOf(Date.parse("2026-11-08T05:30:00Z"))).toBe(23);
  });

  test("adds days on the calendar, not on the epoch", () => {
    expect(deskDateAddDays("2026-03-14", -6)).toBe("2026-03-08");
    expect(deskDateAddDays("2026-11-08", -6)).toBe("2026-11-02");
    expect(deskDateAddDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(deskDateAddDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(() => deskDateAddDays("2026-3-1", -1)).toThrow(RangeError);
    expect(() => deskDateAddDays("2026-03-01", 1.5)).toThrow(RangeError);
  });

  test("defaultPendingDate stays six desk days back across a DST transition", () => {
    // 00:30 CDT on 2026-03-14; `now - 6 * 86_400_000` lands at 23:30 CST on 2026-03-07,
    // one calendar day early, because the six days contain the spring-forward hour.
    expect(defaultPendingDate(new Date("2026-03-14T05:30:00Z"))).toBe(
      "2026-03-08",
    );
    expect(defaultPendingDate(new Date("2026-11-08T06:30:00Z"))).toBe(
      "2026-11-02",
    );
    expect(defaultPendingDate(new Date("2026-06-01T12:00:00Z"))).toBe(
      "2026-05-26",
    );
  });
});
