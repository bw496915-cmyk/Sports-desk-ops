/**
 * @file lib/gen_profiles/schema.ts
 * @description Parse and validate the domain-partitioned profile TOMLs.
 *
 * Two orthogonal layers, and the profile table keeps them separate:
 *   - vendor/bridge (the file + `channel_allow`): which engine carried the ticket.
 *   - market/execution (`required_market_mask` / `forbidden_market_mask`): what the
 *     bet is, as `MarketClassMask8` bits from `src/lib/market_class_bits.ts`.
 * A profile never infers market shape from the channel; AF12 lost that distinction
 * when GSBUILDER was treated as "multi-leg", so 26 single-leg pregame props were
 * bucketed with the one real BetBuilder.
 *
 * The domain is the FILE, never a row field: a row that carries `domain` is
 * rejected, and `domain = "BOTH"` fails with ERR_PROFILE_DOMAIN_BOTH. A channel
 * outside the file's domain allowlist fails with ERR_PROFILE_DOMAIN_LEAK.
 */

import {
  MARKET_CLASS_MASK_ALL,
  MARKET_CLASS_BIT_NAMES,
} from "../../src/lib/market_class_bits.ts";

export const PROFILE_SCHEMA_VERSION = 2 as const;
export const PROFILE_MAX_PER_DOMAIN = 32;

export const DOMAIN_CODES = {
  f402: 1,
  gslive: 2,
  pm: 3,
} as const;

export type DomainKey = keyof typeof DOMAIN_CODES;
export type DomainCode = (typeof DOMAIN_CODES)[DomainKey];

export const DOMAIN_KEYS: readonly DomainKey[] = ["f402", "gslive", "pm"];

/** One domain per file, in CSR order. Never a shared file, never the repo root. */
export const PROFILE_SOURCES: readonly (readonly [DomainKey, string])[] = [
  ["f402", "design/profiles.f402.toml"],
  ["gslive", "design/profiles.gslive.toml"],
  ["pm", "design/profiles.pm.toml"],
];

export const DOMAIN_NAMES: readonly string[] = [
  "(unused)",
  "f402",
  "gslive",
  "pm",
];

/** The channels each domain's bridge actually emits. */
export const DOMAIN_CHANNEL_ALLOWLIST: Readonly<
  Record<DomainKey, readonly string[]>
> = {
  f402: ["Internet", "ALERT", "BLOCKED", "GATEWAY", "CSLEVEL2"],
  gslive: ["GSBUILDER", "GSLIVE", "BLOCKED"],
  pm: ["GATEWAY", "BLOCKED"],
};

export const CHANNELS = [
  "Internet",
  "ALERT",
  "BLOCKED",
  "GATEWAY",
  "CSLEVEL2",
  "GSBUILDER",
  "GSLIVE",
] as const;

export const ACTION_FLAGS = [
  "EXCLUDE_VOLUME",
  "EXCLUDE_CLV",
  "SORT_BOTTOM",
  "TAG_HIGH_TAIL_LIABILITY",
  "ASSIGN_TIER1_12S",
  "CAP_MICRO_TO_WIN",
  "AUDIT_STALE_GRADING",
  "PIN_TRIAGE_TOP",
  "FLAG_ARB_EXIT",
  "LINK_COUNTERPARTY_BOOK",
  "ENFORCE_SGP_CORRELATION_TAX",
  "ENABLE_BROADCAST_SURGE_FILTER",
  "VERIFY_COMBO_HASH_LADDER",
  "SCAN_OPPOSITE_SIDE_BUYBACK",
] as const;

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
  readonly domain: DomainKey;
  readonly domainCode: DomainCode;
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
  readonly key: DomainKey;
  readonly code: DomainCode;
  readonly activeWindowDays: number;
  readonly offset: number;
  readonly length: number;
}

export interface CompiledProfiles {
  readonly schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  readonly profiles: readonly ProfileRow[];
  readonly domains: Readonly<Record<DomainKey, DomainSlice>>;
}

const INT16_MIN = -32768;
const INT16_MAX = 32767;
const PERMILLE_MAX = 65535;
const MARKET_MASK_MAX = 0xff;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

/** One bit per channel name; `ALL` is not a channel and is rejected here. */
export function channelMaskOf(names: readonly string[]): number {
  let mask = 0;
  for (const name of names) {
    const index = CHANNELS.indexOf(name as (typeof CHANNELS)[number]);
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
  readonly key: DomainKey;
  readonly sourceFile: string;
  readonly activeWindowDays: number;
  readonly maxProfilesPerDomain: number;
  readonly rawProfiles: readonly Record<string, unknown>[];
}

/** Parse one domain file's TOML into its raw profile rows (validation happens once, later). */
export function parseDomainDoc(
  key: DomainKey,
  sourceFile: string,
  tomlText: string,
  parseToml: (text: string) => unknown = Bun.TOML.parse,
): ParsedDomainDoc {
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
  for (const other of DOMAIN_KEYS) {
    if (other !== key && parsed[other] !== undefined) {
      throw new ProfileBuildError(
        "ERR_PROFILE_DOMAIN_LEAK",
        `${sourceFile}: holds a [${other}] table; a domain file may only hold [${key}]`,
      );
    }
  }
  const domainTable = parsed[key];
  if (!isRecord(domainTable)) {
    throw new ProfileBuildError(
      "ERR_PROFILE_FIELD",
      `${sourceFile}: missing [${key}]`,
    );
  }
  const activeWindowDays = requireInteger(
    domainTable["active_window_days"],
    `${key}.active_window_days`,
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
        `${sourceFile}: every [[${key}.profile]] must be a table`,
      );
    }
  }
  return {
    key,
    sourceFile,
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
): CompiledProfiles {
  const profiles: ProfileRow[] = [];
  const domains = {} as Record<DomainKey, DomainSlice>;
  for (const key of DOMAIN_KEYS) {
    const doc = docs.find((candidate) => candidate.key === key);
    if (doc === undefined) {
      throw new ProfileBuildError(
        "ERR_PROFILE_FIELD",
        `missing domain file for [${key}]`,
      );
    }
    const rows = doc.rawProfiles;
    if (rows.length > doc.maxProfilesPerDomain) {
      throw new ProfileBuildError(
        "ERR_PROFILE_TOO_MANY",
        `${doc.sourceFile}: ${rows.length} profiles exceeds max_profiles_per_domain=${doc.maxProfilesPerDomain}`,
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
            `${doc.sourceFile}: domain = "BOTH" is banned; the domain is the file, and a rule may not span F402 and PARTNER_118`,
          );
        }
        throw new ProfileBuildError(
          "ERR_PROFILE_DOMAIN_FIELD",
          `${doc.sourceFile}: a profile row may not carry a "domain" field; the file names the domain`,
        );
      }
      const code = raw["code"];
      if (typeof code !== "string" || code.trim() === "") {
        throw new ProfileBuildError(
          "ERR_PROFILE_FIELD",
          `${doc.sourceFile}: every profile needs a non-empty code`,
        );
      }
      const id = requireInteger(raw["id"], "id", code, 1, 32);
      if (ids.has(id)) {
        throw new ProfileBuildError(
          "ERR_PROFILE_DUPLICATE",
          `${doc.sourceFile}: duplicate id ${id}`,
        );
      }
      ids.add(id);
      if (codes.has(code)) {
        throw new ProfileBuildError(
          "ERR_PROFILE_DUPLICATE",
          `${doc.sourceFile}: duplicate code ${code}`,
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
          `${doc.sourceFile}: duplicate priority ${priority}`,
        );
      }
      priorities.add(priority);
      const channelAllow = requireStringArray(
        raw["channel_allow"],
        "channel_allow",
        code,
        CHANNELS,
      );
      const allowedChannels = new Set(DOMAIN_CHANNEL_ALLOWLIST[key]);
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
        ACTION_FLAGS,
      );
      sliced.push({
        id,
        code,
        priority,
        domain: key,
        domainCode: DOMAIN_CODES[key],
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
        channelMask: channelMaskOf(channelAllow),
        sourceFile: doc.sourceFile,
      });
    }
    sliced.sort(
      (left, right) => left.priority - right.priority || left.id - right.id,
    );
    const offset = profiles.length;
    profiles.push(...sliced);
    domains[key] = {
      key,
      code: DOMAIN_CODES[key],
      activeWindowDays: doc.activeWindowDays,
      offset,
      length: sliced.length,
    };
  }
  return { schemaVersion: PROFILE_SCHEMA_VERSION, profiles, domains };
}
