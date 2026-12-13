import { describe, expect, test } from "bun:test";
import domainProfileToml from "../design/domain.profile.toml" with { type: "toml" };
import {
  type DomainProfileBitIdx,
  type DomainProfileCode,
  type DomainProfileNumber,
  type GsliveProfileRule,
  MKT_BETBUILDER_SGP,
  MKT_CROSS_GAME_PARLAY,
  MKT_LIVE_IN_PLAY,
  MKT_MICRO_MARKET,
  MKT_NO_SHARP_ORACLE,
  MKT_PLAYER_PROP,
  PROFILE_DOMAIN_CODE_F402,
  PROFILE_DOMAIN_CODE_GSLIVE,
  type PackedProfileHandle32,
  ProfileDomainError,
  type RawDomainProfileRule,
  brandDomainProfileCode,
  compileDomainProfileTable,
  decodeMarketClassMaskFlags,
  deriveMarketClassMask8,
  formatMarketClassMaskHex,
  handleBitIdx5,
  handleDelayTier3,
  handleDomainCode2,
  handleIsMatched,
  handleProfileNumber16,
  matchGsliveProfileRule,
  matchesMarketClassMask,
  packProfileHandle32,
  packUnmatchedProfileHandle32,
  parseDomainProfileBitIdx,
  parseDomainProfileCode,
  parseDomainProfileNumber,
  profileBitMask32,
  resolveHighestPriorityBitIdx,
  unpackProfileHandle32,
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

  test("2D branded types reject cross-domain mixing at compile time and runtime", () => {
    const f402Code = brandDomainProfileCode("F402", "F402_REC_ROUND_ROBIN");
    const gsliveCode = brandDomainProfileCode(
      "GSLIVE",
      "GSLIVE_MICRO_MARKET_SNIPER",
    );
    const f402Num = parseDomainProfileNumber("F402", 101);
    const gsliveNum = parseDomainProfileNumber("GSLIVE", 202);
    const f402Bit = parseDomainProfileBitIdx("F402", 1);
    const gsliveBit = parseDomainProfileBitIdx("GSLIVE", 1);
    const f402Handle = packProfileHandle32("F402", true, 0, f402Bit, f402Num);
    const gsliveHandle = packProfileHandle32(
      "GSLIVE",
      true,
      1,
      gsliveBit,
      gsliveNum,
    );

    // Compile-time cross-domain isolation checks
    // @ts-expect-error F402 symbolic code cannot be assigned to GSLIVE slot
    const wrongCode: DomainProfileCode<"GSLIVE"> = f402Code;
    expect(() =>
      // @ts-expect-error Invalid category literal must fail template literal check
      brandDomainProfileCode("GSLIVE", "GSLIVE_INVALID_FOO"),
    ).toThrow(ProfileDomainError);
    // @ts-expect-error F402 profile number (101) cannot be assigned to GSLIVE
    const wrongNum: DomainProfileNumber<"GSLIVE"> = f402Num;
    // @ts-expect-error F402 bit index cannot be assigned to GSLIVE
    const wrongBit: DomainProfileBitIdx<"GSLIVE"> = f402Bit;
    // @ts-expect-error F402 packed handle cannot be assigned to GSLIVE
    const wrongHandle: PackedProfileHandle32<"GSLIVE"> = f402Handle;
    expect([wrongCode, wrongNum, wrongBit, wrongHandle]).toHaveLength(4);
    expect(gsliveCode).toBe(
      brandDomainProfileCode("GSLIVE", "GSLIVE_MICRO_MARKET_SNIPER"),
    );
    expect(f402Code).toBe(
      brandDomainProfileCode("F402", "F402_REC_ROUND_ROBIN"),
    );

    // Runtime disjoint range & category guards
    expect(() => parseDomainProfileNumber("GSLIVE", 101)).toThrow(
      ProfileDomainError,
    );
    expect(() => parseDomainProfileNumber("F402", 202)).toThrow(
      ProfileDomainError,
    );
    expect(() => parseDomainProfileNumber("GSLIVE", 202.5)).toThrow(
      ProfileDomainError,
    );
    expect(() =>
      parseDomainProfileCode("GSLIVE", "F402_REC_ROUND_ROBIN"),
    ).toThrow(ProfileDomainError);
    expect(() => parseDomainProfileCode("F402", "F402_BOGUS_THING")).toThrow(
      ProfileDomainError,
    );
    expect(() => parseDomainProfileBitIdx("GSLIVE", -1)).toThrow(
      ProfileDomainError,
    );
    expect(() => parseDomainProfileBitIdx("GSLIVE", 32)).toThrow(
      ProfileDomainError,
    );

    // PackedProfileHandle32 bit-exact round-trip inside Uint32Array
    const arena = new Uint32Array(2);
    arena[0] = gsliveHandle;
    arena[1] = packUnmatchedProfileHandle32("F402");

    const unpackedGslive = unpackProfileHandle32(
      arena[0] as PackedProfileHandle32<"GSLIVE">,
    );
    expect(unpackedGslive).toEqual({
      domainCode2: PROFILE_DOMAIN_CODE_GSLIVE,
      domain: "GSLIVE",
      matched: true,
      delayTier: 1,
      bitIdx: gsliveBit,
      profileNumber: gsliveNum,
    });
    expect(handleDomainCode2(arena[0] as PackedProfileHandle32<"GSLIVE">)).toBe(
      PROFILE_DOMAIN_CODE_GSLIVE,
    );
    expect(handleIsMatched(arena[0] as PackedProfileHandle32<"GSLIVE">)).toBe(
      true,
    );
    expect(handleDelayTier3(arena[0] as PackedProfileHandle32<"GSLIVE">)).toBe(
      1,
    );
    expect(handleBitIdx5(arena[0] as PackedProfileHandle32<"GSLIVE">)).toBe(
      gsliveBit,
    );
    expect(
      handleProfileNumber16(arena[0] as PackedProfileHandle32<"GSLIVE">),
    ).toBe(gsliveNum);

    const unpackedMiss = unpackProfileHandle32(
      arena[1] as PackedProfileHandle32<"F402">,
    );
    expect(unpackedMiss).toEqual({
      domainCode2: PROFILE_DOMAIN_CODE_F402,
      domain: "F402",
      matched: false,
      delayTier: 0,
      bitIdx: parseDomainProfileBitIdx("F402", 0),
      profileNumber: 0,
    });
  });

  test("Math.clz32 resolves highest priority while preserving immutable profile numbers", () => {
    const bit0 = parseDomainProfileBitIdx("GSLIVE", 0);
    const bit2 = parseDomainProfileBitIdx("GSLIVE", 2);
    const mask0 = profileBitMask32(bit0);
    const mask2 = profileBitMask32(bit2);
    expect(resolveHighestPriorityBitIdx("GSLIVE", 0)).toBeNull();
    expect(resolveHighestPriorityBitIdx("GSLIVE", mask0 | mask2)).toBe(bit0);
    expect(resolveHighestPriorityBitIdx("GSLIVE", mask2)).toBe(bit2);

    const gsliveRaw = domainProfileToml.gslive
      .profile as readonly RawDomainProfileRule[];
    const reordered = gsliveRaw.map((r) =>
      r.id === 204
        ? { ...r, priority: 1 }
        : r.id === 201
          ? { ...r, priority: 99 }
          : r,
    );
    const tableA = compileDomainProfileTable("GSLIVE", gsliveRaw);
    const tableB = compileDomainProfileTable("GSLIVE", reordered);

    const gslive204 = parseDomainProfileNumber("GSLIVE", 204);
    const propA = tableA.rules.find((r) => r.profileNumber === gslive204);
    const propB = tableB.rules.find((r) => r.profileNumber === gslive204);
    expect(propA?.profileNumber).toBe(gslive204);
    expect(propB?.profileNumber).toBe(gslive204);
    expect(propA?.bitIdx).toBe(parseDomainProfileBitIdx("GSLIVE", 3));
    expect(propB?.bitIdx).toBe(parseDomainProfileBitIdx("GSLIVE", 0));
  });

  test("design/domain.profile.toml compiles both F402 (101..102) and GSLIVE (201..204) for all 5 AF12 slices", () => {
    const f402Table = compileDomainProfileTable(
      "F402",
      domainProfileToml.f402.profile as readonly RawDomainProfileRule[],
    );
    const gsliveTable = compileDomainProfileTable(
      "GSLIVE",
      domainProfileToml.gslive.profile as readonly RawDomainProfileRule[],
    );
    expect(f402Table.ruleCount).toBe(2);
    expect(gsliveTable.ruleCount).toBe(4);
    expect(Array.from(f402Table.profileNumbers)).toEqual([102, 101]);
    expect(Array.from(gsliveTable.profileNumbers)).toEqual([
      201, 202, 203, 204,
    ]);

    const sliceHandles = new Uint32Array(5);

    // 1. AF12 19 pregame soccer micro-market tickets (0x30) -> #202 (slot 1, delay 1)
    sliceHandles[0] = gsliveTable.matchHandle32({
      channel: "GSBUILDER",
      marketClassMask: deriveMarketClassMask8(false, 1, 1, false, true, false),
      ticketCount: 19,
      avgClvBps: 599,
    });
    expect(
      handleDomainCode2(sliceHandles[0] as PackedProfileHandle32<"GSLIVE">),
    ).toBe(2);
    expect(
      handleProfileNumber16(sliceHandles[0] as PackedProfileHandle32<"GSLIVE">),
    ).toBe(parseDomainProfileNumber("GSLIVE", 202));
    expect(
      handleBitIdx5(sliceHandles[0] as PackedProfileHandle32<"GSLIVE">),
    ).toBe(parseDomainProfileBitIdx("GSLIVE", 1));
    expect(
      handleDelayTier3(sliceHandles[0] as PackedProfileHandle32<"GSLIVE">),
    ).toBe(1);

    // 2. AF12 NHL 2-leg SOG BetBuilder parlay (0x2a) -> #203 (slot 2, delay 2)
    sliceHandles[1] = gsliveTable.matchHandle32({
      channel: "GSBUILDER",
      marketClassMask: deriveMarketClassMask8(false, 2, 1, true, false, false),
      ticketCount: 1,
      avgClvBps: 0,
    });
    expect(
      handleProfileNumber16(sliceHandles[1] as PackedProfileHandle32<"GSLIVE">),
    ).toBe(parseDomainProfileNumber("GSLIVE", 203));
    expect(
      handleBitIdx5(sliceHandles[1] as PackedProfileHandle32<"GSLIVE">),
    ).toBe(parseDomainProfileBitIdx("GSLIVE", 2));
    expect(
      handleDelayTier3(sliceHandles[1] as PackedProfileHandle32<"GSLIVE">),
    ).toBe(2);

    // 3. AF12 NBA/NFL single player props (0x28) -> #204 (slot 3, delay 3)
    sliceHandles[2] = gsliveTable.matchHandle32({
      channel: "GSBUILDER",
      marketClassMask: deriveMarketClassMask8(false, 1, 1, true, false, false),
      ticketCount: 7,
      avgClvBps: 15,
    });
    expect(
      handleProfileNumber16(sliceHandles[2] as PackedProfileHandle32<"GSLIVE">),
    ).toBe(parseDomainProfileNumber("GSLIVE", 204));
    expect(
      handleBitIdx5(sliceHandles[2] as PackedProfileHandle32<"GSLIVE">),
    ).toBe(parseDomainProfileBitIdx("GSLIVE", 3));
    expect(
      handleDelayTier3(sliceHandles[2] as PackedProfileHandle32<"GSLIVE">),
    ).toBe(3);

    // 4. AF12 Fantasy402 Internet cross-game round-robin (0x04) -> #101 (F402 slot 1)
    sliceHandles[3] = f402Table.matchHandle32({
      channel: "INTERNET",
      marketClassMask: MKT_CROSS_GAME_PARLAY,
      ticketCount: 4,
    });
    expect(
      handleDomainCode2(sliceHandles[3] as PackedProfileHandle32<"F402">),
    ).toBe(1);
    expect(
      handleProfileNumber16(sliceHandles[3] as PackedProfileHandle32<"F402">),
    ).toBe(parseDomainProfileNumber("F402", 101));
    expect(
      handleBitIdx5(sliceHandles[3] as PackedProfileHandle32<"F402">),
    ).toBe(parseDomainProfileBitIdx("F402", 1));

    // 5. AF12 Fantasy402 ALERT sentinel (0x00) -> #102 (F402 slot 0)
    sliceHandles[4] = f402Table.matchHandle32({
      channel: "ALERT",
      marketClassMask: 0x00,
      ticketCount: 1,
    });
    expect(
      handleProfileNumber16(sliceHandles[4] as PackedProfileHandle32<"F402">),
    ).toBe(parseDomainProfileNumber("F402", 102));
    expect(
      handleBitIdx5(sliceHandles[4] as PackedProfileHandle32<"F402">),
    ).toBe(parseDomainProfileBitIdx("F402", 0));

    // Zero cross-domain bleed: F402 Internet & ALERT miss GSLIVE; GSLIVE misses F402
    expect(
      handleIsMatched(
        gsliveTable.matchHandle32({
          channel: "INTERNET",
          marketClassMask: MKT_CROSS_GAME_PARLAY,
        }),
      ),
    ).toBe(false);
    expect(
      handleIsMatched(
        f402Table.matchHandle32({
          channel: "GSBUILDER",
          marketClassMask: 0x30,
        }),
      ),
    ).toBe(false);

    // Backwards-compatible legacy matcher check
    const liveMatch = matchGsliveProfileRule(
      domainProfileToml.gslive.profile as readonly GsliveProfileRule[],
      {
        channel: "GSLIVE",
        marketClassMask: MKT_LIVE_IN_PLAY,
        ticketCount: 3,
        avgClvBps: 180,
      },
    );
    expect(liveMatch?.id).toBe(201);
    expect(liveMatch?.code).toBe("GSLIVE_INPLAY_SHARP");
  });
});
