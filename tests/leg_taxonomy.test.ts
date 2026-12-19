import { describe, expect, test } from "bun:test";
import {
  buildCanonicalMarketEvent,
  deriveGameIdentifier,
  formatCanonicalMarketBucketKey,
  formatPeriodSpanKey,
  normalizeCanonicalPeriod,
  normalizeCanonicalSubject,
  normalizeMarketSide,
  normalizeMarketType,
  resolvePeriodSpanAndBasis,
  validateCanonicalMarketEvent,
} from "../lib/leg_taxonomy.ts";

describe("normalizeCanonicalPeriod", () => {
  test("maps missing and empty input to game", () => {
    expect(normalizeCanonicalPeriod(null)).toBe("game");
    expect(normalizeCanonicalPeriod(undefined)).toBe("game");
    expect(normalizeCanonicalPeriod("")).toBe("game");
  });

  test("maps the numeric period codes 0-6", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(normalizeCanonicalPeriod)).toEqual([
      "game",
      "1h",
      "2h",
      "1q",
      "2q",
      "3q",
      "4q",
    ]);
    expect(normalizeCanonicalPeriod(7)).toBe("game");
    expect(normalizeCanonicalPeriod(-1)).toBe("game");
  });

  test("maps the numeric strings the same way as the numbers", () => {
    expect(normalizeCanonicalPeriod("3")).toBe("1q");
    expect(normalizeCanonicalPeriod("6")).toBe("4q");
    expect(normalizeCanonicalPeriod("0")).toBe("game");
  });

  test("accepts the game and half vocabulary", () => {
    expect(normalizeCanonicalPeriod("FULL_GAME")).toBe("game");
    expect(normalizeCanonicalPeriod("fg")).toBe("game");
    expect(normalizeCanonicalPeriod("1st Half")).toBe("1h");
    expect(normalizeCanonicalPeriod("first half")).toBe("1h");
    expect(normalizeCanonicalPeriod("2nd half")).toBe("2h");
    expect(normalizeCanonicalPeriod("1H")).toBe("1h");
  });

  test("accepts both quarter spellings", () => {
    expect(normalizeCanonicalPeriod("1st quarter")).toBe("1q");
    expect(normalizeCanonicalPeriod("Q1")).toBe("1q");
    expect(normalizeCanonicalPeriod("2nd quarter")).toBe("2q");
    expect(normalizeCanonicalPeriod("3rd quarter")).toBe("3q");
    expect(normalizeCanonicalPeriod("4th quarter")).toBe("4q");
    expect(normalizeCanonicalPeriod("q4")).toBe("4q");
  });

  test("maps the live markers and falls back to game", () => {
    expect(normalizeCanonicalPeriod("0g")).toBe("live");
    expect(normalizeCanonicalPeriod("LIVE")).toBe("live");
    expect(normalizeCanonicalPeriod("in-play")).toBe("live");
    expect(normalizeCanonicalPeriod("banana")).toBe("game");
  });
});

describe("normalizeCanonicalSubject", () => {
  test("maps missing and blank input to UNKNOWN", () => {
    expect(normalizeCanonicalSubject(undefined)).toBe("UNKNOWN");
    expect(normalizeCanonicalSubject("")).toBe("UNKNOWN");
    expect(normalizeCanonicalSubject("   ")).toBe("UNKNOWN");
  });

  test("resolves the exact alias table", () => {
    expect(normalizeCanonicalSubject("NE")).toBe("NE");
    expect(normalizeCanonicalSubject("KC")).toBe("KC");
    expect(normalizeCanonicalSubject("ALA")).toBe("ALA");
    expect(normalizeCanonicalSubject("OSU")).toBe("OSU");
    expect(normalizeCanonicalSubject("NYJ")).toBe("NYJ");
    expect(normalizeCanonicalSubject("LAL")).toBe("LAL");
    expect(normalizeCanonicalSubject("BOS")).toBe("BOS");
    expect(normalizeCanonicalSubject("GSW")).toBe("GSW");
    expect(normalizeCanonicalSubject("DEN")).toBe("DEN");
    expect(normalizeCanonicalSubject("PHX")).toBe("PHX");
    expect(normalizeCanonicalSubject("MIL")).toBe("MIL");
    expect(normalizeCanonicalSubject("NYK")).toBe("NYK");
    expect(normalizeCanonicalSubject("DAL_NBA")).toBe("DAL_NBA");
    expect(normalizeCanonicalSubject("DAL")).toBe("DAL");
  });

  test("resolves full names by substring", () => {
    expect(normalizeCanonicalSubject("New England Patriots")).toBe("NE");
    expect(normalizeCanonicalSubject("Kansas City Chiefs")).toBe("KC");
    expect(normalizeCanonicalSubject("Golden State Warriors")).toBe("GSW");
    expect(normalizeCanonicalSubject("Phoenix Suns")).toBe("PHX");
    expect(normalizeCanonicalSubject("Dallas Mavericks")).toBe("DAL_NBA");
    expect(normalizeCanonicalSubject("Dallas Cowboys")).toBe("DAL");
    expect(normalizeCanonicalSubject("Sacramento Kings")).toBe("SAC_ST");
    expect(normalizeCanonicalSubject("UCF Knights")).toBe("UCF");
    expect(normalizeCanonicalSubject("Troy")).toBe("TROY");
    expect(normalizeCanonicalSubject("NY Jets")).toBe("NYJ");
  });

  test("is case-insensitive and uppercases the fallback with underscores", () => {
    expect(normalizeCanonicalSubject("tampa bay")).toBe("TAMPA_BAY");
    expect(normalizeCanonicalSubject("  tampa   bay  ")).toBe("TAMPA_BAY");
    expect(normalizeCanonicalSubject("unknown team")).toBe("UNKNOWN_TEAM");
    expect(normalizeCanonicalSubject("South Florida")).toBe("SOUTH_FLORIDA");
  });

  test("pins the cross-sport collisions the flat table carries", () => {
    // The rules are first-match-wins across sports; these are the collisions that survive.
    expect(normalizeCanonicalSubject("Boston College")).toBe("BOS");
    expect(normalizeCanonicalSubject("Denver Broncos")).toBe("DEN");
    expect(normalizeCanonicalSubject("Winnipeg Jets")).toBe("NYJ");
  });
});

describe("deriveGameIdentifier", () => {
  test("uppercases the family and sorts the subject pair", () => {
    expect(deriveGameIdentifier("cfb", "Troy", "Baylor")).toBe(
      "CFB:BAYLOR_VS_TROY",
    );
    expect(deriveGameIdentifier("cfb", "Baylor", "Troy")).toBe(
      "CFB:BAYLOR_VS_TROY",
    );
    expect(deriveGameIdentifier("nba", "boston celtics", "lakers")).toBe(
      "NBA:BOS_VS_LAL",
    );
  });

  test("uses OPP when no opponent is supplied", () => {
    expect(deriveGameIdentifier("nfl", "KC")).toBe("NFL:KC_VS_OPP");
  });

  test("normalizes both sides before pairing", () => {
    expect(deriveGameIdentifier("cfb", "baylor", "Baylor Bears")).toBe(
      "CFB:BAYLOR_VS_BAYLOR",
    );
    // A blank subject normalizes to UNKNOWN (not OPP, which means "no opponent supplied").
    expect(deriveGameIdentifier("nfl", "  ", "Tampa Bay")).toBe(
      "NFL:TAMPA_BAY_VS_UNKNOWN",
    );
  });
});

describe("open-world canonical market event model", () => {
  test("splits GAME into result, fulltime, and unspecified without guessing", () => {
    const incOt = resolvePeriodSpanAndBasis(
      "Game",
      "Hockey - Senators vs Sabres / Match (Including OT) / Point spread",
    );
    expect(incOt.periodSpan.kind).toBe("fulltime");
    expect(incOt.periodSpan.segments).toEqual(["reg", "ot", "so"]);
    expect(incOt.settlementBasis).toBe("fulltime");
    expect(formatPeriodSpanKey(incOt.periodSpan)).toBe("fulltime");

    const reg3Way = resolvePeriodSpanAndBasis(
      0,
      "C:HOCKEY - #NHL 3 Way Line - #Sabres vs Lightning - Draw +330 for Game",
    );
    expect(reg3Way.periodSpan.kind).toBe("result");
    expect(reg3Way.periodSpan.segments).toEqual(["reg"]);
    expect(reg3Way.settlementBasis).toBe("result");
    expect(formatPeriodSpanKey(reg3Way.periodSpan)).toBe("result");

    const plainGame = resolvePeriodSpanAndBasis(
      0,
      "Hockey #22 Sabres O 3.5 +100 - For Game",
    );
    expect(plainGame.periodSpan.kind).toBe("unspecified");
    expect(plainGame.periodSpan.segments).toEqual([]);
    expect(plainGame.settlementBasis).toBe("unspecified");
    expect(formatPeriodSpanKey(plainGame.periodSpan)).toBe("game_unspecified");

    expect(formatPeriodSpanKey(incOt.periodSpan)).not.toBe(
      formatPeriodSpanKey(reg3Way.periodSpan),
    );
    expect(formatPeriodSpanKey(plainGame.periodSpan)).not.toBe(
      formatPeriodSpanKey(incOt.periodSpan),
    );
    expect(formatPeriodSpanKey(plainGame.periodSpan)).not.toBe(
      formatPeriodSpanKey(reg3Way.periodSpan),
    );
  });

  test("maps partial spans to atomic segments and passes unknown tokens through", () => {
    expect(resolvePeriodSpanAndBasis("1st Half").periodSpan.segments).toEqual([
      "q1",
      "q2",
    ]);
    expect(resolvePeriodSpanAndBasis("2nd Half").periodSpan.segments).toEqual([
      "q3",
      "q4",
    ]);
    expect(resolvePeriodSpanAndBasis("1st Period").periodSpan.segments).toEqual(
      ["p1"],
    );
    expect(resolvePeriodSpanAndBasis("F5").periodSpan.segments).toEqual([
      "i1",
      "i2",
      "i3",
      "i4",
      "i5",
    ]);
    expect(resolvePeriodSpanAndBasis(3).periodSpan.segments).toEqual(["q1"]);

    const unknown = resolvePeriodSpanAndBasis("super_over");
    expect(unknown.periodSpan.kind).toBe("passthrough");
    expect(unknown.periodSpan.segments).toEqual(["super_over"]);
    expect(unknown.periodSpan.raw).toBe("super_over");
    expect(formatPeriodSpanKey(unknown.periodSpan)).toBe("super_over");
    expect(unknown.settlementBasis).toBe("unspecified");

    const numericUnknown = resolvePeriodSpanAndBasis(99);
    expect(numericUnknown.periodSpan.kind).toBe("passthrough");
    expect(numericUnknown.periodSpan.segments).toEqual(["99"]);
  });

  test("validates open-world events as passthrough rather than rejecting unknowns", () => {
    expect(normalizeMarketType("Team Total")).toBe("team_total");
    expect(normalizeMarketType("Winner (3 Way)")).toBe("3way_line");
    expect(normalizeMarketType("Asian Corners")).toBe("asian_corners");
    expect(normalizeMarketSide("Draw")).toBe("draw");
    expect(normalizeMarketSide("Sabres")).toBe("sabres");

    const known = buildCanonicalMarketEvent({
      marketType: "Team Total",
      period: "Game",
      contextText: "Hockey #22 Sabres O 3.5 +100 - For Game",
      line: 3.5,
      side: "O",
    });
    expect(known.validity.valid).toBe(true);
    expect(known.validity.mode).toBe("known");
    expect(known.validity.passthroughFields).toEqual([]);
    expect(formatCanonicalMarketBucketKey(known.event)).toBe(
      "team_total|game_unspecified|unspecified|over",
    );

    const openWorld = buildCanonicalMarketEvent({
      marketType: "Asian Corners",
      period: "extra_time_shootout",
      settlementBasis: "golden_goal",
      line: 9.5,
      side: "home_corners",
    });
    expect(openWorld.validity.valid).toBe(true);
    expect(openWorld.validity.mode).toBe("passthrough");
    expect(openWorld.validity.passthroughFields).toEqual([
      "marketType",
      "periodSpan",
      "settlementBasis",
      "side",
    ]);

    const invalid = validateCanonicalMarketEvent({
      marketType: "",
      periodSpan: { kind: "partial", segments: [] },
      settlementBasis: "period_only",
      line: Number.NaN,
      side: "over",
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.mode).toBe("invalid");
    expect(invalid.errors.length).toBeGreaterThanOrEqual(3);
  });
});
