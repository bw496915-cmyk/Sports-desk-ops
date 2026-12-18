import { describe, expect, test } from "bun:test";
import {
  DOMAIN_FANTASY_402,
  DOMAIN_PARTNER_118,
  DOMAIN_PM,
  KIND_CONTEST_PROP,
  KIND_MICRO_MARKET,
  KIND_MONEYLINE,
  KIND_PLAYER_PROP,
  KIND_SPREAD,
  KIND_TEAM_TOTAL,
  KIND_TOTAL,
  KIND_UNKNOWN,
  type MarketResolutionContext,
  STATUS_EXACT_CATALOG,
  STATUS_PATTERN_NORMALIZED,
  STATUS_SENTINEL_EMPTY,
  STATUS_UNMAPPED_UNKNOWN,
  UnknownMarketCollector,
  buildMarketResolutionLut,
  hashNormalizedLabelBytes,
  hashNormalizedLabelString,
  packMarketResolution32,
  resolveGsLiveHeaderCode32,
  unpackResolutionDomain,
  unpackResolutionKind,
  unpackResolutionPpmId,
  unpackResolutionStatCat,
  unpackResolutionStatus,
} from "../src/lib/market_code_resolver.ts";

function makeCtx(
  overrides: Partial<MarketResolutionContext> = {},
): MarketResolutionContext {
  return {
    domain2: DOMAIN_PARTNER_118,
    isSentinelBlocked: false,
    channel: "GSBUILDER",
    rawWagerType: "G",
    isFirstLeg: true,
    riskCents: 10_000n,
    isPlayerProp: false,
    ...overrides,
  };
}

describe("market_code_resolver", () => {
  test("packs and unpacks all 32-bit descriptor fields cleanly across bounds", () => {
    const packed = packMarketResolution32(
      STATUS_EXACT_CATALOG,
      DOMAIN_PARTNER_118,
      KIND_MICRO_MARKET,
      42,
      986,
    );
    expect(unpackResolutionStatus(packed)).toBe(STATUS_EXACT_CATALOG);
    expect(unpackResolutionDomain(packed)).toBe(DOMAIN_PARTNER_118);
    expect(unpackResolutionKind(packed)).toBe(KIND_MICRO_MARKET);
    expect(unpackResolutionStatCat(packed)).toBe(42);
    expect(unpackResolutionPpmId(packed)).toBe(986);

    const maxPacked = packMarketResolution32(3, DOMAIN_PM, 15, 255, 65535);
    expect(unpackResolutionStatus(maxPacked)).toBe(3);
    expect(unpackResolutionDomain(maxPacked)).toBe(DOMAIN_PM);
    expect(unpackResolutionKind(maxPacked)).toBe(15);
    expect(unpackResolutionStatCat(maxPacked)).toBe(255);
    expect(unpackResolutionPpmId(maxPacked)).toBe(65535);
  });

  test("hashes UTF-8 spans invariantly across case, leading/trailing spaces, and scratch buffer overflow", () => {
    const encoder = new TextEncoder();

    const canonical = encoder.encode("Total Goals");
    const padded = encoder.encode("  \tTOTAL   goals \n ");
    expect(hashNormalizedLabelBytes(canonical, 0, canonical.byteLength)).toBe(
      hashNormalizedLabelBytes(padded, 0, padded.byteLength),
    );

    const empty = new Uint8Array(0);
    expect(hashNormalizedLabelBytes(empty, 0, 0)).toBe(0x811c9dc5);

    // Small 8-byte scratch buffer forces fallback instead of silently truncating prefix
    const tinyScratch = new Uint8Array(8);
    const hShort = hashNormalizedLabelString("Total Pl", tinyScratch, encoder);
    const hLongA = hashNormalizedLabelString(
      "Total Player Receiving Yards",
      tinyScratch,
      encoder,
    );
    const hLongB = hashNormalizedLabelString(
      "Total Player Rushing Yards",
      tinyScratch,
      encoder,
    );
    expect(hLongA).not.toBe(hShort);
    expect(hLongA).not.toBe(hLongB);
    expect(hLongA).toBe(
      hashNormalizedLabelString(
        "  total player receiving yards  ",
        new Uint8Array(256),
        encoder,
      ),
    );
  });

  test("disambiguates player props vs game props/outrights, resolves core picker aliases, and skips destroyed rows", () => {
    const encoder = new TextEncoder();
    const scratch = new Uint8Array(256);
    const lut = buildMarketResolutionLut(
      [
        {
          id: 78,
          shortName: "PL_TOTAL_ASSISTS",
          name: "Total Assists",
          kind4: KIND_PLAYER_PROP,
          statCat8: 6,
          isPlayerProp: true,
        },
        {
          id: 387,
          shortName: "TOTAL_ASSISTS",
          name: "Total Assists",
          kind4: KIND_MICRO_MARKET,
          statCat8: 6,
          isPlayerProp: false,
        },
        {
          id: 986,
          shortName: "TOTAL_THROWINS",
          name: "Total Throw-ins",
          kind4: KIND_MICRO_MARKET,
          statCat8: 1,
        },
        {
          id: 2251,
          shortName: "TOTAL_GOALS_OUTRIGHT",
          name: "Total Goals",
          kind4: KIND_CONTEST_PROP,
          statCat8: 10,
          isOutright: true,
        },
        {
          id: 2425,
          shortName: "delete me",
          name: "delete me",
          kind4: KIND_PLAYER_PROP,
          statCat8: 0,
          isDestroyed: true,
        },
      ],
      scratch,
      encoder,
    );

    const unknowns = new UnknownMarketCollector();

    // 1. Core F402/GSLIVE picker aliases map cleanly
    const ml = resolveGsLiveHeaderCode32(
      "Winner (2 way)",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx({ domain2: DOMAIN_FANTASY_402, channel: "INTERNET" }),
    );
    expect(unpackResolutionStatus(ml)).toBe(STATUS_EXACT_CATALOG);
    expect(unpackResolutionKind(ml)).toBe(KIND_MONEYLINE);
    expect(unpackResolutionPpmId(ml)).toBe(3);

    const spread = resolveGsLiveHeaderCode32(
      "Point spread",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx(),
    );
    expect(unpackResolutionKind(spread)).toBe(KIND_SPREAD);
    expect(unpackResolutionPpmId(spread)).toBe(6);

    const total = resolveGsLiveHeaderCode32(
      "Total",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx(),
    );
    expect(unpackResolutionKind(total)).toBe(KIND_TOTAL);
    expect(unpackResolutionPpmId(total)).toBe(5);

    // 2. Throw-ins exact match
    const throwins = resolveGsLiveHeaderCode32(
      "Total Throw-ins",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx(),
    );
    expect(unpackResolutionStatus(throwins)).toBe(STATUS_EXACT_CATALOG);
    expect(unpackResolutionKind(throwins)).toBe(KIND_MICRO_MARKET);
    expect(unpackResolutionStatCat(throwins)).toBe(1);
    expect(unpackResolutionPpmId(throwins)).toBe(986);

    // 3. Duplicate name disambiguation ("Total Assists" -> 78 player vs 387 game)
    const propAssists = resolveGsLiveHeaderCode32(
      "Total Assists",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx({ isPlayerProp: true }),
    );
    expect(unpackResolutionPpmId(propAssists)).toBe(78);
    expect(unpackResolutionKind(propAssists)).toBe(KIND_PLAYER_PROP);

    const gameAssists = resolveGsLiveHeaderCode32(
      "Total Assists",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx({ isPlayerProp: false }),
    );
    expect(unpackResolutionPpmId(gameAssists)).toBe(387);
    expect(unpackResolutionKind(gameAssists)).toBe(KIND_MICRO_MARKET);

    // 4. Player prop "Total Goals" (G17102639) does NOT misroute to 2251 TOTAL_GOALS_OUTRIGHT
    const propGoals = resolveGsLiveHeaderCode32(
      "Total Goals",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx({ isPlayerProp: true, riskCents: 25_000n }),
    );
    expect(unpackResolutionStatus(propGoals)).toBe(STATUS_UNMAPPED_UNKNOWN);
    expect(unpackResolutionPpmId(propGoals)).toBe(0);

    // 5. Destroyed tombstone (2425) is excluded from LUT
    const destroyed = resolveGsLiveHeaderCode32(
      "delete me",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx({ isFirstLeg: true, riskCents: 1_000n }),
    );
    expect(unpackResolutionStatus(destroyed)).toBe(STATUS_UNMAPPED_UNKNOWN);
    expect(unknowns.rankedReport()).toHaveLength(2);
  });

  test("normalizes team-total suffixes, handles sentinel/empty headers, and ranks unknown buckets with exact bigint risk", () => {
    const encoder = new TextEncoder();
    const scratch = new Uint8Array(256);
    const lut = buildMarketResolutionLut([], scratch, encoder);
    const unknowns = new UnknownMarketCollector();

    const teamTotal = resolveGsLiveHeaderCode32(
      "Green Bay Packers team total",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx(),
    );
    expect(unpackResolutionStatus(teamTotal)).toBe(STATUS_PATTERN_NORMALIZED);
    expect(unpackResolutionKind(teamTotal)).toBe(KIND_TEAM_TOTAL);

    const bareTeamTotal = resolveGsLiveHeaderCode32(
      "team total",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx(),
    );
    expect(unpackResolutionStatus(bareTeamTotal)).toBe(STATUS_UNMAPPED_UNKNOWN);

    const blocked = resolveGsLiveHeaderCode32(
      "Total Throw-ins",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx({ isSentinelBlocked: true }),
    );
    expect(unpackResolutionStatus(blocked)).toBe(STATUS_SENTINEL_EMPTY);
    expect(unpackResolutionKind(blocked)).toBe(KIND_UNKNOWN);

    const blank = resolveGsLiveHeaderCode32(
      "   ",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx(),
    );
    expect(unpackResolutionStatus(blank)).toBe(STATUS_SENTINEL_EMPTY);

    // Unknown bucket aggregation: secondary leg adds legCount only, not ticketCount/riskCents
    resolveGsLiveHeaderCode32(
      "Exotic Corner Race To 9",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx({ isFirstLeg: true, riskCents: 50_000n }),
    );
    resolveGsLiveHeaderCode32(
      "Exotic Corner Race To 9",
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx({ isFirstLeg: false, riskCents: 99_999n }),
    );
    resolveGsLiveHeaderCode32(
      `Very Long Unmapped Header ${"X".repeat(120)}`,
      lut,
      scratch,
      encoder,
      unknowns,
      makeCtx({ isFirstLeg: true, riskCents: 9_007_199_254_740_993n }),
    );

    const report = unknowns.rankedReport();
    expect(
      report[0]?.sampleHeader.startsWith("Very Long Unmapped Header"),
    ).toBe(true);
    expect(report[1]?.sampleHeader).toBe("Exotic Corner Race To 9");
    expect(report[2]?.sampleHeader).toBe("team total");
    const longBucket = report.find((b) =>
      b.sampleHeader.startsWith("Very Long Unmapped Header"),
    );
    expect(longBucket?.sampleHeader.length).toBe(96);
    expect(longBucket?.riskCents).toBe(9_007_199_254_740_993n);
    const raceBucket = report.find(
      (b) => b.sampleHeader === "Exotic Corner Race To 9",
    );
    expect(raceBucket?.ticketCount).toBe(1);
    expect(raceBucket?.legCount).toBe(2);
    expect(raceBucket?.riskCents).toBe(50_000n);
  });
});
