import { describe, expect, test } from "bun:test";
import domainProfileToml from "../design/domain.profile.toml" with { type: "toml" };
import {
  type GsliveProfileRule,
  MKT_BETBUILDER_SGP,
  MKT_CROSS_GAME_PARLAY,
  MKT_LIVE_IN_PLAY,
  MKT_MICRO_MARKET,
  MKT_NO_SHARP_ORACLE,
  MKT_PLAYER_PROP,
  decodeMarketClassMaskFlags,
  deriveMarketClassMask8,
  formatMarketClassMaskHex,
  matchGsliveProfileRule,
  matchesMarketClassMask,
} from "../src/lib/market_class_bits.ts";

describe("MarketClassMask8 bitmask", () => {
  test("derives, formats, decodes, and packs orthogonal 8-bit masks into Uint8Array", () => {
    const microNoOracle = deriveMarketClassMask8(
      false,
      1,
      1,
      false,
      true,
      false,
    );
    expect(microNoOracle).toBe(MKT_MICRO_MARKET | MKT_NO_SHARP_ORACLE);
    expect(microNoOracle).toBe(0x30);
    expect(formatMarketClassMaskHex(microNoOracle)).toBe("0x30");
    expect(decodeMarketClassMaskFlags(microNoOracle)).toEqual([
      "MKT_MICRO_MARKET",
      "MKT_NO_SHARP_ORACLE",
    ]);

    const liveBetBuilderProp = deriveMarketClassMask8(
      true,
      2,
      1,
      true,
      false,
      true,
    );
    expect(liveBetBuilderProp).toBe(
      MKT_LIVE_IN_PLAY | MKT_BETBUILDER_SGP | MKT_PLAYER_PROP,
    );
    expect(liveBetBuilderProp).toBe(0x0b);
    expect(formatMarketClassMaskHex(liveBetBuilderProp)).toBe("0x0b");
    expect(decodeMarketClassMaskFlags(liveBetBuilderProp)).toEqual([
      "MKT_LIVE_IN_PLAY",
      "MKT_BETBUILDER_SGP",
      "MKT_PLAYER_PROP",
    ]);

    const crossGameParlay = deriveMarketClassMask8(
      false,
      4,
      4,
      false,
      false,
      true,
    );
    expect(crossGameParlay).toBe(MKT_CROSS_GAME_PARLAY);
    expect(formatMarketClassMaskHex(crossGameParlay)).toBe("0x04");

    const stdProp = deriveMarketClassMask8(false, 1, 1, true, false, false);
    expect(stdProp).toBe(MKT_PLAYER_PROP | MKT_NO_SHARP_ORACLE);
    expect(formatMarketClassMaskHex(stdProp)).toBe("0x28");

    const packed = new Uint8Array(4);
    packed[0] = microNoOracle;
    packed[1] = liveBetBuilderProp;
    packed[2] = crossGameParlay;
    packed[3] = stdProp;
    expect(Array.from(packed)).toEqual([0x30, 0x0b, 0x04, 0x28]);

    expect(
      matchesMarketClassMask(
        microNoOracle,
        MKT_MICRO_MARKET | MKT_NO_SHARP_ORACLE,
        MKT_LIVE_IN_PLAY,
      ),
    ).toBe(true);
    expect(
      matchesMarketClassMask(
        microNoOracle | MKT_LIVE_IN_PLAY,
        MKT_MICRO_MARKET | MKT_NO_SHARP_ORACLE,
        MKT_LIVE_IN_PLAY,
      ),
    ).toBe(false);
  });

  test("design/domain.profile.toml partitions AF12 slices cleanly without overlap", () => {
    const profiles = domainProfileToml.gslive
      .profile as readonly GsliveProfileRule[];
    expect(profiles).toHaveLength(4);

    // 1. Live in-play sharp -> GSLIVE_INPLAY_SHARP (id=1)
    const liveMatch = matchGsliveProfileRule(profiles, {
      channel: "GSLIVE",
      marketClassMask: MKT_LIVE_IN_PLAY,
      ticketCount: 3,
      avgClvBps: 180,
    });
    expect(liveMatch?.id).toBe(1);
    expect(liveMatch?.code).toBe("GSLIVE_INPLAY_SHARP");
    expect(liveMatch?.delay_tier).toBe(1);

    // 2. AF12 19 pregame soccer micro-market tickets (0x30) -> GSLIVE_MICRO_MARKET_SNIPER (id=2)
    const microMask = deriveMarketClassMask8(false, 1, 1, false, true, false);
    const microMatch = matchGsliveProfileRule(profiles, {
      channel: "GSBUILDER",
      marketClassMask: microMask,
      ticketCount: 19,
      avgClvBps: 599,
    });
    expect(microMask).toBe(0x30);
    expect(microMatch?.id).toBe(2);
    expect(microMatch?.code).toBe("GSLIVE_MICRO_MARKET_SNIPER");
    expect(microMatch?.max_to_win_cents).toBe(15_000);

    // 3. AF12 NHL 2-leg SOG BetBuilder parlay (0x2a) -> GSLIVE_BETBUILDER_SGP (id=3)
    const sgpMask = deriveMarketClassMask8(false, 2, 1, true, false, false);
    const sgpMatch = matchGsliveProfileRule(profiles, {
      channel: "GSBUILDER",
      marketClassMask: sgpMask,
      ticketCount: 1,
      avgClvBps: 0,
    });
    expect(sgpMask).toBe(0x2a);
    expect(sgpMatch?.id).toBe(3);
    expect(sgpMatch?.code).toBe("GSLIVE_BETBUILDER_SGP");
    expect(sgpMatch?.delay_tier).toBe(2);

    // 4. AF12 NBA/NFL single player props (0x28) -> GSLIVE_STANDARD_PLAYER_PROP (id=4)
    const propMask = deriveMarketClassMask8(false, 1, 1, true, false, false);
    const propMatch = matchGsliveProfileRule(profiles, {
      channel: "GSBUILDER",
      marketClassMask: propMask,
      ticketCount: 7,
      avgClvBps: 15,
    });
    expect(propMask).toBe(0x28);
    expect(propMatch?.id).toBe(4);
    expect(propMatch?.code).toBe("GSLIVE_STANDARD_PLAYER_PROP");
    expect(propMatch?.delay_tier).toBe(3);

    // 5. Fantasy402 Internet cross-game round-robin (0x04) & ALERT sentinel (0x00) never match [gslive.profile]
    expect(
      matchGsliveProfileRule(profiles, {
        channel: "Internet",
        marketClassMask: MKT_CROSS_GAME_PARLAY,
      }),
    ).toBeNull();
    expect(
      matchGsliveProfileRule(profiles, {
        channel: "ALERT",
        marketClassMask: 0x00,
      }),
    ).toBeNull();
  });
});
