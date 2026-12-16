/**
 * @file ticker_facts.ts
 * @description Pure classification of one F402 ticker row into routing facts:
 * structure (family + subtype, evidence-tiered), wire code, sport, league with
 * provenance tier, per-leg rotation/EventRef, live markers, channel, money in
 * wire CENTS (lib/wire_money.ts: the wire reports cents; reading raw values as
 * dollars overstates by 100×). No I/O, no Telegram, no sends — lib/ticker_rules.ts
 * consumes these facts; the daemon freezes them onto the card at send time.
 *
 * Structure precedence follows lib/bet_flags.ts wagerKindOf (a description with
 * several legs is multi-leg regardless of code) over lib/bet_ticker_labels.ts
 * vocabulary. Unknown/anomalous shapes resolve to family "unknown" — never to
 * singles by default.
 */
import { demuxChannel, isSentinelChannel } from "./f402_bet_ticker_delta.ts";
import { parseShortDesc, type LiveWagerLeg } from "./live_wagers.ts";
import {
  normalizeRotationNumber,
  type RotationKind,
} from "./rotation_normalizer.ts";
import { sportCategoryFor, type SportCategory } from "./sport_taxonomy.ts";
import { periodCode, wagerTypeLabel } from "./bet_ticker_labels.ts";
import { boardScopeKey, watchedRowKey } from "./f402_ticker_telegram.ts";
import { getUnifiedTeamRegistry } from "./unified_team_registry.ts";
import type { F402TickerRow } from "./f402_ingest.ts";

export type StructureFamily = "single" | "multi" | "unknown";
export type StructureSubtype =
  | "spread"
  | "moneyline"
  | "total"
  | "team-total"
  | "prop"
  | "live-manual"
  | "parlay-sgp"
  | "parlay-xgame"
  | "parlay-unsplit"
  | "teaser"
  | "if-bet"
  | "unknown";
export type StructureEvidence =
  "code+legs" | "legs" | "code" | "conflict" | "unknown";
export type LeagueTier = "token" | "registry" | "sport" | "none";

export interface EventRef {
  readonly kind: "prop-game" | "rot" | "unresolved";
  readonly id: string;
  readonly source: "wire" | "derived";
  readonly status: "matched" | "unresolved";
}

export interface LegFacts {
  readonly index: number;
  readonly sportRaw: string;
  readonly sportCategory: SportCategory;
  readonly subSportRaw: string | null;
  readonly league: string | null;
  readonly leagueTier: LeagueTier;
  readonly marketSegment: string;
  readonly periodRaw: string;
  /** Raw game/matchup text and pick text from the leg (template/display use). */
  readonly game: string;
  readonly pick: string;
  readonly rotRaw: number | null;
  readonly rotKind: RotationKind | null;
  readonly rotParent: number | null;
  readonly eventKey: string | null;
  readonly propGameId: string | null;
  readonly eventRef: EventRef;
  readonly liveText: boolean;
}

export interface TickerFacts {
  readonly rowKey: string;
  readonly login: string;
  readonly wireCode: string;
  readonly wireLabel: string;
  readonly channel: string;
  readonly isSentinel: boolean;
  readonly structureFamily: StructureFamily;
  readonly structureSubtype: StructureSubtype;
  readonly structureEvidence: StructureEvidence;
  readonly legCount: number;
  readonly legs: readonly LegFacts[];
  readonly sportCategories: readonly SportCategory[];
  readonly provenLeagues: readonly string[];
  readonly anyLeagueUnproven: boolean;
  readonly anyLiveText: boolean;
  readonly anyLiveRotKind: boolean;
  readonly amountWageredCents: number | null;
  readonly toWinAmountCents: number | null;
  readonly volumeAmountCents: number | null;
  readonly vipActive: boolean;
  readonly firstSeenAtIso: string | null;
}

// Mirrors SUB_SPORTS in lib/f402_ticker_telegram.ts (game-field league tokens).
const SUB_SPORTS = new Set([
  "nba",
  "nfl",
  "nhl",
  "mlb",
  "ncaaf",
  "ncaab",
  "cfb",
  "cbb",
  "wnba",
  "mls",
  "ufc",
  "pga",
  "epl",
  "ucl",
  "atp",
  "wta",
  "nascar",
  "f1",
]);
// Mirrors SPORT_LEAGUE_SCOPE in lib/f402_ticker_telegram.ts.
const SPORT_LEAGUE_SCOPE: Readonly<Record<string, ReadonlySet<string>>> = {
  football: new Set(["NFL", "CFB"]),
  basketball: new Set(["NBA"]),
  hockey: new Set(["NHL"]),
  baseball: new Set(["MLB"]),
  soccer: new Set(["EPL"]),
};
const LEAGUE_TOKEN =
  /\b(NFL|NCAAF|CFB|NCAAB|CBB|NBA|WNBA|NHL|MLB|EPL|UCL|UFC|ATP|WTA|PGA|MLS|NASCAR|F1)\b/iu;
const LEAGUE_CANONICAL: Readonly<Record<string, string>> = {
  NCAAF: "CFB",
  NCAAB: "CBB",
};
const PROP_MARKET =
  /player|prop|touchdowns?|sog\b|shots on goal|rebounds?|assists?|yards?\b/i;
const SINGLE_CODES = new Set(["S", "M", "L", "E", "C", "G", "A"]);
const MULTI_CODES = new Set(["P", "T", "I"]);

/**
 * Sport token from a leg, de-garbled at the facts boundary only (the shared
 * parser is untouched): strip a leading `X.`/`X:` wire code (all codes,
 * incl. L/E which parseShortDesc does not strip), then a glued G-id prefix
 * (`G17169135Hockey` → `Hockey`). The G-strip requires a following letter,
 * so digit-start text and plain sports like "Golf" are never touched.
 */
export function cleanSportToken(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^[A-Za-z]\s*[.:]\s*/, "");
  s = s.replace(/^G\d{3,}(?=[A-Za-z])/, "");
  return s.trim();
}

function isMatchup(game: string): boolean {
  return /\bvs\.?\b|\s@\s|\sv\s/i.test(game);
}

function subSportOf(leg: LiveWagerLeg): string | null {
  const game = leg.game.trim();
  if (game === "") return null;
  if (SUB_SPORTS.has(game.toLowerCase())) return game;
  if (!isMatchup(game) && game.length <= 24) return game;
  return null;
}

function leagueForLeg(
  leg: LiveWagerLeg,
  sportRawLower: string,
): { league: string | null; tier: LeagueTier } {
  const token = LEAGUE_TOKEN.exec(leg.raw)?.[1]?.toUpperCase();
  if (token !== undefined) {
    return { league: LEAGUE_CANONICAL[token] ?? token, tier: "token" };
  }
  const allowed = SPORT_LEAGUE_SCOPE[sportRawLower] ?? null;
  const candidates: string[] = [];
  const game = leg.game.trim();
  if (game !== "") {
    const parts = game.split(/\s+vs\s+|\s@\s|\s\/\s/iu);
    if (parts.length === 2) candidates.push(parts[0]!.trim(), parts[1]!.trim());
  }
  const pick = leg.pick.trim();
  if (pick !== "") {
    const selection = pick
      .split(/\s*\(live\)\s*$/iu)[0]!
      .split("/")
      .map((p) => p.trim())
      .filter(Boolean);
    candidates.push(...selection);
  }
  const registry = getUnifiedTeamRegistry();
  const matches = new Set<string>();
  for (const candidate of candidates) {
    for (const league of registry.leaguesForTeamToken(candidate)) {
      if (allowed === null || allowed.has(league)) matches.add(league);
    }
  }
  if (matches.size > 0)
    return { league: [...matches].join(" · "), tier: "registry" };
  return { league: null, tier: "sport" };
}

function rotationOf(leg: LiveWagerLeg): {
  rotRaw: number | null;
  rotKind: RotationKind | null;
  rotParent: number | null;
} {
  const digits = /#(\d{1,10})\b/.exec(leg.raw)?.[1];
  if (digits === undefined)
    return { rotRaw: null, rotKind: null, rotParent: null };
  const raw = Number(digits);
  const norm = normalizeRotationNumber(raw);
  const onBoard =
    norm.rotationKind !== "CUSTOM_PROPOSITION" &&
    norm.parentRotation >= 100 &&
    norm.parentRotation <= 999;
  return {
    rotRaw: raw,
    rotKind: norm.rotationKind,
    rotParent: onBoard ? norm.parentRotation : null,
  };
}

function propGameIdOf(
  leg: LiveWagerLeg,
  descCode: string | null,
): string | null {
  const fromCode =
    descCode !== null ? /G(\d{6,})/.exec(descCode)?.[1] : undefined;
  if (fromCode !== undefined) return fromCode;
  const gn = leg.gameNumber;
  if (gn !== null && /^\d{6,}$/.test(gn) && !/#\d/.test(leg.raw)) return gn;
  return null;
}

/**
 * Canonical period label(s) for a wager's legs (periodCode-mapped, distinct,
 * comma-joined), or null when no leg carries period text. Stored on the
 * ledger ticket at alert time so display surfaces never re-parse ShortDesc.
 */
export function periodLabelForFacts(facts: TickerFacts): string | null {
  return periodLabelForRaws(facts.legs.map((leg) => leg.periodRaw));
}

/**
 * Canonical period label(s) from raw leg period texts: periodCode-mapped,
 * distinct, comma-joined. Bounded for storage/display: each label sliced to
 * 64 chars (unmapped labels pass wire text through), at most 3 distinct
 * labels kept with a `+N` overflow marker. Null when no leg has period text.
 */
export function periodLabelForRaws(raws: readonly string[]): string | null {
  const labels: string[] = [];
  for (const rawText of raws) {
    const raw = rawText.trim();
    if (raw === "") continue;
    const label = periodCode(raw).slice(0, 64);
    if (label !== "" && !labels.includes(label)) labels.push(label);
  }
  if (labels.length === 0) return null;
  const shown = labels.slice(0, 3);
  const extra = labels.length - shown.length;
  return shown.join(", ") + (extra > 0 ? ` +${extra}` : "");
}

export type TicketStructure =
  "single" | "parlay" | "teaser" | "if-bet" | "round-robin";
export type TicketMarket =
  "prop" | "spread" | "total" | "moneyline" | "team-total";

/**
 * Display-grade structure + market split of the facts verdict, frozen onto
 * the ledger ticket at alert time. Structure governs leg cardinality/payout;
 * market governs the pricing surface. Multi-leg wagers have no single
 * market (null). "round-robin" is in the value set but no current wire/facts
 * signal distinguishes it from a parlay, so nothing emits it yet.
 */
export function structureMarketForFacts(facts: TickerFacts): {
  readonly structure: TicketStructure | null;
  readonly market: TicketMarket | null;
} {
  switch (facts.structureSubtype) {
    case "teaser":
      return { structure: "teaser", market: null };
    case "if-bet":
      return { structure: "if-bet", market: null };
    case "parlay-sgp":
    case "parlay-xgame":
    case "parlay-unsplit":
      return { structure: "parlay", market: null };
    case "prop":
    case "spread":
    case "total":
    case "moneyline":
    case "team-total":
      return { structure: "single", market: facts.structureSubtype };
    case "live-manual":
      return { structure: "single", market: null };
    case "unknown":
      return {
        structure: facts.structureFamily === "single" ? "single" : null,
        market: null,
      };
  }
}

export function deriveTickerFacts(
  row: F402TickerRow,
  options: { readonly firstSeenAtIso?: string | undefined } = {},
): TickerFacts {
  const { legs: rawLegs, descCode } = parseShortDesc(row.shortDesc);
  const wireCode = (
    row.wagerType.trim().toUpperCase() ||
    descCode?.charAt(0) ||
    ""
  ).toUpperCase();

  const legs: LegFacts[] = rawLegs.map((leg, index) => {
    const sportRaw = cleanSportToken(leg.sport);
    const sportCategory = sportCategoryFor({ sport: sportRaw });
    const subSportRaw = subSportOf(leg);
    const { league, tier: leagueTier } = leagueForLeg(
      leg,
      sportRaw.toLowerCase(),
    );
    const { rotRaw, rotKind, rotParent } = rotationOf(leg);
    const propGameId = propGameIdOf(leg, descCode);
    let eventKey: string | null = null;
    if (rotParent !== null) {
      const scope = boardScopeKey({
        sport: sportRaw,
        ...(subSportRaw !== null ? { subSport: subSportRaw } : {}),
      });
      // Pair index floor((parent-1)/2) groups away+home (101/102 → 50/50).
      // normalizeRotationNumber.parentGameNumber (floor(parent/2)) splits them
      // (50/51), which would break same-event detection; deviation is deliberate.
      const pairIndex = Math.floor((rotParent - 1) / 2);
      eventKey = `${scope === "" ? "UNSCOPED" : scope}:${pairIndex}`;
    }
    const eventRef: EventRef =
      propGameId !== null
        ? {
            kind: "prop-game",
            id: `G${propGameId}`,
            source: "wire",
            status: "matched",
          }
        : eventKey !== null
          ? { kind: "rot", id: eventKey, source: "derived", status: "matched" }
          : {
              kind: "unresolved",
              id: "UNRESOLVED",
              source: "derived",
              status: "unresolved",
            };
    return {
      index,
      sportRaw,
      sportCategory,
      subSportRaw,
      league,
      leagueTier,
      marketSegment: leg.market.trim(),
      periodRaw: leg.period.trim(),
      game: leg.game.trim(),
      pick: leg.pick.trim(),
      rotRaw,
      rotKind,
      rotParent,
      eventKey,
      propGameId,
      eventRef,
      liveText: leg.live,
    };
  });

  const legCount = legs.length;
  const distinctEvents = new Set(
    legs.map((l) => l.eventKey).filter((k): k is string => k !== null),
  );
  let structureFamily: StructureFamily;
  let structureSubtype: StructureSubtype;
  let structureEvidence: StructureEvidence;
  if (legCount >= 2) {
    structureFamily = "multi";
    structureEvidence = MULTI_CODES.has(wireCode) ? "code+legs" : "legs";
    if (wireCode === "T") structureSubtype = "teaser";
    else if (wireCode === "I") structureSubtype = "if-bet";
    else if (distinctEvents.size >= 2) structureSubtype = "parlay-xgame";
    else if (
      distinctEvents.size === 1 &&
      legs.every((l) => l.eventKey !== null)
    )
      structureSubtype = "parlay-sgp";
    else structureSubtype = "parlay-unsplit";
  } else if (legCount === 1) {
    if (MULTI_CODES.has(wireCode)) {
      structureFamily = "unknown";
      structureSubtype = "unknown";
      structureEvidence = "conflict";
    } else {
      structureFamily = "single";
      structureEvidence = "code";
      const leg = legs[0]!;
      const isProp =
        wireCode === "C" ||
        leg.propGameId !== null ||
        leg.rotKind === "CUSTOM_PROPOSITION" ||
        PROP_MARKET.test(leg.marketSegment);
      if (isProp) structureSubtype = "prop";
      else if (wireCode === "S") structureSubtype = "spread";
      else if (wireCode === "M") structureSubtype = "moneyline";
      else if (wireCode === "L") structureSubtype = "total";
      else if (wireCode === "E") structureSubtype = "team-total";
      else if (wireCode === "G" || wireCode === "A")
        structureSubtype = "live-manual";
      else structureSubtype = "unknown";
    }
  } else {
    structureFamily = "unknown";
    structureSubtype = "unknown";
    structureEvidence = "unknown";
  }

  const provenLeagues = [
    ...new Set(
      legs.map((l) => l.league).filter((v): v is string => v !== null),
    ),
  ];
  const channel = demuxChannel(row.ticketWriter);
  const cents = (v: number | null): number | null =>
    v === null || !Number.isFinite(v) ? null : Math.round(v);

  return {
    rowKey: watchedRowKey(row),
    login: row.login.trim().toUpperCase(),
    wireCode,
    wireLabel: wagerTypeLabel(wireCode),
    channel,
    isSentinel: isSentinelChannel(channel),
    structureFamily,
    structureSubtype,
    structureEvidence:
      SINGLE_CODES.has(wireCode) && structureFamily === "single"
        ? "code"
        : structureEvidence,
    legCount,
    legs,
    sportCategories: [...new Set(legs.map((l) => l.sportCategory))],
    provenLeagues,
    anyLeagueUnproven: legs.some(
      (l) => l.leagueTier === "sport" || l.leagueTier === "none",
    ),
    anyLiveText: legs.some((l) => l.liveText),
    anyLiveRotKind: legs.some((l) => l.rotKind === "LIVE_IN_PLAY"),
    amountWageredCents: cents(row.amountWagered),
    toWinAmountCents: cents(row.toWinAmount),
    volumeAmountCents: cents(row.volumeAmount),
    vipActive: row.vip.trim() !== "" && row.vip.trim() !== "0",
    firstSeenAtIso: options.firstSeenAtIso ?? null,
  };
}
