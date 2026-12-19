/**
 * @file leg_taxonomy.ts
 * @description Canonical dimensions a leg is expressed in, independent of any combo:
 *   - sport           the game identifier's family prefix (`CFB:`, `NBA:`) and its subject tokens
 *   - canonical model open-world `(marketType, periodSpan, settlementBasis, line, side)` tuple
 *                     with pass-through validity (`validateCanonicalMarketEvent`)
 *   - period (legacy) deprecated `CanonicalPeriod` closed union retained for callers not yet
 *                     migrated to `PeriodSpan` + `SettlementBasis`
 *
 * `combo_identity.ts` composes these into legs and combo hashes; it does not define them.
 * No behaviour lives here beyond normalization: the same raw inputs map to the same values.
 */

export type KnownAtomicSegment =
  | "reg"
  | "ot"
  | "so"
  | "pen"
  | "q1"
  | "q2"
  | "q3"
  | "q4"
  | "p1"
  | "p2"
  | "p3"
  | "i1"
  | "i2"
  | "i3"
  | "i4"
  | "i5"
  | "i6"
  | "i7"
  | "i8"
  | "i9"
  | "s1"
  | "s2"
  | "s3"
  | "s4"
  | "s5"
  | "r1"
  | "r2"
  | "r3"
  | "r4"
  | "r5";

export type AtomicSegment = KnownAtomicSegment | (string & {});

export type PeriodSpanKind =
  | "result"
  | "fulltime"
  | "unspecified"
  | "partial"
  | "extra"
  | "live"
  | "passthrough";

export interface PeriodSpan {
  readonly kind: PeriodSpanKind;
  readonly segments: readonly AtomicSegment[];
  readonly raw?: string | undefined;
}

export type KnownSettlementBasis =
  "result" | "fulltime" | "period_only" | "unspecified";

export type SettlementBasis = KnownSettlementBasis | (string & {});

export interface CanonicalMarketEvent {
  readonly marketType: string;
  readonly periodSpan: PeriodSpan;
  readonly settlementBasis: SettlementBasis;
  readonly line: number | null;
  readonly side: string;
}

export interface OpenWorldValidity {
  readonly valid: boolean;
  readonly mode: "known" | "passthrough" | "invalid";
  readonly knownMarketType: boolean;
  readonly knownPeriodSpan: boolean;
  readonly knownSettlementBasis: boolean;
  readonly knownSide: boolean;
  readonly passthroughFields: readonly string[];
  readonly errors: readonly string[];
}

export const KNOWN_ATOMIC_SEGMENTS: ReadonlySet<string> = new Set([
  "reg",
  "ot",
  "so",
  "pen",
  "q1",
  "q2",
  "q3",
  "q4",
  "p1",
  "p2",
  "p3",
  "i1",
  "i2",
  "i3",
  "i4",
  "i5",
  "i6",
  "i7",
  "i8",
  "i9",
  "s1",
  "s2",
  "s3",
  "s4",
  "s5",
  "r1",
  "r2",
  "r3",
  "r4",
  "r5",
]);

export const KNOWN_MARKET_TYPES: ReadonlySet<string> = new Set([
  "spread",
  "total",
  "team_total",
  "moneyline",
  "3way_line",
  "player_prop",
  "prop",
  "futures",
  "teaser",
  "parlay",
  "round_robin",
]);

export const KNOWN_SETTLEMENT_BASES: ReadonlySet<string> = new Set([
  "result",
  "fulltime",
  "period_only",
  "unspecified",
]);

export const KNOWN_SIDES: ReadonlySet<string> = new Set([
  "over",
  "under",
  "home",
  "away",
  "draw",
  "favorite",
  "underdog",
  "yes",
  "no",
  "ml",
  "side_a",
  "side_b",
  "unknown",
]);

const FULLTIME_QUALIFIER_RE =
  /\b(?:fulltime|incl(?:uding|\.)?\s*ot|inc\.?\s*ot|ot\s*\/\s*so|incl(?:uding|\.)?\s*extra\s*time|with\s+ot|plus\s+ot)\b/i;
const RESULT_QUALIFIER_RE =
  /\b(?:regulation|reg(?:ular)?\s*time|3[\s-]*way(?:\s+line)?|60\s*m(?:in(?:utes)?)?|90\s*m(?:in(?:utes)?)?|full\s*time\s+result|ft\s+result)\b/i;
const UNQUALIFIED_GAME_RE =
  /^(?:0|game|full|fg|full[\s_-]*game|for[\s_-]*game|match|full[\s_-]*time)$/i;

function slugToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_+:-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * Normalize an open-world market type string while preserving unknown tokens as slugs instead of
 * collapsing them into `"unknown"` or `"other"`.
 */
export function normalizeMarketType(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "unspecified";
  const slug = slugToken(trimmed.replace(/[\s/-]+/g, "_"));
  switch (slug) {
    case "spread":
    case "spreads":
    case "point_spread":
    case "handicap":
    case "puck_line":
    case "run_line":
      return "spread";
    case "total":
    case "totals":
    case "game_total":
    case "over_under":
    case "overunder":
      return "total";
    case "team_total":
    case "team_totals":
    case "teamtotals":
    case "tt":
      return "team_total";
    case "moneyline":
    case "money_line":
    case "ml":
    case "winner_2_way":
    case "game_winner":
      return "moneyline";
    case "3_way":
    case "3_way_line":
    case "3way":
    case "3way_line":
    case "winner_3_way":
      return "3way_line";
    case "player_prop":
    case "player_props":
      return "player_prop";
    case "prop":
    case "props":
      return "prop";
    case "future":
    case "futures":
    case "future_props":
      return "futures";
    case "teaser":
      return "teaser";
    case "parlay":
      return "parlay";
    case "round_robin":
      return "round_robin";
    default:
      return slug || "unspecified";
  }
}

/**
 * Normalize an open-world side string, preserving unknown team/outcome tokens as pass-through.
 */
export function normalizeMarketSide(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "unknown";
  const slug = slugToken(trimmed);
  if (slug === "o" || slug === "over") return "over";
  if (slug === "u" || slug === "under") return "under";
  if (slug === "tie" || slug === "draw" || slug === "x") return "draw";
  if (KNOWN_SIDES.has(slug)) return slug;
  return slug || "unknown";
}

function makeOrdinalRegex(prefix: string, noun: string): RegExp {
  return new RegExp(
    `\\b([1-9])(?:st|nd|rd|th)?\\s*${noun}\\b|\\b${prefix}([1-9])\\b|\\b([1-9])${prefix}\\b`,
    "i",
  );
}

const QUARTER_RE = makeOrdinalRegex("q", "(?:quarter|qtr)");
const PERIOD_RE = makeOrdinalRegex("p", "period");
const INNING_RE = makeOrdinalRegex("i", "inning");
const SET_RE = makeOrdinalRegex("s", "set");
const ROUND_RE = makeOrdinalRegex("r", "round");

function extractOrdinalDigit(match: RegExpExecArray | null): number | null {
  if (!match) return null;
  const raw = match[1] ?? match[2] ?? match[3];
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 9 ? n : null;
}

/**
 * Derive a segment span and settlement basis from raw period/description text.
 *
 * Explicit signals only:
 * - `"fulltime"` -> `{ kind: "fulltime", segments: ["reg", "ot", "so"] }` (incl. OT/SO/extra time)
 * - `"result"`   -> `{ kind: "result", segments: ["reg"] }` (regulation / 3-way / 60m / 90m)
 * - unqualified `"game"` / `"for game"` / `0` / empty -> `{ kind: "unspecified", segments: [] }`
 *   with `settlementBasis: "unspecified"` so we never guess OT vs regulation settlement rules.
 * - unknown tokens pass through verbatim as `{ kind: "passthrough", segments: [slug], raw }`.
 */
export function resolvePeriodSpanAndBasis(
  raw: string | number | null | undefined,
  contextText?: string | null,
): {
  readonly periodSpan: PeriodSpan;
  readonly settlementBasis: SettlementBasis;
} {
  if (typeof raw === "number") {
    switch (raw) {
      case 1:
        return {
          periodSpan: { kind: "partial", segments: ["q1", "q2"] },
          settlementBasis: "period_only",
        };
      case 2:
        return {
          periodSpan: { kind: "partial", segments: ["q3", "q4"] },
          settlementBasis: "period_only",
        };
      case 3:
        return {
          periodSpan: { kind: "partial", segments: ["q1"] },
          settlementBasis: "period_only",
        };
      case 4:
        return {
          periodSpan: { kind: "partial", segments: ["q2"] },
          settlementBasis: "period_only",
        };
      case 5:
        return {
          periodSpan: { kind: "partial", segments: ["q3"] },
          settlementBasis: "period_only",
        };
      case 6:
        return {
          periodSpan: { kind: "partial", segments: ["q4"] },
          settlementBasis: "period_only",
        };
      case 0:
        break;
      default: {
        const rawStr = String(raw);
        return {
          periodSpan: { kind: "passthrough", segments: [rawStr], raw: rawStr },
          settlementBasis: "unspecified",
        };
      }
    }
  }

  const rawText = raw === null || raw === undefined ? "" : String(raw).trim();
  const ctx = (contextText ?? "").trim();
  const combined = `${rawText} ${ctx}`.trim();
  const lower = rawText.toLowerCase();

  if (
    lower === "1" ||
    /\b(?:1st|first)\s+half\b|\b1h\b|\bh1\b/i.test(combined)
  ) {
    const withOt = FULLTIME_QUALIFIER_RE.test(combined);
    return {
      periodSpan: {
        kind: "partial",
        segments: withOt ? ["q1", "q2", "ot"] : ["q1", "q2"],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: withOt ? "fulltime" : "period_only",
    };
  }
  if (
    lower === "2" ||
    /\b(?:2nd|second)\s+half\b|\b2h\b|\bh2\b/i.test(combined)
  ) {
    const withOt = FULLTIME_QUALIFIER_RE.test(combined);
    return {
      periodSpan: {
        kind: "partial",
        segments: withOt ? ["q3", "q4", "ot"] : ["q3", "q4"],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: withOt ? "fulltime" : "period_only",
    };
  }
  if (/\b(?:first|1st)\s+5\b|\bf5\b|\b5th\s+inning\b/i.test(combined)) {
    return {
      periodSpan: {
        kind: "partial",
        segments: ["i1", "i2", "i3", "i4", "i5"],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: "period_only",
    };
  }

  // Numeric shorthand 3..6 matches portal quarter codes when no text qualifier disagrees.
  if (lower === "3") {
    return {
      periodSpan: { kind: "partial", segments: ["q1"], raw: rawText },
      settlementBasis: "period_only",
    };
  }
  if (lower === "4") {
    return {
      periodSpan: { kind: "partial", segments: ["q2"], raw: rawText },
      settlementBasis: "period_only",
    };
  }
  if (lower === "5") {
    return {
      periodSpan: { kind: "partial", segments: ["q3"], raw: rawText },
      settlementBasis: "period_only",
    };
  }
  if (lower === "6") {
    return {
      periodSpan: { kind: "partial", segments: ["q4"], raw: rawText },
      settlementBasis: "period_only",
    };
  }

  const qDigit = extractOrdinalDigit(QUARTER_RE.exec(combined));
  if (qDigit !== null && qDigit <= 4) {
    const withOt = FULLTIME_QUALIFIER_RE.test(combined);
    const seg = `q${qDigit}` as KnownAtomicSegment;
    return {
      periodSpan: {
        kind: "partial",
        segments: withOt ? [seg, "ot"] : [seg],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: withOt ? "fulltime" : "period_only",
    };
  }

  const pDigit = extractOrdinalDigit(PERIOD_RE.exec(combined));
  if (pDigit !== null && pDigit <= 3) {
    return {
      periodSpan: {
        kind: "partial",
        segments: [`p${pDigit}` as KnownAtomicSegment],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: "period_only",
    };
  }

  const iDigit = extractOrdinalDigit(INNING_RE.exec(combined));
  if (iDigit !== null && iDigit <= 9) {
    return {
      periodSpan: {
        kind: "partial",
        segments: [`i${iDigit}` as KnownAtomicSegment],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: "period_only",
    };
  }

  const sDigit = extractOrdinalDigit(SET_RE.exec(combined));
  if (sDigit !== null && sDigit <= 5) {
    return {
      periodSpan: {
        kind: "partial",
        segments: [`s${sDigit}` as KnownAtomicSegment],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: "period_only",
    };
  }

  const rDigit = extractOrdinalDigit(ROUND_RE.exec(combined));
  if (rDigit !== null && rDigit <= 5) {
    return {
      periodSpan: {
        kind: "partial",
        segments: [`r${rDigit}` as KnownAtomicSegment],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: "period_only",
    };
  }

  // Settlement basis split on GAME: explicit incl-OT vs explicit regulation/3-way.
  if (FULLTIME_QUALIFIER_RE.test(combined)) {
    return {
      periodSpan: {
        kind: "fulltime",
        segments: ["reg", "ot", "so"],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: "fulltime",
    };
  }
  if (RESULT_QUALIFIER_RE.test(combined)) {
    return {
      periodSpan: {
        kind: "result",
        segments: ["reg"],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: "result",
    };
  }

  if (
    /\b(?:overtime|ot\s+only|^ot$)\b/i.test(rawText || ctx) &&
    !/\bfor\s+game\b/i.test(combined)
  ) {
    return {
      periodSpan: {
        kind: "extra",
        segments: ["ot"],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: "period_only",
    };
  }

  if (
    lower === "0g" ||
    lower === "live" ||
    lower === "in-play" ||
    lower === "in_play"
  ) {
    return {
      periodSpan: { kind: "live", segments: [], raw: rawText },
      settlementBasis: "unspecified",
    };
  }

  if (
    !rawText ||
    UNQUALIFIED_GAME_RE.test(rawText) ||
    /\b(?:for\s+game|full\s+game|\/\s*game\s*\/|\/\s*match\s*\/)\b/i.test(
      combined,
    )
  ) {
    return {
      periodSpan: {
        kind: "unspecified",
        segments: [],
        ...(rawText ? { raw: rawText } : {}),
      },
      settlementBasis: "unspecified",
    };
  }

  const pass = slugToken(rawText);
  return {
    periodSpan: {
      kind: "passthrough",
      segments: [pass || rawText],
      raw: rawText,
    },
    settlementBasis: "unspecified",
  };
}

/** Deterministic key for a `PeriodSpan` (never collapses `result`, `fulltime`, and `unspecified`). */
export function formatPeriodSpanKey(span: PeriodSpan): string {
  switch (span.kind) {
    case "result":
      return "result";
    case "fulltime":
      return "fulltime";
    case "unspecified":
      return "game_unspecified";
    case "live":
      return "live";
    case "partial":
    case "extra":
      return span.segments.length > 0 ? span.segments.join("+") : span.kind;
    case "passthrough":
      return span.segments.length > 0
        ? span.segments.join("+")
        : (span.raw ?? "passthrough");
  }
}

/**
 * Open-world validity check for the canonical `(marketType, periodSpan, settlementBasis, line, side)`
 * event. Unknown tokens are treated as valid pass-through (`mode: "passthrough"`), never rejected
 * or collapsed into `"game"` / `"unknown"`.
 */
export function validateCanonicalMarketEvent(
  event: CanonicalMarketEvent,
): OpenWorldValidity {
  const errors: string[] = [];
  const passthroughFields: string[] = [];

  if (!event.marketType || event.marketType.trim() === "") {
    errors.push("marketType is empty");
  }
  if (!event.settlementBasis || event.settlementBasis.trim() === "") {
    errors.push("settlementBasis is empty");
  }
  if (!event.side || event.side.trim() === "") {
    errors.push("side is empty");
  }
  if (event.line !== null && !Number.isFinite(event.line)) {
    errors.push("line must be finite or null");
  }
  if (
    (event.periodSpan.kind === "partial" ||
      event.periodSpan.kind === "extra" ||
      event.periodSpan.kind === "passthrough") &&
    event.periodSpan.segments.length === 0
  ) {
    errors.push("periodSpan.segments is empty for segment-bearing span");
  }

  const knownMarketType = KNOWN_MARKET_TYPES.has(event.marketType);
  if (!knownMarketType && event.marketType.trim() !== "") {
    passthroughFields.push("marketType");
  }

  const knownPeriodSpan =
    event.periodSpan.kind !== "passthrough" &&
    event.periodSpan.segments.every((seg) => KNOWN_ATOMIC_SEGMENTS.has(seg));
  if (!knownPeriodSpan) {
    passthroughFields.push("periodSpan");
  }

  const knownSettlementBasis = KNOWN_SETTLEMENT_BASES.has(
    event.settlementBasis,
  );
  if (!knownSettlementBasis && event.settlementBasis.trim() !== "") {
    passthroughFields.push("settlementBasis");
  }

  const knownSide = KNOWN_SIDES.has(event.side);
  if (!knownSide && event.side.trim() !== "") {
    passthroughFields.push("side");
  }

  if (errors.length > 0) {
    return {
      valid: false,
      mode: "invalid",
      knownMarketType,
      knownPeriodSpan,
      knownSettlementBasis,
      knownSide,
      passthroughFields,
      errors,
    };
  }

  return {
    valid: true,
    mode: passthroughFields.length > 0 ? "passthrough" : "known",
    knownMarketType,
    knownPeriodSpan,
    knownSettlementBasis,
    knownSide,
    passthroughFields,
    errors,
  };
}

/** Build a canonical market event tuple with normalized open-world fields. */
export function buildCanonicalMarketEvent(input: {
  readonly marketType: string | null | undefined;
  readonly period: string | number | null | undefined;
  readonly contextText?: string | null | undefined;
  readonly settlementBasis?: string | null | undefined;
  readonly line?: number | null | undefined;
  readonly side?: string | null | undefined;
}): {
  readonly event: CanonicalMarketEvent;
  readonly validity: OpenWorldValidity;
} {
  const { periodSpan, settlementBasis: derivedBasis } =
    resolvePeriodSpanAndBasis(input.period, input.contextText);
  const explicitBasis = input.settlementBasis?.trim()
    ? slugToken(input.settlementBasis)
    : "";
  const event: CanonicalMarketEvent = {
    marketType: normalizeMarketType(input.marketType),
    periodSpan,
    settlementBasis: explicitBasis || derivedBasis,
    line:
      input.line !== undefined &&
      input.line !== null &&
      Number.isFinite(input.line)
        ? input.line
        : null,
    side: normalizeMarketSide(input.side),
  };
  return {
    event,
    validity: validateCanonicalMarketEvent(event),
  };
}

/** Bucket key ensuring `result`, `fulltime`, and `unspecified` never collide in ranking or consensus. */
export function formatCanonicalMarketBucketKey(
  event: CanonicalMarketEvent,
): string {
  return `${event.marketType}|${formatPeriodSpanKey(event.periodSpan)}|${event.settlementBasis}|${event.side}`;
}

/**
 * @deprecated Closed period enum retained only for legacy callers and combo hashes until they
 * migrate to `PeriodSpan` + `SettlementBasis` (`resolvePeriodSpanAndBasis`).
 */
export type CanonicalPeriod =
  "game" | "1h" | "2h" | "1q" | "2q" | "3q" | "4q" | "live";

/**
 * @deprecated Defaults unknown inputs to `"game"`, collapsing `result`, `fulltime`, and unknown
 * period tokens. Prefer `resolvePeriodSpanAndBasis()` for all new ranking and settlement paths.
 */
export function normalizeCanonicalPeriod(
  raw: string | number | null | undefined,
): CanonicalPeriod {
  if (raw === null || raw === undefined || raw === "") return "game";
  if (typeof raw === "number") {
    switch (raw) {
      case 0:
        return "game";
      case 1:
        return "1h";
      case 2:
        return "2h";
      case 3:
        return "1q";
      case 4:
        return "2q";
      case 5:
        return "3q";
      case 6:
        return "4q";
      default:
        return "game";
    }
  }
  const s = String(raw).trim().toLowerCase();
  if (
    s === "0" ||
    s === "game" ||
    s === "full" ||
    s === "fg" ||
    s === "full_game"
  )
    return "game";
  if (
    s === "1" ||
    s === "1h" ||
    s.includes("1st half") ||
    s.includes("first half")
  )
    return "1h";
  if (
    s === "2" ||
    s === "2h" ||
    s.includes("2nd half") ||
    s.includes("second half")
  )
    return "2h";
  if (s === "3" || s === "1q" || s.includes("1st quarter") || s.includes("q1"))
    return "1q";
  if (s === "4" || s === "2q" || s.includes("2nd quarter") || s.includes("q2"))
    return "2q";
  if (s === "5" || s === "3q" || s.includes("3rd quarter") || s.includes("q3"))
    return "3q";
  if (s === "6" || s === "4q" || s.includes("4th quarter") || s.includes("q4"))
    return "4q";
  if (s === "0g" || s.includes("live") || s.includes("in-play")) return "live";
  return "game";
}

export type MarketKind =
  | "spread"
  | "total"
  | "moneyline"
  | "team_total"
  | "player_prop"
  | "prop"
  | "teaser"
  | "unknown";

export type MarketSide =
  | "OVER"
  | "UNDER"
  | "HOME"
  | "AWAY"
  | "FAVORITE"
  | "UNDERDOG"
  | "YES"
  | "NO"
  | "UNKNOWN";

/** Standardizes team/subject tokens across CFB, NFL, and NBA */
export function normalizeCanonicalSubject(raw: string | undefined): string {
  if (!raw || raw.trim() === "") return "UNKNOWN";
  const s = raw.trim().toUpperCase();
  if (s.includes("BAYLOR")) return "BAYLOR";
  if (s.includes("PATRIOTS") || s.includes("NEW ENGLAND") || s === "NE")
    return "NE";
  if (s.includes("TROY")) return "TROY";
  if (s.includes("SAC ST") || s.includes("SACRAMENTO")) return "SAC_ST";
  if (s.includes("ALABAMA") || s === "ALA") return "ALA";
  if (s.includes("OHIO ST") || s === "OSU") return "OSU";
  if (s.includes("TEXAS TECH") || s.includes("TTU")) return "TTU";
  if (s.includes("C FLORIDA") || s.includes("UCF")) return "UCF";
  if (s.includes("JETS") || s.includes("NY JETS") || s === "NYJ") return "NYJ";
  if (s.includes("LAKERS") || s === "LAL") return "LAL";
  if (s.includes("CELTICS") || s.includes("BOSTON") || s === "BOS")
    return "BOS";
  if (s.includes("WARRIORS") || s.includes("GOLDEN STATE") || s === "GSW")
    return "GSW";
  if (s.includes("NUGGETS") || s.includes("DENVER") || s === "DEN")
    return "DEN";
  if (s.includes("SUNS") || s.includes("PHOENIX") || s === "PHX") return "PHX";
  if (s.includes("BUCKS") || s.includes("MILWAUKEE") || s === "MIL")
    return "MIL";
  if (s.includes("KNICKS") || s === "NYK") return "NYK";
  if (s.includes("MAVERICKS") || s.includes("DALLAS MAVS") || s === "DAL_NBA")
    return "DAL_NBA";
  if (s.includes("COWBOYS") || s === "DAL") return "DAL";
  if (s.includes("CHIEFS") || s === "KC") return "KC";
  return s.replace(/\s+/g, "_");
}

/** Resolves canonical game ID from team/subject tokens */
export function deriveGameIdentifier(
  family: string,
  subject: string,
  opponentOrDesc?: string,
): string {
  const normFam = family.trim().toUpperCase();
  const s1 = normalizeCanonicalSubject(subject);
  const s2 = opponentOrDesc ? normalizeCanonicalSubject(opponentOrDesc) : "OPP";
  const pair = [s1, s2].sort().join("_VS_");
  return `${normFam}:${pair}`;
}
