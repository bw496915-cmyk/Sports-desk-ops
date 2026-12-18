import { describe, expect, test } from "bun:test";
import profileToml from "../design/domain.profile.toml" with { type: "toml" };
import {
  DOMAIN_FANTASY_402,
  DOMAIN_GSLIVE,
  DOMAIN_PREDICTION_MARKET,
  evaluateBitSlicedDomainMask32,
} from "../src/lib/bitsliced_profiles.ts";
import {
  MKT_CROSS_GAME_PARLAY,
  MKT_LIVE_IN_PLAY,
  deriveMarketClassMask8,
} from "../src/lib/market_class_bits.ts";
import {
  loadCompiledDomainProfiles,
  resolveWinningProfileHandle32,
} from "../src/lib/profile_loader.ts";
import {
  CHANNEL_BIT_MAP,
  ORACLE_TIER_BIT_MAP,
  PROP_SCOPE_BIT_MAP,
  STAT_CAT_BIT_MAP,
} from "../src/lib/profile_token_maps.ts";
import {
  type DomainMask32,
  type DomainProfileManifestToml,
  type DomainProfileRuleToml,
  type F402ProfileHandle32,
  type GSLiveProfileHandle32,
  type PmProfileHandle32,
  ProfileCodeByteTable,
  ProfileDomainFaultError,
  UNMATCHED_PROFILE_HANDLE,
  brandDomainMask32,
  brandProfileBitIdx,
  brandProfileNumber,
  handleBitIdx5,
  handleCategory5,
  handleDelay3,
  handleDomain2,
  handleProfileNumber16,
  isMatchedProfileHandle32,
  packProfileHandle32,
  parseDomainProfileCode,
  unpackProfileHandle32,
} from "../src/lib/profile_types.ts";

interface MutableRule {
  id?: number;
  profile_number: number;
  code: string;
  priority: number;
  channel_allow: string[];
  required_market_mask: number;
  forbidden_market_mask: number;
  required_flags_mask?: number;
  stat_cat_allow?: string[];
  prop_scope_allow?: string[];
  oracle_tier_allow?: string[];
  partner_id?: number;
  min_tickets: number;
  min_clv_bps: number;
  max_target_win_cv_permille?: number;
  delay_tier: number;
  max_to_win_cents: number;
  action_flags: string[];
}

interface MutableManifest {
  meta: { schema_version: number; max_profiles_per_domain: number };
  f402: { profile: Array<MutableRule> };
  gslive: { profile: Array<MutableRule> };
  pm: { profile: Array<MutableRule> };
}

function cloneManifest(): MutableManifest {
  return JSON.parse(JSON.stringify(profileToml));
}

function serializeTestTomlManifest(manifest: MutableManifest): string {
  const formatArray = (arr: readonly string[]): string =>
    `[${arr.map((s) => JSON.stringify(s)).join(", ")}]`;

  const formatSection = (
    header: string,
    rules: ReadonlyArray<DomainProfileRuleToml>,
  ): string =>
    rules
      .map((rule) => {
        const lines: string[] = [`[[${header}]]`];
        for (const [k, v] of Object.entries(rule)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            lines.push(`${k} = ${formatArray(v.map(String))}`);
          } else if (typeof v === "string") {
            lines.push(`${k} = ${JSON.stringify(v)}`);
          } else {
            lines.push(`${k} = ${String(v)}`);
          }
        }
        return lines.join("\n");
      })
      .join("\n\n");

  return [
    `[meta]\nschema_version = ${manifest.meta.schema_version}\nmax_profiles_per_domain = ${manifest.meta.max_profiles_per_domain}`,
    formatSection("f402.profile", manifest.f402.profile),
    formatSection("gslive.profile", manifest.gslive.profile),
    formatSection("pm.profile", manifest.pm.profile),
  ].join("\n\n");
}

function loadMutated(mutator: (manifest: MutableManifest) => void) {
  const m = cloneManifest();
  mutator(m);
  const text = serializeTestTomlManifest(m);
  const manifestArg: DomainProfileManifestToml = m;
  return loadCompiledDomainProfiles(manifestArg, text);
}

describe("profile_loader & bit-sliced domain handles", () => {
  test("cold-start TOML import + raw disk text parity validates SHA-256 and populates all 3 domains", async () => {
    const bundle = loadCompiledDomainProfiles();
    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.profileTomlSha256).toMatch(/^[0-9a-f]{64}$/);

    const rawDiskText = await Bun.file(
      new URL("../design/domain.profile.toml", import.meta.url),
    ).text();
    const expectedRawSha = new Bun.CryptoHasher("sha256")
      .update(rawDiskText)
      .digest("hex");
    const parityBundle = loadCompiledDomainProfiles(profileToml, rawDiskText);
    expect(parityBundle.profileTomlSha256).toBe(expectedRawSha);

    expect(bundle.f402CodeTable.entryCount).toBe(2);
    expect(bundle.gsliveCodeTable.entryCount).toBe(4);
    expect(bundle.pmCodeTable.entryCount).toBe(1);

    // Sign bit (matched1) is 1 on matched handles and 0 on UNMATCHED_PROFILE_HANDLE
    expect(isMatchedProfileHandle32(UNMATCHED_PROFILE_HANDLE)).toBe(false);
    expect((UNMATCHED_PROFILE_HANDLE | 0) >= 0).toBe(true);

    const sniperHandle = bundle.gsliveCodeTable.lookupString(
      "GSLIVE_MICRO_MARKET_SNIPER",
    );
    expect(isMatchedProfileHandle32(sniperHandle)).toBe(true);
    expect((sniperHandle | 0) < 0).toBe(true);
    expect(unpackProfileHandle32(sniperHandle)).toEqual({
      matched: true,
      domainCode2: 2,
      domain: "GSLIVE",
      delayTier: 1,
      bitIdx: brandProfileBitIdx("GSLIVE", 30),
      categoryCode5: 6,
      profileNumber: brandProfileNumber("GSLIVE", 202),
    });

    // UTF-8 byte-slice lookup with zero allocation
    const slab = new TextEncoder().encode(
      "prefix|F402_REC_ROUND_ROBIN|PM_ARB_GATEWAY_BRIDGE|",
    );
    const f402Slice = bundle.f402CodeTable.lookupUtf8Slice(slab, 7, 20);
    expect(isMatchedProfileHandle32(f402Slice)).toBe(true);
    expect(handleProfileNumber16(f402Slice)).toBe(
      brandProfileNumber("F402", 101),
    );

    const pmSlice = bundle.pmCodeTable.lookupUtf8Slice(slab, 28, 21);
    expect(isMatchedProfileHandle32(pmSlice)).toBe(true);
    expect(handleProfileNumber16(pmSlice)).toBe(brandProfileNumber("PM", 301));
    expect(handleDomain2(pmSlice)).toBe(3);

    expect(bundle.gsliveCodeTable.lookupUtf8Slice(slab, 7, 20)).toBe(
      UNMATCHED_PROFILE_HANDLE,
    );
    expect(bundle.f402CodeTable.lookupString("DOES_NOT_EXIST")).toBe(
      UNMATCHED_PROFILE_HANDLE,
    );
  });

  test("rejects TOML drift, cross-domain leaks, duplicate priority, ID bounds, and capacity at startup", () => {
    expect(() =>
      loadCompiledDomainProfiles(
        profileToml,
        "# drifted\n[meta]\nschema_version=2\n",
      ),
    ).toThrow(/ERR_PROFILE_TOML_TEXT_DRIFT/);

    expect(() =>
      loadMutated((m) => {
        m.f402.profile[0]!.code = "GSLIVE_MICRO_WRONG";
      }),
    ).toThrow(/ERR_PROFILE_DOMAIN_LEAK/);

    expect(() =>
      loadMutated((m) => {
        m.f402.profile[0]!.channel_allow = ["GSBUILDER"];
      }),
    ).toThrow(/ERR_PROFILE_DOMAIN_LEAK/);

    expect(() =>
      loadMutated((m) => {
        m.gslive.profile[0]!.channel_allow = ["ALERT"];
      }),
    ).toThrow(/ERR_PROFILE_DOMAIN_LEAK/);

    expect(() =>
      loadMutated((m) => {
        m.gslive.profile[0]!.profile_number = 102;
      }),
    ).toThrow(/ERR_PROFILE_NUMBER_DOMAIN_BOUNDS/);

    expect(() =>
      loadMutated((m) => {
        m.pm.profile[0]!.profile_number = 299;
      }),
    ).toThrow(/ERR_PROFILE_NUMBER_DOMAIN_BOUNDS/);

    expect(() =>
      loadMutated((m) => {
        m.gslive.profile[1]!.priority = m.gslive.profile[0]!.priority;
      }),
    ).toThrow(/ERR_DUPLICATE_PROFILE_PRIORITY/);

    expect(() =>
      loadMutated((m) => {
        m.gslive.profile[1]!.code = m.gslive.profile[0]!.code;
      }),
    ).toThrow(/ERR_DUPLICATE_PROFILE_CODE/);

    expect(() =>
      loadMutated((m) => {
        m.gslive.profile[1]!.profile_number =
          m.gslive.profile[0]!.profile_number;
      }),
    ).toThrow(/ERR_DUPLICATE_PROFILE_NUMBER/);

    expect(() =>
      loadMutated((m) => {
        m.gslive.profile[0]!.stat_cat_allow = ["NON_EXISTENT_STAT"];
      }),
    ).toThrow(/ERR_UNKNOWN_PROFILE_TOKEN/);

    expect(() =>
      loadMutated((m) => {
        m.meta.max_profiles_per_domain = 2;
      }),
    ).toThrow(/ERR_PROFILE_TOML_CAPACITY_EXCEEDED/);

    expect(() => parseDomainProfileCode("F402", "GSLIVE_MICRO_BAD")).toThrow(
      ProfileDomainFaultError,
    );
    expect(() => brandProfileNumber("PM", 199)).toThrow(
      ProfileDomainFaultError,
    );
  });

  test("enforces compile-time domain handle safety and resolves AF12/GSLive/PM slices via Math.clz32", () => {
    const bundle = loadCompiledDomainProfiles();

    const packedGslive = packProfileHandle32(
      "GSLIVE",
      brandProfileNumber("GSLIVE", 202),
      6,
      brandProfileBitIdx("GSLIVE", 30),
      1,
      true,
    );
    expect(handleDomain2(packedGslive)).toBe(2);
    expect(handleDelay3(packedGslive)).toBe(1);
    expect(handleBitIdx5(packedGslive)).toBe(brandProfileBitIdx("GSLIVE", 30));
    expect(handleCategory5(packedGslive)).toBe(6);

    const f402MaskZero: DomainMask32<"F402"> = brandDomainMask32("F402", 0);
    // @ts-expect-error F402 mask cannot be passed to GSLIVE handle column
    resolveWinningProfileHandle32(bundle.gsliveHandlesByBitIdx32, f402MaskZero);
    // @ts-expect-error GSLIVE handle is not assignable to F402 handle
    const crossHandle: F402ProfileHandle32 = packedGslive;
    // @ts-expect-error PM handle is not assignable to GSLIVE handle
    const crossPmHandle: GSLiveProfileHandle32 =
      bundle.pmHandlesByBitIdx32[31]!;
    expect([crossHandle, crossPmHandle]).toHaveLength(2);

    // 1. AF12 19 pregame soccer micro-markets (0x30) -> #202 (delay 1, bitIdx 30)
    const microMask = evaluateBitSlicedDomainMask32(
      "GSLIVE",
      bundle.tables,
      DOMAIN_GSLIVE,
      {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: deriveMarketClassMask8(
          false,
          1,
          1,
          false,
          true,
          false,
        ),
        ticketCount: 19,
        avgClvBps: 599,
      },
    );
    const microWinner: GSLiveProfileHandle32 = resolveWinningProfileHandle32(
      bundle.gsliveHandlesByBitIdx32,
      microMask,
    );
    expect(isMatchedProfileHandle32(microWinner)).toBe(true);
    expect(handleProfileNumber16(microWinner)).toBe(
      brandProfileNumber("GSLIVE", 202),
    );
    expect(handleDelay3(microWinner)).toBe(1);

    // 2. AF12 NHL 2-leg SOG BetBuilder (0x2a) -> #203
    const sgpMask = evaluateBitSlicedDomainMask32(
      "GSLIVE",
      bundle.tables,
      DOMAIN_GSLIVE,
      {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: deriveMarketClassMask8(
          false,
          2,
          1,
          true,
          false,
          false,
        ),
        ticketCount: 1,
        avgClvBps: 0,
      },
    );
    const sgpWinner = resolveWinningProfileHandle32(
      bundle.gsliveHandlesByBitIdx32,
      sgpMask,
    );
    expect(handleProfileNumber16(sgpWinner)).toBe(
      brandProfileNumber("GSLIVE", 203),
    );
    expect(handleDelay3(sgpWinner)).toBe(2);

    // 3. AF12 NBA/NFL single props (0x28) -> #204
    const propMask = evaluateBitSlicedDomainMask32(
      "GSLIVE",
      bundle.tables,
      DOMAIN_GSLIVE,
      {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: deriveMarketClassMask8(
          false,
          1,
          1,
          true,
          false,
          false,
        ),
        ticketCount: 7,
        avgClvBps: 15,
      },
    );
    const propWinner = resolveWinningProfileHandle32(
      bundle.gsliveHandlesByBitIdx32,
      propMask,
    );
    expect(handleProfileNumber16(propWinner)).toBe(
      brandProfileNumber("GSLIVE", 204),
    );
    expect(handleDelay3(propWinner)).toBe(3);

    // 4. Multi-match priority test: Live + Micro (0x31) satisfies BOTH #201 (prio 5) & would miss #202 (forbidden live bit),
    // whereas Live + BetBuilder (0x03) matches both #201 (prio 5, bit 31) and #203 (prio 15, bit 29) -> #201 wins via Math.clz32
    const liveSgpMask = evaluateBitSlicedDomainMask32(
      "GSLIVE",
      bundle.tables,
      DOMAIN_GSLIVE,
      {
        channelId: CHANNEL_BIT_MAP.GSLIVE!,
        marketClassMask:
          MKT_LIVE_IN_PLAY |
          deriveMarketClassMask8(true, 2, 1, false, false, false),
        ticketCount: 5,
        avgClvBps: 200,
      },
    );
    const liveSgpWinner = resolveWinningProfileHandle32(
      bundle.gsliveHandlesByBitIdx32,
      liveSgpMask,
    );
    expect(handleProfileNumber16(liveSgpWinner)).toBe(
      brandProfileNumber("GSLIVE", 201),
    );

    // Scalar threshold drop: low CLV drops #201 (min_clv_bps=150) leaving #203 as winner
    const lowClvLiveSgpMask = evaluateBitSlicedDomainMask32(
      "GSLIVE",
      bundle.tables,
      DOMAIN_GSLIVE,
      {
        channelId: CHANNEL_BIT_MAP.GSLIVE!,
        marketClassMask:
          MKT_LIVE_IN_PLAY |
          deriveMarketClassMask8(true, 2, 1, false, false, false),
        ticketCount: 5,
        avgClvBps: 10,
      },
    );
    const fallbackWinner = resolveWinningProfileHandle32(
      bundle.gsliveHandlesByBitIdx32,
      lowClvLiveSgpMask,
    );
    expect(handleProfileNumber16(fallbackWinner)).toBe(
      brandProfileNumber("GSLIVE", 203),
    );

    // 5. F402 Internet Round Robin (#101) & ALERT Sentinel (#102)
    const rrMask = evaluateBitSlicedDomainMask32(
      "F402",
      bundle.tables,
      DOMAIN_FANTASY_402,
      {
        channelId: CHANNEL_BIT_MAP.Internet!,
        marketClassMask: MKT_CROSS_GAME_PARLAY,
        ticketCount: 4,
      },
    );
    expect(
      handleProfileNumber16(
        resolveWinningProfileHandle32(bundle.f402HandlesByBitIdx32, rrMask),
      ),
    ).toBe(brandProfileNumber("F402", 101));

    const alertMask = evaluateBitSlicedDomainMask32(
      "F402",
      bundle.tables,
      DOMAIN_FANTASY_402,
      {
        channelId: CHANNEL_BIT_MAP.ALERT!,
        marketClassMask: 0,
        ticketCount: 1,
      },
    );
    expect(
      handleProfileNumber16(
        resolveWinningProfileHandle32(bundle.f402HandlesByBitIdx32, alertMask),
      ),
    ).toBe(brandProfileNumber("F402", 102));

    // 6. PM Gateway (#301) & unmatched fast-path
    const pmMask = evaluateBitSlicedDomainMask32(
      "PM",
      bundle.tables,
      DOMAIN_PREDICTION_MARKET,
      {
        channelId: CHANNEL_BIT_MAP.GATEWAY!,
        marketClassMask: 0,
        ticketCount: 1,
      },
    );
    const pmWinner: PmProfileHandle32 = resolveWinningProfileHandle32(
      bundle.pmHandlesByBitIdx32,
      pmMask,
    );
    expect(handleProfileNumber16(pmWinner)).toBe(brandProfileNumber("PM", 301));
    expect(
      resolveWinningProfileHandle32(
        bundle.gsliveHandlesByBitIdx32,
        brandDomainMask32("GSLIVE", 0),
      ),
    ).toBe(UNMATCHED_PROFILE_HANDLE);
  });

  test("evaluates statCat, propScope, oracleTier, riskFlags, partner_id, and targetWinCv guards", () => {
    const bundle = loadMutated((m) => {
      const target = m.gslive.profile.find((r) => r.profile_number === 202);
      if (target) {
        target.stat_cat_allow = ["THROW_INS", "TACKLES"];
        target.prop_scope_allow = ["TEAM", "MATCH"];
        target.oracle_tier_allow = ["NONE"];
        target.required_flags_mask = 0x05;
        target.partner_id = 118;
        target.max_target_win_cv_permille = 120;
      }
    });

    const maskReq = deriveMarketClassMask8(false, 1, 1, false, true, false);
    const fullMatch = evaluateBitSlicedDomainMask32(
      "GSLIVE",
      bundle.tables,
      DOMAIN_GSLIVE,
      {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: maskReq,
        statCatId: STAT_CAT_BIT_MAP.THROW_INS!,
        propScopeId: PROP_SCOPE_BIT_MAP.TEAM!,
        oracleTierId: ORACLE_TIER_BIT_MAP.NONE!,
        riskFlagsMask: 0x07,
        partnerId: 118,
        ticketCount: 6,
        avgClvBps: 300,
        targetWinCvPermille: 90,
      },
    );
    expect(
      handleProfileNumber16(
        resolveWinningProfileHandle32(
          bundle.gsliveHandlesByBitIdx32,
          fullMatch,
        ),
      ),
    ).toBe(brandProfileNumber("GSLIVE", 202));

    // Wrong statCatId drops #202
    expect(
      evaluateBitSlicedDomainMask32("GSLIVE", bundle.tables, DOMAIN_GSLIVE, {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: maskReq,
        statCatId: STAT_CAT_BIT_MAP.CORNERS!,
        propScopeId: PROP_SCOPE_BIT_MAP.TEAM!,
        oracleTierId: ORACLE_TIER_BIT_MAP.NONE!,
        riskFlagsMask: 0x05,
        partnerId: 118,
        ticketCount: 6,
        avgClvBps: 300,
        targetWinCvPermille: 90,
      }),
    ).toBe(brandDomainMask32("GSLIVE", 0));

    // Wrong propScopeId or oracleTierId drops #202
    expect(
      evaluateBitSlicedDomainMask32("GSLIVE", bundle.tables, DOMAIN_GSLIVE, {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: maskReq,
        statCatId: STAT_CAT_BIT_MAP.THROW_INS!,
        propScopeId: PROP_SCOPE_BIT_MAP.PLAYER!,
        oracleTierId: ORACLE_TIER_BIT_MAP.NONE!,
        riskFlagsMask: 0x05,
      }),
    ).toBe(brandDomainMask32("GSLIVE", 0));

    expect(
      evaluateBitSlicedDomainMask32("GSLIVE", bundle.tables, DOMAIN_GSLIVE, {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: maskReq,
        statCatId: STAT_CAT_BIT_MAP.THROW_INS!,
        propScopeId: PROP_SCOPE_BIT_MAP.MATCH!,
        oracleTierId: ORACLE_TIER_BIT_MAP.PINNACLE_XML!,
        riskFlagsMask: 0x05,
      }),
    ).toBe(brandDomainMask32("GSLIVE", 0));

    // Missing required risk flag bit drops #202
    expect(
      evaluateBitSlicedDomainMask32("GSLIVE", bundle.tables, DOMAIN_GSLIVE, {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: maskReq,
        riskFlagsMask: 0x01,
      }),
    ).toBe(brandDomainMask32("GSLIVE", 0));

    // Wrong partnerId, high targetWinCvPermille, or low min_tickets drops #202
    expect(
      evaluateBitSlicedDomainMask32("GSLIVE", bundle.tables, DOMAIN_GSLIVE, {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: maskReq,
        riskFlagsMask: 0x05,
        partnerId: 999,
        ticketCount: 10,
        avgClvBps: 300,
        targetWinCvPermille: 50,
      }),
    ).toBe(brandDomainMask32("GSLIVE", 0));

    expect(
      evaluateBitSlicedDomainMask32("GSLIVE", bundle.tables, DOMAIN_GSLIVE, {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: maskReq,
        riskFlagsMask: 0x05,
        partnerId: 118,
        ticketCount: 10,
        avgClvBps: 300,
        targetWinCvPermille: 250,
      }),
    ).toBe(brandDomainMask32("GSLIVE", 0));

    expect(
      evaluateBitSlicedDomainMask32("GSLIVE", bundle.tables, DOMAIN_GSLIVE, {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: maskReq,
        riskFlagsMask: 0x05,
        partnerId: 118,
        ticketCount: 2,
      }),
    ).toBe(brandDomainMask32("GSLIVE", 0));

    // Out-of-bounds LUT IDs fail closed to 0 without throwing
    expect(
      evaluateBitSlicedDomainMask32("GSLIVE", bundle.tables, DOMAIN_GSLIVE, {
        channelId: -1,
        marketClassMask: maskReq,
      }),
    ).toBe(brandDomainMask32("GSLIVE", 0));
    expect(
      evaluateBitSlicedDomainMask32("GSLIVE", bundle.tables, DOMAIN_GSLIVE, {
        channelId: CHANNEL_BIT_MAP.GSBUILDER!,
        marketClassMask: maskReq,
        statCatId: 99,
      }),
    ).toBe(brandDomainMask32("GSLIVE", 0));
  });

  test("validates ProfileCodeByteTable reverse LUT, slice boundaries, and handle packing bounds", () => {
    const bundle = loadCompiledDomainProfiles();
    expect(
      bundle.gsliveCodeTable.codeForBitIdx(brandProfileBitIdx("GSLIVE", 31)),
    ).toBe(parseDomainProfileCode("GSLIVE", "GSLIVE_INPLAY_SHARP").code);
    expect(
      bundle.gsliveCodeTable.codeForBitIdx(brandProfileBitIdx("GSLIVE", 30)),
    ).toBe(parseDomainProfileCode("GSLIVE", "GSLIVE_MICRO_MARKET_SNIPER").code);
    expect(
      bundle.gsliveCodeTable.codeForBitIdx(brandProfileBitIdx("GSLIVE", 10)),
    ).toBeNull();

    // Slice boundary safety
    const emptyBytes = new Uint8Array(4);
    expect(bundle.f402CodeTable.lookupUtf8Slice(emptyBytes, -1, 2)).toBe(
      UNMATCHED_PROFILE_HANDLE,
    );
    expect(bundle.f402CodeTable.lookupUtf8Slice(emptyBytes, 2, 10)).toBe(
      UNMATCHED_PROFILE_HANDLE,
    );
    expect(bundle.f402CodeTable.lookupUtf8Slice(emptyBytes, 0, 0)).toBe(
      UNMATCHED_PROFILE_HANDLE,
    );
    expect(bundle.f402CodeTable.lookupString("")).toBe(
      UNMATCHED_PROFILE_HANDLE,
    );
    expect(bundle.f402CodeTable.lookupString("A".repeat(260))).toBe(
      UNMATCHED_PROFILE_HANDLE,
    );

    // Custom open-addressed hash table probe coverage across multiple entries
    const table = new ProfileCodeByteTable([
      [
        parseDomainProfileCode("PM", "PM_ARB_ONE").code,
        packProfileHandle32(
          "PM",
          brandProfileNumber("PM", 301),
          9,
          brandProfileBitIdx("PM", 31),
          1,
          true,
        ),
      ],
      [
        parseDomainProfileCode("PM", "PM_MAKER_TWO").code,
        packProfileHandle32(
          "PM",
          brandProfileNumber("PM", 302),
          10,
          brandProfileBitIdx("PM", 30),
          2,
          true,
        ),
      ],
      [
        parseDomainProfileCode("PM", "PM_HEDGE_THREE").code,
        packProfileHandle32(
          "PM",
          brandProfileNumber("PM", 303),
          11,
          brandProfileBitIdx("PM", 29),
          3,
          true,
        ),
      ],
    ]);
    expect(handleProfileNumber16(table.lookupString("PM_HEDGE_THREE"))).toBe(
      brandProfileNumber("PM", 303),
    );
    expect(table.lookupString("PM_HEDGE_FOUR")).toBe(UNMATCHED_PROFILE_HANDLE);

    // Boundary errors for bitIdx and handle pack fields
    expect(() => brandProfileBitIdx("GSLIVE", -1)).toThrow(
      /ERR_PROFILE_BIT_IDX_BOUNDS/,
    );
    expect(() => brandProfileBitIdx("GSLIVE", 32)).toThrow(
      /ERR_PROFILE_BIT_IDX_BOUNDS/,
    );
    expect(() =>
      packProfileHandle32(
        "PM",
        brandProfileNumber("PM", 301),
        32,
        brandProfileBitIdx("PM", 0),
        1,
        true,
      ),
    ).toThrow(/ERR_PROFILE_CATEGORY_BITS/);
    expect(() =>
      packProfileHandle32(
        "PM",
        brandProfileNumber("PM", 301),
        9,
        brandProfileBitIdx("PM", 0),
        8,
        true,
      ),
    ).toThrow(/ERR_PROFILE_DELAY_TIER_BOUNDS/);
  });
});
