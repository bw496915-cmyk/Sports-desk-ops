/**
 * @file lib/gen_profiles/emit.ts
 * @description Render the compiled profile tables as `src/lib/profiles.generated.ts`.
 *
 * The output is the CSR-sliced SoA the hot path reads: one contiguous run of
 * column arrays per domain, ordered by priority, plus `DOMAIN_PROFILE_OFFSET_COL`
 * / `DOMAIN_PROFILE_LEN_COL` so an evaluator jumps to `[start, end)` instead of
 * scanning every profile and masking the domain out of each row.
 *
 * `PROFILE_REQUIRED_MARKET_MASK_COL` / `PROFILE_FORBIDDEN_MARKET_MASK_COL` are the
 * `MarketClassMask8` half; `PROFILE_CHANNEL_MASK_COL` is the vendor/bridge half.
 * They are never combined into one decision at build time — the evaluator tests
 * both, and a profile that needs "pregame micro-markets" writes it in the market
 * mask rather than inferring it from GSBUILDER.
 */

import { ACTION_FLAGS, CHANNELS, type CompiledProfiles } from "./schema.ts";

export const PROFILES_GENERATED_PATH = "src/lib/profiles.generated.ts";

function numbers(values: readonly number[]): string {
  return values.map(String).join(", ");
}

function strings(values: readonly string[]): string {
  return values.map((value) => JSON.stringify(value)).join(", ");
}

function stringMatrix(values: readonly (readonly string[])[]): string {
  return values.map((row) => `[${strings(row)}]`).join(", ");
}

export function renderProfilesModule(compiled: CompiledProfiles): string {
  const { profiles, domains } = compiled;
  const counts = (["f402", "gslive", "pm"] as const)
    .map((key) => `${key}=${domains[key].length}`)
    .join(" ");
  return `// GENERATED FILE — do not edit. Sources: design/profiles.f402.toml,
// design/profiles.gslive.toml, design/profiles.pm.toml.
// Regenerate with: bun run profiles:gen
//
// Domain-partitioned CSR layout. Domain d owns the contiguous slice
// [DOMAIN_PROFILE_OFFSET_COL[d], +DOMAIN_PROFILE_LEN_COL[d]); every row in that
// slice belongs to d, so a hot path never masks a domain out of a row it reads.
// A "domain" field is banned in the TOMLs: the file names the domain, and
// domain = "BOTH" fails the build.
// Profiles: ${counts}.

export const PROFILES_SCHEMA_VERSION = ${compiled.schemaVersion} as const;
export const PROFILE_COUNT = ${profiles.length};

/** Domain codes: 1=F402, 2=GSLIVE, 3=PM. Index 0 is unused on purpose. */
export const PROFILE_DOMAIN_CODES = { f402: 1, gslive: 2, pm: 3 } as const;
export type ProfileDomainKey = keyof typeof PROFILE_DOMAIN_CODES;
export type ProfileDomainCode = 1 | 2 | 3;
export const PROFILE_DOMAIN_NAMES = ["(unused)", "f402", "gslive", "pm"] as const;

/** Channel bit order (vendor/bridge layer). A channel's bit is 1 << index. */
export const PROFILE_CHANNELS = [${strings(CHANNELS)}] as const;
export const PROFILE_ACTION_FLAGS = [${strings(ACTION_FLAGS)}] as const;

// Index 0 is unused: domain codes are 1=F402, 2=GSLIVE, 3=PM.
export const DOMAIN_PROFILE_OFFSET_COL = new Int32Array([0, ${domains.f402.offset}, ${domains.gslive.offset}, ${domains.pm.offset}]);
export const DOMAIN_PROFILE_LEN_COL = new Int32Array([0, ${domains.f402.length}, ${domains.gslive.length}, ${domains.pm.length}]);
export const DOMAIN_PROFILE_ACTIVE_WINDOW_DAYS_COL = new Int32Array([0, ${domains.f402.activeWindowDays}, ${domains.gslive.activeWindowDays}, ${domains.pm.activeWindowDays}]);

export const PROFILE_ID_COL = new Int32Array([${numbers(profiles.map((p) => p.id))}]);
export const PROFILE_DOMAIN_COL = new Int32Array([${numbers(profiles.map((p) => p.domainCode))}]);
export const PROFILE_PRIORITY_COL = new Int32Array([${numbers(profiles.map((p) => p.priority))}]);
export const PROFILE_CHANNEL_MASK_COL = new Int32Array([${numbers(profiles.map((p) => p.channelMask))}]);
export const PROFILE_REQUIRED_MARKET_MASK_COL = new Uint8Array([${numbers(profiles.map((p) => p.requiredMarketMask))}]);
export const PROFILE_FORBIDDEN_MARKET_MASK_COL = new Uint8Array([${numbers(profiles.map((p) => p.forbiddenMarketMask))}]);
export const PROFILE_MIN_TICKETS_COL = new Int32Array([${numbers(profiles.map((p) => p.minTickets))}]);
export const PROFILE_MIN_CLV_BPS_COL = new Int32Array([${numbers(profiles.map((p) => p.minClvBps))}]);
export const PROFILE_MAX_CV_PERMILLE_COL = new Int32Array([${numbers(profiles.map((p) => p.maxTargetWinCvPermille))}]);
export const PROFILE_DELAY_TIER_COL = new Int32Array([${numbers(profiles.map((p) => p.delayTier))}]);
export const PROFILE_MAX_TO_WIN_CENTS_COL = new Int32Array([${numbers(profiles.map((p) => p.maxToWinCents))}]);
export const PROFILE_CODE_COL = [${strings(profiles.map((p) => p.code))}] as const;
export const PROFILE_ACTION_FLAGS_COL = [${stringMatrix(profiles.map((p) => p.actionFlags))}] as const;
`;
}
