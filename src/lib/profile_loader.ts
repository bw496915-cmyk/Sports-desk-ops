/**
 * @file src/lib/profile_loader.ts
 * @description Cold-start TOML manifest loader verifying optional raw-text `Bun.deepEquals` parity
 * and SHA-256 digest before compiling bit-sliced LUTs, `ProfileCodeByteTable`, and pre-packed
 * `DomainUint32Column` handle columns with zero casts in the loader.
 */

import profileToml from "../../design/domain.profile.toml" with { type: "toml" };
import {
  type ActiveDomainCode,
  type BitSlicedDomainTables,
  CHANNEL_LUT_SIZE,
  DOMAIN_COUNT,
  DOMAIN_FANTASY_402,
  DOMAIN_GSLIVE,
  DOMAIN_PREDICTION_MARKET,
  MAX_PROFILES_PER_DOMAIN,
  MKT_BITS_COUNT,
  ORACLE_TIER_LUT_SIZE,
  PROP_SCOPE_LUT_SIZE,
  RISK_FLAG_BITS_COUNT,
  STAT_CAT_LUT_SIZE,
} from "./bitsliced_profiles.ts";
import {
  CHANNEL_BIT_MAP,
  ORACLE_TIER_BIT_MAP,
  PROP_SCOPE_BIT_MAP,
  STAT_CAT_BIT_MAP,
} from "./profile_token_maps.ts";
import {
  type DomainMask32,
  type DomainProfileCode,
  type DomainProfileManifestToml,
  type DomainProfileRuleToml,
  type DomainUint32Column,
  type F402ProfileHandle32,
  type GSLiveProfileHandle32,
  type PackedProfileHandle32,
  type PmProfileHandle32,
  ProfileCodeByteTable,
  type ProfileDomainTag,
  ProfileDomainFaultError,
  UNMATCHED_PROFILE_HANDLE,
  brandProfileBitIdx,
  brandProfileNumber,
  createDomainUint32Column,
  packProfileHandle32,
  parseDomainProfileCode,
} from "./profile_types.ts";

const MSB_BIT_INDEX = 31 as const;
const DEFAULT_MAX_CV_PERMILLE = 65535 as const;
const PARTNER_WILDCARD = 0 as const;
const CHANNEL_SHIFT = 4 as const;
const STAT_SHIFT = 4 as const;
const SCOPE_SHIFT = 3 as const;
const ORACLE_SHIFT = 2 as const;
const MKT_SHIFT = 3 as const;
const FLAG_SHIFT = 4 as const;
const DOMAIN_SLOT_SHIFT = 5 as const;
const ALL_BITS_32 = 0xffff_ffff >>> 0;

const DOMAIN_CHANNEL_ALLOWLIST: Record<
  ActiveDomainCode,
  ReadonlySet<string>
> = {
  [DOMAIN_FANTASY_402]: new Set([
    "Internet",
    "ALERT",
    "BLOCKED",
    "GATEWAY",
    "CSLEVEL2",
  ]),
  [DOMAIN_GSLIVE]: new Set(["GSBUILDER", "GSLIVE", "BLOCKED"]),
  [DOMAIN_PREDICTION_MARKET]: new Set(["GATEWAY", "BLOCKED"]),
};

export interface CompiledDomainProfileBundle {
  readonly schemaVersion: number;
  readonly profileTomlSha256: string;
  readonly tables: BitSlicedDomainTables;
  readonly f402HandlesByBitIdx32: DomainUint32Column<F402ProfileHandle32>;
  readonly gsliveHandlesByBitIdx32: DomainUint32Column<GSLiveProfileHandle32>;
  readonly pmHandlesByBitIdx32: DomainUint32Column<PmProfileHandle32>;
  readonly f402CodeTable: ProfileCodeByteTable<"F402">;
  readonly gsliveCodeTable: ProfileCodeByteTable<"GSLIVE">;
  readonly pmCodeTable: ProfileCodeByteTable<"PM">;
}

/**
 * Cold-start initializer: compiles `DomainProfileManifestToml` (loaded via static
 * `with { type: "toml" }` import for zero runtime disk I/O across Workers and `--compile`),
 * verifies `Bun.deepEquals(manifest, Bun.TOML.parse(rawText))` parity when raw TOML text
 * is provided, computes `profileTomlSha256`, populates `BitSlicedDomainTables`, and emits
 * domain-branded `DomainUint32Column<PackedProfileHandle32<D>>`.
 *
 * Note: Bun `1.4.5` (`a7733435c`) aliases same-path ESM imports across `{ type: "toml" }`
 * and `{ type: "text" }` in its module cache, so static loading keeps a single `{ type: "toml" }`
 * binding and computes deterministic `JSON.stringify(manifest)` SHA-256 unless `rawText` is passed.
 */
export function loadCompiledDomainProfiles(
  manifest: DomainProfileManifestToml = profileToml,
  rawText?: string,
): CompiledDomainProfileBundle {
  if (rawText !== undefined) {
    const reparsed = Bun.TOML.parse(rawText);
    if (!Bun.deepEquals(manifest, reparsed)) {
      throw new ProfileDomainFaultError(
        "ERR_PROFILE_TOML_TEXT_DRIFT",
        "compiled TOML manifest differs from Bun.TOML.parse(rawText)",
      );
    }
  }

  const digestInput = rawText ?? JSON.stringify(manifest);
  const profileTomlSha256 = new Bun.CryptoHasher("sha256")
    .update(digestInput)
    .digest("hex");

  const tables: BitSlicedDomainTables = {
    domainValidMask32: new Uint32Array(DOMAIN_COUNT),
    channelAllowLut32: new Uint32Array(DOMAIN_COUNT * CHANNEL_LUT_SIZE),
    statCatAllowLut32: new Uint32Array(DOMAIN_COUNT * STAT_CAT_LUT_SIZE),
    propScopeAllowLut32: new Uint32Array(DOMAIN_COUNT * PROP_SCOPE_LUT_SIZE),
    oracleTierAllowLut32: new Uint32Array(DOMAIN_COUNT * ORACLE_TIER_LUT_SIZE),
    mktNotRequiredLut32: new Uint32Array(DOMAIN_COUNT * MKT_BITS_COUNT).fill(
      ALL_BITS_32,
    ),
    mktNotForbiddenLut32: new Uint32Array(DOMAIN_COUNT * MKT_BITS_COUNT).fill(
      ALL_BITS_32,
    ),
    flagNotRequiredLut32: new Uint32Array(
      DOMAIN_COUNT * RISK_FLAG_BITS_COUNT,
    ).fill(ALL_BITS_32),
    profileNumberCol: new Uint16Array(DOMAIN_COUNT * MAX_PROFILES_PER_DOMAIN),
    partnerIdFilterCol: new Uint16Array(DOMAIN_COUNT * MAX_PROFILES_PER_DOMAIN),
    minTicketsCol: new Uint16Array(DOMAIN_COUNT * MAX_PROFILES_PER_DOMAIN),
    minClvBpsCol: new Int16Array(DOMAIN_COUNT * MAX_PROFILES_PER_DOMAIN),
    maxCvPermilleCol: new Uint16Array(DOMAIN_COUNT * MAX_PROFILES_PER_DOMAIN),
    delayTierCol: new Uint8Array(DOMAIN_COUNT * MAX_PROFILES_PER_DOMAIN),
    maxToWinCentsCol: new Uint32Array(DOMAIN_COUNT * MAX_PROFILES_PER_DOMAIN),
  };

  const seenProfileNumbers = new Set<number>();
  const seenProfileCodes = new Set<string>();
  const maxPerDomain = manifest.meta.max_profiles_per_domain;

  const f402Built = transposeDomainSection(
    "F402",
    DOMAIN_FANTASY_402,
    manifest.f402.profile,
    maxPerDomain,
    seenProfileNumbers,
    seenProfileCodes,
    tables,
  );

  const gsliveBuilt = transposeDomainSection(
    "GSLIVE",
    DOMAIN_GSLIVE,
    manifest.gslive.profile,
    maxPerDomain,
    seenProfileNumbers,
    seenProfileCodes,
    tables,
  );

  const pmBuilt = transposeDomainSection(
    "PM",
    DOMAIN_PREDICTION_MARKET,
    manifest.pm ? manifest.pm.profile : [],
    maxPerDomain,
    seenProfileNumbers,
    seenProfileCodes,
    tables,
  );

  return {
    schemaVersion: manifest.meta.schema_version,
    profileTomlSha256,
    tables,
    f402HandlesByBitIdx32: f402Built.handlesByBitIdx32,
    gsliveHandlesByBitIdx32: gsliveBuilt.handlesByBitIdx32,
    pmHandlesByBitIdx32: pmBuilt.handlesByBitIdx32,
    f402CodeTable: f402Built.codeTable,
    gsliveCodeTable: gsliveBuilt.codeTable,
    pmCodeTable: pmBuilt.codeTable,
  };
}

function transposeDomainSection<D extends ProfileDomainTag>(
  domainTag: D,
  domainCode: ActiveDomainCode,
  rules: readonly DomainProfileRuleToml<D>[],
  maxProfiles: number,
  seenProfileNumbers: Set<number>,
  seenProfileCodes: Set<string>,
  tables: BitSlicedDomainTables,
): {
  handlesByBitIdx32: DomainUint32Column<PackedProfileHandle32<D>>;
  codeTable: ProfileCodeByteTable<D>;
} {
  if (rules.length > maxProfiles || rules.length > MAX_PROFILES_PER_DOMAIN) {
    throw new ProfileDomainFaultError(
      "ERR_PROFILE_TOML_CAPACITY_EXCEEDED",
      `domain=${domainTag}:count=${rules.length}:max=${Math.min(maxProfiles, MAX_PROFILES_PER_DOMAIN)}`,
    );
  }

  const handlesByBitIdx32 = createDomainUint32Column<PackedProfileHandle32<D>>(
    MAX_PROFILES_PER_DOMAIN,
  );
  const codeEntries: Array<
    readonly [DomainProfileCode<D>, PackedProfileHandle32<D>]
  > = [];
  const allowedChannels = DOMAIN_CHANNEL_ALLOWLIST[domainCode];
  const seenPriorities = new Set<number>();

  const sorted = [...rules].sort(
    (a, b) => a.priority - b.priority || a.profile_number - b.profile_number,
  );

  for (let rank = 0; rank < sorted.length; rank++) {
    const rule = sorted[rank];
    if (!rule) continue;

    if (seenPriorities.has(rule.priority)) {
      throw new ProfileDomainFaultError(
        "ERR_DUPLICATE_PROFILE_PRIORITY",
        `domain=${domainTag}:priority=${rule.priority}:code=${rule.code}`,
      );
    }
    seenPriorities.add(rule.priority);

    const { code: brandedCode, categoryCode5 } = parseDomainProfileCode(
      domainTag,
      rule.code,
    );
    const brandedNumber = brandProfileNumber(domainTag, rule.profile_number);

    if (seenProfileCodes.has(brandedCode)) {
      throw new ProfileDomainFaultError(
        "ERR_DUPLICATE_PROFILE_CODE",
        brandedCode,
      );
    }
    seenProfileCodes.add(brandedCode);

    if (seenProfileNumbers.has(brandedNumber)) {
      throw new ProfileDomainFaultError(
        "ERR_DUPLICATE_PROFILE_NUMBER",
        String(brandedNumber),
      );
    }
    seenProfileNumbers.add(brandedNumber);

    // Map priority rank 0 -> MSB (bit 31) so Math.clz32 resolves winner in 1 instruction
    const rawBitIdx = MSB_BIT_INDEX - rank;
    const brandedBitIdx = brandProfileBitIdx(domainTag, rawBitIdx);
    const bitMask = (1 << rawBitIdx) >>> 0;
    tables.domainValidMask32[domainCode] =
      ((tables.domainValidMask32[domainCode] ?? 0) | bitMask) >>> 0;

    // Pre-pack 32/32-bit handle (bit 31 = 1 matched) into SoA column indexed by rawBitIdx
    const packedHandle = packProfileHandle32(
      domainTag,
      brandedNumber,
      categoryCode5,
      brandedBitIdx,
      rule.delay_tier,
      true,
    );
    handlesByBitIdx32[rawBitIdx] = packedHandle;
    codeEntries.push([brandedCode, packedHandle]);

    for (let i = 0; i < rule.channel_allow.length; i++) {
      const chName = rule.channel_allow[i];
      if (chName === undefined) continue;
      if (!allowedChannels.has(chName)) {
        throw new ProfileDomainFaultError(
          "ERR_PROFILE_DOMAIN_LEAK",
          `domain=${domainTag}:profile=${brandedCode}:channel=${chName}`,
        );
      }
      const chId = CHANNEL_BIT_MAP[chName];
      if (chId === undefined || chId >= CHANNEL_LUT_SIZE) {
        throw new ProfileDomainFaultError("ERR_UNKNOWN_PROFILE_TOKEN", chName);
      }
      const idx = (domainCode << CHANNEL_SHIFT) | chId;
      tables.channelAllowLut32[idx] =
        ((tables.channelAllowLut32[idx] ?? 0) | bitMask) >>> 0;
    }

    populateCodeLut(
      tables.statCatAllowLut32,
      domainCode << STAT_SHIFT,
      STAT_CAT_LUT_SIZE,
      rule.stat_cat_allow ?? ["ALL"],
      STAT_CAT_BIT_MAP,
      bitMask,
    );
    populateCodeLut(
      tables.propScopeAllowLut32,
      domainCode << SCOPE_SHIFT,
      PROP_SCOPE_LUT_SIZE,
      rule.prop_scope_allow ?? ["ALL"],
      PROP_SCOPE_BIT_MAP,
      bitMask,
    );
    populateCodeLut(
      tables.oracleTierAllowLut32,
      domainCode << ORACLE_SHIFT,
      ORACLE_TIER_LUT_SIZE,
      rule.oracle_tier_allow ?? ["ALL"],
      ORACLE_TIER_BIT_MAP,
      bitMask,
    );

    const mktBase = domainCode << MKT_SHIFT;
    for (let b = 0; b < MKT_BITS_COUNT; b++) {
      if (((rule.required_market_mask >>> b) & 1) === 1) {
        tables.mktNotRequiredLut32[mktBase + b] =
          ((tables.mktNotRequiredLut32[mktBase + b] ?? 0) & ~bitMask) >>> 0;
      }
      if (((rule.forbidden_market_mask >>> b) & 1) === 1) {
        tables.mktNotForbiddenLut32[mktBase + b] =
          ((tables.mktNotForbiddenLut32[mktBase + b] ?? 0) & ~bitMask) >>> 0;
      }
    }

    const flagBase = domainCode << FLAG_SHIFT;
    const reqFlags = (rule.required_flags_mask ?? 0) >>> 0;
    for (let f = 0; f < RISK_FLAG_BITS_COUNT; f++) {
      if (((reqFlags >>> f) & 1) === 1) {
        tables.flagNotRequiredLut32[flagBase + f] =
          ((tables.flagNotRequiredLut32[flagBase + f] ?? 0) & ~bitMask) >>> 0;
      }
    }

    const scalarSlot = (domainCode << DOMAIN_SLOT_SHIFT) + rawBitIdx;
    tables.profileNumberCol[scalarSlot] = brandedNumber;
    tables.partnerIdFilterCol[scalarSlot] = rule.partner_id ?? PARTNER_WILDCARD;
    tables.minTicketsCol[scalarSlot] = rule.min_tickets;
    tables.minClvBpsCol[scalarSlot] = rule.min_clv_bps;
    tables.maxCvPermilleCol[scalarSlot] =
      rule.max_target_win_cv_permille ?? DEFAULT_MAX_CV_PERMILLE;
    tables.delayTierCol[scalarSlot] = rule.delay_tier;
    tables.maxToWinCentsCol[scalarSlot] = rule.max_to_win_cents >>> 0;
  }

  return {
    handlesByBitIdx32,
    codeTable: new ProfileCodeByteTable<D>(codeEntries),
  };
}

function populateCodeLut(
  lut: Uint32Array,
  baseOffset: number,
  lutSize: number,
  tokens: readonly string[],
  bitMap: Readonly<Record<string, number>>,
  bitMask: number,
): void {
  if (tokens.length === 1 && tokens[0] === "ALL") {
    for (let code = 0; code < lutSize; code++) {
      lut[baseOffset + code] = ((lut[baseOffset + code] ?? 0) | bitMask) >>> 0;
    }
    return;
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
    const code = bitMap[token];
    if (code === undefined || code >= lutSize) {
      throw new ProfileDomainFaultError("ERR_UNKNOWN_PROFILE_TOKEN", token);
    }
    lut[baseOffset + code] = ((lut[baseOffset + code] ?? 0) | bitMask) >>> 0;
  }
}

/**
 * Hot-path O(1) winner lookup: resolves a domain-branded `DomainMask32<D>` directly
 * into a pre-packed `PackedProfileHandle32<D>` via `Math.clz32` + single array load.
 * Zero heap allocations and zero casts on the hot path.
 */
export function resolveWinningProfileHandle32<D extends ProfileDomainTag>(
  handlesByBitIdx32: DomainUint32Column<PackedProfileHandle32<D>>,
  matchedMask32: DomainMask32<NoInfer<D>>,
): PackedProfileHandle32<D> {
  if (matchedMask32 === 0) {
    return UNMATCHED_PROFILE_HANDLE;
  }
  const bitIdx = MSB_BIT_INDEX - Math.clz32(matchedMask32);
  return handlesByBitIdx32[bitIdx] ?? UNMATCHED_PROFILE_HANDLE;
}
