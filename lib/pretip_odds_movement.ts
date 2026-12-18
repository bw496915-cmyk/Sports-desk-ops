/**
 * Runtime-agnostic Pre-Tip (T-60m) Multi-Sportsbook Odds Movement & Lead-Lag Engine.
 *
 * Shared by both Bun CLI / OS watchers (`lib/nhl_odds_watcher.ts`,
 * `workers/nhl_odds_watcher.ts`) and the Cloudflare Worker (`workers/nhl-odds-watcher/`).
 * Has zero Bun-only or Node-only runtime dependencies so it executes identically
 * in Bun and `workerd`.
 *
 * All validation is fail-closed with `PreTipOddsError`. Provenance flags (`delayed`,
 * `isStale`, `singleBookOnly`) are carried explicitly on every report.
 *
 * @file lib/pretip_odds_movement.ts
 */

export type PreTipOddsErrorCode =
  | "ERR_PRETIP_ODDS_PARSE"
  | "ERR_PRETIP_ODDS_CONFIG"
  | "ERR_PRETIP_ODDS_SOURCE";

export class PreTipOddsError extends Error {
  readonly code: PreTipOddsErrorCode;

  constructor(
    code: PreTipOddsErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PreTipOddsError";
    this.code = code;
  }
}

export type PreTipMarket = "ML" | "TOTAL";
export type PreTipSide = "home" | "away" | "over" | "under";
export type PreTipDirection =
  | "HOME_STEAM"
  | "AWAY_STEAM"
  | "OVER_STEAM"
  | "UNDER_STEAM";
export type SportsbookLeadLagRole =
  | "LEADER"
  | "FOLLOWER"
  | "LAGGARD"
  | "INSUFFICIENT_SAMPLE";

export interface NormalizedOddsTick {
  readonly eventKey: string;
  readonly sourceEventKey: string;
  readonly league: string;
  readonly sport: string;
  readonly awayTeam: string;
  readonly homeTeam: string;
  readonly startMs: number;
  readonly isLive: boolean;
  readonly market: PreTipMarket;
  readonly side: PreTipSide;
  readonly line: number | null;
  readonly bookCode: string;
  readonly priceAmerican: number;
  readonly priceDecimal: number;
  readonly impliedProbPct: number;
  readonly openPriceAmerican: number | null;
  readonly observedAtMs: number;
  readonly capturedAtMs: number | null;
  readonly delayed: boolean;
  readonly sourceKey: string;
}

export interface ParseFeedOptions {
  readonly targetLeague?: string;
  readonly sourceKey?: string;
  readonly defaultBookCode?: string;
  readonly strictJsonLines?: boolean;
}

export interface OverlayParseOptions {
  readonly targetLeague?: string;
  readonly sourceKey?: string;
  readonly bookCode?: string;
}

export interface NormalizedFeedBatch {
  readonly sourceKey: string;
  readonly linesRead: number;
  readonly ticksAccepted: number;
  readonly malformedLines: number;
  readonly filteredOut: number;
  readonly ticks: readonly NormalizedOddsTick[];
}

export interface PreTipAnalysisConfig {
  readonly league: string;
  readonly markets: readonly PreTipMarket[];
  readonly windowBeforeTipMs: number;
  readonly preWindowAnchorLookbackMs: number;
  readonly minTotalLineDelta: number;
  readonly minProbDeltaPct: number;
  readonly waveClusterMs: number;
  readonly staleAfterMs: number;
  readonly minMultiBookWavesForRole: number;
}

export const DEFAULT_NHL_PRETIP_CONFIG: PreTipAnalysisConfig = {
  league: "NHL",
  markets: ["ML", "TOTAL"],
  windowBeforeTipMs: 3_600_000,
  preWindowAnchorLookbackMs: 43_200_000,
  minTotalLineDelta: 0.5,
  minProbDeltaPct: 1.5,
  waveClusterMs: 1_200_000,
  staleAfterMs: 7_200_000,
  minMultiBookWavesForRole: 2,
};

export interface BookMoveEvent {
  readonly eventKey: string;
  readonly matchup: string;
  readonly league: string;
  readonly startIso: string;
  readonly startMs: number;
  readonly market: PreTipMarket;
  readonly side: PreTipSide;
  readonly direction: PreTipDirection;
  readonly bookCode: string;
  readonly fromTsMs: number;
  readonly movedAtMs: number;
  readonly minsToTip: number;
  readonly fromLine: number | null;
  readonly toLine: number | null;
  readonly lineDelta: number;
  readonly fromPrice: number;
  readonly toPrice: number;
  readonly fromProbPct: number;
  readonly toProbPct: number;
  readonly probDeltaPct: number;
  readonly delayed: boolean;
  readonly sourceKey: string;
}

export interface WaveBookSequenceItem {
  readonly rank: number;
  readonly bookCode: string;
  readonly movedAtMs: number;
  readonly movedAtIso: string;
  readonly minsToTip: number;
  readonly lagFromFirstSec: number;
  readonly side: PreTipSide;
  readonly fromLine: number | null;
  readonly toLine: number | null;
  readonly fromPrice: number;
  readonly toPrice: number;
  readonly probDeltaPct: number;
  readonly lineDelta: number;
  readonly delayed: boolean;
  readonly sourceKey: string;
}

export interface MoveWave {
  readonly fingerprint: string;
  readonly eventKey: string;
  readonly matchup: string;
  readonly league: string;
  readonly startIso: string;
  readonly startMs: number;
  readonly market: PreTipMarket;
  readonly direction: PreTipDirection;
  readonly waveStartMs: number;
  readonly waveEndMs: number;
  readonly waveStartIso: string;
  readonly waveEndIso: string;
  readonly spanSec: number;
  readonly minsToTipAtStart: number;
  readonly bookCount: number;
  readonly firstMovers: readonly string[];
  readonly lastMovers: readonly string[];
  readonly maxAbsProbDeltaPct: number;
  readonly maxAbsLineDelta: number;
  readonly sequence: readonly WaveBookSequenceItem[];
}

export interface SportsbookLeadLagEntry {
  readonly bookCode: string;
  readonly totalMovesInWindow: number;
  readonly wavesParticipated: number;
  readonly firstMoverCount: number;
  readonly firstMoverPct: number;
  readonly lastMoverCount: number;
  readonly lastMoverPct: number;
  readonly medianLagSec: number;
  readonly meanLagSec: number;
  readonly p90LagSec: number;
  readonly mlMoveCount: number;
  readonly totalMoveCount: number;
  readonly role: SportsbookLeadLagRole;
}

export interface EventLatestBookQuote {
  readonly bookCode: string;
  readonly market: PreTipMarket;
  readonly side: PreTipSide;
  readonly line: number | null;
  readonly priceAmerican: number;
  readonly impliedProbPct: number;
  readonly observedAtMs: number;
  readonly minsToTip: number;
}

export interface EventPreTipSummary {
  readonly eventKey: string;
  readonly matchup: string;
  readonly league: string;
  readonly startIso: string;
  readonly startMs: number;
  readonly windowTicksCount: number;
  readonly bookCount: number;
  readonly books: readonly string[];
  readonly moveCount: number;
  readonly waveCount: number;
  readonly latestConsensusTotal: number | null;
  readonly latestBooks: readonly EventLatestBookQuote[];
}

export interface AnalysisProvenanceInput {
  readonly nowMs?: number;
  readonly sources?: readonly string[];
}

export interface PreTipReportProvenance {
  readonly generatedAtIso: string;
  readonly sources: readonly string[];
  readonly totalTicksParsed: number;
  readonly leagueTicksInScope: number;
  readonly windowTicksCount: number;
  readonly bookCount: number;
  readonly eventCount: number;
  readonly dataWindowMinIso: string | null;
  readonly dataWindowMaxIso: string | null;
  readonly isStale: boolean;
  readonly staleAgeHours: number | null;
  readonly delayedFeed: boolean;
  readonly singleBookOnly: boolean;
}

export interface PreTipMovementReport {
  readonly schemaVersion: 1;
  readonly config: PreTipAnalysisConfig;
  readonly provenance: PreTipReportProvenance;
  readonly events: readonly EventPreTipSummary[];
  readonly moves: readonly BookMoveEvent[];
  readonly waves: readonly MoveWave[];
  readonly leaderboard: readonly SportsbookLeadLagEntry[];
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function fnv1a32Hex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

const NHL_TEAM_ALIASES: Readonly<Record<string, string>> = {
  ANA: "ANA",
  ANAHEIM: "ANA",
  "ANAHEIM DUCKS": "ANA",
  DUCKS: "ANA",
  BOS: "BOS",
  BOSTON: "BOS",
  "BOSTON BRUINS": "BOS",
  BRUINS: "BOS",
  BUF: "BUF",
  BUFFALO: "BUF",
  "BUFFALO SABRES": "BUF",
  SABRES: "BUF",
  CAR: "CAR",
  CAROLINA: "CAR",
  "CAROLINA HURRICANES": "CAR",
  HURRICANES: "CAR",
  CBJ: "CBJ",
  COLUMBUS: "CBJ",
  "COLUMBUS BLUE JACKETS": "CBJ",
  "BLUE JACKETS": "CBJ",
  CGY: "CGY",
  CALGARY: "CGY",
  "CALGARY FLAMES": "CGY",
  FLAMES: "CGY",
  CHI: "CHI",
  CHICAGO: "CHI",
  "CHICAGO BLACKHAWKS": "CHI",
  BLACKHAWKS: "CHI",
  COL: "COL",
  COLORADO: "COL",
  "COLORADO AVALANCHE": "COL",
  AVALANCHE: "COL",
  DAL: "DAL",
  DALLAS: "DAL",
  "DALLAS STARS": "DAL",
  STARS: "DAL",
  DET: "DET",
  DETROIT: "DET",
  "DETROIT RED WINGS": "DET",
  "RED WINGS": "DET",
  EDM: "EDM",
  EDMONTON: "EDM",
  "EDMONTON OILERS": "EDM",
  OILERS: "EDM",
  FLA: "FLA",
  FLORIDA: "FLA",
  "FLORIDA PANTHERS": "FLA",
  PANTHERS: "FLA",
  LA: "LAK",
  LAK: "LAK",
  "LOS ANGELES": "LAK",
  "LOS ANGELES KINGS": "LAK",
  KINGS: "LAK",
  MIN: "MIN",
  MINNESOTA: "MIN",
  "MINNESOTA WILD": "MIN",
  WILD: "MIN",
  MTL: "MTL",
  MONTREAL: "MTL",
  "MONTREAL CANADIENS": "MTL",
  CANADIENS: "MTL",
  NJ: "NJD",
  NJD: "NJD",
  "NEW JERSEY": "NJD",
  "NEW JERSEY DEVILS": "NJD",
  DEVILS: "NJD",
  NSH: "NSH",
  NASHVILLE: "NSH",
  "NASHVILLE PREDATORS": "NSH",
  PREDATORS: "NSH",
  NYI: "NYI",
  "NY ISLANDERS": "NYI",
  "NEW YORK ISLANDERS": "NYI",
  ISLANDERS: "NYI",
  NYR: "NYR",
  "NY RANGERS": "NYR",
  "NEW YORK RANGERS": "NYR",
  RANGERS: "NYR",
  OTT: "OTT",
  OTTAWA: "OTT",
  "OTTAWA SENATORS": "OTT",
  SENATORS: "OTT",
  PHI: "PHI",
  PHILADELPHIA: "PHI",
  "PHILADELPHIA FLYERS": "PHI",
  FLYERS: "PHI",
  PIT: "PIT",
  PITTSBURGH: "PIT",
  "PITTSBURGH PENGUINS": "PIT",
  PENGUINS: "PIT",
  SEA: "SEA",
  SEATTLE: "SEA",
  "SEATTLE KRAKEN": "SEA",
  KRAKEN: "SEA",
  SJ: "SJS",
  SJS: "SJS",
  "SAN JOSE": "SJS",
  "SAN JOSE SHARKS": "SJS",
  SHARKS: "SJS",
  STL: "STL",
  "ST LOUIS": "STL",
  "ST LOUIS BLUES": "STL",
  BLUES: "STL",
  TB: "TBL",
  TBL: "TBL",
  "TAMPA BAY": "TBL",
  "TAMPA BAY LIGHTNING": "TBL",
  LIGHTNING: "TBL",
  TOR: "TOR",
  TORONTO: "TOR",
  "TORONTO MAPLE LEAFS": "TOR",
  "MAPLE LEAFS": "TOR",
  UTA: "UTA",
  UTAH: "UTA",
  "UTAH HOCKEY CLUB": "UTA",
  "UTAH MAMMOTH": "UTA",
  MAMMOTH: "UTA",
  VAN: "VAN",
  VANCOUVER: "VAN",
  "VANCOUVER CANUCKS": "VAN",
  CANUCKS: "VAN",
  VGK: "VGK",
  VEGAS: "VGK",
  "VEGAS GOLDEN KNIGHTS": "VGK",
  "GOLDEN KNIGHTS": "VGK",
  WPG: "WPG",
  WINNIPEG: "WPG",
  "WINNIPEG JETS": "WPG",
  JETS: "WPG",
  WSH: "WSH",
  WAS: "WSH",
  WASHINGTON: "WSH",
  "WASHINGTON CAPITALS": "WSH",
  CAPITALS: "WSH",
};

export class OddsQuoteMath {
  static americanToDecimal(american: number): number {
    if (!Number.isFinite(american) || !Number.isInteger(american)) {
      throw new PreTipOddsError(
        "ERR_PRETIP_ODDS_PARSE",
        `American odds must be an integer (got ${String(american)})`,
      );
    }
    if (american === 0 || Math.abs(american) < 100) {
      throw new PreTipOddsError(
        "ERR_PRETIP_ODDS_PARSE",
        `American odds must be <= -100 or >= 100 (got ${american})`,
      );
    }
    return american > 0 ? 1 + american / 100 : 1 + 100 / Math.abs(american);
  }

  static decimalToAmerican(decimal: number): number {
    if (!Number.isFinite(decimal) || decimal <= 1) {
      throw new PreTipOddsError(
        "ERR_PRETIP_ODDS_PARSE",
        `decimal odds must be > 1 (got ${String(decimal)})`,
      );
    }
    return decimal >= 2
      ? Math.round((decimal - 1) * 100)
      : -Math.round(100 / (decimal - 1));
  }

  static americanToImpliedProbPct(american: number): number {
    const decimal = OddsQuoteMath.americanToDecimal(american);
    return (1 / decimal) * 100;
  }

  static decimalToImpliedProbPct(decimal: number): number {
    if (!Number.isFinite(decimal) || decimal <= 1) {
      throw new PreTipOddsError(
        "ERR_PRETIP_ODDS_PARSE",
        `decimal odds must be > 1 (got ${String(decimal)})`,
      );
    }
    return (1 / decimal) * 100;
  }

  static parseTimestampMs(raw: unknown): number | null {
    if (typeof raw === "number") {
      if (!Number.isFinite(raw) || raw <= 0) return null;
      return raw < 10_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed === "") return null;
      if (/^\d+$/.test(trimmed)) {
        const n = Number.parseInt(trimmed, 10);
        return OddsQuoteMath.parseTimestampMs(n);
      }
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }
    return null;
  }
}

function normalizeMarketToken(raw: unknown): PreTipMarket | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  if (upper === "ML" || upper === "MONEYLINE" || upper === "H2H") return "ML";
  if (upper === "TOT" || upper === "TOTAL" || upper === "OU") return "TOTAL";
  return null;
}

function normalizeSideToken(
  raw: unknown,
  market: PreTipMarket,
): PreTipSide | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (market === "ML") {
    if (lower === "home" || lower === "h") return "home";
    if (lower === "away" || lower === "a") return "away";
    return null;
  }
  if (lower === "over" || lower === "o") return "over";
  if (lower === "under" || lower === "u") return "under";
  return null;
}

function normalizeNullableLine(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

function normalizeBookCode(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.trim().toUpperCase();
  return cleaned === "" ? fallback : cleaned;
}

function normalizeAmericanOrNull(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  if (rounded === 0 || Math.abs(rounded) < 100) return null;
  return rounded;
}

function isFullGamePeriodKind(raw: unknown): boolean {
  if (raw === null || raw === undefined) return true;
  if (typeof raw !== "string") return false;
  const upper = raw.trim().toUpperCase();
  return (
    upper === "" ||
    upper === "FG" ||
    upper === "FT" ||
    upper === "FULL" ||
    upper === "MATCH" ||
    upper === "OT" ||
    upper === "FULL_GAME"
  );
}

export class OddsFeedNormalizer {
  static canonicalTeamToken(raw: string): string {
    const cleaned = raw
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[.'’]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toUpperCase();
    const mapped = NHL_TEAM_ALIASES[cleaned];
    if (mapped !== undefined) return mapped;
    return cleaned.replace(/[^A-Z0-9]+/g, "_");
  }

  static canonicalMatchKey(
    league: string,
    awayName: string,
    homeName: string,
    startMs: number,
  ): string {
    const lg = league.trim().toUpperCase();
    const away = OddsFeedNormalizer.canonicalTeamToken(awayName);
    const home = OddsFeedNormalizer.canonicalTeamToken(homeName);
    const day = new Date(startMs).toISOString().slice(0, 10);
    return `${lg}|${away}|${home}|${day}`;
  }

  static parseFlatTicksJsonl(
    text: string,
    options: ParseFeedOptions = {},
  ): NormalizedFeedBatch {
    const targetLeague = (options.targetLeague ?? "NHL").trim().toUpperCase();
    const sourceKey = options.sourceKey ?? "4c-jsonl";
    const defaultBook = options.defaultBookCode ?? "UNKNOWN";
    const ticks: NormalizedOddsTick[] = [];
    let linesRead = 0;
    let malformedLines = 0;
    let filteredOut = 0;

    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (line === "") continue;
      linesRead += 1;

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        malformedLines += 1;
        if (options.strictJsonLines) {
          throw new PreTipOddsError(
            "ERR_PRETIP_ODDS_PARSE",
            `malformed JSONL line ${linesRead} in ${sourceKey}`,
            { cause: err },
          );
        }
        continue;
      }

      const row = asPlainObject(parsed);
      if (row === null) {
        malformedLines += 1;
        continue;
      }

      const league =
        typeof row.league === "string"
          ? row.league.trim().toUpperCase()
          : "";
      if (league !== targetLeague) {
        filteredOut += 1;
        continue;
      }
      if (row.propSubject !== null && row.propSubject !== undefined) {
        filteredOut += 1;
        continue;
      }

      const market = normalizeMarketToken(row.marketType ?? row.market);
      if (market === null) {
        filteredOut += 1;
        continue;
      }

      const side = normalizeSideToken(row.side, market);
      if (side === null) {
        filteredOut += 1;
        continue;
      }

      const priceAmerican = normalizeAmericanOrNull(row.price);
      if (priceAmerican === null) {
        filteredOut += 1;
        continue;
      }

      const startMs = OddsQuoteMath.parseTimestampMs(row.startUtc ?? row.start);
      const observedAtMs =
        OddsQuoteMath.parseTimestampMs(row.observedAtMs ?? row.ts) ??
        OddsQuoteMath.parseTimestampMs(row.capturedAtMs);
      if (startMs === null || observedAtMs === null) {
        filteredOut += 1;
        continue;
      }

      const lineVal = normalizeNullableLine(row.lineValue ?? row.line);
      if (market === "TOTAL" && lineVal === null) {
        filteredOut += 1;
        continue;
      }

      const awayTeam =
        typeof row.awayName === "string" && row.awayName.trim() !== ""
          ? row.awayName.trim()
          : "AWAY";
      const homeTeam =
        typeof row.homeName === "string" && row.homeName.trim() !== ""
          ? row.homeName.trim()
          : "HOME";
      const sourceEventKey =
        typeof row.gameExternalId === "string" &&
        row.gameExternalId.trim() !== ""
          ? row.gameExternalId.trim()
          : typeof row.eventExternalId === "string"
            ? row.eventExternalId.trim()
            : `${awayTeam}@${homeTeam}`;

      const priceDecimal = OddsQuoteMath.americanToDecimal(priceAmerican);
      const impliedProbPct = (1 / priceDecimal) * 100;
      const openPriceAmerican = normalizeAmericanOrNull(row.openPrice);
      const capturedAtMs = OddsQuoteMath.parseTimestampMs(row.capturedAtMs);

      ticks.push({
        eventKey: OddsFeedNormalizer.canonicalMatchKey(
          league,
          awayTeam,
          homeTeam,
          startMs,
        ),
        sourceEventKey,
        league,
        sport:
          typeof row.sport === "string" && row.sport.trim() !== ""
            ? row.sport.trim().toLowerCase()
            : "hockey",
        awayTeam,
        homeTeam,
        startMs,
        isLive: row.isLive === true,
        market,
        side,
        line: market === "ML" ? null : lineVal,
        bookCode: normalizeBookCode(row.bookCode ?? row.book, defaultBook),
        priceAmerican,
        priceDecimal,
        impliedProbPct,
        openPriceAmerican,
        observedAtMs,
        capturedAtMs,
        delayed: row.delayed !== false,
        sourceKey,
      });
    }

    return {
      sourceKey,
      linesRead,
      ticksAccepted: ticks.length,
      malformedLines,
      filteredOut,
      ticks,
    };
  }

  static parseBoardSnapshotJson(
    raw: unknown,
    options: ParseFeedOptions = {},
  ): NormalizedFeedBatch {
    const obj = asPlainObject(raw);
    if (obj === null || !Array.isArray(obj.games)) {
      throw new PreTipOddsError(
        "ERR_PRETIP_ODDS_PARSE",
        "board snapshot JSON must contain a games[] array",
      );
    }

    const targetLeague = (options.targetLeague ?? "NHL").trim().toUpperCase();
    const sourceKey = options.sourceKey ?? "4c-board-snapshot";
    const defaultBook = options.defaultBookCode ?? "UNKNOWN";
    const capturedAtMs = OddsQuoteMath.parseTimestampMs(obj.capturedAt);
    const topDelayed = obj.delayed !== false;

    const ticks: NormalizedOddsTick[] = [];
    let linesRead = 0;
    let malformedLines = 0;
    let filteredOut = 0;

    for (const rawGame of obj.games) {
      const game = asPlainObject(rawGame);
      if (game === null) {
        malformedLines += 1;
        continue;
      }
      const gameLeague =
        typeof game.league === "string"
          ? game.league.trim().toUpperCase()
          : "";
      const gameLive = game.live === true;
      const gameAway =
        typeof game.away === "string" ? game.away.trim() : "AWAY";
      const gameHome =
        typeof game.home === "string" ? game.home.trim() : "HOME";
      const gameStartMs = OddsQuoteMath.parseTimestampMs(game.start);
      const gameExternal =
        typeof game.id === "string" && game.id.trim() !== ""
          ? game.id.trim()
          : `${gameAway}@${gameHome}`;

      const quotes = Array.isArray(game.quotes) ? game.quotes : [];
      for (const rawQuote of quotes) {
        linesRead += 1;
        const quote = asPlainObject(rawQuote);
        if (quote === null) {
          malformedLines += 1;
          continue;
        }

        const league =
          typeof quote.league === "string"
            ? quote.league.trim().toUpperCase()
            : gameLeague;
        if (league !== targetLeague) {
          filteredOut += 1;
          continue;
        }

        const market = normalizeMarketToken(quote.market);
        if (market === null) {
          filteredOut += 1;
          continue;
        }
        const side = normalizeSideToken(quote.side, market);
        if (side === null) {
          filteredOut += 1;
          continue;
        }
        const priceAmerican = normalizeAmericanOrNull(quote.price);
        if (priceAmerican === null) {
          filteredOut += 1;
          continue;
        }
        const startMs =
          OddsQuoteMath.parseTimestampMs(quote.start) ?? gameStartMs;
        const observedAtMs =
          OddsQuoteMath.parseTimestampMs(quote.ts) ?? capturedAtMs;
        if (startMs === null || observedAtMs === null) {
          filteredOut += 1;
          continue;
        }
        const lineVal = normalizeNullableLine(quote.line);
        if (market === "TOTAL" && lineVal === null) {
          filteredOut += 1;
          continue;
        }

        const awayTeam =
          typeof quote.away === "string" && quote.away.trim() !== ""
            ? quote.away.trim()
            : gameAway;
        const homeTeam =
          typeof quote.home === "string" && quote.home.trim() !== ""
            ? quote.home.trim()
            : gameHome;
        const priceDecimal = OddsQuoteMath.americanToDecimal(priceAmerican);

        ticks.push({
          eventKey: OddsFeedNormalizer.canonicalMatchKey(
            league,
            awayTeam,
            homeTeam,
            startMs,
          ),
          sourceEventKey:
            typeof quote.eventId === "string" && quote.eventId.trim() !== ""
              ? quote.eventId.trim()
              : gameExternal,
          league,
          sport: "hockey",
          awayTeam,
          homeTeam,
          startMs,
          isLive: quote.live === true || gameLive,
          market,
          side,
          line: market === "ML" ? null : lineVal,
          bookCode: normalizeBookCode(quote.book, defaultBook),
          priceAmerican,
          priceDecimal,
          impliedProbPct: (1 / priceDecimal) * 100,
          openPriceAmerican: normalizeAmericanOrNull(quote.openingPrice),
          observedAtMs,
          capturedAtMs,
          delayed: topDelayed,
          sourceKey,
        });
      }
    }

    return {
      sourceKey,
      linesRead,
      ticksAccepted: ticks.length,
      malformedLines,
      filteredOut,
      ticks,
    };
  }

  static parseReferencePrematchOverlay(
    catalogRaw: unknown,
    linesNdjson: string,
    options: OverlayParseOptions = {},
  ): NormalizedFeedBatch {
    const targetLeague = (options.targetLeague ?? "NHL").trim().toUpperCase();
    const sourceKey = options.sourceKey ?? "ppm-prematch-overlay";
    const bookCode = normalizeBookCode(options.bookCode, "PPM_P118");

    const catalog = asPlainObject(catalogRaw);
    if (catalog === null) {
      throw new PreTipOddsError(
        "ERR_PRETIP_ODDS_PARSE",
        "reference prematch catalog must be an object",
      );
    }

    const leagueIds = new Set<number>();
    const rawLeagues = Array.isArray(catalog.leagues) ? catalog.leagues : [];
    for (const rawLeague of rawLeagues) {
      const l = asPlainObject(rawLeague);
      if (l === null) continue;
      const lid = Number(l.league_id ?? l.leagueId);
      const name = typeof l.name === "string" ? l.name.trim().toUpperCase() : "";
      const slug = typeof l.slug === "string" ? l.slug.trim().toUpperCase() : "";
      if (
        Number.isSafeInteger(lid) &&
        lid > 0 &&
        (name === targetLeague || (name === "" && slug === targetLeague)) &&
        !name.includes("PROPS") &&
        !name.includes("PRESEASON") &&
        !name.includes("FUTURES")
      ) {
        leagueIds.add(lid);
      }
    }

    interface EventMeta {
      readonly awayTeam: string;
      readonly homeTeam: string;
      readonly startMs: number;
      readonly inPlay: boolean;
      readonly leagueId: number;
    }
    const eventsById = new Map<number, EventMeta>();
    const rawEvents = Array.isArray(catalog.events) ? catalog.events : [];
    for (const rawEv of rawEvents) {
      const e = asPlainObject(rawEv);
      if (e === null) continue;
      const eid = Number(e.event_id ?? e.eventId);
      const lid = Number(e.league_id ?? e.leagueId);
      const startMs = OddsQuoteMath.parseTimestampMs(
        e.start_time_unix ?? e.startTimeUnix,
      );
      const team1 = typeof e.team1 === "string" ? e.team1.trim() : "";
      const team2 = typeof e.team2 === "string" ? e.team2.trim() : "";
      if (
        !Number.isSafeInteger(eid) ||
        !leagueIds.has(lid) ||
        startMs === null ||
        team1 === "" ||
        team2 === ""
      ) {
        continue;
      }
      eventsById.set(eid, {
        awayTeam: team1,
        homeTeam: team2,
        startMs,
        inPlay: e.in_play === true || e.inPlay === true,
        leagueId: lid,
      });
    }

    const ticks: NormalizedOddsTick[] = [];
    let linesRead = 0;
    let malformedLines = 0;
    let filteredOut = 0;

    for (const rawLine of linesNdjson.split("\n")) {
      const line = rawLine.trim();
      if (line === "") continue;
      linesRead += 1;

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // ignore: caller may stream partial NDJSON lines in tests; counted in malformedLines
        malformedLines += 1;
        continue;
      }
      const row = asPlainObject(parsed);
      if (row === null) {
        malformedLines += 1;
        continue;
      }

      const eid = Number(row.event_id ?? row.eventId);
      const ev = eventsById.get(eid);
      if (ev === undefined) {
        filteredOut += 1;
        continue;
      }
      if (!isFullGamePeriodKind(row.period_kind ?? row.periodKind)) {
        filteredOut += 1;
        continue;
      }
      const market = normalizeMarketToken(row.market_kind ?? row.marketKind);
      if (market === null) {
        filteredOut += 1;
        continue;
      }
      const tsMs = OddsQuoteMath.parseTimestampMs(row.ts_ms ?? row.tsMs);
      if (tsMs === null) {
        filteredOut += 1;
        continue;
      }
      const lineVal = normalizeNullableLine(row.line);
      if (market === "TOTAL" && lineVal === null) {
        filteredOut += 1;
        continue;
      }

      const oddsA = Number(row.odds_a ?? row.oddsA);
      const oddsB = Number(row.odds_b ?? row.oddsB);
      const eventKey = OddsFeedNormalizer.canonicalMatchKey(
        targetLeague,
        ev.awayTeam,
        ev.homeTeam,
        ev.startMs,
      );
      const sideA: PreTipSide = market === "ML" ? "away" : "over";
      const sideB: PreTipSide = market === "ML" ? "home" : "under";
      let emitted = false;

      if (Number.isFinite(oddsA) && oddsA > 1) {
        ticks.push({
          eventKey,
          sourceEventKey: String(eid),
          league: targetLeague,
          sport: "hockey",
          awayTeam: ev.awayTeam,
          homeTeam: ev.homeTeam,
          startMs: ev.startMs,
          isLive: ev.inPlay,
          market,
          side: sideA,
          line: market === "ML" ? null : lineVal,
          bookCode,
          priceAmerican: OddsQuoteMath.decimalToAmerican(oddsA),
          priceDecimal: oddsA,
          impliedProbPct: OddsQuoteMath.decimalToImpliedProbPct(oddsA),
          openPriceAmerican: null,
          observedAtMs: tsMs,
          capturedAtMs: tsMs,
          delayed: false,
          sourceKey,
        });
        emitted = true;
      }
      if (Number.isFinite(oddsB) && oddsB > 1) {
        ticks.push({
          eventKey,
          sourceEventKey: String(eid),
          league: targetLeague,
          sport: "hockey",
          awayTeam: ev.awayTeam,
          homeTeam: ev.homeTeam,
          startMs: ev.startMs,
          isLive: ev.inPlay,
          market,
          side: sideB,
          line: market === "ML" ? null : lineVal,
          bookCode,
          priceAmerican: OddsQuoteMath.decimalToAmerican(oddsB),
          priceDecimal: oddsB,
          impliedProbPct: OddsQuoteMath.decimalToImpliedProbPct(oddsB),
          openPriceAmerican: null,
          observedAtMs: tsMs,
          capturedAtMs: tsMs,
          delayed: false,
          sourceKey,
        });
        emitted = true;
      }
      if (!emitted) {
        filteredOut += 1;
      }
    }

    return {
      sourceKey,
      linesRead,
      ticksAccepted: ticks.length,
      malformedLines,
      filteredOut,
      ticks,
    };
  }
}

function validateConfig(
  overrides: Partial<PreTipAnalysisConfig>,
): PreTipAnalysisConfig {
  const cfg: PreTipAnalysisConfig = {
    ...DEFAULT_NHL_PRETIP_CONFIG,
    ...overrides,
    league: (overrides.league ?? DEFAULT_NHL_PRETIP_CONFIG.league)
      .trim()
      .toUpperCase(),
  };
  if (
    !Number.isFinite(cfg.windowBeforeTipMs) ||
    cfg.windowBeforeTipMs <= 0 ||
    !Number.isFinite(cfg.minTotalLineDelta) ||
    cfg.minTotalLineDelta <= 0 ||
    !Number.isFinite(cfg.minProbDeltaPct) ||
    cfg.minProbDeltaPct <= 0 ||
    !Number.isFinite(cfg.waveClusterMs) ||
    cfg.waveClusterMs <= 0
  ) {
    throw new PreTipOddsError(
      "ERR_PRETIP_ODDS_CONFIG",
      "invalid positive numeric threshold in PreTipAnalysisConfig",
    );
  }
  return cfg;
}

function resolveMoveDirection(
  market: PreTipMarket,
  side: PreTipSide,
  lineDelta: number,
  probDeltaPct: number,
): PreTipDirection {
  if (market === "TOTAL") {
    if (lineDelta > 0) return "OVER_STEAM";
    if (lineDelta < 0) return "UNDER_STEAM";
    if (side === "over") {
      return probDeltaPct >= 0 ? "OVER_STEAM" : "UNDER_STEAM";
    }
    return probDeltaPct >= 0 ? "UNDER_STEAM" : "OVER_STEAM";
  }
  if (side === "home") {
    return probDeltaPct >= 0 ? "HOME_STEAM" : "AWAY_STEAM";
  }
  return probDeltaPct >= 0 ? "AWAY_STEAM" : "HOME_STEAM";
}

function dedupeQuoteSequence(
  rawTicks: readonly NormalizedOddsTick[],
): NormalizedOddsTick[] {
  const sorted = [...rawTicks].sort((a, b) => {
    if (a.observedAtMs !== b.observedAtMs) {
      return a.observedAtMs - b.observedAtMs;
    }
    return (a.capturedAtMs ?? 0) - (b.capturedAtMs ?? 0);
  });

  const out: NormalizedOddsTick[] = [];
  for (const tick of sorted) {
    const prev = out[out.length - 1];
    if (
      prev !== undefined &&
      prev.line === tick.line &&
      prev.priceAmerican === tick.priceAmerican
    ) {
      // Same quote state; keep the earliest observedAtMs timestamp.
      continue;
    }
    out.push(tick);
  }
  return out;
}

export class PreTipMovementAnalyzer {
  static analyze(
    rawTicks: readonly NormalizedOddsTick[],
    configOverrides: Partial<PreTipAnalysisConfig> = {},
    provenanceInput: AnalysisProvenanceInput = {},
  ): PreTipMovementReport {
    const config = validateConfig(configOverrides);
    const marketSet = new Set<PreTipMarket>(config.markets);
    const nowMs = provenanceInput.nowMs ?? Date.now();

    const scopedTicks: NormalizedOddsTick[] = [];
    const sourceSet = new Set<string>(provenanceInput.sources ?? []);
    for (const tick of rawTicks) {
      if (tick.league.toUpperCase() !== config.league) continue;
      if (!marketSet.has(tick.market)) continue;
      scopedTicks.push(tick);
      sourceSet.add(tick.sourceKey);
    }

    // Group scoped ticks by canonical team pair and merge timestamps within 1 hour
    // (handles UTC midnight crossings such as 23:55Z vs 00:07Z across feeds)
    // and track the latest non-live startMs in case puck drop pushes back.
    interface EventBucket {
      readonly eventKey: string;
      readonly awayTeam: string;
      readonly homeTeam: string;
      readonly league: string;
      startMs: number;
      latestPreLiveObsMs: number;
      readonly ticks: NormalizedOddsTick[];
    }
    const bucketsByTeamPair = new Map<string, EventBucket[]>();
    const eventBuckets: EventBucket[] = [];
    for (const tick of scopedTicks) {
      const pairKey = `${tick.league}|${OddsFeedNormalizer.canonicalTeamToken(tick.awayTeam)}|${OddsFeedNormalizer.canonicalTeamToken(tick.homeTeam)}`;
      let candidates = bucketsByTeamPair.get(pairKey);
      if (candidates === undefined) {
        candidates = [];
        bucketsByTeamPair.set(pairKey, candidates);
      }
      let bucket = candidates.find(
        (b) =>
          b.eventKey === tick.eventKey ||
          Math.abs(b.startMs - tick.startMs) <= 3_600_000,
      );
      if (bucket === undefined) {
        bucket = {
          eventKey: tick.eventKey,
          awayTeam: tick.awayTeam,
          homeTeam: tick.homeTeam,
          league: tick.league,
          startMs: tick.startMs,
          latestPreLiveObsMs: tick.isLive ? -1 : tick.observedAtMs,
          ticks: [],
        };
        candidates.push(bucket);
        eventBuckets.push(bucket);
      } else if (
        !tick.isLive &&
        tick.observedAtMs >= bucket.latestPreLiveObsMs
      ) {
        bucket.startMs = tick.startMs;
        bucket.latestPreLiveObsMs = tick.observedAtMs;
      }
      bucket.ticks.push(tick);
    }

    const allMoves: BookMoveEvent[] = [];
    const eventSummaries: EventPreTipSummary[] = [];
    const totalWindowBooks = new Set<string>();
    const totalMoveCountByBook = new Map<string, number>();

    let windowTicksCount = 0;
    let dataWindowMinMs: number | null = null;
    let dataWindowMaxMs: number | null = null;
    let anyDelayed = false;

    for (const bucket of eventBuckets.values()) {
      const windowStartMs = bucket.startMs - config.windowBeforeTipMs;
      const anchorStartMs = windowStartMs - config.preWindowAnchorLookbackMs;
      const matchup = `${bucket.awayTeam} @ ${bucket.homeTeam}`;

      // Partition by (market, side, bookCode)
      const seriesMap = new Map<string, NormalizedOddsTick[]>();
      const eventBooks = new Set<string>();
      const latestByBookMarketSide = new Map<string, NormalizedOddsTick>();
      let eventWindowTicks = 0;

      for (const tick of bucket.ticks) {
        if (tick.isLive) continue;
        if (tick.observedAtMs > bucket.startMs) continue;
        if (tick.observedAtMs < anchorStartMs) continue;

        if (tick.observedAtMs >= windowStartMs) {
          eventWindowTicks += 1;
          windowTicksCount += 1;
          eventBooks.add(tick.bookCode);
          totalWindowBooks.add(tick.bookCode);
          if (tick.delayed) anyDelayed = true;

          if (dataWindowMinMs === null || tick.observedAtMs < dataWindowMinMs) {
            dataWindowMinMs = tick.observedAtMs;
          }
          if (dataWindowMaxMs === null || tick.observedAtMs > dataWindowMaxMs) {
            dataWindowMaxMs = tick.observedAtMs;
          }

          const latestKey = `${tick.market}|${tick.side}|${tick.bookCode}`;
          const prevLatest = latestByBookMarketSide.get(latestKey);
          if (
            prevLatest === undefined ||
            tick.observedAtMs >= prevLatest.observedAtMs
          ) {
            latestByBookMarketSide.set(latestKey, tick);
          }
        }

        const key = `${tick.market}|${tick.side}|${tick.bookCode}`;
        let list = seriesMap.get(key);
        if (list === undefined) {
          list = [];
          seriesMap.set(key, list);
        }
        list.push(tick);
      }

      if (eventWindowTicks === 0) continue;

      const rawEventMoves: BookMoveEvent[] = [];
      for (const rawSeries of seriesMap.values()) {
        const series = dedupeQuoteSequence(rawSeries);
        if (series.length < 2) continue;

        // Anchor on the latest pre-window observation if available; else first tick in window.
        let anchor: NormalizedOddsTick | null = null;
        let firstWindowIdx = series.length;
        for (let i = 0; i < series.length; i += 1) {
          if (series[i]!.observedAtMs < windowStartMs) {
            anchor = series[i]!;
          } else {
            firstWindowIdx = i;
            break;
          }
        }
        if (firstWindowIdx >= series.length) continue;
        if (anchor === null) {
          anchor = series[firstWindowIdx]!;
          firstWindowIdx += 1;
        }

        for (let i = firstWindowIdx; i < series.length; i += 1) {
          const curr = series[i]!;
          const lineDelta =
            anchor.line !== null && curr.line !== null
              ? round2(curr.line - anchor.line)
              : 0;
          const probDeltaPct = round2(
            curr.impliedProbPct - anchor.impliedProbPct,
          );

          const triggersLine =
            curr.market === "TOTAL" &&
            Math.abs(lineDelta) >= config.minTotalLineDelta;
          const triggersProb =
            Math.abs(probDeltaPct) >= config.minProbDeltaPct;

          if (!triggersLine && !triggersProb) {
            continue;
          }

          const direction = resolveMoveDirection(
            curr.market,
            curr.side,
            lineDelta,
            probDeltaPct,
          );
          rawEventMoves.push({
            eventKey: bucket.eventKey,
            matchup,
            league: bucket.league,
            startIso: new Date(bucket.startMs).toISOString(),
            startMs: bucket.startMs,
            market: curr.market,
            side: curr.side,
            direction,
            bookCode: curr.bookCode,
            fromTsMs: anchor.observedAtMs,
            movedAtMs: curr.observedAtMs,
            minsToTip: round1((bucket.startMs - curr.observedAtMs) / 60_000),
            fromLine: anchor.line,
            toLine: curr.line,
            lineDelta,
            fromPrice: anchor.priceAmerican,
            toPrice: curr.priceAmerican,
            fromProbPct: round2(anchor.impliedProbPct),
            toProbPct: round2(curr.impliedProbPct),
            probDeltaPct,
            delayed: curr.delayed,
            sourceKey: curr.sourceKey,
          });
          anchor = curr;
        }
      }

      // Deduplicate opposite-side echoes (e.g. Over + Under moving together at one book)
      // within a 60s window for the same (market, direction, bookCode).
      rawEventMoves.sort((a, b) => {
        if (a.movedAtMs !== b.movedAtMs) return a.movedAtMs - b.movedAtMs;
        return a.bookCode.localeCompare(b.bookCode);
      });
      const dedupedEventMoves: BookMoveEvent[] = [];
      const lastBookDirTs = new Map<string, number>();
      for (const m of rawEventMoves) {
        const pairKey = `${m.market}|${m.direction}|${m.bookCode}`;
        const prevTs = lastBookDirTs.get(pairKey);
        if (prevTs !== undefined && m.movedAtMs - prevTs <= 60_000) {
          continue;
        }
        lastBookDirTs.set(pairKey, m.movedAtMs);
        dedupedEventMoves.push(m);
        allMoves.push(m);
        totalMoveCountByBook.set(
          m.bookCode,
          (totalMoveCountByBook.get(m.bookCode) ?? 0) + 1,
        );
      }

      const latestBooks: EventLatestBookQuote[] = [...latestByBookMarketSide.values()]
        .map((t) => ({
          bookCode: t.bookCode,
          market: t.market,
          side: t.side,
          line: t.line,
          priceAmerican: t.priceAmerican,
          impliedProbPct: round2(t.impliedProbPct),
          observedAtMs: t.observedAtMs,
          minsToTip: round1((bucket.startMs - t.observedAtMs) / 60_000),
        }))
        .sort((a, b) => {
          if (a.market !== b.market) return a.market.localeCompare(b.market);
          if (a.bookCode !== b.bookCode) {
            return a.bookCode.localeCompare(b.bookCode);
          }
          return a.side.localeCompare(b.side);
        });

      const totalLines: number[] = [];
      for (const q of latestBooks) {
        if (q.market === "TOTAL" && q.line !== null) {
          totalLines.push(q.line);
        }
      }
      totalLines.sort((a, b) => a - b);
      const latestConsensusTotal =
        totalLines.length === 0
          ? null
          : totalLines[Math.floor(totalLines.length / 2)]!;

      eventSummaries.push({
        eventKey: bucket.eventKey,
        matchup,
        league: bucket.league,
        startIso: new Date(bucket.startMs).toISOString(),
        startMs: bucket.startMs,
        windowTicksCount: eventWindowTicks,
        bookCount: eventBooks.size,
        books: [...eventBooks].sort(),
        moveCount: dedupedEventMoves.length,
        waveCount: 0, // updated after wave clustering
        latestConsensusTotal,
        latestBooks,
      });
    }

    // Cluster moves into waves per (eventKey, market, direction)
    const waves: MoveWave[] = [];
    const byClusterKey = new Map<string, BookMoveEvent[]>();
    for (const move of allMoves) {
      const ck = `${move.eventKey}|${move.market}|${move.direction}`;
      let list = byClusterKey.get(ck);
      if (list === undefined) {
        list = [];
        byClusterKey.set(ck, list);
      }
      list.push(move);
    }

    const waveCountByEvent = new Map<string, number>();

    for (const clusterMoves of byClusterKey.values()) {
      clusterMoves.sort((a, b) => {
        if (a.movedAtMs !== b.movedAtMs) return a.movedAtMs - b.movedAtMs;
        return a.bookCode.localeCompare(b.bookCode);
      });

      const groups: BookMoveEvent[][] = [];
      for (const m of clusterMoves) {
        const current = groups[groups.length - 1];
        if (
          current === undefined ||
          m.movedAtMs - current[0]!.movedAtMs > config.waveClusterMs
        ) {
          groups.push([m]);
        } else {
          // One entry per book inside one wave
          if (!current.some((existing) => existing.bookCode === m.bookCode)) {
            current.push(m);
          }
        }
      }

      for (const group of groups) {
        group.sort((a, b) => {
          if (a.movedAtMs !== b.movedAtMs) return a.movedAtMs - b.movedAtMs;
          return a.bookCode.localeCompare(b.bookCode);
        });
        const first = group[0]!;
        const last = group[group.length - 1]!;
        const waveStartMs = first.movedAtMs;
        const waveEndMs = last.movedAtMs;

        const firstMovers: string[] = [];
        const lastMovers: string[] = [];
        let maxAbsProbDeltaPct = 0;
        let maxAbsLineDelta = 0;

        const sequence: WaveBookSequenceItem[] = group.map((item, idx) => {
          if (item.movedAtMs === waveStartMs) firstMovers.push(item.bookCode);
          if (item.movedAtMs === waveEndMs) lastMovers.push(item.bookCode);
          if (Math.abs(item.probDeltaPct) > maxAbsProbDeltaPct) {
            maxAbsProbDeltaPct = Math.abs(item.probDeltaPct);
          }
          if (Math.abs(item.lineDelta) > maxAbsLineDelta) {
            maxAbsLineDelta = Math.abs(item.lineDelta);
          }
          return {
            rank: idx + 1,
            bookCode: item.bookCode,
            movedAtMs: item.movedAtMs,
            movedAtIso: new Date(item.movedAtMs).toISOString(),
            minsToTip: item.minsToTip,
            lagFromFirstSec: round1((item.movedAtMs - waveStartMs) / 1000),
            side: item.side,
            fromLine: item.fromLine,
            toLine: item.toLine,
            fromPrice: item.fromPrice,
            toPrice: item.toPrice,
            probDeltaPct: item.probDeltaPct,
            lineDelta: item.lineDelta,
            delayed: item.delayed,
            sourceKey: item.sourceKey,
          };
        });

        const fpInput = `${first.eventKey}|${first.market}|${first.direction}|${waveStartMs}`;
        const fingerprint = `${first.league.toLowerCase()}-${fnv1a32Hex(fpInput)}`;

        waves.push({
          fingerprint,
          eventKey: first.eventKey,
          matchup: first.matchup,
          league: first.league,
          startIso: first.startIso,
          startMs: first.startMs,
          market: first.market,
          direction: first.direction,
          waveStartMs,
          waveEndMs,
          waveStartIso: new Date(waveStartMs).toISOString(),
          waveEndIso: new Date(waveEndMs).toISOString(),
          spanSec: round1((waveEndMs - waveStartMs) / 1000),
          minsToTipAtStart: first.minsToTip,
          bookCount: group.length,
          firstMovers,
          lastMovers,
          maxAbsProbDeltaPct: round2(maxAbsProbDeltaPct),
          maxAbsLineDelta: round2(maxAbsLineDelta),
          sequence,
        });

        waveCountByEvent.set(
          first.eventKey,
          (waveCountByEvent.get(first.eventKey) ?? 0) + 1,
        );
      }
    }

    waves.sort((a, b) => {
      if (b.bookCount !== a.bookCount) return b.bookCount - a.bookCount;
      return b.waveStartMs - a.waveStartMs;
    });

    const finalizedEvents = eventSummaries
      .map((ev) => ({
        ...ev,
        waveCount: waveCountByEvent.get(ev.eventKey) ?? 0,
      }))
      .sort((a, b) => a.startMs - b.startMs);

    // Build Sportsbook Lead/Lag Leaderboard across multi-book waves (bookCount >= 2)
    interface BookAgg {
      wavesParticipated: number;
      firstMoverCount: number;
      lastMoverCount: number;
      lagsSec: number[];
      mlMoveCount: number;
      totalMoveCount: number;
    }
    const bookAggMap = new Map<string, BookAgg>();
    const ensureAgg = (bookCode: string): BookAgg => {
      let agg = bookAggMap.get(bookCode);
      if (agg === undefined) {
        agg = {
          wavesParticipated: 0,
          firstMoverCount: 0,
          lastMoverCount: 0,
          lagsSec: [],
          mlMoveCount: 0,
          totalMoveCount: 0,
        };
        bookAggMap.set(bookCode, agg);
      }
      return agg;
    };

    for (const move of allMoves) {
      const agg = ensureAgg(move.bookCode);
      if (move.market === "ML") agg.mlMoveCount += 1;
      else agg.totalMoveCount += 1;
    }

    for (const wave of waves) {
      if (wave.bookCount < 2) continue;
      const firstSet = new Set(wave.firstMovers);
      const lastSet = new Set(wave.lastMovers);
      for (const item of wave.sequence) {
        const agg = ensureAgg(item.bookCode);
        agg.wavesParticipated += 1;
        agg.lagsSec.push(item.lagFromFirstSec);
        if (firstSet.has(item.bookCode)) agg.firstMoverCount += 1;
        if (lastSet.has(item.bookCode)) agg.lastMoverCount += 1;
      }
    }

    const leaderboard: SportsbookLeadLagEntry[] = [];
    for (const [bookCode, agg] of bookAggMap.entries()) {
      const sortedLags = [...agg.lagsSec].sort((a, b) => a - b);
      const firstPct =
        agg.wavesParticipated > 0
          ? round1((agg.firstMoverCount / agg.wavesParticipated) * 100)
          : 0;
      const lastPct =
        agg.wavesParticipated > 0
          ? round1((agg.lastMoverCount / agg.wavesParticipated) * 100)
          : 0;
      const medianLag = round1(quantile(sortedLags, 0.5));
      const meanLag =
        sortedLags.length > 0
          ? round1(
              sortedLags.reduce((acc, v) => acc + v, 0) / sortedLags.length,
            )
          : 0;
      const p90Lag = round1(quantile(sortedLags, 0.9));

      let role: SportsbookLeadLagRole;
      if (agg.wavesParticipated < config.minMultiBookWavesForRole) {
        role = "INSUFFICIENT_SAMPLE";
      } else if (firstPct >= 40 || medianLag <= 30) {
        role = "LEADER";
      } else if (lastPct >= 40 && firstPct < 20) {
        role = "LAGGARD";
      } else {
        role = "FOLLOWER";
      }

      leaderboard.push({
        bookCode,
        totalMovesInWindow: totalMoveCountByBook.get(bookCode) ?? 0,
        wavesParticipated: agg.wavesParticipated,
        firstMoverCount: agg.firstMoverCount,
        firstMoverPct: firstPct,
        lastMoverCount: agg.lastMoverCount,
        lastMoverPct: lastPct,
        medianLagSec: medianLag,
        meanLagSec: meanLag,
        p90LagSec: p90Lag,
        mlMoveCount: agg.mlMoveCount,
        totalMoveCount: agg.totalMoveCount,
        role,
      });
    }

    leaderboard.sort((a, b) => {
      if (b.wavesParticipated !== a.wavesParticipated) {
        return b.wavesParticipated - a.wavesParticipated;
      }
      if (a.medianLagSec !== b.medianLagSec) {
        return a.medianLagSec - b.medianLagSec;
      }
      return b.firstMoverPct - a.firstMoverPct;
    });

    const staleAgeHours =
      dataWindowMaxMs === null
        ? null
        : round2((nowMs - dataWindowMaxMs) / 3_600_000);
    const isStale =
      dataWindowMaxMs === null || nowMs - dataWindowMaxMs > config.staleAfterMs;

    allMoves.sort((a, b) => b.movedAtMs - a.movedAtMs);

    return {
      schemaVersion: 1,
      config,
      provenance: {
        generatedAtIso: new Date(nowMs).toISOString(),
        sources: [...sourceSet].sort(),
        totalTicksParsed: rawTicks.length,
        leagueTicksInScope: scopedTicks.length,
        windowTicksCount,
        bookCount: totalWindowBooks.size,
        eventCount: finalizedEvents.length,
        dataWindowMinIso:
          dataWindowMinMs === null
            ? null
            : new Date(dataWindowMinMs).toISOString(),
        dataWindowMaxIso:
          dataWindowMaxMs === null
            ? null
            : new Date(dataWindowMaxMs).toISOString(),
        isStale,
        staleAgeHours,
        delayedFeed: anyDelayed,
        singleBookOnly: totalWindowBooks.size <= 1,
      },
      events: finalizedEvents,
      moves: allMoves,
      waves,
      leaderboard,
    };
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatPrice(price: number): string {
  return price > 0 ? `+${price}` : String(price);
}

export class PreTipReportRenderer {
  static formatMarkdown(report: PreTipMovementReport): string {
    const p = report.provenance;
    const lines: string[] = [
      `# ${report.config.league} Pre-Tip (T-${Math.round(report.config.windowBeforeTipMs / 60_000)}m) Multi-Book Odds Movement`,
      "",
      `- Generated: \`${p.generatedAtIso}\``,
      `- Sources: ${p.sources.length > 0 ? p.sources.map((s) => `\`${s}\``).join(", ") : "_none_"}`,
      `- Scope: ${p.eventCount} event(s), ${p.bookCount} sportsbook(s), ${p.windowTicksCount} T-60m ticks (${p.totalTicksParsed} total parsed)`,
      `- Data window: \`${p.dataWindowMinIso ?? "n/a"}\` -> \`${p.dataWindowMaxIso ?? "n/a"}\``,
      `- Provenance flags: \`stale=${String(p.isStale)}\`${p.staleAgeHours === null ? "" : ` (${p.staleAgeHours}h old)`} · \`delayed=${String(p.delayedFeed)}\` · \`singleBookOnly=${String(p.singleBookOnly)}\``,
      "",
      "## Sportsbook First/Last-Mover Leaderboard (Multi-Book Waves)",
      "",
    ];

    if (report.leaderboard.length === 0) {
      lines.push("_No T-60m threshold-crossing moves detected in this window._");
    } else {
      lines.push(
        "| Book | Role | Multi-Waves | First% | Last% | Median Lag | P90 Lag | ML Moves | Total Moves |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      );
      for (const row of report.leaderboard) {
        lines.push(
          `| \`${row.bookCode}\` | \`${row.role}\` | ${row.wavesParticipated} | ${row.firstMoverPct}% (${row.firstMoverCount}) | ${row.lastMoverPct}% (${row.lastMoverCount}) | ${row.medianLagSec}s | ${row.p90LagSec}s | ${row.mlMoveCount} | ${row.totalMoveCount} |`,
        );
      }
    }

    lines.push("", "## Move Waves (First -> Last Mover)", "");
    if (report.waves.length === 0) {
      lines.push("_No move waves triggered in T-60m._");
    } else {
      for (const wave of report.waves.slice(0, 25)) {
        const seqSummary = wave.sequence
          .map((s) => {
            const linePart =
              s.toLine !== null && s.fromLine !== null && s.fromLine !== s.toLine
                ? `${s.fromLine}->${s.toLine} `
                : s.toLine !== null
                  ? `${s.toLine} `
                  : "";
            return `${s.rank}. ${s.bookCode} (+${s.lagFromFirstSec}s, ${linePart}${formatPrice(s.fromPrice)}->${formatPrice(s.toPrice)}, ${s.probDeltaPct > 0 ? "+" : ""}${s.probDeltaPct}pp)`;
          })
          .join(" → ");
        lines.push(
          `- **${wave.matchup}** (\`${wave.market}\` \`${wave.direction}\`, T-${wave.minsToTipAtStart}m, span ${wave.spanSec}s, first=\`${wave.firstMovers.join(",")}\`, last=\`${wave.lastMovers.join(",")}\`): ${seqSummary}`,
        );
      }
    }

    lines.push("", "## Event Coverage in T-60m", "");
    if (report.events.length === 0) {
      lines.push("_No events fell inside the T-60m window._");
    } else {
      lines.push(
        "| Matchup | Start UTC | T-60m Ticks | Books | Moves | Waves | Consensus Total |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
      );
      for (const ev of report.events) {
        lines.push(
          `| ${ev.matchup} | \`${ev.startIso}\` | ${ev.windowTicksCount} | ${ev.bookCount} | ${ev.moveCount} | ${ev.waveCount} | ${ev.latestConsensusTotal ?? "—"} |`,
        );
      }
    }

    return `${lines.join("\n")}\n`;
  }

  static formatTelegramHtml(
    report: PreTipMovementReport,
    waves: readonly MoveWave[] = report.waves,
  ): string {
    const p = report.provenance;
    const header = [
      `🏒 <b>${escapeHtml(report.config.league)} T-60m Odds Movement</b> (${waves.length} wave(s))`,
      `Sources: <code>${escapeHtml(p.sources.join(", ") || "none")}</code> · Books: ${p.bookCount}${p.staleAgeHours !== null && p.isStale ? ` · ⚠️ stale ${p.staleAgeHours}h` : ""}`,
    ];
    for (const wave of waves.slice(0, 6)) {
      const first = wave.sequence[0];
      const last = wave.sequence[wave.sequence.length - 1];
      const lineStr =
        first && first.toLine !== null ? ` (${first.toLine})` : "";
      header.push(
        `• <b>${escapeHtml(wave.matchup)}</b> <code>${wave.market} ${wave.direction}</code>${lineStr} @ T-${wave.minsToTipAtStart}m\n  1st: <b>${escapeHtml(wave.firstMovers.join(","))}</b> (${first ? `${formatPrice(first.fromPrice)}→${formatPrice(first.toPrice)}` : ""}) | Last: <b>${escapeHtml(wave.lastMovers.join(","))}</b> (+${wave.spanSec}s${last && last.bookCode !== first?.bookCode ? `, ${formatPrice(last.fromPrice)}→${formatPrice(last.toPrice)}` : ""})`,
      );
    }
    return header.join("\n");
  }
}
