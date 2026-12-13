/**
 * @file tests/market_class_bits.test.ts
 * @description MarketClassMask8: what the bet is, independent of the channel that
 * carried it. The AF12 shapes are the cases that matter — 26 single-leg pregame
 * props arrived on GSBUILDER, so the vendor and the market must not collapse.
 */

import { describe, expect, test } from "bun:test";

import {
  MARKET_CLASS_MASK_ALL,
  MKT_BETBUILDER_SGP,
  MKT_CROSS_GAME_PARLAY,
  MKT_LIVE_IN_PLAY,
  MKT_MICRO_MARKET,
  MKT_NO_SHARP_ORACLE,
  MKT_PLAYER_PROP,
  deriveMarketClassMask8,
} from "../src/lib/market_class_bits.ts";

describe("market class bits", () => {
  test("bit values are the documented ones", () => {
    expect(MKT_LIVE_IN_PLAY).toBe(0x01);
    expect(MKT_BETBUILDER_SGP).toBe(0x02);
    expect(MKT_CROSS_GAME_PARLAY).toBe(0x04);
    expect(MKT_PLAYER_PROP).toBe(0x08);
    expect(MKT_MICRO_MARKET).toBe(0x10);
    expect(MKT_NO_SHARP_ORACLE).toBe(0x20);
    expect(MARKET_CLASS_MASK_ALL).toBe(0x3f);
  });

  test("AF12: pregame micro-market with no oracle is 0x30", () => {
    expect(deriveMarketClassMask8(false, 1, 1, false, true, false)).toBe(0x30);
  });

  test("AF12: 2-leg same-event player props are 0x2a, not 0x28", () => {
    expect(deriveMarketClassMask8(false, 2, 1, true, false, false)).toBe(0x2a);
    expect(deriveMarketClassMask8(false, 1, 1, true, false, false)).toBe(0x28);
  });

  test("AF12: cross-game round robin is 0x04 and not a BetBuilder", () => {
    expect(deriveMarketClassMask8(false, 4, 4, false, false, true)).toBe(0x04);
  });

  test("a ticket can be live + betbuilder + prop at once", () => {
    expect(deriveMarketClassMask8(true, 3, 1, true, false, true)).toBe(
      MKT_LIVE_IN_PLAY | MKT_BETBUILDER_SGP | MKT_PLAYER_PROP,
    );
  });

  test("a single-leg pregame straight with an oracle is 0x00", () => {
    expect(deriveMarketClassMask8(false, 1, 1, false, false, true)).toBe(0);
  });

  test("the mask never exceeds eight bits", () => {
    const mask = deriveMarketClassMask8(true, 9, 2, true, true, false);
    expect(mask).toBeLessThanOrEqual(0xff);
    expect(mask & ~MARKET_CLASS_MASK_ALL).toBe(0);
  });
});
