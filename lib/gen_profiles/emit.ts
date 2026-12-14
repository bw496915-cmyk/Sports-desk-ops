/**
 * @file lib/gen_profiles/emit.ts
 * @description Render the compiled profile tables as `src/lib/profiles.generated.ts`.
 *
 * Generic: the domain keys, codes, names, channels and action flags all come from
 * the brand layer's registry and vocabulary. This module names no brand.
 *
 * The output is the CSR-sliced SoA the hot path reads: one contiguous run of
 * column arrays per domain, ordered by priority, plus `DOMAIN_PROFILE_OFFSET_COL`
 * / `DOMAIN_PROFILE_LEN_COL` so an evaluator jumps to `[start, end)` instead of
 * scanning every profile and masking the domain out of each row.
 */

import type { CompiledProfiles } from "./schema.ts";
import type { ProfileDomainRegistry, ProfileVocabulary } from "./registry.ts";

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

function offsetList(
  registry: ProfileDomainRegistry,
  compiled: CompiledProfiles,
): number[] {
  const out: number[] = [];
  for (const spec of registry.specs)
    out.push(compiled.domains[spec.key]?.offset ?? 0);
  return out;
}

function lengthList(
  registry: ProfileDomainRegistry,
  compiled: CompiledProfiles,
): number[] {
  const out: number[] = [];
  for (const spec of registry.specs)
    out.push(compiled.domains[spec.key]?.length ?? 0);
  return out;
}

function windowList(
  registry: ProfileDomainRegistry,
  compiled: CompiledProfiles,
): number[] {
  const out: number[] = [];
  for (const spec of registry.specs) {
    out.push(compiled.domains[spec.key]?.activeWindowDays ?? 0);
  }
  return out;
}

export function renderProfilesModule(
  compiled: CompiledProfiles,
  registry: ProfileDomainRegistry,
  vocabulary: ProfileVocabulary,
): string {
  const { profiles } = compiled;
  const sourceList = registry.specs
    .map((spec) => spec.sourceFile)
    .join(",\n// ");
  const counts = registry.specs
    .map((spec) => `${spec.key}=${compiled.domains[spec.key]?.length ?? 0}`)
    .join(" ");
  const codes = registry.specs
    .map((spec) => `${spec.key}: ${spec.code}`)
    .join(", ");
  return `// GENERATED FILE — do not edit. Sources:
// ${sourceList}.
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

/** Domain codes from the brand registry; index 0 is unused on purpose. */
export const PROFILE_DOMAIN_CODES = { ${codes} } as const;
export type ProfileDomainKey = keyof typeof PROFILE_DOMAIN_CODES;
export type ProfileDomainCode =
  (typeof PROFILE_DOMAIN_CODES)[ProfileDomainKey];
export const PROFILE_DOMAIN_NAMES = [${strings(registry.names)}] as const;

/** Channel bit order (vendor/bridge layer). A channel's bit is 1 << index. */
export const PROFILE_CHANNELS = [${strings(vocabulary.channels)}] as const;
export const PROFILE_ACTION_FLAGS = [${strings(vocabulary.actionFlags)}] as const;

// Index 0 is unused: domain codes start at 1.
export const DOMAIN_PROFILE_OFFSET_COL = new Int32Array([0, ${numbers(offsetList(registry, compiled))}]);
export const DOMAIN_PROFILE_LEN_COL = new Int32Array([0, ${numbers(lengthList(registry, compiled))}]);
export const DOMAIN_PROFILE_ACTIVE_WINDOW_DAYS_COL = new Int32Array([0, ${numbers(windowList(registry, compiled))}]);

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
