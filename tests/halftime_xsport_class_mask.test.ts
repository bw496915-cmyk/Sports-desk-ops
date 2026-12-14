import { describe, expect, test } from "bun:test";
import {
  MKT_CROSS_GAME_PARLAY,
  MKT_LIVE_IN_PLAY,
  MKT_REQUIRED_LIVE_XGAME,
} from "../packages/sportsdesk-ops/src/risk/halftime_xsport_parlay_rule.ts";
import {
  CLASS_MASK_DERIVATION_VERSION,
  deriveHalftimeMarketClassMask,
  type HalftimeClassMaskInput,
} from "../packages/sportsdesk-ops/src/risk/halftime_xsport_class_mask.ts";

// Hydrated ticket 772750714-1 / bridge 1093651667-1:
// placed 2026-12-14T02:52:11.810Z; wagerTypeCode P / betType Parlay;
// catalog events 210861191 (Basketball, start 02:00:00Z) and 197769761 (Football, start 01:20:00Z).
const HYDRATED_CLASS_INPUT: HalftimeClassMaskInput = {
  placedAtMs: 1_797_216_731_810,
  wagerTypeCode: "P",
  betType: "Parlay",
  legs: [
    {
      eventId: 210861191,
      sportId: 2,
      eventStartUnixSec: 1_797_213_600,
      liveTickObservedAtPlacement: true,
    },
    {
      eventId: 197769761,
      sportId: 3,
      eventStartUnixSec: 1_797_211_200,
      liveTickObservedAtPlacement: true,
    },
  ],
};

describe("halftime_xsport_class_mask", () => {
  test("hydrated ticket derives the required live cross-game mask 0x03", () => {
    const out = deriveHalftimeMarketClassMask(HYDRATED_CLASS_INPUT);
    expect(out.version).toBe(CLASS_MASK_DERIVATION_VERSION);
    expect(out.version).toBe("halftime_xsport.class_mask.v1");
    expect(out.mask).toBe(MKT_REQUIRED_LIVE_XGAME);
    expect(out.mask).toBe(MKT_LIVE_IN_PLAY | MKT_CROSS_GAME_PARLAY);
    expect(out.liveInPlay).toBe(true);
    expect(out.crossGameParlay).toBe(true);
    expect(out.resolved).toBe(true);
    expect(out.reasons).toEqual([]);
  });

  test("catalog miss fails closed to mask 0", () => {
    const out = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      legs: [
        HYDRATED_CLASS_INPUT.legs[0]!,
        { ...HYDRATED_CLASS_INPUT.legs[1]!, sportId: null },
      ],
    });
    expect(out.resolved).toBe(false);
    expect(out.mask).toBe(0);
    expect(out.liveInPlay).toBe(false);
    expect(out.crossGameParlay).toBe(false);
    expect(out.reasons).toContain("leg_unresolved_catalog_miss");
  });

  test("missing live tick or pregame start drops the live bit (rule rejects partial mask)", () => {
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
    expect(noTick.liveInPlay).toBe(false);
    expect(noTick.crossGameParlay).toBe(true);
    expect(noTick.mask).toBe(MKT_CROSS_GAME_PARLAY);
    expect(
      (noTick.mask & MKT_REQUIRED_LIVE_XGAME) !== MKT_REQUIRED_LIVE_XGAME,
    ).toBe(true);
    expect(noTick.reasons).toContain("live_no_tick_at_placement");

    const notStarted = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      placedAtMs: 1_797_211_000_000, // before NBA start 02:00Z (and NFL 01:20Z)
    });
    expect(notStarted.liveInPlay).toBe(false);
    expect(notStarted.mask).toBe(MKT_CROSS_GAME_PARLAY);
    expect(notStarted.reasons).toContain("live_not_started");
  });

  test("non-parlay or same-event legs lose the cross-game bit", () => {
    const moneyline = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      wagerTypeCode: "M",
      betType: "Moneyline",
    });
    expect(moneyline.liveInPlay).toBe(true);
    expect(moneyline.crossGameParlay).toBe(false);
    expect(moneyline.mask).toBe(MKT_LIVE_IN_PLAY);
    expect(moneyline.reasons).toContain("parlay_type_missing");

    const sameEvent = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      legs: [
        HYDRATED_CLASS_INPUT.legs[0]!,
        { ...HYDRATED_CLASS_INPUT.legs[1]!, eventId: 210861191 },
      ],
    });
    expect(sameEvent.liveInPlay).toBe(true);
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
    expect(empty.reasons).toEqual(["no_legs"]);

    const badPlacement = deriveHalftimeMarketClassMask({
      ...HYDRATED_CLASS_INPUT,
      placedAtMs: Number.NaN,
    });
    expect(badPlacement.mask).toBe(0);
    expect(badPlacement.reasons).toEqual(["invalid_placement"]);
  });
});
