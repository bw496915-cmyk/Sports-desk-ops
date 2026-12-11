/**
 * @file tests/ppm_market_shape.test.ts
 * @description Unit tests for `lib/ppm_market_shape.ts` (tp-driven line-keyed market classification).
 */
import { describe, expect, test } from "bun:test";
import {
  isLineKeyedMarket,
  PPM_LINE_KEYED_TP,
  parsePpmWagerTypeCatalog,
} from "../lib/ppm_market_shape.ts";

const PROBE_FIXTURE_URL = new URL(
  "./fixtures/ppm/event-210767261.probe.json",
  import.meta.url,
);

interface ProbeFixture {
  readonly wagerTypes: Record<string, unknown>;
}

const PROBE_FIXTURE = (await Bun.file(
  PROBE_FIXTURE_URL,
).json()) as ProbeFixture;

describe("ppm_market_shape", () => {
  test("PPM_LINE_KEYED_TP contains only template parent ids 5, 6, 7, 8", () => {
    expect([...PPM_LINE_KEYED_TP].sort((a, b) => a - b)).toEqual([5, 6, 7, 8]);
  });

  test("isLineKeyedMarket matches tp 5, 6, 7, 8 and rejects non-line-keyed templates", () => {
    expect(isLineKeyedMarket({ tp: 5 })).toBe(true);
    expect(isLineKeyedMarket({ tp: 6 })).toBe(true);
    expect(isLineKeyedMarket({ tp: 7 })).toBe(true);
    expect(isLineKeyedMarket({ tp: 8 })).toBe(true);

    expect(isLineKeyedMarket({ tp: 30 })).toBe(false);
    expect(isLineKeyedMarket({ tp: 74 })).toBe(false);
    expect(isLineKeyedMarket({ tp: 99 })).toBe(false);
    expect(isLineKeyedMarket({ tp: 194 })).toBe(false);
    expect(isLineKeyedMarket({ tp: 196 })).toBe(false);
    expect(isLineKeyedMarket({ tp: 3 })).toBe(false);
    expect(isLineKeyedMarket({})).toBe(false);
    expect(isLineKeyedMarket(null)).toBe(false);
    expect(isLineKeyedMarket(undefined)).toBe(false);
  });

  test("parsePpmWagerTypeCatalog resolves root templates to self tp and preserves derivative tp", () => {
    const catalog = parsePpmWagerTypeCatalog(PROBE_FIXTURE.wagerTypes);

    // Root templates omit `tp` on the wire and resolve to tp = marketId
    expect(catalog.get(5)?.tp).toBe(5);
    expect(catalog.get(6)?.tp).toBe(6);
    expect(catalog.get(7)?.tp).toBe(7);
    expect(catalog.get(8)?.tp).toBe(8);
    expect(catalog.get(30)?.tp).toBe(30);
    expect(catalog.get(74)?.tp).toBe(74);
    expect(catalog.get(99)?.tp).toBe(99);
    expect(catalog.get(196)?.tp).toBe(196);
    expect(catalog.get(3)?.tp).toBe(3);

    // Derivative markets carry explicit `tp`
    expect(catalog.get(2373)?.tp).toBe(5);
    expect(catalog.get(2377)?.tp).toBe(7);
    expect(catalog.get(2378)?.tp).toBe(8);
    expect(catalog.get(975)?.tp).toBe(6);
    expect(catalog.get(32)?.tp).toBe(30);
    expect(catalog.get(194)?.tp).toBe(30);
    expect(catalog.get(1865)?.tp).toBe(74);
    expect(catalog.get(307)?.tp).toBe(99);
    expect(catalog.get(412)?.tp).toBe(196);

    // Absent marketIds have no catalog entry (zero allowlist fallback)
    expect(catalog.get(1)).toBeUndefined();
    expect(catalog.get(999999)).toBeUndefined();
    expect(isLineKeyedMarket(catalog.get(2373))).toBe(true);
    expect(isLineKeyedMarket(catalog.get(2377))).toBe(true);
    expect(isLineKeyedMarket(catalog.get(2378))).toBe(true);
    expect(isLineKeyedMarket(catalog.get(975))).toBe(true);
    expect(isLineKeyedMarket(catalog.get(32))).toBe(false);
    expect(isLineKeyedMarket(catalog.get(194))).toBe(false);
  });
});
