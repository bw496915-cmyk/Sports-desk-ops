import { describe, expect, test } from "bun:test";
import { widenTickerRow, type IncomingBetRecord } from "../lib/bet_flags.ts";
import { parseBetMarket, type ParsedMarket } from "../lib/bet_market_parse.ts";
import { betToVenueSignal } from "../lib/bet_venue_breakdown.ts";
import {
  F402_WAGER_TYPE_MAP,
  type F402ReportWagerTypeCode,
} from "../lib/combo_identity.ts";
import type { MarketKind as LegMarketKind } from "../lib/leg_taxonomy.ts";
import { classifyMarketLabel } from "../lib/market_type_registry.ts";
import { MarketVocabulary } from "../lib/market_vocabulary.ts";
import {
  kindFromF402Row,
  kindFromF402WagerType,
  kindFromPolymarketMarket,
} from "../lib/venue_market_kinds.ts";
import { describeWagerComposition } from "../lib/wager_composition.ts";

function makeIncomingBet(
  overrides: Partial<IncomingBetRecord> = {},
): IncomingBetRecord {
  const base = widenTickerRow(
    {
      Login: "ACCT_DEMO",
      WagerNumber: 1,
      AgentID: "AG_DEMO",
      AgentLogin: "AG_DEMO",
      TicketWriter: "GSLIVE",
      WagerType: "S",
      AmountWagered: 250,
      ToWinAmount: 227.27,
      InsertDateTime: "2026-11-05 16:00:00.000",
      ShortDesc:
        "Basketball - Lakers vs Celtics / Game / Point spread / Lakers -3.5 -110",
      VIP: "0",
    },
    { observedAt: "2026-11-05T16:01:00.000Z" },
  );
  if (base === null) {
    throw new Error("widenTickerRow returned null on fixture");
  }
  return {
    ...base,
    league: "NBA",
    eventLabel: "Lakers vs Celtics",
    periodLabel: "",
    marketType: "spread",
    side: "Lakers",
    line: -3.5,
    ...overrides,
  };
}

describe("MarketVocabulary byte-identical caller adoption (#747 stack)", () => {
  test("venue_market_kinds.kindFromF402WagerType is byte-identical across every F402 wager code and sentinel", () => {
    const legacyExpected: Record<F402ReportWagerTypeCode, LegMarketKind> = {
      S: "unknown",
      M: "moneyline",
      C: "unknown",
      T: "teaser",
      L: "total",
      E: "team_total",
      I: "unknown",
      P: "unknown",
      G: "unknown",
      A: "unknown",
    };

    for (const code of Object.keys(
      F402_WAGER_TYPE_MAP,
    ) as F402ReportWagerTypeCode[]) {
      expect(kindFromF402WagerType(code)).toBe(legacyExpected[code]);
      expect(kindFromF402WagerType(` ${code.toLowerCase()} `)).toBe(
        legacyExpected[code],
      );
    }

    for (const sentinel of ["", "  ", "Z", "UNKNOWN", null, undefined]) {
      expect(kindFromF402WagerType(sentinel)).toBe("unknown");
    }
  });

  test("venue_market_kinds label routing via MarketVocabulary.fromRegistryMarketId preserves every registry and non-canonical id", () => {
    const cases: readonly (readonly [string, LegMarketKind])[] = [
      ["Point spread", "spread"],
      ["Over/Under", "total"],
      ["Game Winner", "moneyline"],
      ["Lakers Team Total", "team_total"],
      ["Total Player Points", "player_prop"],
      ["Total Corners", "prop"],
      // Registry returns "futures" -> MarketVocabulary returns null -> caller keeps "unknown"
      ["To Win Championship", "unknown"],
      // Unmapped label -> "unknown"
      ["PREGAME", "unknown"],
      ["", "unknown"],
    ];

    for (const [label, expected] of cases) {
      expect(kindFromF402Row({ SubSport: label })).toBe(expected);
      expect(kindFromPolymarketMarket({ groupItemTitle: label })).toBe(
        expected,
      );
    }

    // Confirm why alert_performance.ts was NOT migrated: classifyMarketLabel emits "futures"
    // while MarketVocabulary.fromRegistryMarketId("futures") is null.
    expect(classifyMarketLabel("To Win Championship")).toBe("futures");
    expect(MarketVocabulary.fromRegistryMarketId("futures")).toBeNull();
  });

  test("wager_composition.describeWagerComposition emits byte-identical leg marketType via MarketVocabulary.fromBetMarketParseType", () => {
    const legDescriptions = [
      "Basketball - Lakers vs Celtics / Game / Point spread / Lakers -3.5 -110",
      "Basketball - Lakers vs Celtics / Game / Total / Over 224.5 -110",
      "Basketball - Lakers vs Celtics / Game / Moneyline / Lakers -145",
      "Basketball - Lakers vs Celtics / Game / Team Total / Lakers Over 112.5 -110",
      "Basketball - Lakers vs Celtics / Game / Player Prop / Guard Points Over 24.5 -115",
      "Basketball - Lakers vs Celtics / Game / Prop / First Basket -110",
      "Novelty / Unclassified / Special",
    ];

    for (const desc of legDescriptions) {
      const parsed = parseBetMarket(desc);
      const comp = describeWagerComposition(desc);
      expect(comp.legs).toHaveLength(1);
      expect(comp.legs[0]?.marketType).toBe(parsed.marketType);
      expect(comp.legs[0]?.marketType).toBe(
        MarketVocabulary.fromBetMarketParseType(parsed.marketType),
      );
    }

    const multi = describeWagerComposition(
      `${legDescriptions[0]} | ${legDescriptions[1]}`,
      2,
    );
    expect(multi.kind).toBe("same_game");
    expect(multi.legs.map((l) => l.marketType)).toEqual(["spread", "total"]);
  });

  test("bet_venue_breakdown.betToVenueSignal preserves byte-identical marketKind for every ParsedMarket marketType and keeps PERIOD_TOKEN for sets", () => {
    const now = new Date("2026-11-05T16:01:00.000Z");
    const allParseTypes: readonly ParsedMarket["marketType"][] = [
      "moneyline",
      "spread",
      "total",
      "team_total",
      "player_prop",
      "prop",
      "other",
    ];

    for (const mt of allParseTypes) {
      const res = betToVenueSignal(
        makeIncomingBet({
          marketType: mt,
          periodLabel: "",
          side: mt === "total" || mt === "team_total" ? "over" : "Lakers",
        }),
        { now },
      );
      expect(res.marketKind).toBe(mt);
      if (mt === "other" || mt === "prop") {
        expect(res.signal).toBeNull();
        expect(res.refusal).toContain("unsupported market for a venue join");
      } else {
        expect(res.signal?.marketKind).toBe(mt);
      }
    }

    // Period prefix composition stays byte-identical, including "1st set" -> "1s_moneyline"
    // (confirming PERIOD_TOKEN was deliberately NOT routed to MarketVocabulary's "set").
    const firstHalfSpread = betToVenueSignal(
      makeIncomingBet({ marketType: "spread", periodLabel: "1st Half" }),
      { now },
    );
    expect(firstHalfSpread.marketKind).toBe("1h_spread");

    const firstSetMl = betToVenueSignal(
      makeIncomingBet({ marketType: "moneyline", periodLabel: "1st Set" }),
      { now },
    );
    expect(firstSetMl.marketKind).toBe("1s_moneyline");
  });
});
