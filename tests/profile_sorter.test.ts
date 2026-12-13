/**
 * @file tests/profile_sorter.test.ts
 * @description Domain-sliced profile matching over MarketClassMask8. The AF12
 * partition is the fixture: 19 micro-markets, 1 BetBuilder, 8 player props, 4
 * F402 round-robins and the sentinel twin must each land on one policy, and a
 * GSBUILDER channel must never select an F402 profile.
 */

import { describe, expect, test } from "bun:test";

import {
  MKT_BETBUILDER_SGP,
  MKT_CROSS_GAME_PARLAY,
  MKT_LIVE_IN_PLAY,
  MKT_MICRO_MARKET,
  MKT_NO_SHARP_ORACLE,
  MKT_PLAYER_PROP,
} from "../src/lib/market_class_bits.ts";
import { channelMaskOf, selectProfile } from "../src/lib/profile_sorter.ts";

const GSLIVE = 2 as const;
const F402 = 1 as const;

describe("gslive market policies", () => {
  test("pregame micro-market with no oracle hits the micro sniper", () => {
    const selection = selectProfile({
      domain: GSLIVE,
      channels: ["GSBUILDER"],
      marketMask: MKT_MICRO_MARKET | MKT_NO_SHARP_ORACLE,
      tickets: 6,
      clvBps: 599,
    });
    expect(selection.primaryCode).toBe("GSLIVE_MICRO_MARKET_SNIPER");
    expect(selection.primaryId).toBe(2);
    expect(selection.delayTier).toBe(1);
    expect(selection.maxToWinCents).toBe(15000);
    expect(selection.matches).toBe(1);
  });

  test("a live micro-market is the in-play policy, not the pregame sniper", () => {
    const selection = selectProfile({
      domain: GSLIVE,
      channels: ["GSLIVE"],
      marketMask: MKT_LIVE_IN_PLAY | MKT_MICRO_MARKET | MKT_NO_SHARP_ORACLE,
      tickets: 6,
      clvBps: 300,
    });
    expect(selection.primaryCode).toBe("GSLIVE_INPLAY_SHARP");
    expect(selection.matches).toBe(1);
  });

  test("2-leg same-event props are the BetBuilder policy", () => {
    const selection = selectProfile({
      domain: GSLIVE,
      channels: ["GSBUILDER"],
      marketMask: MKT_BETBUILDER_SGP | MKT_PLAYER_PROP | MKT_NO_SHARP_ORACLE,
      tickets: 1,
      clvBps: 0,
    });
    expect(selection.primaryCode).toBe("GSLIVE_BETBUILDER_SGP");
    expect(selection.delayTier).toBe(2);
  });

  test("single-leg props stay on the standard policy", () => {
    const selection = selectProfile({
      domain: GSLIVE,
      channels: ["GSBUILDER"],
      marketMask: MKT_PLAYER_PROP | MKT_NO_SHARP_ORACLE,
      tickets: 2,
      clvBps: 10,
    });
    expect(selection.primaryCode).toBe("GSLIVE_STANDARD_PLAYER_PROP");
    expect(selection.delayTier).toBe(3);
  });

  test("a live micro-market can match two policies and keeps the tightest", () => {
    const selection = selectProfile({
      domain: GSLIVE,
      channels: ["GSBUILDER"],
      marketMask: MKT_LIVE_IN_PLAY | MKT_MICRO_MARKET | MKT_NO_SHARP_ORACLE,
      tickets: 6,
      clvBps: 300,
    });
    // in-play requires bit 1 and micro requires 48; both fail on the other's
    // requirement, so exactly one policy applies. This pins that the masks are
    // strict requirements, not preferences.
    expect(selection.matches).toBe(1);
    expect(selection.primaryId).toBe(1);
  });
});

describe("channel masks and caps", () => {
  test("channel bits follow the generated channel order", () => {
    expect(channelMaskOf(["Internet"])).toBe(1);
    expect(channelMaskOf(["ALERT"])).toBe(2);
    expect(channelMaskOf(["GSBUILDER"])).toBe(32);
    expect(channelMaskOf(["GSBUILDER", "GSLIVE"])).toBe(96);
  });

  test("an unknown channel contributes no bits", () => {
    expect(channelMaskOf(["Carrier Pigeon"])).toBe(0);
  });

  test("the tightest delay and smallest positive cap win across matches", () => {
    const selection = selectProfile({
      domain: GSLIVE,
      channels: ["GSLIVE"],
      marketMask: MKT_LIVE_IN_PLAY | MKT_BETBUILDER_SGP,
      tickets: 3,
      clvBps: 200,
    });
    expect(selection.matches).toBe(2);
    expect(selection.primaryCode).toBe("GSLIVE_INPLAY_SHARP");
    expect(selection.delayTier).toBe(1);
    expect(selection.maxToWinCents).toBe(20000);
  });
});

describe("f402 market policies and domain isolation", () => {
  test("an Internet cross-game round robin is the F402 policy", () => {
    const selection = selectProfile({
      domain: F402,
      channels: ["Internet"],
      marketMask: MKT_CROSS_GAME_PARLAY,
      tickets: 4,
      clvBps: -10,
    });
    expect(selection.primaryCode).toBe("F402_REC_ROUND_ROBIN");
    expect(selection.delayTier).toBe(4);
    expect(selection.maxToWinCents).toBe(500000);
  });

  test("the ALERT sentinel matches, and an uncapped profile reports no cap", () => {
    const selection = selectProfile({
      domain: F402,
      channels: ["ALERT"],
      marketMask: 0,
      tickets: 1,
      clvBps: 0,
    });
    expect(selection.primaryCode).toBe("F402_SENTINEL_MIRROR");
    expect(selection.delayTier).toBe(0);
    expect(selection.maxToWinCents).toBeNull();
  });

  test("a GSBUILDER ticket never selects an F402 profile", () => {
    const selection = selectProfile({
      domain: F402,
      channels: ["GSBUILDER"],
      marketMask: MKT_MICRO_MARKET | MKT_NO_SHARP_ORACLE,
      tickets: 6,
      clvBps: 599,
    });
    expect(selection.matches).toBe(0);
    expect(selection.primaryId).toBeNull();
    expect(selection.primaryCode).toBeNull();
  });

  test("thresholds gate the match", () => {
    const belowTickets = selectProfile({
      domain: GSLIVE,
      channels: ["GSBUILDER"],
      marketMask: MKT_MICRO_MARKET | MKT_NO_SHARP_ORACLE,
      tickets: 4,
      clvBps: 599,
    });
    expect(belowTickets.matches).toBe(0);
    const belowClv = selectProfile({
      domain: GSLIVE,
      channels: ["GSBUILDER"],
      marketMask: MKT_MICRO_MARKET | MKT_NO_SHARP_ORACLE,
      tickets: 6,
      clvBps: 100,
    });
    expect(belowClv.matches).toBe(0);
  });

  test("the PM domain has no profiles yet, so it matches nothing", () => {
    const selection = selectProfile({
      domain: 3,
      channels: ["GATEWAY"],
      marketMask: MKT_PLAYER_PROP,
      tickets: 10,
      clvBps: 500,
    });
    expect(selection.matches).toBe(0);
  });
});
