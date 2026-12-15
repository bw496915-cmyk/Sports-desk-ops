/**
 * Domain behavioral profiles (design/domain.profile.toml): per-ticket
 * eligibility by bridge channel crossed with MarketClassMask8.
 *
 * This module only loads/validates the profile tables and matches a single
 * ticket's (channel, marketMask) against them. Cohort semantics
 * (min_tickets / min_clv_bps over a window, delay enforcement, action
 * execution) belong to callers that own the aggregate windows.
 */
import domainProfileToml from "../design/domain.profile.toml" with { type: "toml" };

import { MKT_KNOWN_MASK, matchesMarketMask } from "./market_class_bits.ts";

export interface DomainProfile {
  readonly id: number;
  readonly code: string;
  readonly priority: number;
  readonly channelAllow: readonly string[];
  readonly requiredMarketMask: number;
  readonly forbiddenMarketMask: number;
  readonly minTickets: number;
  readonly minClvBps: number;
  readonly delayTier: number;
  readonly maxToWinCents: number;
  readonly actionFlags: readonly string[];
}

export type DomainProfileSection = "gslive" | "f402";

export interface DomainProfileMatch {
  readonly section: DomainProfileSection;
  readonly profile: DomainProfile;
}

export interface DomainProfiles {
  readonly gslive: readonly DomainProfile[];
  readonly f402: readonly DomainProfile[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(section: string, detail: string): Error {
  return new Error(`domain.profile [${section}] ${detail}`);
}

function requireInt(
  section: string,
  profileLabel: string,
  field: string,
  value: unknown,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalid(
      section,
      `${profileLabel}.${field} must be a non-negative integer`,
    );
  }
  return value;
}

function optionalInt(
  section: string,
  profileLabel: string,
  field: string,
  value: unknown,
): number {
  return value === undefined
    ? 0
    : requireInt(section, profileLabel, field, value);
}

function requireStringArray(
  section: string,
  profileLabel: string,
  field: string,
  value: unknown,
  allowEmpty: boolean,
): readonly string[] {
  if (
    !Array.isArray(value) ||
    (!allowEmpty && value.length === 0) ||
    value.some((item) => typeof item !== "string" || item === "")
  ) {
    throw invalid(
      section,
      `${profileLabel}.${field} must be a${allowEmpty ? "" : " non-empty"} string array`,
    );
  }
  return value as string[];
}

function parseProfile(
  section: string,
  raw: unknown,
  seenIds: Set<number>,
  seenCodes: Set<string>,
): DomainProfile {
  if (!isRecord(raw)) throw invalid(section, "profile entry must be a table");
  const label =
    typeof raw.code === "string" && raw.code !== "" ? raw.code : "<unnamed>";
  const id = requireInt(section, label, "id", raw.id);
  if (id < 1) throw invalid(section, `${label}.id must be >= 1`);
  if (seenIds.has(id)) throw invalid(section, `duplicate profile id ${id}`);
  seenIds.add(id);
  if (typeof raw.code !== "string" || raw.code === "") {
    throw invalid(section, `${label}.code must be a non-empty string`);
  }
  if (seenCodes.has(raw.code))
    throw invalid(section, `duplicate profile code ${raw.code}`);
  seenCodes.add(raw.code);
  const priority = requireInt(section, label, "priority", raw.priority);
  const requiredMarketMask = requireInt(
    section,
    label,
    "required_market_mask",
    raw.required_market_mask,
  );
  const forbiddenMarketMask = requireInt(
    section,
    label,
    "forbidden_market_mask",
    raw.forbidden_market_mask,
  );
  if (requiredMarketMask > 0xff || forbiddenMarketMask > 0xff) {
    throw invalid(section, `${label} market masks must fit in 8 bits`);
  }
  if ((requiredMarketMask & forbiddenMarketMask) !== 0) {
    throw invalid(
      section,
      `${label} required/forbidden masks must be disjoint`,
    );
  }
  if (((requiredMarketMask | forbiddenMarketMask) & ~MKT_KNOWN_MASK) !== 0) {
    throw invalid(
      section,
      `${label} masks use reserved bits (known=${MKT_KNOWN_MASK})`,
    );
  }
  // Section-aware vocabulary checks (parity with Bun-terminal-profiles
  // gslive_market_profile.ts strictness): priority 1..100, delay tiers
  // 1..3 for gslive (0 allowed only for f402 sentinels), known channels
  // per section (case-insensitive, matcher normalizes), known action
  // flags, and code shape per section.
  if (priority < 1 || priority > 100) {
    throw invalid(section, `${label}.priority must be in 1..100`);
  }
  const channelAllow = requireStringArray(
    section,
    label,
    "channel_allow",
    raw.channel_allow,
    false,
  );
  const knownChannels =
    section === "gslive"
      ? new Set(["GSLIVE", "GSBUILDER"])
      : new Set(["INTERNET", "ALERT", "GATEWAY", "CSLEVEL2"]);
  for (const ch of channelAllow) {
    if (!knownChannels.has(ch.toUpperCase())) {
      throw invalid(
        section,
        `${label}.channel_allow unknown channel ${JSON.stringify(ch)} for section ${section}`,
      );
    }
  }
  const delayTier = optionalInt(section, label, "delay_tier", raw.delay_tier);
  if (section === "gslive" && (delayTier < 1 || delayTier > 3)) {
    throw invalid(section, `${label}.delay_tier must be in 1..3 for gslive`);
  }
  if (section === "f402" && delayTier > 3) {
    throw invalid(section, `${label}.delay_tier must be in 0..3 for f402`);
  }
  const actionFlags = requireStringArray(
    section,
    label,
    "action_flags",
    raw.action_flags,
    true,
  );
  const knownFlags = new Set([
    "ENABLE_BROADCAST_SURGE_FILTER",
    "ASSIGN_TIER1_12S",
    "PIN_TRIAGE_TOP",
    "CAP_MICRO_TO_WIN",
    "AUDIT_STALE_GRADING",
    "ENFORCE_SGP_CORRELATION_TAX",
    "VERIFY_COMBO_HASH_LADDER",
    "SCAN_OPPOSITE_SIDE_BUYBACK",
    "DROP_FROM_VOLUME_AND_CLV",
  ]);
  for (const flag of actionFlags) {
    if (!knownFlags.has(flag)) {
      throw invalid(
        section,
        `${label}.action_flags unknown flag ${JSON.stringify(flag)}`,
      );
    }
  }
  if (section === "gslive") {
    const gsliveCodes = new Set([
      "GSLIVE_INPLAY_SHARP",
      "GSLIVE_MICRO_MARKET_SNIPER",
      "GSLIVE_BETBUILDER_SGP",
      "GSLIVE_STANDARD_PLAYER_PROP",
    ]);
    if (!gsliveCodes.has(raw.code)) {
      throw invalid(
        section,
        `${label}.code is not a known gslive profile code`,
      );
    }
  } else if (!raw.code.startsWith("F402_")) {
    throw invalid(
      section,
      `${label}.code must start with F402_ in the f402 section`,
    );
  }
  return {
    id,
    code: raw.code,
    priority,
    channelAllow,
    requiredMarketMask,
    forbiddenMarketMask,
    minTickets: optionalInt(section, label, "min_tickets", raw.min_tickets),
    minClvBps: optionalInt(section, label, "min_clv_bps", raw.min_clv_bps),
    delayTier,
    maxToWinCents: optionalInt(
      section,
      label,
      "max_to_win_cents",
      raw.max_to_win_cents,
    ),
    actionFlags,
  };
}

function parseSection(
  section: DomainProfileSection,
  raw: unknown,
): DomainProfile[] {
  if (raw === undefined) return [];
  if (!isRecord(raw) || !Array.isArray(raw.profile)) {
    throw invalid(section, "section must contain a [[profile]] array");
  }
  const seenIds = new Set<number>();
  const seenCodes = new Set<string>();
  return raw.profile.map((entry) =>
    parseProfile(section, entry, seenIds, seenCodes),
  );
}

/** Validates a parsed domain.profile.toml object into typed profile tables. */
export function parseDomainProfiles(raw: unknown): DomainProfiles {
  if (!isRecord(raw)) throw new Error("domain.profile must be a TOML table");
  return {
    gslive: parseSection("gslive", raw.gslive),
    f402: parseSection("f402", raw.f402),
  };
}

/** Loaded and validated at import time; a malformed profile file fails fast. */
export const domainProfiles: DomainProfiles =
  parseDomainProfiles(domainProfileToml);

/**
 * Per-ticket eligibility across both bridge sections, best priority first.
 * Channel names are matched case-insensitively against `channel_allow`.
 */
export function matchDomainProfiles(
  profiles: DomainProfiles,
  marketMask: number,
  channel: string,
): DomainProfileMatch[] {
  const wanted = channel.trim().toUpperCase();
  const matches: DomainProfileMatch[] = [];
  for (const section of ["gslive", "f402"] as const) {
    for (const profile of profiles[section]) {
      if (
        !profile.channelAllow.some(
          (allowed) => allowed.toUpperCase() === wanted,
        )
      ) {
        continue;
      }
      if (
        matchesMarketMask(
          marketMask,
          profile.requiredMarketMask,
          profile.forbiddenMarketMask,
        )
      ) {
        matches.push({ section, profile });
      }
    }
  }
  return matches.sort(
    (a, b) =>
      a.profile.priority - b.profile.priority || a.profile.id - b.profile.id,
  );
}
