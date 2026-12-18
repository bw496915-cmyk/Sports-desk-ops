/**
 * Sport / league / team identity decomposition shared by ingest, reports, and the dashboard.
 *
 * Mirrors the 4C + GS Live breakdown:
 *
 * - Sport: `Baseball`, `Basketball`, `Hockey`, …
 * - League: the feed's `SportSubType` / GS league label (`NFL`, `NCAAB`, `EPL`, …)
 * - Event: `<away> vs <home>` (or 4C's `<away> @ <home>`)
 * - Participant: full name, short name ("shirt name"), and the slug the feed uses as its logo key.
 *
 * The GS prematch feed has no image URL: the participant slug is the logo key. F402's pending plane
 * additionally carries `ShortName1/2` and `LogoTeam1/2`, so a feed value always wins over a derived
 * one. Everything here is pure and browser-safe.
 *
 * @file Packages/contracts/src/team_identity.ts
 */

export type IdentitySource = "feed" | "derived" | "none";

export interface TeamIdentity {
  /** Full participant name, e.g. `Los Angeles Lakers`. */
  readonly fullName: string;
  /** Compact shirt name, e.g. `LAL`; feed `ShortName1/2` when present, else derived. */
  readonly shortName: string;
  /** Logo key, e.g. `los-angeles-lakers` (4C's participant `slug`). */
  readonly slug: string;
  /** Feed-supplied logo key/URL when it is not itself an absolute URL. */
  readonly logoKey: string | null;
  /** Feed-supplied absolute image URL; null when the feed only gave a slug. */
  readonly logoUrl: string | null;
  readonly shortNameSource: IdentitySource;
  readonly logoSource: IdentitySource;
}

export interface SportIdentity {
  /** Canonical display name, e.g. `Basketball`. */
  readonly name: string;
  /** Emoji icon used by the 4C board as the sport logo. */
  readonly logo: string;
  /** Stable asset key, e.g. `basketball`. */
  readonly slug: string;
}

export interface GameIdentity {
  readonly sport: SportIdentity;
  readonly league: string | null;
  readonly away: TeamIdentity;
  readonly home: TeamIdentity;
}

const SPORT_ALIASES: Readonly<Record<string, string>> = {
  "american football": "Football",
  football: "Football",
  nfl: "Football",
  ncaaf: "Football",
  cfb: "Football",
  basketball: "Basketball",
  nba: "Basketball",
  wnba: "Basketball",
  ncaab: "Basketball",
  cbb: "Basketball",
  baseball: "Baseball",
  mlb: "Baseball",
  hockey: "Hockey",
  "ice hockey": "Hockey",
  nhl: "Hockey",
  soccer: "Soccer",
  "top soccer": "Soccer",
  "association football": "Soccer",
  epl: "Soccer",
  ucl: "Soccer",
  tennis: "Tennis",
  atp: "Tennis",
  wta: "Tennis",
  golf: "Golf",
  pga: "Golf",
  boxing: "Boxing",
  "martial arts": "Martial Arts",
  mma: "Martial Arts",
  ufc: "Martial Arts",
  "auto racing": "Auto Racing",
  autoracing: "Auto Racing",
  motorsport: "Auto Racing",
  nascar: "Auto Racing",
  "formula 1": "Auto Racing",
  f1: "Auto Racing",
  cricket: "Cricket",
  rugby: "Rugby",
  esports: "Esports",
  "horse racing": "Horse Racing",
  horseracing: "Horse Racing",
  entertainment: "Entertainment",
  olympics: "Olympics",
  virtual: "Virtual",
  "virtual sports": "Virtual",
  sports: "Other",
  other: "Other",
};

const SPORT_LOGOS: Readonly<Record<string, string>> = {
  "Auto Racing": "🏎️",
  Baseball: "⚾",
  Basketball: "🏀",
  Boxing: "🥊",
  Cricket: "🏏",
  Entertainment: "🎬",
  Esports: "🎮",
  Football: "🏈",
  Golf: "⛳",
  Hockey: "🏒",
  "Horse Racing": "🐎",
  "Martial Arts": "🥋",
  Olympics: "🏅",
  Other: "🏅",
  Rugby: "🏉",
  Soccer: "⚽",
  Tennis: "🎾",
  Virtual: "🖥️",
};

const SPORT_SLUGS: Readonly<Record<string, string>> = {
  "Auto Racing": "auto-racing",
  Baseball: "baseball",
  Basketball: "basketball",
  Boxing: "boxing",
  Cricket: "cricket",
  Entertainment: "entertainment",
  Esports: "esports",
  Football: "football",
  Golf: "golf",
  Hockey: "hockey",
  "Horse Racing": "horse-racing",
  "Martial Arts": "martial-arts",
  Olympics: "olympics",
  Other: "other",
  Rugby: "rugby",
  Soccer: "soccer",
  Tennis: "tennis",
  Virtual: "virtual",
};

/** Sub-sport values that describe a bet type or a state, not a league. */
const NON_LEAGUE_SUBSPORTS = new Set([
  "",
  "GAME",
  "FULL GAME",
  "LIVE",
  "PREGAME",
  "PRE-GAME",
  "INPLAY",
  "IN-PLAY",
  "SPORTS",
  "OTHER",
  "TOTAL",
  "OVER",
  "UNDER",
  "SPREAD",
  "MONEYLINE",
  "WINNER",
  "PROP",
  "PROPS",
  "TEAM TOTAL",
  "PLAYER PROP",
  "FG",
  "1H",
  "2H",
  "1Q",
  "2Q",
  "3Q",
  "4Q",
  "P1",
  "P2",
  "P3",
  "F5",
  "SET",
  "ROUND",
  "REG",
]);

const TEAM_NAME_STOPWORDS = new Set([
  "fc",
  "sc",
  "cf",
  "afc",
  "the",
  "of",
  "and",
]);

function text(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Canonical sport display name; unknown non-empty values are title-cased rather than dropped. */
export function canonicalSportName(raw: unknown): string {
  const value = collapse(text(raw));
  if (value === "") return "Other";
  const alias = SPORT_ALIASES[value.toLowerCase()];
  if (alias !== undefined) return alias;
  return value.toLowerCase().replace(/\b[a-z]/g, (char) => char.toUpperCase());
}

export function sportIdentity(raw: unknown): SportIdentity {
  const name = canonicalSportName(raw);
  return {
    name,
    logo: SPORT_LOGOS[name] ?? "🏅",
    slug: SPORT_SLUGS[name] ?? teamSlug(name),
  };
}

/** 4C participant slug: `St. Louis Blues` → `st-louis-blues`. */
export function teamSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’.]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Compact shirt name derived from the full name when the feed did not send one. */
export function compactTeamName(fullName: string): string {
  const cleaned = collapse(fullName.replace(/[.'’]/g, ""));
  if (cleaned === "") return "?";
  const words = cleaned
    .split(" ")
    .filter(
      (word) => word !== "" && !TEAM_NAME_STOPWORDS.has(word.toLowerCase()),
    );
  if (words.length === 0) return cleaned.slice(0, 3).toUpperCase();
  if (words.length === 1) {
    const only = words[0]!;
    return only.length <= 4
      ? only.toUpperCase()
      : only.slice(0, 3).toUpperCase();
  }
  const initials = words
    .slice(0, 3)
    .map((word) => word[0]!.toUpperCase())
    .join("");
  return initials.length >= 2
    ? initials
    : (words[0] ?? cleaned).slice(0, 3).toUpperCase();
}

function isAbsoluteLogo(value: string): boolean {
  return /^(?:https?:|data:image\/|blob:|\/)/i.test(value);
}

/** Deterministic badge hue (0–359) so a derived logo is stable across renders. */
export function teamBadgeHue(slug: string): number {
  let hash = 2166136261;
  for (let i = 0; i < slug.length; i += 1) {
    hash ^= slug.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 360;
}

export interface TeamIdentityParts {
  readonly fullName?: unknown;
  readonly shortName?: unknown;
  readonly slug?: unknown;
  /** Feed logo, either an absolute URL or the feed's logo key. */
  readonly logo?: unknown;
  readonly logoUrl?: unknown;
}

export function teamIdentity(parts: TeamIdentityParts): TeamIdentity {
  const fullName = collapse(text(parts.fullName));
  const feedShort = collapse(text(parts.shortName));
  const feedSlug = collapse(text(parts.slug));
  const feedLogoKey = collapse(text(parts.logo));
  const feedLogoUrl = collapse(text(parts.logoUrl));

  const logoUrl = isAbsoluteLogo(feedLogoUrl)
    ? feedLogoUrl
    : isAbsoluteLogo(feedLogoKey)
      ? feedLogoKey
      : null;
  const logoKey = logoUrl ? null : feedLogoKey || feedSlug || null;
  const slug = feedSlug || teamSlug(fullName);

  const shortFromFeed =
    feedShort !== "" && (feedShort !== fullName || feedShort.length <= 4);
  return {
    fullName: fullName || "Unknown",
    shortName: shortFromFeed
      ? feedShort
      : compactTeamName(fullName || "Unknown"),
    slug: slug || teamSlug(fullName || "Unknown"),
    logoKey,
    logoUrl,
    shortNameSource: shortFromFeed ? "feed" : "derived",
    logoSource: logoUrl || logoKey ? "feed" : "derived",
  };
}

export interface Matchup {
  readonly away: string;
  readonly home: string;
}

const SPORT_PREFIX_RE =
  /^(?:auto racing|baseball|basketball|boxing|cricket|entertainment|esports|football|golf|hockey|horse racing|martial arts|olympics|other|rugby|soccer|tennis|top soccer|virtual(?: sports)?|live)\s*[-:]\s*/i;

/**
 * Split a feed event string into away/home participants.
 *
 * Handles 4C's `<away> @ <home>`, GS Live's `<away> vs <home>`, and the F402 description wrapper
 * (`Basketball - LSU vs Arizona State / Game / Total / …`). Returns null when no matchup is
 * present, never a guessed single team.
 */
export function parseMatchup(raw: unknown): Matchup | null {
  let value = collapse(text(raw));
  if (value === "") return null;
  value = value.replace(SPORT_PREFIX_RE, "");
  value = value.split(" / ")[0] ?? value;
  value = value.replace(/\((?:live|in-?play)\)/gi, "").trim();
  value = value.replace(/\s+/g, " ");

  const at = /^(.*?)\s+@\s+(.*)$/.exec(value);
  if (at) {
    const away = collapse(at[1] ?? "");
    const home = collapse(at[2] ?? "");
    return away && home ? { away, home } : null;
  }
  const vs = /^(.*?)\s+(?:vs\.?|v)\s+(.*)$/i.exec(value);
  if (vs) {
    const away = collapse(vs[1] ?? "");
    const home = collapse(vs[2] ?? "");
    return away && home ? { away, home } : null;
  }
  return null;
}

function canonicalLeague(raw: string): string {
  const value = collapse(raw);
  const upper = value.toUpperCase();
  const aliases: Readonly<Record<string, string>> = {
    CBB: "NCAAB",
    CFB: "NCAAF",
    "PREMIER LEAGUE": "EPL",
    "ENGLISH PREMIER LEAGUE": "EPL",
    "CHAMPIONS LEAGUE": "UCL",
  };
  return aliases[upper] ?? upper;
}

/** The feed's league label when `SportSubType` really names a league, else null. */
export function leagueName(raw: unknown): string | null {
  const value = collapse(text(raw));
  if (value === "") return null;
  const upper = value.toUpperCase();
  if (NON_LEAGUE_SUBSPORTS.has(upper)) return null;
  if (/^(?:OVER|UNDER|TOTAL|SPREAD|WINNER|PROP|GAME)\b/.test(upper))
    return null;
  if (/\b(?:1ST|2ND|3RD|4TH|HALF|QUARTER|PERIOD|INNING|SET)\b/.test(upper))
    return null;
  return canonicalLeague(value);
}

export interface GameIdentityParts {
  readonly sport?: unknown;
  /** Feed `SportSubType` / league label. */
  readonly subSport?: unknown;
  /** Explicit league wins over `subSport`. */
  readonly league?: unknown;
  readonly event?: unknown;
  readonly awayName?: unknown;
  readonly homeName?: unknown;
  readonly awayShortName?: unknown;
  readonly homeShortName?: unknown;
  readonly awayLogo?: unknown;
  readonly homeLogo?: unknown;
  readonly awayLogoUrl?: unknown;
  readonly homeLogoUrl?: unknown;
  readonly awayTeam?: unknown;
  readonly homeTeam?: unknown;
}

function identitySource(
  value: unknown,
  fallback: IdentitySource,
): IdentitySource {
  return value === "feed" || value === "derived" || value === "none"
    ? value
    : fallback;
}

function identityFromUnknown(
  value: unknown,
  fullName: unknown,
  shortName: unknown,
  logo: unknown,
  logoUrl: unknown,
): TeamIdentity {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const resolved = teamIdentity({
      fullName: record.fullName ?? record.name ?? fullName,
      shortName: record.shortName ?? record.short ?? shortName,
      slug: record.slug ?? record.logoKey,
      logo: record.logo ?? record.logoKey ?? logo,
      logoUrl: record.logoUrl ?? logoUrl,
    });
    // A `TeamIdentity` that already round-tripped through the API keeps its provenance;
    // re-deriving from the compact name would relabel a derived shirt name as feed data.
    return {
      ...resolved,
      shortNameSource: identitySource(
        record.shortNameSource,
        resolved.shortNameSource,
      ),
      logoSource: identitySource(record.logoSource, resolved.logoSource),
    };
  }
  return teamIdentity({
    fullName: fullName ?? value,
    shortName,
    logo,
    logoUrl,
  });
}

export function gameIdentity(parts: GameIdentityParts): GameIdentity {
  const matchup = parseMatchup(parts.event);
  const away = identityFromUnknown(
    parts.awayTeam,
    parts.awayName ?? matchup?.away,
    parts.awayShortName,
    parts.awayLogo,
    parts.awayLogoUrl,
  );
  const home = identityFromUnknown(
    parts.homeTeam,
    parts.homeName ?? matchup?.home,
    parts.homeShortName,
    parts.homeLogo,
    parts.homeLogoUrl,
  );
  const explicitLeague = leagueName(parts.league);
  const league = explicitLeague ?? leagueName(parts.subSport);
  return {
    sport: sportIdentity(parts.sport),
    league,
    away,
    home,
  };
}

/** `away vs home` identity label used for game keys and CSV exports. */
export function matchupLabel(identity: GameIdentity): string {
  return `${identity.away.fullName} vs ${identity.home.fullName}`;
}
