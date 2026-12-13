// GENERATED FILE — do not edit. Sources:
// design/profiles.f402.toml,
// design/profiles.gslive.toml,
// design/profiles.pm.toml.
// Regenerate with: bun run profiles:gen
//
// Domain-partitioned CSR layout. Domain d owns the contiguous slice
// [DOMAIN_PROFILE_OFFSET_COL[d], +DOMAIN_PROFILE_LEN_COL[d]); every row in that
// slice belongs to d, so a hot path never masks a domain out of a row it reads.
// A "domain" field is banned in the TOMLs: the file names the domain, and
// domain = "BOTH" fails the build.
// Profiles: f402=2 gslive=4 pm=0.

export const PROFILES_SCHEMA_VERSION = 2 as const;
export const PROFILE_COUNT = 6;

/** Domain codes from the brand registry; index 0 is unused on purpose. */
export const PROFILE_DOMAIN_CODES = { f402: 1, gslive: 2, pm: 3 } as const;
export type ProfileDomainKey = keyof typeof PROFILE_DOMAIN_CODES;
export type ProfileDomainCode =
  (typeof PROFILE_DOMAIN_CODES)[ProfileDomainKey];
export const PROFILE_DOMAIN_NAMES = ["(unused)", "f402", "gslive", "pm"] as const;

/** Channel bit order (vendor/bridge layer). A channel's bit is 1 << index. */
export const PROFILE_CHANNELS = ["Internet", "ALERT", "BLOCKED", "GATEWAY", "CSLEVEL2", "GSBUILDER", "GSLIVE"] as const;
export const PROFILE_ACTION_FLAGS = ["EXCLUDE_VOLUME", "EXCLUDE_CLV", "SORT_BOTTOM", "TAG_HIGH_TAIL_LIABILITY", "ASSIGN_TIER1_12S", "CAP_MICRO_TO_WIN", "AUDIT_STALE_GRADING", "PIN_TRIAGE_TOP", "FLAG_ARB_EXIT", "LINK_COUNTERPARTY_BOOK", "ENFORCE_SGP_CORRELATION_TAX", "ENABLE_BROADCAST_SURGE_FILTER", "VERIFY_COMBO_HASH_LADDER", "SCAN_OPPOSITE_SIDE_BUYBACK"] as const;

// Index 0 is unused: domain codes start at 1.
export const DOMAIN_PROFILE_OFFSET_COL = new Int32Array([0, 0, 2, 6]);
export const DOMAIN_PROFILE_LEN_COL = new Int32Array([0, 2, 4, 0]);
export const DOMAIN_PROFILE_ACTIVE_WINDOW_DAYS_COL = new Int32Array([0, 14, 14, 14]);

export const PROFILE_ID_COL = new Int32Array([1, 2, 1, 2, 3, 4]);
export const PROFILE_DOMAIN_COL = new Int32Array([1, 1, 2, 2, 2, 2]);
export const PROFILE_PRIORITY_COL = new Int32Array([1, 80, 5, 10, 15, 25]);
export const PROFILE_CHANNEL_MASK_COL = new Int32Array([6, 1, 96, 96, 96, 96]);
export const PROFILE_REQUIRED_MARKET_MASK_COL = new Uint8Array([0, 4, 1, 48, 2, 8]);
export const PROFILE_FORBIDDEN_MARKET_MASK_COL = new Uint8Array([0, 0, 0, 1, 0, 18]);
export const PROFILE_MIN_TICKETS_COL = new Int32Array([1, 3, 3, 5, 1, 2]);
export const PROFILE_MIN_CLV_BPS_COL = new Int32Array([-32768, -32768, 150, 250, 0, 0]);
export const PROFILE_MAX_CV_PERMILLE_COL = new Int32Array([65535, 65535, 65535, 65535, 65535, 65535]);
export const PROFILE_DELAY_TIER_COL = new Int32Array([0, 4, 1, 1, 2, 3]);
export const PROFILE_MAX_TO_WIN_CENTS_COL = new Int32Array([0, 500000, 25000, 15000, 20000, 30000]);
export const PROFILE_CODE_COL = ["F402_SENTINEL_MIRROR", "F402_REC_ROUND_ROBIN", "GSLIVE_INPLAY_SHARP", "GSLIVE_MICRO_MARKET_SNIPER", "GSLIVE_BETBUILDER_SGP", "GSLIVE_STANDARD_PLAYER_PROP"] as const;
export const PROFILE_ACTION_FLAGS_COL = [["EXCLUDE_VOLUME", "EXCLUDE_CLV", "SORT_BOTTOM"], ["TAG_HIGH_TAIL_LIABILITY"], ["ENABLE_BROADCAST_SURGE_FILTER", "ASSIGN_TIER1_12S", "PIN_TRIAGE_TOP"], ["ASSIGN_TIER1_12S", "CAP_MICRO_TO_WIN", "AUDIT_STALE_GRADING", "PIN_TRIAGE_TOP"], ["ENFORCE_SGP_CORRELATION_TAX", "VERIFY_COMBO_HASH_LADDER"], ["SCAN_OPPOSITE_SIDE_BUYBACK"]] as const;
