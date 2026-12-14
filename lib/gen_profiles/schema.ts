/**
 * @file lib/gen_profiles/schema.ts
 * @description Parse and validate the domain-partitioned profile TOMLs.
 *
 * Generic by construction (AGENTS.md): the domains, their codes, source paths and
 * bridge channel allowlists arrive as `ProfileDomainSpec` data from the brand
 * layer; the channels and action flags arrive as `ProfileVocabulary`. This module
 * names no brand.
 *
 * Two orthogonal layers are kept separate in a row:
 *   - vendor/bridge: the file's domain and `channel_allow`.
 *   - market/execution: `required_market_mask` / `forbidden_market_mask` over
 *     `MarketClassMask8` bits. A profile never infers market shape from a channel.
 *
 * A row carrying `domain` is rejected, and `domain = "BOTH"` fails with
 * ERR_PROFILE_DOMAIN_BOTH; a channel outside the file's allowlist fails with
 * ERR_PROFILE_DOMAIN_LEAK.
 */

import { isRecord } from "../shared_primitives.ts";
import {
  MARKET_CLASS_MASK_ALL,
  MARKET_CLASS_BIT_NAMES,
} from "../../src/lib/market_class_bits.ts";
import type { ProfileDomainSpec, ProfileVocabulary } from "./registry.ts";

export const PROFILE_SCHEMA_VERSION = 2 as const;
export const PROFILE_MAX_PER_DOMAIN = 32;

export class ProfileBuildError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ProfileBuildError";
  }
}

export interface ProfileRow {
  readonly id: number;
  readonly code: string;
  readonly priority: number;
  readonly domain: string;
  readonly domainCode: number;
  readonly channelAllow: readonly string[];
  readonly requiredMarketMask: number;
  readonly forbiddenMarketMask: number;
  readonly minTickets: number;
  readonly minClvBps: number;
  readonly maxTargetWinCvPermille: number;
  readonly delayTier: number;
  readonly maxToWinCents: number;
  readonly actionFlags: readonly string[];
  readonly channelMask: number;
  readonly sourceFile: string;
}

export interface DomainSlice {
  readonly key: string;
  readonly code: number;
  readonly activeWindowDays: number;
  readonly offset: number;
  readonly length: number;
}

export interface CompiledProfiles {
  readonly schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  readonly profiles: readonly ProfileRow[];
  readonly domains: Readonly<Record<string, DomainSlice>>;
}

const INT16_MIN = -32768;
const INT16_MAX = 32767;
const PERMILLE_MAX = 65535;
const MARKET_MASK_MAX = 0xff;

function requireStringArray(
  raw: unknown,
  field: string,
  profileCode: string,
  vocabulary: readonly string[],
): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ProfileBuildError(
      "ERR_PROFILE_FIELD",
      `profile ${profileCode}: ${field} must be a non-empty array`,
    );
  }
  const allowed = new Set(vocabulary);
  for (const value of raw) {
    if (typeof value !== "string" || !allowed.has(value)) {
      throw new ProfileBuildError(
        "ERR_PROFILE_UNKNOWN_SYMBOL",
        `profile ${profileCode}: ${field} has unknown value ${JSON.stringify(value)}`,
      );
    }
  }
  return raw as readonly string[];
}

function requireInteger(
  raw: unknown,
  field: string,
  profileCode: string,
  min: number,
  max: number,
  fallback?: number,
): number {
  const value = raw === undefined ? fallback : raw;
  if (value === undefined) {
    throw new ProfileBuildError(
      "ERR_PROFILE_FIELD",
      `profile ${profileCode}: missing ${field}`,
    );
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ProfileBuildError(
      "ERR_PROFILE_FIELD",
      `profile ${profileCode}: ${field} must be an integer`,
    );
  }
  if (value < min || value > max) {
    throw new ProfileBuildError(
      "ERR_PROFILE_RANGE",
      `profile ${profileCode}: ${field}=${value} is outside [${min}, ${max}]`,
    );
  }
  return value;
}

/** One bit per channel name, in the brand's channel order. */
export function channelMaskOf(
  names: readonly string[],
  vocabulary: ProfileVocabulary,
): number {
  let mask = 0;
  for (const name of names) {
    const index = vocabulary.channels.indexOf(name);
    if (index < 0) {
      throw new ProfileBuildError(
        "ERR_PROFILE_UNKNOWN_SYMBOL",
        `unknown channel ${name}`,
      );
    }
    mask |= 1 << index;
  }
  return mask;
}

export interface ParsedDomainDoc {
  readonly spec: ProfileDomainSpec;
  readonly activeWindowDays: number;
  readonly maxProfilesPerDomain: number;
  readonly rawProfiles: readonly Record<string, unknown>[];
}

/** Parse one domain file's TOML into its raw profile rows (validation happens once, later). */
export function parseDomainDoc(
  spec: ProfileDomainSpec,
  tomlText: string,
  vocabulary: ProfileVocabulary,
  parseToml: (text: string) => unknown = Bun.TOML.parse,
): ParsedDomainDoc {
  const sourceFile = spec.sourceFile;
  let parsed: unknown;
  try {
    parsed = parseToml(tomlText);
  } catch (error) {
    throw new ProfileBuildError(
      "ERR_PROFILE_TOML",
      `${sourceFile}: not valid TOML (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!isRecord(parsed)) {
    throw new ProfileBuildError(
      "ERR_PROFILE_TOML",
      `${sourceFile}: expected a TOML table`,
    );
  }
  const meta = parsed["meta"];
  if (!isRecord(meta)) {
    throw new ProfileBuildError(
      "ERR_PROFILE_FIELD",
      `${sourceFile}: missing [meta]`,
    );
  }
  if (meta["schema_version"] !== PROFILE_SCHEMA_VERSION) {
    throw new ProfileBuildError(
      "ERR_PROFILE_SCHEMA_VERSION",
      `${sourceFile}: schema_version must be ${PROFILE_SCHEMA_VERSION}`,
    );
  }
  const maxProfiles = meta["max_profiles_per_domain"];
  const maxProfilesPerDomain =
    maxProfiles === undefined
      ? PROFILE_MAX_PER_DOMAIN
      : requireInteger(
          maxProfiles,
          "meta.max_profiles_per_domain",
          sourceFile,
          1,
          PROFILE_MAX_PER_DOMAIN,
        );
  const domainTable = parsed[spec.key];
  if (!isRecord(domainTable)) {
    throw new ProfileBuildError(
      "ERR_PROFILE_FIELD",
      `${sourceFile}: missing [${spec.key}]`,
    );
  }
  for (const other of Object.keys(parsed)) {
    if (other === "meta" || other === spec.key) continue;
    if (other === "profile") continue;
    throw new ProfileBuildError(
      "ERR_PROFILE_DOMAIN_LEAK",
      `${sourceFile}: holds a [${other}] table; a domain file may only hold [${spec.key}]`,
    );
  }
  const activeWindowDays = requireInteger(
    domainTable["active_window_days"],
    `${spec.key}.active_window_days`,
    sourceFile,
    0,
    3650,
  );
  const rawProfiles = domainTable["profile"];
  const list =
    rawProfiles === undefined
      ? []
      : Array.isArray(rawProfiles)
        ? rawProfiles
        : [rawProfiles];
  for (const row of list) {
    if (!isRecord(row)) {
      throw new ProfileBuildError(
        "ERR_PROFILE_FIELD",
        `${sourceFile}: every [[${spec.key}.profile]] must be a table`,
      );
    }
  }
  void vocabulary;
  return {
    spec,
    activeWindowDays,
    maxProfilesPerDomain,
    rawProfiles: list as readonly Record<string, unknown>[],
  };
}

function requireMarketMask(
  raw: unknown,
  field: string,
  profileCode: string,
): number {
  const mask = requireInteger(raw, field, profileCode, 0, MARKET_MASK_MAX);
  const unknownBits = mask & ~MARKET_CLASS_MASK_ALL;
  if (unknownBits !== 0) {
    const names = Object.entries(MARKET_CLASS_BIT_NAMES)
      .map(([bit, name]) => `${name}=${bit}`)
      .join(", ");
    throw new ProfileBuildError(
      "ERR_PROFILE_MARKET_MASK",
      `profile ${profileCode}: ${field}=${mask} sets undefined market bits (${unknownBits}); known: ${names}`,
    );
  }
  return mask;
}

/** Validate every domain and pack the rows into the CSR order (domain, priority, id). */
export function compileProfileDocs(
  docs: readonly ParsedDomainDoc[],
  vocabulary: ProfileVocabulary,
): CompiledProfiles {
  const ordered = [...docs].sort((a, b) => a.spec.code - b.spec.code);
  const profiles: ProfileRow[] = [];
  const domains: Record<string, DomainSlice> = {};
  for (const doc of ordered) {
    const key = doc.spec.key;
    const rows = doc.rawProfiles;
    if (rows.length > doc.maxProfilesPerDomain) {
      throw new ProfileBuildError(
        "ERR_PROFILE_TOO_MANY",
        `${doc.spec.sourceFile}: ${rows.length} profiles exceeds max_profiles_per_domain=${doc.maxProfilesPerDomain}`,
      );
    }
    const ids = new Set<number>();
    const codes = new Set<string>();
    const priorities = new Set<number>();
    const sliced: ProfileRow[] = [];
    for (const raw of rows) {
      if (raw["domain"] !== undefined) {
        if (raw["domain"] === "BOTH") {
          throw new ProfileBuildError(
            "ERR_PROFILE_DOMAIN_BOTH",
            `${doc.spec.sourceFile}: domain = "BOTH" is banned; the domain is the file, and a rule may not span two bridges`,
          );
        }
        throw new ProfileBuildError(
          "ERR_PROFILE_DOMAIN_FIELD",
          `${doc.spec.sourceFile}: a profile row may not carry a "domain" field; the file names the domain`,
        );
      }
      const code = raw["code"];
      if (typeof code !== "string" || code.trim() === "") {
        throw new ProfileBuildError(
          "ERR_PROFILE_FIELD",
          `${doc.spec.sourceFile}: every profile needs a non-empty code`,
        );
      }
      const id = requireInteger(raw["id"], "id", code, 1, 32);
      if (ids.has(id)) {
        throw new ProfileBuildError(
          "ERR_PROFILE_DUPLICATE",
          `${doc.spec.sourceFile}: duplicate id ${id}`,
        );
      }
      ids.add(id);
      if (codes.has(code)) {
        throw new ProfileBuildError(
          "ERR_PROFILE_DUPLICATE",
          `${doc.spec.sourceFile}: duplicate code ${code}`,
        );
      }
      codes.add(code);
      const priority = requireInteger(
        raw["priority"],
        "priority",
        code,
        0,
        1000,
      );
      if (priorities.has(priority)) {
        throw new ProfileBuildError(
          "ERR_PROFILE_DUPLICATE",
          `${doc.spec.sourceFile}: duplicate priority ${priority}`,
        );
      }
      priorities.add(priority);
      const channelAllow = requireStringArray(
        raw["channel_allow"],
        "channel_allow",
        code,
        vocabulary.channels,
      );
      const allowedChannels = new Set(doc.spec.channelAllowlist);
      for (const channel of channelAllow) {
        if (!allowedChannels.has(channel)) {
          throw new ProfileBuildError(
            "ERR_PROFILE_DOMAIN_LEAK",
            `ERR_PROFILE_DOMAIN_LEAK: domain=${key} profile=${code} forbids channel=${channel}`,
          );
        }
      }
      const requiredMarketMask = requireMarketMask(
        raw["required_market_mask"],
        "required_market_mask",
        code,
      );
      const forbiddenMarketMask = requireMarketMask(
        raw["forbidden_market_mask"],
        "forbidden_market_mask",
        code,
      );
      if ((requiredMarketMask & forbiddenMarketMask) !== 0) {
        throw new ProfileBuildError(
          "ERR_PROFILE_MARKET_MASK",
          `profile ${code}: required and forbidden market masks overlap (${requiredMarketMask} & ${forbiddenMarketMask}); the rule can never match`,
        );
      }
      const actionFlags = requireStringArray(
        raw["action_flags"],
        "action_flags",
        code,
        vocabulary.actionFlags,
      );
      sliced.push({
        id,
        code,
        priority,
        domain: key,
        domainCode: doc.spec.code,
        channelAllow,
        requiredMarketMask,
        forbiddenMarketMask,
        minTickets: requireInteger(
          raw["min_tickets"],
          "min_tickets",
          code,
          0,
          1_000_000,
        ),
        minClvBps: requireInteger(
          raw["min_clv_bps"],
          "min_clv_bps",
          code,
          INT16_MIN,
          INT16_MAX,
          INT16_MIN,
        ),
        maxTargetWinCvPermille: requireInteger(
          raw["max_target_win_cv_permille"],
          "max_target_win_cv_permille",
          code,
          0,
          PERMILLE_MAX,
          PERMILLE_MAX,
        ),
        delayTier: requireInteger(raw["delay_tier"], "delay_tier", code, 0, 10),
        maxToWinCents: requireInteger(
          raw["max_to_win_cents"],
          "max_to_win_cents",
          code,
          0,
          2_000_000_000,
        ),
        actionFlags,
        channelMask: channelMaskOf(channelAllow, vocabulary),
        sourceFile: doc.spec.sourceFile,
      });
    }
    sliced.sort(
      (left, right) => left.priority - right.priority || left.id - right.id,
    );
    const offset = profiles.length;
    profiles.push(...sliced);
    domains[key] = {
      key,
      code: doc.spec.code,
      activeWindowDays: doc.activeWindowDays,
      offset,
      length: sliced.length,
    };
  }
  return { schemaVersion: PROFILE_SCHEMA_VERSION, profiles, domains };
}
