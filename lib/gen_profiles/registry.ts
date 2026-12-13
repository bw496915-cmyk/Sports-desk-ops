/**
 * @file lib/gen_profiles/registry.ts
 * @description The generic contract between the profile compiler and a brand.
 *
 * Core logic stays generic (AGENTS.md): this module knows no brand or tenant. A
 * brand layer supplies `ProfileDomainSpec` entries — key, code, source file,
 * bridge channel allowlist — and the compiler validates every TOML against that
 * spec. Adding a domain is a brand-file change, never a compiler one.
 */

export interface ProfileDomainSpec {
  /** The domain name; also the TOML table and the `profiles.<key>.toml` suffix. */
  readonly key: string;
  /** Stable numeric code used by the CSR columns; 1-based, index 0 stays unused. */
  readonly code: number;
  /** Repo-relative TOML path, e.g. `design/profiles.<key>.toml`. */
  readonly sourceFile: string;
  /** The channels this brand's bridge actually emits for the domain. */
  readonly channelAllowlist: readonly string[];
}

export class ProfileRegistryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ProfileRegistryError";
  }
}

/** The brand's symbol vocabularies; bit order is the array order. */
export interface ProfileVocabulary {
  /** Bridge channels; a channel's bit is 1 << index. */
  readonly channels: readonly string[];
  /** Action flags a profile may carry (names only, not bits). */
  readonly actionFlags: readonly string[];
}

export interface ProfileDomainRegistry {
  readonly specs: readonly ProfileDomainSpec[];
  /** key → code, for the generated constant. */
  readonly codes: Readonly<Record<string, number>>;
  /** code → name, index 0 unused, for the generated names array. */
  readonly names: readonly string[];
  byKey(key: string): ProfileDomainSpec | null;
  byCode(code: number): ProfileDomainSpec | null;
}

/** Validates the brand's specs and indexes them by key and code. */
export function createProfileDomainRegistry(
  specs: readonly ProfileDomainSpec[],
): ProfileDomainRegistry {
  if (specs.length === 0) {
    throw new ProfileRegistryError(
      "ERR_PROFILE_REGISTRY_EMPTY",
      "a profile domain registry needs at least one domain",
    );
  }
  const keys = new Set<string>();
  const codes = new Set<number>();
  let maxCode = 0;
  for (const spec of specs) {
    if (!/^[a-z][a-z0-9_]*$/.test(spec.key)) {
      throw new ProfileRegistryError(
        "ERR_PROFILE_REGISTRY_KEY",
        `domain key ${JSON.stringify(spec.key)} must be lowercase snake_case`,
      );
    }
    if (keys.has(spec.key)) {
      throw new ProfileRegistryError(
        "ERR_PROFILE_REGISTRY_DUPLICATE",
        `duplicate domain key ${spec.key}`,
      );
    }
    keys.add(spec.key);
    if (!Number.isInteger(spec.code) || spec.code < 1) {
      throw new ProfileRegistryError(
        "ERR_PROFILE_REGISTRY_CODE",
        `domain ${spec.key}: code must be a positive integer`,
      );
    }
    if (codes.has(spec.code)) {
      throw new ProfileRegistryError(
        "ERR_PROFILE_REGISTRY_DUPLICATE",
        `duplicate domain code ${spec.code}`,
      );
    }
    codes.add(spec.code);
    if (spec.channelAllowlist.length === 0) {
      throw new ProfileRegistryError(
        "ERR_PROFILE_REGISTRY_CHANNEL",
        `domain ${spec.key}: channelAllowlist must not be empty`,
      );
    }
    if (!spec.sourceFile.startsWith("design/")) {
      throw new ProfileRegistryError(
        "ERR_PROFILE_REGISTRY_PATH",
        `domain ${spec.key}: sourceFile must live under design/, got ${spec.sourceFile}`,
      );
    }
    if (!spec.sourceFile.includes(`profiles.${spec.key}.toml`)) {
      throw new ProfileRegistryError(
        "ERR_PROFILE_REGISTRY_PATH",
        `domain ${spec.key}: sourceFile must be design/profiles.${spec.key}.toml, got ${spec.sourceFile}`,
      );
    }
    maxCode = Math.max(maxCode, spec.code);
  }
  const names: string[] = ["(unused)"];
  for (let code = 1; code <= maxCode; code++) {
    names.push(specs.find((spec) => spec.code === code)?.key ?? "(unused)");
  }
  const codesByKey: Record<string, number> = {};
  for (const spec of specs) codesByKey[spec.key] = spec.code;
  return {
    specs,
    codes: codesByKey,
    names,
    byKey: (key) => specs.find((spec) => spec.key === key) ?? null,
    byCode: (code) => specs.find((spec) => spec.code === code) ?? null,
  };
}
