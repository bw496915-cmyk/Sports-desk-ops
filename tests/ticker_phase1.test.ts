/**
 * @file ticker_phase1.test.ts
 * @description Phase-1 facts+rules contract: generated corpus (one row per wire
 * code, multi-leg subtypes, sentinel twins, live markers, garbled prefixes)
 * because the persisted-card fixtures (n=46) are all single-leg pregame rows.
 * Properties asserted: exhaustiveness (every row routes somewhere), hard
 * single/multi separation under every rule layer, proven-league-only matching.
 */
import { describe, expect, test } from "bun:test";

import type { F402TickerRow } from "../lib/f402_ingest.ts";
import {
  cleanSportToken,
  deriveTickerFacts,
  periodLabelForRaws,
  structureMarketForFacts,
} from "../lib/ticker_facts.ts";
import {
  BUILTIN_ROUTE_KEYS,
  formatShadowRouteLine,
  isValidTopicSlug,
  routeTickerFacts,
  topicDisplayName,
  topicIconColorFor,
  validateTopicDisplayName,
  type TickerRulesConfig,
} from "../lib/ticker_rules.ts";

function row(partial: Partial<F402TickerRow>): F402TickerRow {
  return {
    login: "G440",
    customerId: "CUST1",
    agentId: "A1",
    agentLogin: "G4T",
    ticketWriter: "Internet",
    wagerNumber: "770000001",
    ticketNumber: "",
    wagerType: "S",
    shortDesc: "S.Basketball #658 Oral Roberts -6 -115 - For Game",
    insertedAt: "2026-12-15 10:00:00",
    vip: "0",
    amountWagered: 525000,
    toWinAmount: 500000,
    volumeAmount: 500000,
    ...partial,
  };
}

const SINGLE_SPREAD = row({});
const SINGLE_ML = row({
  wagerNumber: "770000002",
  wagerType: "M",
  shortDesc: "M.Basketball #658 Oral Roberts -115 - For Game",
});
const SINGLE_TOTAL = row({
  wagerNumber: "770000003",
  wagerType: "L",
  shortDesc: "L.Football #124 Giants/Seahawks U 40.5 -110 - For Game",
});
const SINGLE_TEAM_TOTAL = row({
  wagerNumber: "770000004",
  wagerType: "E",
  shortDesc: "E.Football #126 49ers U 13.5 -105 - For 2nd Half",
});
const SINGLE_PROP_GID = row({
  wagerNumber: "770000005",
  wagerType: "M",
  ticketWriter: "GSBUILDER",
  shortDesc:
    "M.G17162701Football - Pittsburgh Steelers vs Jacksonville Jaguars / Game / total player touchdowns / Trevor Lawrence Over 0.5 +500",
});
const SINGLE_PROP_CODE = row({
  wagerNumber: "770000006",
  wagerType: "C",
  shortDesc: "C.Football #101 Chiefs -110 - For Game",
});
const SINGLE_G = row({
  wagerNumber: "770000007",
  wagerType: "G",
  shortDesc: "S.Basketball #9658 Team -2 -110 - For Game (Live)",
});
const SINGLE_A = row({
  wagerNumber: "770000008",
  wagerType: "A",
  shortDesc: "S.Basketball #658 Oral Roberts -6 -115 - For Game",
});
const PARLAY_SGP = row({
  wagerNumber: "770000009",
  wagerType: "P",
  shortDesc:
    "P.Football #101 Chiefs -3 -110 - For Game Football #102 Eagles -115 - For Game",
});
const PARLAY_XGAME = row({
  wagerNumber: "770000010",
  wagerType: "P",
  shortDesc:
    "P.Football #1101 Chiefs -2.25 -110 - For 1st Half Basketball #523 Mavericks O 107.5 -115 - For Game",
});
const TEASER = row({
  wagerNumber: "770000011",
  wagerType: "T",
  shortDesc:
    "T.Football #101 Chiefs -2.25 -110 - For Game Football #103 Eagles +3 -115 - For Game",
});
const IF_BET = row({
  wagerNumber: "770000012",
  wagerType: "I",
  shortDesc:
    "I.Football #101 Chiefs -3 -110 - For Game Football #103 Eagles -115 - For Game",
});
const P_ONE_LEG = row({
  wagerNumber: "770000013",
  wagerType: "P",
  shortDesc: "S.Basketball #658 Oral Roberts -6 -115 - For Game",
});
const NO_LEGS = row({
  wagerNumber: "770000014",
  wagerType: "S",
  shortDesc: "",
});
const SENTINEL = row({
  wagerNumber: "770000015",
  ticketWriter: "ALERT",
  amountWagered: 0,
  toWinAmount: 0,
  volumeAmount: 0,
  vip: "VIP9",
});
const LEAGUE_PROVEN = row({
  wagerNumber: "770000016",
  shortDesc: "S.Football #101 NFL Chiefs -3 -110 - For Game",
});
const BIG_SINGLE = row({ wagerNumber: "770000017", amountWagered: 5_000_000 });
const BIG_PARLAY = row({
  wagerNumber: "770000018",
  wagerType: "P",
  amountWagered: 5_000_000,
  shortDesc:
    "P.Football #101 Chiefs -3 -110 - For Game Football #102 Eagles -115 - For Game",
});
const GARBLE_GUARD = row({
  wagerNumber: "770000019",
  shortDesc: "S.Golf #101 Player One -110 - For Game",
});

const CORPUS: readonly F402TickerRow[] = [
  SINGLE_SPREAD,
  SINGLE_ML,
  SINGLE_TOTAL,
  SINGLE_TEAM_TOTAL,
  SINGLE_PROP_GID,
  SINGLE_PROP_CODE,
  SINGLE_G,
  SINGLE_A,
  PARLAY_SGP,
  PARLAY_XGAME,
  TEASER,
  IF_BET,
  P_ONE_LEG,
  NO_LEGS,
  SENTINEL,
  LEAGUE_PROVEN,
  BIG_SINGLE,
  BIG_PARLAY,
  GARBLE_GUARD,
];

describe("ticker facts derivation", () => {
  test("single spread: family, subtype, sport, ROT parent pairing inputs", () => {
    const f = deriveTickerFacts(SINGLE_SPREAD);
    expect(f.structureFamily).toBe("single");
    expect(f.structureSubtype).toBe("spread");
    expect(f.sportCategories).toEqual(["Basketball"]);
    expect(f.legs[0]?.rotParent).toBe(658);
    expect(f.legs[0]?.eventKey).toBe("BASKETBALL:328");
    expect(f.provenLeagues).toEqual([]);
    expect(f.anyLeagueUnproven).toBe(true);
  });

  test("wire codes map to subtypes via bet_ticker_labels vocabulary", () => {
    expect(deriveTickerFacts(SINGLE_ML).structureSubtype).toBe("moneyline");
    expect(deriveTickerFacts(SINGLE_TOTAL).structureSubtype).toBe("total");
    expect(deriveTickerFacts(SINGLE_TEAM_TOTAL).structureSubtype).toBe(
      "team-total",
    );
    expect(deriveTickerFacts(SINGLE_PROP_CODE).structureSubtype).toBe("prop");
    expect(deriveTickerFacts(SINGLE_G).structureSubtype).toBe("live-manual");
    expect(deriveTickerFacts(SINGLE_A).structureSubtype).toBe("live-manual");
    expect(deriveTickerFacts(SINGLE_TOTAL).wireLabel).toBe("Total");
  });

  test("periodLabelForRaws dedupes, caps at 3 labels + overflow, bounds label length", () => {
    expect(periodLabelForRaws(["Game", "Game"])).toBe("Game");
    expect(periodLabelForRaws(["", "  "])).toBeNull();
    expect(
      periodLabelForRaws([
        "Game",
        "1st Half",
        "2nd Half",
        "1st Quarter",
        "Game",
      ]),
    ).toBe("Game, 1H, 2H +1");
    const long = periodLabelForRaws(["x".repeat(200)]);
    expect(long).not.toBeNull();
    expect(long!.length).toBeLessThanOrEqual(64);
  });

  test("structureMarketForFacts splits singles into structure+market; multi has no market", () => {
    expect(
      structureMarketForFacts(deriveTickerFacts(SINGLE_SPREAD)),
    ).toStrictEqual({
      structure: "single",
      market: "spread",
    });
    expect(
      structureMarketForFacts(deriveTickerFacts(SINGLE_PROP_CODE)),
    ).toStrictEqual({ structure: "single", market: "prop" });
    expect(
      structureMarketForFacts(deriveTickerFacts(PARLAY_SGP)),
    ).toStrictEqual({
      structure: "parlay",
      market: null,
    });
    expect(structureMarketForFacts(deriveTickerFacts(TEASER))).toStrictEqual({
      structure: "teaser",
      market: null,
    });
  });

  test("G-id prop row: prop subtype, propGameId EventRef, garbled sport repaired", () => {
    const f = deriveTickerFacts(SINGLE_PROP_GID);
    expect(f.structureFamily).toBe("single");
    expect(f.structureSubtype).toBe("prop");
    expect(f.sportCategories).toEqual(["Football"]);
    expect(f.legs[0]?.propGameId).toBe("17162701");
    expect(f.legs[0]?.eventRef.kind).toBe("prop-game");
    expect(f.legs[0]?.eventRef.id).toBe("G17162701");
  });

  test("cleanSportToken strips code/G prefixes without over-stripping", () => {
    expect(cleanSportToken("L.Football")).toBe("Football");
    expect(cleanSportToken("E.Football")).toBe("Football");
    expect(cleanSportToken("S.Basketball")).toBe("Basketball");
    expect(cleanSportToken("G17169135Hockey")).toBe("Hockey");
    expect(cleanSportToken("Golf")).toBe("Golf");
    expect(cleanSportToken("123")).toBe("123");
    expect(deriveTickerFacts(GARBLE_GUARD).sportCategories).toEqual(["Golf"]);
  });

  test("parlay SGP: away+home rotations pair into one event", () => {
    const f = deriveTickerFacts(PARLAY_SGP);
    expect(f.structureFamily).toBe("multi");
    expect(f.structureSubtype).toBe("parlay-sgp");
    expect(f.legs.map((l) => l.eventKey)).toEqual([
      "FOOTBALL:50",
      "FOOTBALL:50",
    ]);
  });

  test("parlay cross-game and teaser/if-bet subtypes", () => {
    expect(deriveTickerFacts(PARLAY_XGAME).structureSubtype).toBe(
      "parlay-xgame",
    );
    expect(deriveTickerFacts(TEASER).structureSubtype).toBe("teaser");
    expect(deriveTickerFacts(IF_BET).structureSubtype).toBe("if-bet");
    expect(deriveTickerFacts(TEASER).structureEvidence).toBe("code+legs");
  });

  test("anomalies resolve to unknown family, never singles by default", () => {
    const conflict = deriveTickerFacts(P_ONE_LEG);
    expect(conflict.structureFamily).toBe("unknown");
    expect(conflict.structureEvidence).toBe("conflict");
    const empty = deriveTickerFacts(NO_LEGS);
    expect(empty.structureFamily).toBe("unknown");
    expect(empty.legCount).toBe(0);
  });

  test("live text marker and rot kind are separate facts", () => {
    const f = deriveTickerFacts(SINGLE_G);
    expect(f.anyLiveText).toBe(true);
    expect(f.anyLiveRotKind).toBe(true);
    expect(f.legs[0]?.rotKind).toBe("LIVE_IN_PLAY");
    expect(f.legs[0]?.rotParent).toBe(658);
  });

  test("money stays wire cents; sentinel and vip normalization", () => {
    const f = deriveTickerFacts(SINGLE_SPREAD);
    expect(f.amountWageredCents).toBe(525000);
    expect(f.vipActive).toBe(false);
    const s = deriveTickerFacts(SENTINEL);
    expect(s.isSentinel).toBe(true);
    expect(s.vipActive).toBe(true);
    expect(s.channel).toBe("ALERT");
  });

  test("league token tier proves league; unproven stays sport-tier", () => {
    const proven = deriveTickerFacts(LEAGUE_PROVEN);
    expect(proven.provenLeagues).toContain("NFL");
    expect(proven.legs[0]?.leagueTier).toBe("token");
    expect(proven.anyLeagueUnproven).toBe(false);
  });
});

describe("ticker rules engine", () => {
  const plain: TickerRulesConfig = { bigThresholdCents: null };
  const bigCfg: TickerRulesConfig = { bigThresholdCents: 1_000_000 };

  test("structure defaults per wire code and subtype", () => {
    const route = (r: F402TickerRow, c: TickerRulesConfig = plain) =>
      routeTickerFacts(deriveTickerFacts(r), c).routeKey;
    expect(route(SINGLE_SPREAD)).toBe("single/spread");
    expect(route(SINGLE_ML)).toBe("single/moneyline");
    expect(route(SINGLE_TOTAL)).toBe("single/total");
    expect(route(SINGLE_TEAM_TOTAL)).toBe("single/team-total");
    expect(route(SINGLE_PROP_GID)).toBe("single/props");
    expect(route(PARLAY_SGP)).toBe("parlay/sgp");
    expect(route(PARLAY_XGAME)).toBe("parlay/xgame");
    expect(route(TEASER)).toBe("teaser");
    expect(route(IF_BET)).toBe("if-bet");
    expect(route(P_ONE_LEG)).toBe("unclassified");
    expect(route(NO_LEGS)).toBe("unclassified");
  });

  test("BIG routes per family, never across the boundary", () => {
    const route = (r: F402TickerRow) =>
      routeTickerFacts(deriveTickerFacts(r), bigCfg);
    expect(route(BIG_SINGLE).routeKey).toBe("big/singles");
    expect(route(BIG_PARLAY).routeKey).toBe("big/multi");
    expect(route(SENTINEL).routeKey).toBe("suppressed");
  });

  test("login override is family-scoped", () => {
    const cfg: TickerRulesConfig = {
      bigThresholdCents: null,
      loginOverrides: new Map([["G440", { single: "single/spread" }]]),
    };
    expect(routeTickerFacts(deriveTickerFacts(SINGLE_ML), cfg).routeKey).toBe(
      "single/spread",
    );
    // Parlay for the same login must NOT take the single override.
    expect(routeTickerFacts(deriveTickerFacts(PARLAY_SGP), cfg).routeKey).toBe(
      "parlay/sgp",
    );
  });

  test("unproven league never matches a league override", () => {
    const cfg: TickerRulesConfig = {
      bigThresholdCents: null,
      leagueOverrides: [
        {
          league: "NFL",
          single: "league/nfl-single",
          multi: "league/nfl-multi",
        },
        {
          league: "NBA",
          single: "league/nba-single",
          multi: "league/nba-multi",
        },
      ],
    };
    expect(
      routeTickerFacts(deriveTickerFacts(LEAGUE_PROVEN), cfg).routeKey,
    ).toBe("league/nfl-single");
    // Basketball single with no proven league must fall through to structure.
    expect(
      routeTickerFacts(deriveTickerFacts(SINGLE_SPREAD), cfg).routeKey,
    ).toBe("single/spread");
  });

  test("separation + exhaustiveness properties over the generated corpus", () => {
    const configs: TickerRulesConfig[] = [
      plain,
      bigCfg,
      {
        bigThresholdCents: 100_000,
        loginOverrides: new Map([
          ["G440", { single: "single/spread", multi: "parlay/sgp" }],
        ]),
        leagueOverrides: [
          {
            league: "NFL",
            single: "league/nfl-single",
            multi: "league/nfl-multi",
          },
        ],
      },
    ];
    for (const cfg of configs) {
      for (const r of CORPUS) {
        const facts = deriveTickerFacts(r);
        const d = routeTickerFacts(facts, cfg);
        expect(d.routeKey.length).toBeGreaterThan(0);
        if (facts.isSentinel) {
          expect(d.routeKey).toBe("suppressed");
        } else if (facts.structureFamily === "unknown") {
          expect(d.routeKey).toBe("unclassified");
        } else if (facts.structureFamily === "single") {
          expect(d.routeKey.startsWith("parlay/")).toBe(false);
          expect(d.routeKey).not.toBe("teaser");
          expect(d.routeKey).not.toBe("if-bet");
          expect(d.routeKey).not.toBe("big/multi");
        } else {
          expect(d.routeKey.startsWith("single/")).toBe(false);
          expect(d.routeKey).not.toBe("big/singles");
        }
      }
    }
  });

  test("shadow line carries route, key, cents, sentinel count", () => {
    const facts = deriveTickerFacts(SINGLE_SPREAD);
    const line = formatShadowRouteLine(
      facts,
      routeTickerFacts(facts, plain),
      3,
    );
    // JSON Lines: machine-stable across Bun versions (inspect punctuation
    // is not a contract). Parse it back and assert fields directly.
    expect(line.startsWith("route-shadow {")).toBe(true);
    const parsed = JSON.parse(line.slice("route-shadow ".length)) as Record<
      string,
      unknown
    >;
    expect(parsed.route).toBe("single/spread");
    expect(parsed.key).toContain("770000001");
    expect(parsed.amountCents).toBe(525000);
    expect(parsed.sentinelDistinct).toBe(3);
    expect(parsed.leagues).toBe("(unproven,sport-tier)");
    expect(parsed.vip).toBe(false);
  });
});

describe("topic display names", () => {
  test("every builtin RouteKey (plus ops) has a distinct display name within Telegram's 128-char topic limit", () => {
    const slugs = [...BUILTIN_ROUTE_KEYS, "ops"];
    const names = slugs.map((s) => topicDisplayName(s));
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name.length).toBeGreaterThan(0);
      expect(name.length).toBeLessThanOrEqual(128);
    }
    expect(topicDisplayName("ops")).toBe("Ops");
    expect(topicDisplayName("single/props")).toBe("Props");
    expect(topicDisplayName("single/live-manual")).toBe("Live & manual");
    // Unknown slugs fall back to themselves (ledger key == display).
    expect(topicDisplayName("custom/route")).toBe("custom/route");
  });

  test("slug grammar: lowercase kebab with at most one family separator", () => {
    for (const ok of [
      "single/props",
      "parlay/sgp",
      "big/multi",
      "teaser",
      "if-bet",
      "ops",
      "custom-route/x1",
    ]) {
      expect(isValidTopicSlug(ok), ok).toBe(true);
    }
    for (const bad of [
      "",
      "Single/Props",
      "single props",
      "single//props",
      "/leading",
      "trailing/",
      "single/",
      "a".repeat(65),
      "single/props/extra",
      "single_props",
    ]) {
      expect(isValidTopicSlug(bad), bad).toBe(false);
    }
    for (const slug of [...BUILTIN_ROUTE_KEYS, "ops"]) {
      expect(isValidTopicSlug(slug), slug).toBe(true);
    }
  });

  test("display-name validation: no slash, no controls, 1..128 trimmed", () => {
    expect(validateTopicDisplayName("  Props  ")).toBe("Props");
    expect(validateTopicDisplayName("Parlay · SGP")).toBe("Parlay · SGP");
    expect(() => validateTopicDisplayName("Live / manual")).toThrow(
      /must not contain "\/"/u,
    );
    expect(() => validateTopicDisplayName("")).toThrow(/non-empty/);
    expect(() => validateTopicDisplayName("x".repeat(129))).toThrow(/128/);
    expect(() => validateTopicDisplayName("bad\u0001name")).toThrow(/control/);
    // Every shipped display name passes its own standard.
    for (const slug of [...BUILTIN_ROUTE_KEYS, "ops"]) {
      expect(validateTopicDisplayName(topicDisplayName(slug))).toBe(
        topicDisplayName(slug),
      );
    }
  });

  test("icon color encodes family: single=blue parlay=violet big=red ops=green", () => {
    expect(topicIconColorFor("single/props")).toBe(7322096);
    expect(topicIconColorFor("single/spread")).toBe(7322096);
    expect(topicIconColorFor("parlay/sgp")).toBe(13338331);
    expect(topicIconColorFor("parlay/xgame")).toBe(13338331);
    expect(topicIconColorFor("big/singles")).toBe(16478047);
    expect(topicIconColorFor("big/multi")).toBe(16478047);
    expect(topicIconColorFor("teaser")).toBe(16766590);
    expect(topicIconColorFor("if-bet")).toBe(16766590);
    expect(topicIconColorFor("unclassified")).toBe(16749490);
    expect(topicIconColorFor("ops")).toBe(9367192);
    // Custom slugs fall back to the deterministic hash palette.
    const custom = topicIconColorFor("custom/route");
    expect([
      7322096, 16766590, 13338331, 9367192, 16749490, 16478047,
    ]).toContain(custom);
    expect(topicIconColorFor("custom/route")).toBe(custom);
  });
});
