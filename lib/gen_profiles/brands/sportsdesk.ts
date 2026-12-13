/**
 * @file lib/gen_profiles/brands/sportsdesk.ts
 * @description Brand layer: the SportsDesk domains and the bridge channels each
 * one is allowed to see.
 *
 * This is the only file that names F402, GSLive or PM. The compiler
 * (`lib/gen_profiles/schema.ts`) and the emitter take these specs as data, so a
 * new brand or a fourth domain is a registry edit, not a core-module edit
 * (AGENTS.md: new core logic stays generic).
 *
 * The split is deliberate: in AF12 the ALERT twin (769192278) is FANTASY_402 and
 * GSBUILDER is PARTNER_118, so a rule may not span the two. The compiler enforces
 * that with these allowlists.
 */

import type { ProfileDomainSpec, ProfileVocabulary } from "../registry.ts";

/**
 * Bridge channel vocabulary, in bit order. `PROFILE_CHANNELS` in the generated
 * module is this array, so appending a channel never renumbers an existing bit.
 */
export const SPORTSDESK_PROFILE_VOCABULARY: ProfileVocabulary = {
  channels: [
    "Internet",
    "ALERT",
    "BLOCKED",
    "GATEWAY",
    "CSLEVEL2",
    "GSBUILDER",
    "GSLIVE",
  ],
  actionFlags: [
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
  ],
};

export const SPORTSDESK_PROFILE_DOMAINS: readonly ProfileDomainSpec[] = [
  {
    key: "f402",
    code: 1,
    sourceFile: "design/profiles.f402.toml",
    channelAllowlist: ["Internet", "ALERT", "BLOCKED", "GATEWAY", "CSLEVEL2"],
  },
  {
    key: "gslive",
    code: 2,
    sourceFile: "design/profiles.gslive.toml",
    channelAllowlist: ["GSBUILDER", "GSLIVE", "BLOCKED"],
  },
  {
    key: "pm",
    code: 3,
    sourceFile: "design/profiles.pm.toml",
    channelAllowlist: ["GATEWAY", "BLOCKED"],
  },
];
