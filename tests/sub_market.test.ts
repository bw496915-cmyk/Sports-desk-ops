import { describe, expect, test } from "bun:test";
import { parseBetMarket } from "../lib/bet_market_parse.ts";
import {
  CANONICAL_SUB_MARKETS,
  classifySubMarket,
  SubMarketClassifier,
  type SubMarket,
  type SubMarketFields,
} from "../lib/sub_market.ts";

describe("lib/sub_market.ts canonical SubMarket classification", () => {
  test("exports the exact six canonical sub-market values", () => {
    expect([...CANONICAL_SUB_MARKETS]).toEqual([
      "alt_line",
      "team_total",
      "player_prop",
      "game_prop",
      "period_line",
      "main_line",
    ]);
  });

  test("classifies player_prop via marketType, playerName, or description", () => {
    expect(
      SubMarketClassifier.classifyWithReason({ marketType: "player_prop" }),
    ).toEqual({
      subMarket: "player_prop",
      reason: "marketType:player_prop",
    });

    expect(
      SubMarketClassifier.classifyWithReason({
        marketType: "other",
        playerName: "Example Player",
      }),
    ).toEqual({
      subMarket: "player_prop",
      reason: "playerName:present",
    });

    expect(
      SubMarketClassifier.classifyWithReason({
        description: "Total Player Points Over 24.5 -115",
      }),
    ).toEqual({
      subMarket: "player_prop",
      reason: "description:player_prop",
    });
  });

  test("classifies team_total via marketType, F402 wagerType E, or description", () => {
    expect(
      SubMarketClassifier.classifyWithReason({ marketType: "team_total" }),
    ).toEqual({
      subMarket: "team_total",
      reason: "marketType:team_total",
    });

    expect(
      SubMarketClassifier.classifyWithReason({
        marketType: "total",
        wagerType: "E",
      }),
    ).toEqual({
      subMarket: "team_total",
      reason: "wagerType:E",
    });

    expect(
      SubMarketClassifier.classifyWithReason({
        marketType: "total",
        description: "Lakers Team Total Over 112.5 -110",
      }),
    ).toEqual({
      subMarket: "team_total",
      reason: "description:team_total",
    });
  });

  test("classifies game_prop via marketType prop/game_prop or game-prop description", () => {
    expect(
      SubMarketClassifier.classifyWithReason({ marketType: "prop" }),
    ).toEqual({
      subMarket: "game_prop",
      reason: "marketType:prop",
    });

    expect(
      SubMarketClassifier.classifyWithReason({ marketType: "game_prop" }),
    ).toEqual({
      subMarket: "game_prop",
      reason: "marketType:game_prop",
    });

    expect(
      SubMarketClassifier.classifyWithReason({
        marketType: "other",
        description: "Both Teams To Score Yes -115",
      }),
    ).toEqual({
      subMarket: "game_prop",
      reason: "description:game_prop",
    });
  });

  test("classifies alt_line via isAltLine, isAltSpreadRotation, 5000-series rotation, buyPoints, alt marketType, or description", () => {
    expect(
      SubMarketClassifier.classifyWithReason({
        marketType: "spread",
        isAltLine: true,
      }),
    ).toEqual({ subMarket: "alt_line", reason: "flag:isAltLine" });

    expect(
      SubMarketClassifier.classifyWithReason({
        marketType: "spread",
        isAltSpreadRotation: true,
      }),
    ).toEqual({ subMarket: "alt_line", reason: "flag:isAltSpreadRotation" });

    expect(
      SubMarketClassifier.classifyWithReason({
        marketType: "spread",
        rotationNumber: 5451,
      }),
    ).toEqual({ subMarket: "alt_line", reason: "rotation:5000_series" });

    expect(
      SubMarketClassifier.classifyWithReason({
        marketType: "spread",
        buyPoints: 0.5,
      }),
    ).toEqual({ subMarket: "alt_line", reason: "buyPoints:positive" });

    expect(
      SubMarketClassifier.classifyWithReason({ marketType: "ALT_SPREAD" }),
    ).toEqual({ subMarket: "alt_line", reason: "marketType:alt_spread" });

    expect(
      SubMarketClassifier.classifyWithReason({
        marketType: "spread",
        description: "NFL Chiefs -2.5 buying 0.5 -125",
      }),
    ).toEqual({ subMarket: "alt_line", reason: "description:alt_line" });
  });

  test("classifies period_line via period, periodLabel, numeric period > 0, or 1000..3999 rotation", () => {
    for (const period of [
      "1h",
      "2h",
      "1q",
      "2q",
      "3q",
      "4q",
      "1p",
      "2p",
      "3p",
      "p1",
      "f5",
      "inning",
      "set",
      "round",
      1,
      2,
      3,
    ]) {
      expect(classifySubMarket({ marketType: "spread", period })).toBe(
        "period_line",
      );
    }

    for (const periodLabel of [
      "1st Half",
      "2nd Half",
      "1st Quarter",
      "3rd Period",
      "1st 5 Innings",
      "2nd Set",
    ]) {
      expect(classifySubMarket({ marketType: "total", periodLabel })).toBe(
        "period_line",
      );
    }

    expect(
      SubMarketClassifier.classifyWithReason({
        marketType: "spread",
        rotationNumber: 1451,
      }),
    ).toEqual({
      subMarket: "period_line",
      reason: "rotation:period_derivative",
    });
    expect(classifySubMarket({ rotationNumber: 2451 })).toBe("period_line");
    expect(classifySubMarket({ rotationNumber: 3451 })).toBe("period_line");
  });

  test("classifies full-game main lines and live full-game markets as main_line", () => {
    for (const fields of [
      { marketType: "spread", period: "game", rotationNumber: 451 },
      { marketType: "total", periodLabel: "Game" },
      { marketType: "moneyline", period: 0, periodLabel: "" },
      { marketType: "spread", period: "live", rotationNumber: 9451 },
      { marketType: "spread", period: "full_game", buyPoints: 0 },
      { marketType: "moneyline", period: "reg" },
      {},
    ] satisfies readonly SubMarketFields[]) {
      expect(classifySubMarket(fields)).toBe("main_line");
    }
  });

  test("enforces documented precedence when multiple signals coexist", () => {
    // player_prop wins over period_line and alt_line
    expect(
      classifySubMarket({
        marketType: "player_prop",
        period: "1q",
        isAltLine: true,
      }),
    ).toBe("player_prop");

    // team_total wins over period_line and alt_line
    expect(
      classifySubMarket({
        marketType: "team_total",
        periodLabel: "1st Half",
        isAltLine: true,
      }),
    ).toBe("team_total");

    // game_prop wins over period_line
    expect(
      classifySubMarket({
        marketType: "prop",
        periodLabel: "1st Quarter",
      }),
    ).toBe("game_prop");

    // alt_line wins over period_line
    expect(
      classifySubMarket({
        marketType: "spread",
        periodLabel: "1st Half",
        isAltLine: true,
      }),
    ).toBe("alt_line");
  });

  test("integrates with parseBetMarket via SubMarketClassifier.fromParsedMarket and handles non-finite inputs safely", () => {
    const cases: readonly (readonly [string, SubMarket])[] = [
      [
        "Basketball - Lakers vs Celtics / Game / Point spread / Lakers -3.5 -110",
        "main_line",
      ],
      [
        "Basketball - Lakers vs Celtics / 1st Half / Point spread / Lakers -1.5 -110",
        "period_line",
      ],
      [
        "Basketball - Lakers vs Celtics / Game / Team Total / Lakers Over 112.5 -110",
        "team_total",
      ],
      [
        "Basketball - Lakers vs Celtics / Game / Player Prop / Guard Points Over 24.5 -115",
        "player_prop",
      ],
      [
        "Basketball - Lakers vs Celtics / Game / Prop / First Basket -110",
        "game_prop",
      ],
      [
        "Football - Chiefs vs Bills / Game / Point spread / Chiefs -2.5 buying 0.5 -125",
        "alt_line",
      ],
    ];

    for (const [desc, expected] of cases) {
      const parsed = parseBetMarket(desc);
      expect(SubMarketClassifier.fromParsedMarket(parsed).subMarket).toBe(
        expected,
      );
    }

    // Non-finite numbers and empty strings never throw
    expect(
      classifySubMarket({
        rotationNumber: Number.NaN,
        buyPoints: Number.POSITIVE_INFINITY,
        period: Number.NaN,
        marketType: null,
        periodLabel: null,
        description: null,
      }),
    ).toBe("main_line");
  });
});
