import { describe, expect, test } from "bun:test";
import {
  MARKET_KIND_TOTAL,
  MKT_CROSS_GAME_PARLAY,
  MKT_LIVE_IN_PLAY,
  MKT_REQUIRED_LIVE_XGAME,
  PERIOD_HALFTIME,
  SIDE_OVER,
  createHalftimeSurveillanceArena,
  evaluateCrossSportHalftimeTicket,
  type HalftimeSurveillanceArena,
} from "../packages/sportsdesk-ops/src/risk/halftime_xsport_parlay_rule.ts";
import {
  SPORT_NBA,
  SPORT_NFL,
} from "../packages/sportsdesk-ops/src/risk/leg_sport_consts.ts";
import {
  getSportCatalogCallCount,
  resetSportCatalogCallCount,
  setActiveSportCatalogLookup,
} from "../packages/sportsdesk-ops/src/risk/wager_leg_sport_catalog.ts";
import {
  CLASS_MASK_DERIVATION_VERSION,
  classMaskLegFromPersistedRow,
  deriveHalftimeMarketClassMask,
  type HalftimeClassMaskInput,
} from "../packages/sportsdesk-ops/src/risk/halftime_xsport_class_mask.ts";

// Hydrated ticket 772750714-1 / bridge 1093651667-1:
// placed 2026-12-14T02:52:11.810Z; wagerTypeCode P / betType Parlay;
// canonical persisted sport ids: NBA=SPORT_NBA(3), NFL=SPORT_NFL(2) (catalog event ids
// 210861191 / 197769761; event starts 02:00:00Z / 01:20:00Z; ticks observed at placement).
// The known-wrong ticket text (leg 2 BASKETBALL) is not an input to this reader at all.
const HYDRATED_CLASS_INPUT: HalftimeClassMaskInput = {
  placedAtMs: 1_797_216_731_810,
  wagerTypeCode: "P",
  betType: "Parlay",
  legs: [
    {
      eventId: 210861191,
      sportId: SPORT_NBA,
      sportResolutionReason: "ok",
      eventStartUnixSec: 1_797_213_600,
      liveTickObservedAtPlacement: true,
    },
    {
      eventId: 197769761,
      sportId: SPORT_NFL,
      sportResolutionReason: "ok",
      eventStartUnixSec: 1_797_211_200,
      liveTickObservedAtPlacement: true,
    },
  ],
};

function makeArena(): HalftimeSurveillanceArena {
  return createHalftimeSurveillanceArena(1, 2);
}

function writeHydratedRuleLegs(
  arena: HalftimeSurveillanceArena,
  classMask: number,
): void {
  arena.ticketNumberU32Col[0] = 772750714;
  arena.marketClassMaskU8Col[0] = classMask;
  arena.legStartIdxU32Col[0] = 0;
  arena.legCountU16Col[0] = 2;
  const legs = [
    {
      eventId: 210861191,
      sportCode: SPORT_NBA,
      booked: 21950,
      close: 23150,
      score1H: 12200,
    },
    {
      eventId: 197769761,
      sportCode: SPORT_NFL,
      booked: 6050,
      close: 5150,
      score1H: 3600,
    },
  ];
  for (const [index, leg] of legs.entries()) {
    arena.legEventIdU32Col[index] = leg.eventId;
    arena.legSportCodeU8Col[index] = leg.sportCode;
    arena.legMarketKindU8Col[index] = MARKET_KIND_TOTAL;
    arena.legSideCodeU8Col[index] = SIDE_OVER;
    arena.legPeriodCodeU8Col[index] = PERIOD_HALFTIME;
    arena.legPeriodClockSecU16Col[index] = 0;
    arena.legBookedLineHundredthsI32Col[index] = leg.booked;
    arena.legCloseLineHundredthsI32Col[index] = leg.close;
    arena.legScore1HHundredthsI32Col[index] = leg.score1H;
  }
}

describe("halftime_xsport_class_mask", () => {
  test("hydrated ticket: persisted sport ids derive 0x03 and the 0x0007 rule path stays intact", () => {
    const out = deriveHalftimeMarketClassMask(HYDRATED_CLASS_INPUT);
    expect(out.version).toBe(CLASS_MASK_DERIVATION_VERSION);
    expect(out.version).toBe("halftime_xsport.class_mask.v1");
    expect(out.mask).toBe(MKT_REQUIRED_LIVE_XGAME);
    expect(out.mask).toBe(MKT_LIVE_IN_PLAY | MKT_CROSS_GAME_PARLAY);
    expect(out.liveInPlay).toBe(true);
    expect(out.crossGameParlay).toBe(true);
    expect(out.resolved).toBe(true);
    expect(out.degraded).toBe(false);
    expect(out.verdict).toBe("eligible");
    expect(out.reasons).toEqual([]);
    expect(out.legResolutionReasons).toEqual(["ok", "ok"]);
    expect(out.unresolvedSportCount).toBe(0);

    // Cross-game uses persisted SPORT_NBA(3) vs SPORT_NFL(2), not the known-wrong text
    // (both ticket/leg text values say BASKETBALL). Rule path remains 0x0007 / 1576 / leg 0.
    const arena = makeArena();
    writeHydratedRuleLegs(arena, out.mask);
    expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0x0007);
    expect(arena.alertMaskU32Col[0]).toBe(0x0007);
    expect(arena.maxDivergenceBpsU16Col[0]).toBe(1576);
    expect(arena.flaggedLegIdxU32Col[0]).toBe(0);
  });

  test("case 3/11: NULL persisted sport_id fails closed through class-mask -> rule", () => {
    for (const reason of ["catalog_miss", "no_event_id"] as const) {
      const input: HalftimeClassMaskInput = {
        ...HYDRATED_CLASS_INPUT,
        legs: [
          HYDRATED_CLASS_INPUT.legs[0]!,
          {
            ...HYDRATED_CLASS_INPUT.legs[1]!,
            sportId: null,
            sportResolutionReason: reason,
          },
        ],
      };
      const out = deriveHalftimeMarketClassMask(input);
      expect(out.mask).toBe(0);
      expect(out.resolved).toBe(false);
      expect(out.degraded).toBe(true);
      expect(out.verdict).toBe("degraded");
      expect(out.liveInPlay).toBe(false);
      expect(out.crossGameParlay).toBe(false);
      expect(out.unresolvedSportCount).toBe(1);
      expect(out.reasons).toContain("unresolved_sport");
      // Resolution reason is carried through for degraded vs clean-negative ledgers.
      expect(out.legResolutionReasons).toEqual(["ok", reason]);

      const arena = makeArena();
      writeHydratedRuleLegs(arena, out.mask);
      expect(evaluateCrossSportHalftimeTicket(arena, 0)).toBe(0);
      expect(arena.alertMaskU32Col[0]).toBe(0);
      expect(arena.maxDivergenceBpsU16Col[0]).toBe(0);
      expect(arena.flaggedLegIdxU32Col[0]).toBe(0xffffffff);
    }
  });

  test("case 10: reader isolation — persisted sport_id path makes NO catalog call", async () => {
    resetSportCatalogCallCount();
    setActiveSportCatalogLookup(() => {
      throw new Error("class-mask must not call the catalog");
    });
    try {
      const out = deriveHalftimeMarketClassMask(HYDRATED_CLASS_INPUT);
      expect(out.mask).toBe(MKT_REQUIRED_LIVE_XGAME);
      expect(out.verdict).toBe("eligible");
      expect(getSportCatalogCallCount()).toBe(0);
    } finally {
      setActiveSportCatalogLookup(null);
    }
    // Static isolation: the reader module imports neither the catalog nor the resolver.
    const source = await Bun.file(
      new URL(
        "../packages/sportsdesk-ops/src/risk/halftime_xsport_class_mask.ts",
        import.meta.url,
      ),
    ).text();
    // Comments may mention the writer, but the reader imports neither module.
    expect(source).not.toMatch(/from\s+["']\.\/wager_leg_sport_catalog/);
    expect(source).not.toMatch(/from\s+["']\.\/wager_leg_sport_resolver/);
  });

  test("persisted snake_case rows without event_id still derive via sport_id + reasons", () => {
    const input: HalftimeClassMaskInput = {
      placedAtMs: 1_797_216_731_810,
      wagerTypeCode: "P",
      betType: "Parlay",
      legs: [
        classMaskLegFromPersistedRow(
          {
            sport_id: SPORT_NBA,
            sport_resolution_reason: "ok",
            sport_source: "catalog",
          },
          {
            eventStartUnixSec: 1_797_213_600,
            liveTickObservedAtPlacement: true,
          },
        ),
        classMaskLegFromPersistedRow(
          {
            sport_id: SPORT_NFL,
            sport_resolution_reason: "ok",
            sport_source: "catalog",
          },
          {
            eventStartUnixSec: 1_797_211_200,
            liveTickObservedAtPlacement: true,
          },
        ),
      ],
    };
    const out = deriveHalftimeMarketClassMask(input);
    expect(out.mask).toBe(MKT_REQUIRED_LIVE_XGAME);
    expect(out.verdict).toBe("eligible");
    expect(out.legResolutionReasons).toEqual(["ok", "ok"]);
  });

  test("unresolved is distinct from clean negative (resolved, not a live cross-game parlay)", () => {
    const noTick = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      legs: [
        HYDRATED_CLASS_INPUT.legs[0]!,
        {
          ...HYDRATED_CLASS_INPUT.legs[1]!,
          liveTickObservedAtPlacement: false,
        },
      ],
    });
    expect(noTick.resolved).toBe(true);
    expect(noTick.degraded).toBe(false);
    expect(noTick.verdict).toBe("clean_negative");
    expect(noTick.mask).toBe(MKT_CROSS_GAME_PARLAY);
    expect(noTick.reasons).toContain("live_no_tick_at_placement");

    const notStarted = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      placedAtMs: 1_797_211_000_000,
    });
    expect(notStarted.liveInPlay).toBe(false);
    expect(notStarted.verdict).toBe("clean_negative");
    expect(notStarted.mask).toBe(MKT_CROSS_GAME_PARLAY);
    expect(notStarted.reasons).toContain("live_not_started");

    const moneyline = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      wagerTypeCode: "M",
      betType: "Moneyline",
    });
    expect(moneyline.liveInPlay).toBe(true);
    expect(moneyline.crossGameParlay).toBe(false);
    expect(moneyline.mask).toBe(MKT_LIVE_IN_PLAY);
    expect(moneyline.verdict).toBe("clean_negative");
    expect(moneyline.reasons).toContain("parlay_type_missing");
  });

  test("same persisted sport or same event loses the cross-game bit", () => {
    const sameSport = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      legs: [
        HYDRATED_CLASS_INPUT.legs[0]!,
        { ...HYDRATED_CLASS_INPUT.legs[1]!, sportId: SPORT_NBA },
      ],
    });
    expect(sameSport.resolved).toBe(true);
    expect(sameSport.crossGameParlay).toBe(false);
    expect(sameSport.mask).toBe(MKT_LIVE_IN_PLAY);
    expect(sameSport.reasons).toContain("cross_game_needs_two_sports");

    const sameEvent = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      legs: [
        HYDRATED_CLASS_INPUT.legs[0]!,
        { ...HYDRATED_CLASS_INPUT.legs[1]!, eventId: 210861191 },
      ],
    });
    expect(sameEvent.crossGameParlay).toBe(false);
    expect(sameEvent.mask).toBe(MKT_LIVE_IN_PLAY);
    expect(sameEvent.reasons).toContain("cross_game_needs_two_events");
  });

  test("empty legs or invalid placement fails closed", () => {
    const empty = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      legs: [],
    });
    expect(empty.mask).toBe(0);
    expect(empty.resolved).toBe(false);
    expect(empty.verdict).toBe("degraded");
    expect(empty.reasons).toEqual(["no_legs"]);

    const badPlacement = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      placedAtMs: Number.NaN,
    });
    expect(badPlacement.mask).toBe(0);
    expect(badPlacement.verdict).toBe("degraded");
    expect(badPlacement.reasons).toEqual(["invalid_placement"]);
  });
});
