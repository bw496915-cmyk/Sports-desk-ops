/**
 * @file ticker_rules.ts
 * @description Pure wager rule engine: TickerFacts → one frozen RouteKey +
 * decision reason. No I/O, no Telegram. Precedence (first match wins):
 *   sentinel → suppressed · unknown family → unclassified ·
 *   login override (family-scoped) · BIG (per family) ·
 *   league override (proven tier only) · structure defaults.
 * Hard invariant: no rule moves a card across the single/multi boundary;
 * login/BIG/league destinations are family-scoped pairs.
 */
import type {
  StructureFamily,
  StructureSubtype,
  TickerFacts,
} from "./ticker_facts.ts";

export const BUILTIN_ROUTE_KEYS = [
  "single/spread",
  "single/moneyline",
  "single/total",
  "single/team-total",
  "single/props",
  "single/live-manual",
  "parlay/sgp",
  "parlay/xgame",
  "parlay/unsplit",
  "teaser",
  "if-bet",
  "big/singles",
  "big/multi",
  "unclassified",
  "suppressed",
] as const;
export type BuiltinRouteKey = (typeof BUILTIN_ROUTE_KEYS)[number];
export type RouteKey = BuiltinRouteKey | (string & {});

export interface LeagueOverride {
  readonly league: string;
  readonly single: RouteKey;
  readonly multi: RouteKey;
}

export interface TickerRulesConfig {
  /** BIG amount trigger in wire cents; null disables the amount trigger (VIP still routes). */
  readonly bigThresholdCents: number | null;
  /** Per-login family-scoped overrides; a missing family falls through to structure defaults. */
  readonly loginOverrides?: ReadonlyMap<
    string,
    Partial<Record<StructureFamily, RouteKey>>
  >;
  /** League destinations; match ONLY on proven league tier (token/registry). */
  readonly leagueOverrides?: readonly LeagueOverride[];
}

export interface RouteDecision {
  readonly routeKey: RouteKey;
  readonly family: StructureFamily;
  readonly subtype: StructureSubtype;
  readonly reason: string;
}

const SINGLE_BY_SUBTYPE: Record<StructureSubtype, RouteKey> = {
  spread: "single/spread",
  moneyline: "single/moneyline",
  total: "single/total",
  "team-total": "single/team-total",
  prop: "single/props",
  "live-manual": "single/live-manual",
  "parlay-sgp": "parlay/unsplit",
  "parlay-xgame": "parlay/unsplit",
  "parlay-unsplit": "parlay/unsplit",
  teaser: "teaser",
  "if-bet": "if-bet",
  unknown: "unclassified",
};

export function routeTickerFacts(
  facts: TickerFacts,
  config: TickerRulesConfig,
): RouteDecision {
  const base = {
    family: facts.structureFamily,
    subtype: facts.structureSubtype,
  };
  if (facts.isSentinel)
    return { ...base, routeKey: "suppressed", reason: "sentinel" };
  if (facts.structureFamily === "unknown") {
    return { ...base, routeKey: "unclassified", reason: "unknown-structure" };
  }
  const family = facts.structureFamily;

  const loginDest = config.loginOverrides?.get(facts.login)?.[family];
  if (loginDest !== undefined)
    return { ...base, routeKey: loginDest, reason: "login-override" };

  const bigByAmount =
    config.bigThresholdCents !== null &&
    facts.amountWageredCents !== null &&
    facts.amountWageredCents >= config.bigThresholdCents;
  if (facts.vipActive || bigByAmount) {
    return {
      ...base,
      routeKey: family === "single" ? "big/singles" : "big/multi",
      reason: facts.vipActive ? "big-vip" : "big-amount",
    };
  }

  for (const override of config.leagueOverrides ?? []) {
    // Proven tier only: an unproven (sport-tier) league fact never matches,
    // even when the same league string appears in the card text.
    if (facts.provenLeagues.includes(override.league)) {
      return {
        ...base,
        routeKey: override[family],
        reason: `league:${override.league}`,
      };
    }
  }

  if (family === "single") {
    return {
      ...base,
      routeKey: SINGLE_BY_SUBTYPE[facts.structureSubtype],
      reason: "structure-single",
    };
  }
  const multiKey: RouteKey =
    facts.structureSubtype === "teaser"
      ? "teaser"
      : facts.structureSubtype === "if-bet"
        ? "if-bet"
        : facts.structureSubtype === "parlay-sgp"
          ? "parlay/sgp"
          : facts.structureSubtype === "parlay-xgame"
            ? "parlay/xgame"
            : "parlay/unsplit";
  return { ...base, routeKey: multiKey, reason: "structure-multi" };
}

export const TELEGRAM_TICKER_ROUTE_SHADOW_ENV =
  "TELEGRAM_TICKER_ROUTE_SHADOW" as const;
export const TELEGRAM_TICKER_BIG_THRESHOLD_CENTS_ENV =
  "TELEGRAM_TICKER_BIG_THRESHOLD_CENTS" as const;

/** Shadow mode is opt-in: exactly `1`/`true`/`yes` (case-insensitive). */
export function parseRouteShadowEnabled(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const v = (env[TELEGRAM_TICKER_ROUTE_SHADOW_ENV] ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/** BIG threshold in wire cents; anything but a safe non-negative integer → null (disabled). */
export function parseBigThresholdCents(
  env: Readonly<Record<string, string | undefined>>,
): number | null {
  const raw = (env[TELEGRAM_TICKER_BIG_THRESHOLD_CENTS_ENV] ?? "").trim();
  if (raw === "") return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function tickerRulesFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): TickerRulesConfig {
  return { bigThresholdCents: parseBigThresholdCents(env) };
}

export const TELEGRAM_TICKER_SUPERGROUP_CHAT_ID_ENV =
  "TELEGRAM_TICKER_SUPERGROUP_CHAT_ID" as const;
export const TELEGRAM_TICKER_GROUP_ROUTE_KEYS_ENV =
  "TELEGRAM_TICKER_GROUP_ROUTE_KEYS" as const;
export const TELEGRAM_TICKER_OPERATOR_USER_IDS_ENV =
  "TELEGRAM_TICKER_OPERATOR_USER_IDS" as const;

/** Supergroup ids are `-100` + internal id. Anything else → null (DM-only mode). */
export function parseSupergroupChatId(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const raw = (env[TELEGRAM_TICKER_SUPERGROUP_CHAT_ID_ENV] ?? "").trim();
  return /^-100\d{5,}$/.test(raw) ? raw : null;
}

/** Comma-separated RouteKeys enabled for group routing; default empty (all DM). */
export function parseGroupRouteKeys(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<string> {
  const raw = env[TELEGRAM_TICKER_GROUP_ROUTE_KEYS_ENV] ?? "";
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/** Comma-separated Telegram numeric user ids allowed to tap-confirm. */
export function parseOperatorUserIds(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<number> {
  const raw = env[TELEGRAM_TICKER_OPERATOR_USER_IDS_ENV] ?? "";
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const t = part.trim();
    if (/^\d{1,20}$/.test(t)) out.add(Number(t));
  }
  return out;
}

/**
 * Topic naming standard (enforced at ensure time, see isValidTopicSlug /
 * validateTopicDisplayName):
 *
 * SLUG (ledger key, ≤64 chars): lowercase kebab segments with at most one
 *   "/" family separator — `^[a-z0-9]+(-[a-z0-9]+)*(/[a-z0-9]+(-[a-z0-9]+)*)?$`
 *   Families: `single/<market>` · `parlay/<split>` · `big/<family>` ·
 *   standalone specials (`teaser`, `if-bet`, `unclassified`, `ops`).
 * DISPLAY NAME (Telegram topic title, 1–128 chars): plain text, no "/",
 *   no control characters, trimmed. Family/qualifier separator is " · ".
 *   Bet-type topics are plural (Teasers, If-bets); no emoji in names
 *   (icon_color carries identity); ASCII plus "·" only.
 */
export const TOPIC_SLUG_PATTERN =
  /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?$/;

export function isValidTopicSlug(slug: string): boolean {
  return slug.length <= 64 && TOPIC_SLUG_PATTERN.test(slug);
}

/** Validate a Telegram topic display name; returns it trimmed, throws on violation. */
export function validateTopicDisplayName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0)
    throw new Error("topic display name must be non-empty");
  if (trimmed.length > 128) {
    throw new Error(`topic display name exceeds 128 chars (${trimmed.length})`);
  }
  if (trimmed.includes("/")) {
    throw new Error(
      `topic display name must not contain "/": ${JSON.stringify(name)}`,
    );
  }
  // eslint-disable-next-line no-control-regex -- intentional control-char check
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("topic display name must not contain control characters");
  }
  return trimmed;
}

/** Human-facing Telegram topic names per RouteKey (slug stays the ledger key). */
const TOPIC_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  "single/spread": "Spread",
  "single/moneyline": "Moneyline",
  "single/total": "Total",
  "single/team-total": "Team total",
  "single/props": "Props",
  "single/live-manual": "Live & manual",
  "parlay/sgp": "Parlay · SGP",
  "parlay/xgame": "Parlay · cross-game",
  "parlay/unsplit": "Parlay · unsplit",
  teaser: "Teasers",
  "if-bet": "If-bets",
  "big/singles": "Big singles",
  "big/multi": "Big parlays",
  unclassified: "Unclassified",
  suppressed: "Suppressed",
  ops: "Ops",
};

/** Display name for a RouteKey topic; unknown slugs fall back to themselves. */
export function topicDisplayName(routeKey: string): string {
  return TOPIC_DISPLAY_NAMES[routeKey] ?? routeKey;
}

/**
 * Topic icon color encodes FAMILY at a glance (six API-allowed values):
 * single=blue, parlay=violet, big=red, teaser/if-bet=yellow,
 * unclassified=rose, ops=green. Unknown/custom slugs hash deterministically.
 */
const TOPIC_ICON_COLORS = [
  7322096, 16766590, 13338331, 9367192, 16749490, 16478047,
] as const;
const TOPIC_FAMILY_COLORS: Readonly<Record<string, number>> = {
  single: 7322096,
  parlay: 13338331,
  big: 16478047,
  teaser: 16766590,
  "if-bet": 16766590,
  unclassified: 16749490,
  ops: 9367192,
};
export function topicIconColorFor(routeKey: string): number {
  const family = routeKey.split("/")[0] ?? "";
  const byFamily = TOPIC_FAMILY_COLORS[family];
  if (byFamily !== undefined) return byFamily;
  let h = 0;
  for (let i = 0; i < routeKey.length; i++)
    h = (h * 31 + routeKey.charCodeAt(i)) >>> 0;
  return TOPIC_ICON_COLORS[h % TOPIC_ICON_COLORS.length]!;
}

/** One shadow-mode log line. Pure; the daemon owns printing and error isolation. */
export function formatShadowRouteLine(
  facts: TickerFacts,
  decision: RouteDecision,
  sentinelDistinct: number,
): string {
  const leagues = facts.provenLeagues.length
    ? facts.provenLeagues.join(",")
    : "(unproven,sport-tier)";
  // JSON Lines, deliberately NOT Bun.inspect: the shadow log is compared
  // machine-to-machine across runs (and possibly Bun versions), where
  // inspect punctuation is not a stable contract. Key order here is the
  // sorted order, written literally so output is byte-stable. All values
  // are JSON-safe primitives (booleans always present — never undefined,
  // which JSON would silently drop).
  const line = {
    amountCents: facts.amountWageredCents,
    channel: facts.channel,
    evidence: facts.structureEvidence,
    family: decision.family,
    key: facts.rowKey,
    leagues,
    live: facts.anyLiveText,
    login: facts.login,
    reason: decision.reason,
    route: decision.routeKey,
    sentinelDistinct,
    subtype: decision.subtype,
    vip: facts.vipActive,
    wire: facts.wireCode || "-",
  };
  return `route-shadow ${JSON.stringify(line)}`;
}

/**
 * Distinct sentinel sightings by wire code, with a custom inspect form
 * shared by the daemon log line and the OPS-topic message (one format,
 * two consumers — the §H pattern). Pure: no I/O; persistence is via
 * serialize/parse helpers the daemon stores in ledger meta.
 */
export class SentinelCounter {
  readonly #seen = new Set<string>();
  readonly #byCode = new Map<string, number>();
  #lastAtMs: number | null = null;

  constructor(counts?: Readonly<Record<string, number>>) {
    if (counts !== undefined) {
      for (const [code, n] of Object.entries(counts)) {
        if (Number.isSafeInteger(n) && n > 0) this.#byCode.set(code, n);
      }
    }
  }

  get total(): number {
    let n = 0;
    for (const v of this.#byCode.values()) n += v;
    return n;
  }

  get lastAt(): Date | null {
    return this.#lastAtMs === null ? null : new Date(this.#lastAtMs);
  }

  /** Record one sighting; returns true only for a newly-seen rowKey. */
  record(
    wireCode: string,
    rowKey: string,
    nowMs: number = Date.now(),
  ): boolean {
    if (this.#seen.size > 20_000) this.#seen.clear();
    if (this.#seen.has(rowKey)) return false;
    this.#seen.add(rowKey);
    const code = wireCode.trim().toUpperCase() || "?";
    this.#byCode.set(code, (this.#byCode.get(code) ?? 0) + 1);
    this.#lastAtMs = nowMs;
    return true;
  }

  byCode(): ReadonlyMap<string, number> {
    return new Map(this.#byCode);
  }

  [Bun.inspect.custom](): string {
    const parts = [...this.#byCode.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([code, n]) => `${code}=${n}`)
      .join(" ");
    const at =
      this.#lastAtMs === null
        ? ""
        : ` last=${new Date(this.#lastAtMs).toISOString()}`;
    return `SentinelCounter total=${this.total} (${parts || "none"})${at}`;
  }
}

export function serializeSentinelCounter(counter: SentinelCounter): string {
  return JSON.stringify({
    byCode: Object.fromEntries(counter.byCode()),
    lastAtMs: counter.lastAt?.getTime() ?? null,
  });
}

/** Parse a persisted counter; invalid input yields an empty counter (never throws). */
export function parseSentinelCounter(
  raw: string | null | undefined,
): SentinelCounter {
  if (raw === null || raw === undefined) return new SentinelCounter();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return new SentinelCounter();
    }
    const byCode = (parsed as { byCode?: unknown }).byCode;
    if (
      typeof byCode !== "object" ||
      byCode === null ||
      Array.isArray(byCode)
    ) {
      return new SentinelCounter();
    }
    const counts: Record<string, number> = {};
    for (const [k, v] of Object.entries(byCode)) {
      if (typeof v === "number" && Number.isSafeInteger(v) && v > 0)
        counts[k] = v;
    }
    return new SentinelCounter(counts);
  } catch {
    return new SentinelCounter();
  }
}
