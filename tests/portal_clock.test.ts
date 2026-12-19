import { describe, expect, test } from "bun:test";

import {
  portalEpochMs,
  portalEpochMsStrict,
  portalIso,
  PORTAL_TIME_ZONE,
} from "../lib/portal_clock.ts";

describe("portal clock", () => {
  test("reads a bare wall clock in the portal zone, not the host zone", () => {
    expect(PORTAL_TIME_ZONE).toBe("America/New_York");
    expect(new Date(portalEpochMs("2026-06-01 00:00:00")!).toISOString()).toBe(
      "2026-06-01T04:00:00.000Z",
    );
    expect(new Date(portalEpochMs("2026-12-01 00:00:00")!).toISOString()).toBe(
      "2026-12-01T05:00:00.000Z",
    );
  });

  test("applies the IANA gaps and folds", () => {
    // 02:30 does not exist on 2026-03-08; the zone rules land it at 07:30Z.
    expect(new Date(portalEpochMs("2026-03-08 02:30:00")!).toISOString()).toBe(
      "2026-03-08T07:30:00.000Z",
    );
    // 01:30 happens twice on 2026-11-01; the earlier (EDT) instant is chosen.
    expect(new Date(portalEpochMs("2026-11-01 01:30:00")!).toISOString()).toBe(
      "2026-11-01T05:30:00.000Z",
    );
  });

  test("keeps an explicit zone verbatim", () => {
    expect(portalEpochMs("2026-01-01T00:00:00Z")).toBe(
      Date.parse("2026-01-01T00:00:00Z"),
    );
    expect(portalEpochMs("2026-01-01 00:00:00+0200")).toBe(
      Date.parse("2026-01-01T00:00:00+02:00"),
    );
    expect(portalEpochMsStrict("2026-01-01T00:00:00Z")).toBe(
      Date.parse("2026-01-01T00:00:00Z"),
    );
  });

  test("rejects an impossible calendar day instead of normalizing it", () => {
    // `Date.parse("2026-02-31 10:00:00")` returns 2026-03-03; the portal did not send March 3.
    for (const value of [
      "2026-02-31 10:00:00",
      "2026-04-31 10:00:00",
      "2026-01-01 24:00:00",
    ]) {
      expect(portalEpochMs(value), value).toBeNull();
      expect(portalEpochMsStrict(value), value).toBeNaN();
      expect(portalIso(value), value).toBeNull();
    }
  });

  test("still delegates a genuinely unrecognised format to Date.parse", () => {
    const legacy = "Mon, 01 Jun 2026 12:00:00 GMT";
    expect(portalEpochMs(legacy)).toBe(Date.parse(legacy));
    expect(portalEpochMsStrict(legacy)).toBeNaN();
  });

  test("returns null or NaN for non-strings, empty strings and garbage", () => {
    expect(portalEpochMs(null)).toBeNull();
    expect(portalEpochMs(42)).toBeNull();
    expect(portalEpochMs("")).toBeNull();
    expect(portalEpochMs("not a timestamp")).toBeNull();
    expect(portalEpochMsStrict("")).toBeNaN();
    expect(portalEpochMsStrict("not a timestamp")).toBeNaN();
  });
});
