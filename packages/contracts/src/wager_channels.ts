/**
 * @file packages/contracts/src/wager_channels.ts
 * @description Ticket-writer vocabulary in three layers, shared by the ingest projection
 * (`lib/live_wagers.ts`) and the dashboard:
 *
 *  - **surface** — where the ticket was placed (`gslive`, `phone`, `cslevel2`, …);
 *  - **disposition** — whether its volume counts (`counted`, `alert_mirror`, `blocked`, …);
 *  - **family** — the 6-bucket desk pill (`gslive`, `gsbuilder`, `internet`, `alert`, `blocked`,
 *    `other`).
 *
 * The classification comes from `tokens.toml` via `ingestion_channels.ts`, so a channel is
 * described once in the SSOT and never re-derived here. Unknown writers are `unknown`/`counted`/
 * `other` — the classifier never guesses a surface.
 */

import {
  CHANNEL_TOKEN_MAP,
  SIGNAL_CHANNEL_CODES,
  WRITER_FAMILIES,
  type IngestionChannelSpec,
  type PlacementSurface,
  type SignalChannelCode,
  type TicketDisposition,
  type WriterFamily,
} from "./ingestion_channels.ts";

/** Every channel code the dashboard understands; mirrors the SSOT. */
export const WRITER_CHANNEL_CODES = SIGNAL_CHANNEL_CODES;

export type WriterChannelCode = SignalChannelCode;

/** Desk grouping: what the dashboard filters, counts and labels by. */
export const WRITER_GROUPS = WRITER_FAMILIES;

export type WriterGroup = WriterFamily;

export interface ClassifiedTicketWriter {
  /** Where the ticket was placed; `unknown` when the token is not in the SSOT. */
  readonly surface: PlacementSurface;
  /** Whether the row's volume participates in the book. */
  readonly disposition: TicketDisposition;
  /** Clerk login preserved from a `CLERK_<login>` writer token; otherwise `null`. */
  readonly clerkLogin: string | null;
  /** The 6-bucket desk pill. */
  readonly family: WriterGroup;
  /** Exact SSOT channel code; `null` for an unrecognised token. */
  readonly channel: WriterChannelCode | null;
}

const UNKNOWN_CLASSIFIED: ClassifiedTicketWriter = Object.freeze({
  surface: "unknown",
  disposition: "counted",
  clerkLogin: null,
  family: "other",
  channel: null,
});

function classifySpec(
  spec: IngestionChannelSpec,
  clerkLogin: string | null,
): ClassifiedTicketWriter {
  return Object.freeze({
    surface: spec.surface,
    disposition: spec.disposition,
    clerkLogin,
    family: spec.family,
    channel: spec.channel_code,
  });
}

/** Precomputed so repeated row classification returns a shared frozen object. */
const classifiedByToken = new Map<string, ClassifiedTicketWriter>();
for (const [token, spec] of CHANNEL_TOKEN_MAP) {
  classifiedByToken.set(token, classifySpec(spec, null));
}
const CLASSIFIED_BY_TOKEN: ReadonlyMap<string, ClassifiedTicketWriter> =
  classifiedByToken;

const CLERK_PREFIX = "CLERK_";

/** Upper bound on a raw writer cell before normalization; the portal pads, never fills. */
export const TICKET_WRITER_MAX_LENGTH = 256;

/**
 * Trim + uppercase a raw `TicketWriter` cell (the portal pads with spaces: `"GSBUILDER   "`).
 * Only string cells are classified: arrays, objects, symbols and numeric coercion must never
 * manufacture a writer token (`["GSLIVE"]` / `{ toString: () => "GSLIVE" }` → unknown). Inputs
 * above the bounded cell length are rejected before trimming or uppercasing.
 * HTML is not stripped here — the ingest boundary sanitises text before it reaches contracts.
 */
export function normalizeTicketWriterToken(raw: unknown): string {
  if (typeof raw !== "string") return "";
  if (raw.length > TICKET_WRITER_MAX_LENGTH) return "";
  return raw.trim().toUpperCase();
}

/** Classify one raw `TicketWriter` value. Unknown tokens never claim a surface. */
export function classifyTicketWriter(
  ticketWriter: unknown,
): ClassifiedTicketWriter {
  const token = normalizeTicketWriterToken(ticketWriter);
  if (token.length === 0) return UNKNOWN_CLASSIFIED;

  const known = CLASSIFIED_BY_TOKEN.get(token);
  if (known !== undefined) return known;

  if (token.startsWith(CLERK_PREFIX)) {
    const clerkLogin = token.slice(CLERK_PREFIX.length);
    const phoneSpec = CHANNEL_TOKEN_MAP.get("PHONE");
    if (clerkLogin.length > 0 && phoneSpec !== undefined) {
      return classifySpec(phoneSpec, clerkLogin);
    }
  }

  return UNKNOWN_CLASSIFIED;
}

/** `"GSBUILDER   "` → `"gsbuilder"`; unknown or missing writers → `"other"`. */
export function writerGroupOf(ticketWriter: unknown): WriterGroup {
  return classifyTicketWriter(ticketWriter).family;
}

/** Exact SSOT channel code, or `null` when the token is unknown. */
export function writerChannelOf(
  ticketWriter: unknown,
): WriterChannelCode | null {
  return classifyTicketWriter(ticketWriter).channel;
}

/** Total fold from channel code to desk family, derived from the SSOT. */
export const WRITER_GROUP_BY_CHANNEL: Readonly<
  Record<WriterChannelCode, WriterGroup>
> = Object.freeze(
  Object.fromEntries(
    SIGNAL_CHANNEL_CODES.map((code) => {
      const spec = CHANNEL_TOKEN_MAP.get(code.toUpperCase());
      if (spec === undefined) {
        throw new Error(`[contracts] missing ingestion channel ${code}`);
      }
      return [code, spec.family];
    }),
  ) as Record<WriterChannelCode, WriterGroup>,
);

/** Display labels; the desk writes GSLIVE in caps and "GS Builder" for the SGP skin. */
export const WRITER_GROUP_LABELS = Object.freeze({
  gslive: "GSLIVE",
  gsbuilder: "GS Builder",
  internet: "Internet",
  alert: "ALERT",
  blocked: "BLOCKED",
  other: "Other",
} satisfies Record<WriterGroup, string>);

const WRITER_GROUP_BY_KEY: ReadonlyMap<string, WriterGroup> = new Map(
  WRITER_GROUPS.map((group) => [group, group]),
);

/**
 * Display label for a group id, case-insensitively. Unknown values pass through unchanged, so
 * legacy hydration strings and the `"ALL"` pill still render. Non-strings become `""` and
 * oversized cells bypass trimming so a malformed input cannot allocate without bound.
 */
export function writerGroupLabel(value: string): string {
  const raw: unknown = value;
  if (typeof raw !== "string") return "";
  if (raw.length > TICKET_WRITER_MAX_LENGTH) return raw;
  const group = WRITER_GROUP_BY_KEY.get(raw.trim().toLowerCase());
  return group === undefined ? raw : WRITER_GROUP_LABELS[group];
}

/** Canonical-form check; `"GSLIVE"` is a label, not a group id. */
export function isWriterGroup(value: unknown): value is WriterGroup {
  return typeof value === "string" && WRITER_GROUP_BY_KEY.has(value);
}

/** Pill and deep-link vocabulary: every group plus the `"all"` sentinel. */
export const WRITER_GROUP_FILTERS = Object.freeze([
  ...WRITER_GROUPS,
  "all",
] as const);

export type WriterGroupFilter = (typeof WRITER_GROUP_FILTERS)[number];

/**
 * Case-insensitive filter parser for URL state and pill state. `"ALL"`, `""`, `null` and
 * unrecognised values all mean `"all"`; `"GSLIVE"` and `" gslive "` both mean `"gslive"`.
 */
export function parseWriterGroupFilter(value: unknown): WriterGroupFilter {
  const key = normalizeTicketWriterToken(value).toLowerCase();
  if (key === "" || key === "all") return "all";
  return WRITER_GROUP_BY_KEY.get(key) ?? "all";
}

/** Volume counts toward stake only for `counted` channels. */
export function isVolumeCountedChannel(
  classified: ClassifiedTicketWriter,
): boolean {
  return classified.disposition === "counted";
}

/** GS skin channels: GSLIVE (in-play) and GS Builder (SGP / parlay builder). */
export const GS_SKIN_GROUPS = Object.freeze([
  "gslive",
  "gsbuilder",
] as const satisfies readonly WriterGroup[]);

export type GsSkinGroup = (typeof GS_SKIN_GROUPS)[number];

const GS_SKIN_GROUP_SET: ReadonlySet<string> = new Set(GS_SKIN_GROUPS);

/**
 * Group-id check for the two GS skin channels. Accepts the canonical lowercase writer group
 * ids only: `"GSLIVE"` is a display label, not a group id.
 */
export function isGsSkinGroup(group: unknown): group is GsSkinGroup {
  return typeof group === "string" && GS_SKIN_GROUP_SET.has(group);
}

/**
 * Surface-level check for callers that hold either a classification or an SSOT channel spec
 * (never a raw string). Validates against the SSOT channel spec so a hand-built
 * `{ surface: "gslive" }` object cannot pass; surface semantics stay independent of family
 * (a future channel with a GS skin surface is recognized by its SSOT spec, not by name equality).
 */
export function isGsSkinSurface(
  candidate: ClassifiedTicketWriter | IngestionChannelSpec,
): boolean {
  if (typeof candidate !== "object" || candidate === null) return false;
  try {
    let spec: IngestionChannelSpec | undefined;
    if ("channel_code" in candidate) {
      if (typeof candidate.channel_code !== "string") return false;
      spec = CHANNEL_TOKEN_MAP.get(candidate.channel_code.toUpperCase());
      if (spec === undefined) return false;
      if (
        candidate.channel_code !== spec.channel_code ||
        candidate.surface !== spec.surface ||
        candidate.disposition !== spec.disposition ||
        candidate.family !== spec.family
      ) {
        return false;
      }
    } else {
      if (typeof candidate.channel !== "string") return false;
      spec = CHANNEL_TOKEN_MAP.get(candidate.channel.toUpperCase());
      if (spec === undefined) return false;
      if (
        candidate.channel !== spec.channel_code ||
        candidate.surface !== spec.surface ||
        candidate.disposition !== spec.disposition ||
        candidate.family !== spec.family ||
        candidate.clerkLogin !== null
      ) {
        return false;
      }
    }
    return spec.surface === "gslive" || spec.surface === "gsbuilder";
  } catch {
    // ignore: malformed/proxy candidate throws on property access; the predicate fails closed.
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Deprecated names — kept for existing importers; new code should use the     */
/* layer-specific names above.                                                */
/* -------------------------------------------------------------------------- */

/** @deprecated Use `WRITER_GROUPS`. */
export const WAGER_CHANNEL_FAMILIES = WRITER_GROUPS;

/** @deprecated Use `WriterGroup`. */
export type WagerChannel = WriterGroup;

/** @deprecated Use `writerGroupOf`. */
export const wagerChannelOf = writerGroupOf;

/** @deprecated Use `WRITER_GROUP_LABELS`. */
export const WAGER_CHANNEL_LABELS = WRITER_GROUP_LABELS;

/** @deprecated Use `GS_SKIN_GROUPS`. */
export const PARTNER_118_SKINS = GS_SKIN_GROUPS;

/** @deprecated Use `GsSkinGroup`. */
export type Partner118Skin = GsSkinGroup;

/** @deprecated Use `isGsSkinGroup`. */
export const isPartner118Skin = isGsSkinGroup;

/** @deprecated Use `GS_SKIN_GROUPS`. */
export const PARTNER_118_CHANNELS = GS_SKIN_GROUPS;

/** @deprecated Use `GsSkinGroup`. */
export type Partner118Channel = GsSkinGroup;

/** @deprecated Use `isGsSkinGroup`. */
export const isPartner118Channel = isGsSkinGroup;

/** @deprecated Use `isGsSkinSurface`. */
export const isPartner118Surface = isGsSkinSurface;
