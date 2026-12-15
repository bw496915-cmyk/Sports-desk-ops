import { describe, expect, test } from "bun:test";

import {
  domainProfiles,
  matchDomainProfiles,
  parseDomainProfiles,
} from "../lib/domain_profile.ts";
import {
  MKT_BETBUILDER_SGP,
  MKT_CROSS_GAME_PARLAY,
  MKT_LIVE_IN_PLAY,
  MKT_MICRO_MARKET,
  MKT_NO_SHARP_ORACLE,
  MKT_PLAYER_PROP,
  deriveMarketClassMask8,
  matchesMarketMask,
} from "../lib/market_class_bits.ts";

describe("deriveMarketClassMask8", () => {
  test("pregame single player prop without sharp oracle is 0x28", () => {
    expect(deriveMarketClassMask8(false, 1, 1, true, false, false)).toBe(0x28);
  });

  test("pregame single micro-market without sharp oracle is 0x30", () => {
    expect(deriveMarketClassMask8(false, 1, 1, false, true, false)).toBe(0x30);
  });

  test("same-game 2-leg player-prop parlay without oracle is 0x2a", () => {
    expect(deriveMarketClassMask8(false, 2, 1, true, false, false)).toBe(0x2a);
  });

  test("cross-game parlay with oracle is 0x04; live single is 0x01; plain single is 0x00", () => {
    expect(deriveMarketClassMask8(false, 4, 4, false, false, true)).toBe(
      MKT_CROSS_GAME_PARLAY,
    );
    expect(deriveMarketClassMask8(true, 1, 1, false, false, true)).toBe(
      MKT_LIVE_IN_PLAY,
    );
    expect(deriveMarketClassMask8(false, 1, 1, false, false, true)).toBe(0);
  });

  test("matchesMarketMask honours required and forbidden bits", () => {
    expect(matchesMarketMask(0x2a, MKT_BETBUILDER_SGP, 0)).toBe(true);
    expect(matchesMarketMask(0x2a, MKT_PLAYER_PROP, MKT_BETBUILDER_SGP)).toBe(
      false,
    );
    expect(
      matchesMarketMask(0x28, MKT_MICRO_MARKET | MKT_NO_SHARP_ORACLE, 0),
    ).toBe(false);
  });
});

describe("domain profiles (AF12 partitions)", () => {
  const codes = (mask: number, channel: string): string[] =>
    matchDomainProfiles(domainProfiles, mask, channel).map(
      (match) => `${match.section}:${match.profile.code}`,
    );

  test("loaded tables: 4 gslive + 2 f402 profiles", () => {
    expect(domainProfiles.gslive).toHaveLength(4);
    expect(domainProfiles.f402).toHaveLength(2);
  });

  test("19 soccer micro-market tickets (GSBUILDER, 0x30) match only GSLIVE_MICRO_MARKET_SNIPER", () => {
    expect(codes(MKT_MICRO_MARKET | MKT_NO_SHARP_ORACLE, "GSBUILDER")).toEqual([
      "gslive:GSLIVE_MICRO_MARKET_SNIPER",
    ]);
  });

  test("NHL 2-leg SOG SGP (GSBUILDER, 0x2a) matches only GSLIVE_BETBUILDER_SGP", () => {
    expect(
      codes(
        MKT_BETBUILDER_SGP | MKT_PLAYER_PROP | MKT_NO_SHARP_ORACLE,
        "GSBUILDER",
      ),
    ).toEqual(["gslive:GSLIVE_BETBUILDER_SGP"]);
  });

  test("7 NBA/NFL single player props (GSBUILDER, 0x28) match only GSLIVE_STANDARD_PLAYER_PROP", () => {
    expect(codes(MKT_PLAYER_PROP | MKT_NO_SHARP_ORACLE, "GSBUILDER")).toEqual([
      "gslive:GSLIVE_STANDARD_PLAYER_PROP",
    ]);
  });

  test("NFL round robins (INTERNET, 0x04) stay on the F402 bridge", () => {
    expect(codes(MKT_CROSS_GAME_PARLAY, "INTERNET")).toEqual([
      "f402:F402_REC_ROUND_ROBIN",
    ]);
    expect(codes(MKT_CROSS_GAME_PARLAY, "GSBUILDER")).toEqual([]);
  });

  test("ALERT sentinel (mask 0x00) matches only the sentinel profile", () => {
    expect(codes(0, "ALERT")).toEqual(["f402:F402_SENTINEL_MIRROR"]);
  });

  test("live player prop matches live profile first, then standard prop; channel case-insensitive", () => {
    expect(codes(MKT_LIVE_IN_PLAY | MKT_PLAYER_PROP, "gslive")).toEqual([
      "gslive:GSLIVE_INPLAY_SHARP",
      "gslive:GSLIVE_STANDARD_PLAYER_PROP",
    ]);
  });

  test("validation rejects overlapping masks, reserved bits, duplicate ids, empty channels", () => {
    const base = {
      id: 9,
      code: "GSLIVE_INPLAY_SHARP",
      priority: 1,
      channel_allow: ["GSLIVE"],
      required_market_mask: 1,
      forbidden_market_mask: 0,
      delay_tier: 1,
      action_flags: [],
    };
    const wrap = (profile: object) => ({ gslive: { profile: [profile] } });
    expect(() =>
      parseDomainProfiles(wrap({ ...base, forbidden_market_mask: 1 })),
    ).toThrow(/disjoint/u);
    expect(() =>
      parseDomainProfiles(wrap({ ...base, required_market_mask: 64 })),
    ).toThrow(/reserved bits/u);
    expect(() =>
      parseDomainProfiles(wrap({ ...base, channel_allow: [] })),
    ).toThrow(/channel_allow/u);
    expect(() =>
      parseDomainProfiles({ gslive: { profile: [base, base] } }),
    ).toThrow(/duplicate/u);
    expect(parseDomainProfiles(wrap(base)).gslive[0]?.code).toBe(
      "GSLIVE_INPLAY_SHARP",
    );
  });
});
