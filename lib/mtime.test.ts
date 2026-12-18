import { describe, expect, test } from "bun:test";

import {
  ageMs,
  FUTURE_MTIME_TOLERANCE_MS,
  isFutureTimestamp,
} from "./mtime.ts";

describe("mtime freshness math", () => {
  const now = Date.parse("2026-12-07T12:00:00.000Z");

  test("ageMs clamps a future timestamp to zero", () => {
    expect(ageMs(now, now + 5 * 60_000)).toBe(0);
    expect(ageMs(now, now - 90_000)).toBe(90_000);
  });

  test("isFutureTimestamp tolerates a minute of skew and nothing more", () => {
    expect(isFutureTimestamp(now, now + FUTURE_MTIME_TOLERANCE_MS)).toBe(false);
    expect(isFutureTimestamp(now, now + FUTURE_MTIME_TOLERANCE_MS + 1)).toBe(
      true,
    );
    expect(isFutureTimestamp(now, now - 1)).toBe(false);
  });

  test("a non-finite timestamp is never fresh", () => {
    // An unparseable or missing value must fail closed, not compare false.
    expect(isFutureTimestamp(now, Number.NaN)).toBe(true);
    expect(isFutureTimestamp(Number.NaN, now)).toBe(true);
    expect(ageMs(now, Number.NaN)).toBe(0);
  });

  // `bun test` runs in UTC unless TZ overrides it, and Bun can reassign TZ at runtime.
  // Epoch math must not care either way.
  test("results do not depend on the process time zone", () => {
    const saved = Bun.env.TZ;
    try {
      for (const tz of ["America/Chicago", "Asia/Tokyo", "UTC"]) {
        Bun.env.TZ = tz;
        expect(ageMs(now, now - 90_000)).toBe(90_000);
        expect(isFutureTimestamp(now, now + 120_000)).toBe(true);
      }
    } finally {
      if (saved === undefined) delete Bun.env.TZ;
      else Bun.env.TZ = saved;
    }
  });
});
