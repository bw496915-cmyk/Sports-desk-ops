/**
 * @file f402_ticker_telegram.ts
 * @description Dedicated Telegram alerts for new Fantasy402 bet-ticker rows from watched
 * accounts. This is the operator-facing counterpart to Bridge 3a's sanitized aggregate
 * (`lib/f402_bet_ticker_delta.ts`): that pipeline strips login/legs by design, while this
 * one deliberately sends the full row to the operator's own chat, over a bot dedicated to
 * this purpose. It reuses the same fail-closed drain and ticket identity, and nothing else.
 *
 * Contract:
 *  - Watch list is configuration (`TELEGRAM_TICKER_WATCH_LOGINS` / `--logins`), never
 *    hardcoded logins. Matching is case-insensitive on the ticker `Login`.
 *  - Sentinel channels (`ALERT` mirrors, `BLOCKED`, `NON_SPORTS_DROP`) never alert: the
 *    ALERT twin carries zero money and would double-alert the real ticket.
 *  - First successful drain is a silent baseline (the whole current ticker is already
 *    placed bets) unless `publishBaseline` is set. A row is only marked seen after its
 *    Telegram send succeeds, so a failed send retries on the next poll instead of vanishing.
 *  - Credentials are the dedicated bot's, from `TELEGRAM_TICKER_BOT_TOKEN` /
 *    `TELEGRAM_TICKER_CHAT_ID` — never the shared desk bot's `TELEGRAM_BOT_TOKEN` /
 *    `TELEGRAM_CHAT_ID`. (Named `TELEGRAM_*`, not `F402_*`, so the manifest invariant
 *    keeping F402 credentials out of `dx exec --with` seeding still holds.)
 *    The token is used only to build the Bot API URL and is never logged or returned.
 *  - A drain `error`/`regressed`/`unsettled` sends nothing and advances nothing.
 */

import { homedir } from "node:os";
import { join } from "node:path";

import {
  demuxChannel,
  isSentinelChannel,
  ticketKey,
} from "./f402_bet_ticker_delta.ts";
import { drainF402BetTicker } from "./f402_bet_ticker_drain.ts";
import type { F402Probe, F402TickerRow } from "./f402_ingest.ts";
import { color } from "bun";
import { parseBetMarket } from "./bet_market_parse.ts";
import { periodCode, wagerTypeLabel } from "./bet_ticker_labels.ts";
import {
  INGESTION_CHANNELS,
  type Sha256Hex,
} from "../design/domain-branded-types.ts";
import {
  computeComboIdentityHashes,
  parseLineHundredths,
  type CanonicalLeg,
  type LineHundredths,
  type ProductClass,
} from "./combo_identity.ts";
import {
  deriveGameIdentifier,
  normalizeCanonicalPeriod,
  normalizeCanonicalSubject,
  type MarketKind,
  type MarketSide,
} from "./leg_taxonomy.ts";
import {
  calculateVendorToWinAmount,
  F402_ODDS,
  isVendorAsianLine,
} from "./f402_core_vendor.ts";
import { parseSpreadAndBuyFromShortDesc } from "./f402_figure_date_enricher.ts";
import { splitPickPrice } from "./live_ticket_view.ts";
import { parseShortDesc, type LiveWagerLeg } from "./live_wagers.ts";
import { decimalFromAmerican, impliedFromAmerican } from "./wager_card.ts";
import {
  normalizeRotationNumber,
  type RotationKind,
} from "./rotation_normalizer.ts";
import { sportCategoryFor } from "./sport_taxonomy.ts";
import { decodePortalFractionEntities } from "./wager_tick_producer.ts";
import { LoopbackAddress } from "./loopback.ts";
import { getUnifiedTeamRegistry } from "./unified_team_registry.ts";

export const TELEGRAM_TICKER_BOT_TOKEN_ENV =
  "TELEGRAM_TICKER_BOT_TOKEN" as const;
export const TELEGRAM_TICKER_CHAT_ID_ENV = "TELEGRAM_TICKER_CHAT_ID" as const;
export const TELEGRAM_TICKER_WATCH_LOGINS_ENV =
  "TELEGRAM_TICKER_WATCH_LOGINS" as const;
export const TELEGRAM_TICKER_INTERVAL_MS_ENV =
  "TELEGRAM_TICKER_INTERVAL_MS" as const;
/** Comma/whitespace-separated watched logins whose unacknowledged cards repeat. */
export const TELEGRAM_TICKER_REPEAT_LOGINS_ENV =
  "TELEGRAM_TICKER_REPEAT_LOGINS" as const;
/** Repeat cadence for unacknowledged cards from `TELEGRAM_TICKER_REPEAT_LOGINS`. */
export const TELEGRAM_TICKER_REPEAT_INTERVAL_MS_ENV =
  "TELEGRAM_TICKER_REPEAT_INTERVAL_MS" as const;
/** Override for the ticker's per-user state directory; tests and side-by-side installs use it. */
export const TELEGRAM_TICKER_STATE_DIR_ENV = "F402_TICKER_STATE_DIR" as const;
/** Set to `0`/`false`/`off` to force the HTML card instead of Bot API rich messages. */
export const TELEGRAM_TICKER_RICH_MESSAGES_ENV =
  "TELEGRAM_TICKER_RICH_MESSAGES" as const;
/** Optional `LOGIN=NICKNAME[,LOGIN=NICKNAME]` customer hashtags for the alert footer. */
export const TELEGRAM_TICKER_NICKNAMES_ENV =
  "TELEGRAM_TICKER_NICKNAMES" as const;

export function parseRichMessagesEnabled(raw: string | undefined): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  return !(
    value === "0" ||
    value === "false" ||
    value === "off" ||
    value === "no"
  );
}

/** Logs a rich-to-HTML fallback at most once per dedupe key and counts events. */
export class RichFallbackLog {
  readonly #seen = new Set<string>();
  #events = 0;

  get count(): number {
    return this.#events;
  }

  noteOnce(dedupeKey: string, log: (line: string) => void): boolean {
    if (this.#seen.has(dedupeKey)) return false;
    this.#seen.add(dedupeKey);
    this.#events += 1;
    log(`rich message rejected; using HTML fallback key=${dedupeKey}`);
    return true;
  }
}

/**
 * Process-wide Bot API rich-message capability. A `sendRichMessage` (or rich
 * `editMessageText`) method-not-found response means the server does not
 * support the rich API at all; latch rich sends off so later cards go directly
 * to legacy HTML instead of paying a failed request on every card. Tests reset
 * the singleton with {@link resetTickerRichCapability}.
 */
export class TickerRichCapability {
  #latched = false;
  #latchKey: string | null = null;

  get available(): boolean {
    return !this.#latched;
  }

  get latched(): boolean {
    return this.#latched;
  }

  get latchKey(): string | null {
    return this.#latchKey;
  }

  /** Latch off once; returns true only for the transition and logs a fixed key. */
  latchOff(key: string, log?: (line: string) => void): boolean {
    if (this.#latched) return false;
    this.#latched = true;
    this.#latchKey = key;
    const line = `rich capability latched off key=${key}`;
    if (log !== undefined) log(line);
    else console.error(`[f402-ticker-telegram] ${line}`);
    return true;
  }

  reset(): void {
    this.#latched = false;
    this.#latchKey = null;
  }
}

export const tickerRichCapability = new TickerRichCapability();

/** Reset the process-wide capability latch (tests). */
export function resetTickerRichCapability(): void {
  tickerRichCapability.reset();
}

/** Poll cadence for the dedicated watcher; Bridge 3a's locked 15s is its reporting loop. */
export const TELEGRAM_TICKER_DEFAULT_INTERVAL_MS = 5_000;
/** Floor so a misconfigured interval cannot hammer Fantasy402. */
export const TELEGRAM_TICKER_MIN_INTERVAL_MS = 2_000;
/** Default repeat cadence for unacknowledged alerts from repeat logins. */
export const TELEGRAM_TICKER_DEFAULT_REPEAT_INTERVAL_MS = 60_000;
/** Floor so a misconfigured repeat cadence cannot spam the chat. */
export const TELEGRAM_TICKER_MIN_REPEAT_INTERVAL_MS = 10_000;
/** Per-cycle cap on repeat sends so a large stale backlog cannot burst Telegram's rate budget. */
export const TELEGRAM_TICKER_MAX_REMINDERS_PER_RUN = 32;
/** Telegram's hard `sendMessage` text limit. */
export const TELEGRAM_MESSAGE_LIMIT = 4096;
const MESSAGE_CHAR_BUDGET = 3800;
const SEND_TIMEOUT_MS = 10_000;

const LOGIN_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,63}$/;

/**
 * State the daemon has to keep across restarts (open cards, confirmed cards,
 * queued confirm intents). Per-user, not checkout-relative: a reinstall that
 * points the agent at another tree must not orphan the cards it is waiting on
 * (2026-12-13: moving sdo-main to a clean checkout did exactly that).
 */
export function resolveTickerStatePath(
  fileName: string,
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  const override = env[TELEGRAM_TICKER_STATE_DIR_ENV]?.trim();
  const dir =
    override !== undefined && override !== ""
      ? override
      : join(homedir(), ".local", "state", "sportsdesk");
  return join(dir, fileName);
}

function parseLoginSpec(
  raw: string | readonly string[] | undefined,
  kind: "watched" | "repeat" = "watched",
): readonly string[] {
  const parts: readonly string[] =
    raw === undefined
      ? []
      : typeof raw === "string"
        ? raw.split(/[\s,]+/)
        : raw.flatMap((value) => value.split(/[\s,]+/));
  const seen = new Set<string>();
  const logins: string[] = [];
  for (const part of parts) {
    const login = part.trim().toUpperCase();
    if (login === "") continue;
    if (!LOGIN_PATTERN.test(login)) {
      throw new Error(
        `invalid ${kind} login ${JSON.stringify(part)}: expected [A-Z0-9_-]`,
      );
    }
    if (!seen.has(login)) {
      seen.add(login);
      logins.push(login);
    }
  }
  return logins;
}

/**
 * Normalizes a watch-list spec (comma/whitespace separated, case-insensitive) into an
 * ordered, de-duplicated login list. Throws on an empty list or an invalid login so a
 * typo fails at startup instead of silently watching nobody.
 */
export function parseWatchLogins(
  raw: string | readonly string[] | undefined,
): readonly string[] {
  const logins = parseLoginSpec(raw);
  if (logins.length === 0) {
    throw new Error(
      `no watched logins: set ${TELEGRAM_TICKER_WATCH_LOGINS_ENV}`,
    );
  }
  return logins;
}

/**
 * Logins whose unacknowledged ticker cards repeat. Empty disables repeats;
 * invalid logins fail at startup just like the watch list.
 */
export function parseRepeatLogins(
  raw: string | readonly string[] | undefined,
): readonly string[] {
  return parseLoginSpec(raw, "repeat");
}

export type TickerNicknameMap = ReadonlyMap<string, string>;

const DEFAULT_TICKER_NICKNAMES: TickerNicknameMap = new Map([
  ["CCC88412", "GREAT_DANES"],
]);

function normalizeNickname(raw: string): string {
  const slug = raw
    .trim()
    .replace(/^\[|\]$/gu, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, "_")
    .replace(/_+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  if (slug === "") return "";
  return /^[0-9]/u.test(slug) ? `_${slug}` : slug;
}

/**
 * Parses `LOGIN=NICKNAME` entries into the customer hashtag map (seeded with
 * known desk nicknames such as CCC88412 → GREAT_DANES).
 */
export function parseTickerNicknames(
  raw: string | undefined,
  base: TickerNicknameMap = DEFAULT_TICKER_NICKNAMES,
): TickerNicknameMap {
  const map = new Map<string, string>();
  for (const [login, nickname] of base) {
    map.set(login.trim().toUpperCase(), normalizeNickname(nickname));
  }
  for (const entry of (raw ?? "").split(/[,;\n]+/u)) {
    const trimmed = entry.trim();
    if (trimmed === "") continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      throw new Error(
        `invalid nickname entry ${JSON.stringify(entry)}: expected LOGIN=NICKNAME`,
      );
    }
    const login = trimmed.slice(0, eq).trim().toUpperCase();
    if (!LOGIN_PATTERN.test(login)) {
      throw new Error(
        `invalid nickname login ${JSON.stringify(trimmed.slice(0, eq))}: expected [A-Z0-9_-]`,
      );
    }
    const nickname = normalizeNickname(trimmed.slice(eq + 1));
    if (nickname === "") {
      throw new Error(
        `invalid nickname for login ${login}: must contain a letter or digit`,
      );
    }
    map.set(login, nickname);
  }
  return map;
}

function tickerNicknameFor(
  login: string,
  nicknames: TickerNicknameMap | undefined,
): string | undefined {
  const map = nicknames ?? DEFAULT_TICKER_NICKNAMES;
  return map.get(login.trim().toUpperCase());
}

/** Stable alert identity for one ticker row; sentinel twins share the real row's key. */
export function watchedRowKey(row: F402TickerRow): string {
  return `${ticketKey(row)}|${demuxChannel(row.ticketWriter)}`;
}

export interface WatchedTickerTrackerOptions {
  /** Emit the first drain's watched rows as alerts instead of a silent baseline. */
  readonly publishBaseline?: boolean;
  /** Persisted seen-set from a previous process. When non-empty the tracker
   * resumes alerting immediately (no silent baseline) — rows placed during
   * downtime that are not in this set will alert on the first drain. */
  readonly seededSeen?: ReadonlySet<string> | undefined;
}

/**
 * In-memory seen-set for watched rows. The first drain establishes the baseline (or
 * publishes it, if asked); later drains report only rows whose key has not been
 * committed. `commit` is called by the poller only after a successful send.
 */
export class WatchedTickerTracker {
  readonly #watch: ReadonlySet<string>;
  readonly #publishBaseline: boolean;
  readonly #seen = new Set<string>();
  #baselineEstablished = false;

  constructor(
    watchLogins: readonly string[],
    options: WatchedTickerTrackerOptions = {},
  ) {
    this.#watch = new Set(watchLogins.map((login) => login.toUpperCase()));
    this.#publishBaseline = options.publishBaseline ?? false;
    if (options.seededSeen !== undefined && options.seededSeen.size > 0) {
      for (const key of options.seededSeen) this.#seen.add(key);
      this.#baselineEstablished = true;
    }
  }

  /** Snapshot of committed row keys, for persistence across restarts. */
  seenKeys(): readonly string[] {
    return [...this.#seen];
  }

  get baselineEstablished(): boolean {
    return this.#baselineEstablished;
  }

  get seenCount(): number {
    return this.#seen.size;
  }

  /** Watched, non-sentinel rows in this drain; pure, commits nothing. */
  watchedRows(rows: readonly F402TickerRow[]): F402TickerRow[] {
    const out: F402TickerRow[] = [];
    const inBatch = new Set<string>();
    for (const row of rows) {
      if (!this.#watch.has(row.login.trim().toUpperCase())) continue;
      if (isSentinelChannel(demuxChannel(row.ticketWriter))) continue;
      const key = watchedRowKey(row);
      if (inBatch.has(key)) continue;
      inBatch.add(key);
      out.push(row);
    }
    return out;
  }

  /**
   * Rows to alert for one completed drain. On the first drain this commits the whole
   * watched set silently (or returns it when `publishBaseline` is set, committing each
   * row only via `commit` after its send). Afterwards it returns watched rows not yet
   * committed, de-duplicated within the batch.
   */
  newWatchedRows(rows: readonly F402TickerRow[]): F402TickerRow[] {
    const watched = this.watchedRows(rows);
    if (!this.#baselineEstablished) {
      this.#baselineEstablished = true;
      if (!this.#publishBaseline) {
        for (const row of watched) this.#seen.add(watchedRowKey(row));
        return [];
      }
      return watched;
    }
    return watched.filter((row) => !this.#seen.has(watchedRowKey(row)));
  }

  /** Mark one row delivered. Called only after its Telegram send succeeds. */
  commit(row: F402TickerRow): void {
    this.#baselineEstablished = true;
    this.#seen.add(watchedRowKey(row));
  }
}

function usd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  // Wire money is cents (lib/wire_money.ts, measured): display converts once here.
  const dollars = value / 100;
  const fractionDigits = Number.isInteger(dollars) ? 0 : 2;
  return `$${dollars.toLocaleString("en-US", {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  })}`;
}

/** Compact elapsed duration: `45s`, `2m 14s`, `1h 2m`, `3d 4h`. */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds === 0 ? `${totalMinutes}m` : `${totalMinutes}m ${seconds}s`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes === 0 ? `${totalHours}h` : `${totalHours}h ${minutes}m`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours === 0 ? `${days}d` : `${days}d ${hours}h`;
}

/**
 * Boundary-safe clip for Telegram HTML: truncates to `budget` chars (including the
 * ellipsis) without severing an entity (`&amp;` → `&am`), a tag (`<b>` → `<b`), or a
 * surrogate pair — any of which makes Telegram reject the whole message. Containers
 * opened before the cut (`<b>`, `<blockquote …>`) are re-closed after the ellipsis
 * in reverse order, so the result is always tag-balanced. A severed card must never
 * be producible, because a permanently unparseable card would fail identically on
 * every retry.
 */
export function clipTickerHtml(
  text: string,
  budget: number = MESSAGE_CHAR_BUDGET,
): string {
  // Degenerate budgets have defined results: nothing fits in <= 0, and the
  // returned string (ellipsis included) never exceeds a positive budget.
  if (Number.isNaN(budget) || budget <= 0) return "";
  const effectiveBudget = Math.floor(budget);
  if (text.length <= effectiveBudget) return text;
  let cut = text.slice(0, Math.max(0, effectiveBudget - 1));
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  const entity = /&[A-Za-z0-9#]{0,10}$/.exec(cut);
  if (entity !== null) cut = cut.slice(0, entity.index);
  const lastLt = cut.lastIndexOf("<");
  if (lastLt > cut.lastIndexOf(">")) cut = cut.slice(0, lastLt);
  // Re-close containers opened before the cut (innermost first) so the
  // result stays tag-balanced; without this a clipped <blockquote> card
  // loses its closing tag and Telegram rejects it permanently.
  const open: string[] = [];
  for (const match of cut.matchAll(/<(\/?)([a-zA-Z][\w-]*)[^>]*>/g)) {
    const closing = match[1] === "/";
    const name = (match[2] ?? "").toLowerCase();
    if (closing) {
      const at = open.lastIndexOf(name);
      if (at !== -1) open.splice(at, 1);
    } else {
      open.push(name);
    }
  }
  const closers = open
    .slice()
    .reverse()
    .map((name) => `</${name}>`)
    .join("");
  const body = `${cut}…`;
  // The closers must fit the budget too; shrink the body (re-running the
  // boundary guards) rather than exceed it.
  if (body.length + closers.length <= effectiveBudget)
    return `${body}${closers}`;
  let shrunk = cut.slice(0, Math.max(0, effectiveBudget - 1 - closers.length));
  const shrunkCode = shrunk.charCodeAt(shrunk.length - 1);
  if (shrunkCode >= 0xd800 && shrunkCode <= 0xdbff)
    shrunk = shrunk.slice(0, -1);
  const shrunkEntity = /&[A-Za-z0-9#]{0,10}$/.exec(shrunk);
  if (shrunkEntity !== null) shrunk = shrunk.slice(0, shrunkEntity.index);
  const shrunkLt = shrunk.lastIndexOf("<");
  if (shrunkLt > shrunk.lastIndexOf(">")) shrunk = shrunk.slice(0, shrunkLt);
  return `${shrunk}…${closers}`;
}

/** Operator confirmation on a live-bet card. The ticker wire has no such field. */
export type TickerConfirmation = "rebet" | "passed";

const TICKER_WAGER_ID = /^\d{1,20}$/;
const TICKER_CONFIRM_CALLBACK = /^c:(r|p):(\d{1,20})$/;

/** Callback buttons only fit a numeric wager id inside Telegram's 64-byte limit. */
export function canConfirmTickerWager(wagerNumber: string): boolean {
  return TICKER_WAGER_ID.test(wagerNumber);
}

export function parseTickerConfirmationCallback(data: string): {
  readonly wagerNumber: string;
  readonly confirmation: TickerConfirmation;
} | null {
  const match = TICKER_CONFIRM_CALLBACK.exec(data);
  if (match === null) return null;
  const wagerNumber = match[2];
  if (wagerNumber === undefined) return null;
  return {
    wagerNumber,
    confirmation: match[1] === "r" ? "rebet" : "passed",
  };
}

export type TickerConfirmationButton =
  | { readonly text: string; readonly callback_data: string }
  | { readonly text: string; readonly copy_text: { readonly text: string } };

export interface TickerReplyMarkup {
  readonly inline_keyboard: readonly (readonly TickerConfirmationButton[])[];
}

/**
 * Rebet / Pass buttons plus a copy-text button carrying the wager number for
 * manual placement (Rebet here is mark-only). `null` when this wager id
 * cannot be confirmed from a tap.
 */
export function tickerConfirmationKeyboard(
  wagerNumber: string,
): TickerReplyMarkup | null {
  if (!canConfirmTickerWager(wagerNumber)) return null;
  return {
    inline_keyboard: [
      [{ text: "✅ Rebet", callback_data: `c:r:${wagerNumber}` }],
      [{ text: "❌ Pass", callback_data: `c:p:${wagerNumber}` }],
      [{ text: `📋 Copy #${wagerNumber}`, copy_text: { text: wagerNumber } }],
    ],
  };
}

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
]);

function fieldLabels<const T extends readonly string[]>(labels: T): T {
  return labels;
}

const TICKER_FIELD_LABELS = fieldLabels([
  "Type",
  "League",
  "Sport",
  "Sub sport",
  "Event",
  "Rotation",
  "Kind",
  "Board",
  "Side",
  "Period",
  "Market",
  "Pick",
  "Selection",
  "Stat",
  "Line",
  "Asian",
  "Price",
  "Decimal",
  "Implied",
  "Live",
  "Buy",
  "Board line",
  "Sell",
  "Combined",
  "Combined implied",
  "Identity key",
  "Identity",
  "Shape key",
  "Shape",
  "Pick key",
  "Pick shape",
  "Agent",
  "Customer",
  "Channel",
  "Volume",
  "At price",
  "Risk",
  "To win",
]);

export type TickerFieldLabel = (typeof TICKER_FIELD_LABELS)[number];

const TICKER_FIELD_LABEL_SET: ReadonlySet<string> = new Set(
  TICKER_FIELD_LABELS,
);

export function isTickerFieldLabel(label: string): label is TickerFieldLabel {
  return TICKER_FIELD_LABEL_SET.has(label);
}

export interface TickerLegField {
  readonly label: TickerFieldLabel;
  readonly value: string;
}

/** `#540` in the leg text is a rotation. A portal `G…` id with no hash is not. */
function rotationNumber(leg: LiveWagerLeg): string | null {
  const match = /#(\d{1,10})\b/.exec(leg.raw);
  return match?.[1] ?? null;
}

/**
 * Kind label for a rotation the board series actually classifies.
 * A 1H/2H number whose period text already says the same thing adds nothing.
 * A hash longer than five digits is outside the board tokenizer, so it is a prop id.
 */
function rotationKindLabel(
  kind: RotationKind,
  digits: string,
  period: string,
): string | null {
  switch (kind) {
    case "PREGAME_MAIN":
      return null;
    case "FIRST_HALF":
      return period === "1H" ? null : "1H";
    case "SECOND_HALF":
      return period === "2H" ? null : "2H";
    case "ALT_SPREAD_TOTAL":
      return "Alt";
    case "LIVE_IN_PLAY":
      return "Live";
    case "CUSTOM_PROPOSITION":
      return digits.length > 5 ? "Prop" : null;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

/**
 * Board parent and away/home only when the normalizer mapped the hash onto a
 * 100–999 team rotation. A live number under 9100, and a prop id, stay as printed.
 */
function rotationSeriesFields(
  rotation: string,
  period: string,
): readonly TickerLegField[] {
  if (!/^\d{1,10}$/u.test(rotation)) {
    return [{ label: "Rotation", value: rotation }];
  }
  const raw = Number(rotation);
  if (!Number.isSafeInteger(raw)) {
    return [{ label: "Rotation", value: rotation }];
  }
  const norm = normalizeRotationNumber(raw);
  const fields: TickerLegField[] = [{ label: "Rotation", value: rotation }];
  const kind = rotationKindLabel(norm.rotationKind, rotation, period);
  if (kind !== null) fields.push({ label: "Kind", value: kind });
  const onBoard =
    norm.parentRotation >= 100 &&
    norm.parentRotation < 1000 &&
    norm.rotationKind !== "CUSTOM_PROPOSITION";
  if (onBoard && norm.parentRotation !== norm.rawRotation) {
    fields.push({ label: "Board", value: String(norm.parentRotation) });
  }
  if (onBoard) {
    fields.push({
      label: "Side",
      value: norm.isAwayTeam ? "Away" : "Home",
    });
  }
  return fields;
}

function isMatchup(game: string): boolean {
  return /\bvs\.?\b|\s@\s|\sv\s/i.test(game);
}

/**
 * Compact-description tokens. A signed integer whose magnitude is at least
 * `minOddsMagnitude` is a price, never a line. `totalSides` are the portal's
 * over/under words, including the one-letter `O` / `U` forms.
 */
const DESC_GRAMMAR_JSONC = `{
  // Compact ShortDesc. A signed integer at or above minOddsMagnitude is a
  // price, never a line. totalSides are over/under, including the one-letter
  // portal forms. statWords mark the right side of Player/Stat.
  "totalSides": ["over", "under", "o", "u"],
  "minOddsMagnitude": 100,
  "statWords": [
    "assists", "blocks", "double doubles", "faceoffs", "fantasy points",
    "goals", "hits", "interceptions", "passing tds", "points",
    "points and rebounds", "points, rebounds, assists", "pts",
    "pts+rebs+asts", "rebounds", "receptions", "rushing yards", "sacks",
    "saves", "shots", "shots on goal", "steals", "strikeouts", "tackles",
    "tds", "threes", "touchdowns", "yards"
  ],
}
`;

interface DescGrammar {
  readonly totalSides: readonly string[];
  readonly minOddsMagnitude: number;
  readonly statWords: readonly string[];
}

function isDescGrammar(value: unknown): value is DescGrammar {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  if (
    !("totalSides" in value) ||
    !("minOddsMagnitude" in value) ||
    !("statWords" in value)
  ) {
    return false;
  }
  const { totalSides, minOddsMagnitude, statWords } = value;
  return (
    Array.isArray(totalSides) &&
    totalSides.every(
      (side) => typeof side === "string" && /^[a-z]+$/u.test(side),
    ) &&
    typeof minOddsMagnitude === "number" &&
    Number.isInteger(minOddsMagnitude) &&
    minOddsMagnitude > 0 &&
    Array.isArray(statWords) &&
    statWords.every(
      (word) =>
        typeof word === "string" && /^[a-z]+(?:[ +,]+[a-z+]+)*$/u.test(word),
    )
  );
}

function loadDescGrammar(text: string): DescGrammar {
  const parsed: unknown = Bun.JSONC.parse(text);
  if (!isDescGrammar(parsed)) {
    throw new Error(
      "ticker description grammar is not the expected JSONC object",
    );
  }
  return parsed;
}

const DESC_GRAMMAR = loadDescGrammar(DESC_GRAMMAR_JSONC);

function decodePickText(pick: string): string {
  return decodePortalFractionEntities(pick)
    .replace(/½/g, ".5")
    .replace(/¼/g, ".25")
    .replace(/¾/g, ".75");
}

const LINE_NUMBER = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)`;
const TOTAL_SPLIT = new RegExp(
  `(?:^|\\s)(${DESC_GRAMMAR.totalSides.join("|")})\\s+(${LINE_NUMBER})\\s*,\\s*(${LINE_NUMBER})\\s*$`,
  "iu",
);
const TOTAL_SIDE = new RegExp(
  `(?:^|\\s)(${DESC_GRAMMAR.totalSides.join("|")})\\s+(${LINE_NUMBER})\\s*$`,
  "iu",
);
const SPREAD_SPLIT = new RegExp(
  String.raw`(?:^|\s)([+-](?:\d+(?:\.\d+)?|\.\d+))\s*,\s*(${LINE_NUMBER})\s*$`,
  "u",
);
const SPREAD_TAIL = new RegExp(String.raw`(?:^|\s)(${LINE_NUMBER})\s*$`, "u");
const PICK_EM = /(?:^|\s)pk$/iu;

function lineMagnitude(token: string): number | null {
  const magnitude = Math.abs(Number(token));
  if (
    !Number.isFinite(magnitude) ||
    magnitude >= DESC_GRAMMAR.minOddsMagnitude
  ) {
    return null;
  }
  return magnitude;
}

/** Posted quarter-line, split the way the vendor splits an Asian number (±0.25). */
function asianPair(line: string): string | null {
  if (line.includes(",")) return null;
  const total = new RegExp(
    `^(${DESC_GRAMMAR.totalSides.join("|")})\\s+(${LINE_NUMBER})$`,
    "iu",
  ).exec(line);
  if (total !== null) {
    const points = Number(total[2]);
    if (!Number.isFinite(points) || !isVendorAsianLine("total", points)) {
      return null;
    }
    const low = Math.round((points - 0.25) * 100) / 100;
    const high = Math.round((points + 0.25) * 100) / 100;
    return `${total[1]} ${low},${high}`;
  }
  const points = Number(line);
  if (!Number.isFinite(points) || !isVendorAsianLine("spread", points)) {
    return null;
  }
  const sign = points < 0 ? -1 : 1;
  const abs = Math.abs(points);
  const low = sign * (Math.round((abs - 0.25) * 100) / 100);
  const high = sign * (Math.round((abs + 0.25) * 100) / 100);
  const text = (value: number): string => {
    if (value === 0) return "PK";
    return value > 0 ? `+${value}` : String(value);
  };
  return `${text(low)},${text(high)}`;
}

function presentLine(line: string): string {
  if (/^pk$/iu.test(line) || /^[+-]?0(?:\.0+)?$/u.test(line)) return "PK";
  return line;
}

function peelLine(selection: string): {
  readonly selection: string;
  readonly line: string | null;
} {
  const totalSplit = TOTAL_SPLIT.exec(selection);
  if (totalSplit !== null) {
    const side = totalSplit[1] ?? "";
    const low = totalSplit[2] ?? "";
    const high = totalSplit[3] ?? "";
    return {
      selection: selection.slice(0, totalSplit.index).trim(),
      line: `${side} ${low},${high}`,
    };
  }
  const total = TOTAL_SIDE.exec(selection);
  if (total !== null) {
    const side = total[1] ?? "";
    const number = total[2] ?? "";
    return {
      selection: selection.slice(0, total.index).trim(),
      line: `${side} ${number}`,
    };
  }
  const spreadSplit = SPREAD_SPLIT.exec(selection);
  if (spreadSplit !== null && spreadSplit.index !== 0) {
    const low = spreadSplit[1] ?? "";
    const high = spreadSplit[2] ?? "";
    if (lineMagnitude(low) !== null && lineMagnitude(high) !== null) {
      return {
        selection: selection.slice(0, spreadSplit.index).trim(),
        line: `${low},${high}`,
      };
    }
  }
  const pickEm = PICK_EM.exec(selection);
  if (pickEm !== null && (pickEm.index > 0 || /^pk$/iu.test(selection))) {
    return {
      selection: selection.slice(0, pickEm.index).trim(),
      line: "PK",
    };
  }
  const spread = SPREAD_TAIL.exec(selection);
  if (spread === null || spread.index === 0) {
    return { selection, line: null };
  }
  const number = spread[1] ?? "";
  if (lineMagnitude(number) === null) {
    return { selection, line: null };
  }
  return {
    selection: selection.slice(0, spread.index).trim(),
    line: number,
  };
}

/** Selection, and a line or price only when the pick text actually ends with one. */
export function splitPickSelection(pick: string): {
  readonly selection: string;
  readonly line: string | null;
  readonly price: string | null;
} {
  const priced = splitPickPrice(decodePickText(pick));
  const peeled = peelLine(priced.selection);
  return {
    selection: peeled.selection,
    line: peeled.line,
    price: priced.price,
  };
}

export const CANONICAL_LEAGUE_TOKENS: Readonly<Record<string, string>> = {
  NFL: "NFL",
  NCAAF: "CFB",
  CFB: "CFB",
  NCAAB: "CBB",
  CBB: "CBB",
  NBA: "NBA",
  WNBA: "WNBA",
  NHL: "NHL",
  MLB: "MLB",
  EPL: "EPL",
  UCL: "UCL",
  UFC: "UFC",
  ATP: "ATP",
  WTA: "WTA",
  PGA: "PGA",
  MLS: "MLS",
  NASCAR: "NASCAR",
  F1: "F1",
};

const TICKER_EXPLICIT_LEAGUE =
  /\b(NFL|NCAAF|CFB|NCAAB|CBB|NBA|WNBA|NHL|MLB|EPL|UCL|UFC|ATP|WTA|PGA|MLS|NASCAR|F1)\b/iu;

const SPORT_LEAGUE_SCOPE: Readonly<Record<string, ReadonlySet<string>>> = {
  football: new Set(["NFL", "CFB"]),
  basketball: new Set(["NBA"]),
  hockey: new Set(["NHL"]),
  baseball: new Set(["MLB"]),
  soccer: new Set(["EPL"]),
};

export interface TickerLeagueInference {
  /** Canonical league only when proven by an explicit token or registry match. */
  readonly league: string | null;
  readonly source: "token" | "registry" | "sport";
  /** Raw sport spelling when no league could be proven (fallback source). */
  readonly sport?: string;
}

/**
 * League inference with provenance. Tiers 1–2 (explicit token, exact unified
 * registry team match) may emit a specific canonical league. Tier 3 only
 * records the sport and returns `league: null` — it never guesses NFL/NBA/EPL
 * from Football/Basketball/Soccer.
 *
 * The raw ticker row itself carries no League field; it only has ShortDesc.
 */
export function inferTickerLeagueSource(
  row: F402TickerRow,
): TickerLeagueInference {
  const decoded = decodePickText(row.shortDesc);
  const explicit = TICKER_EXPLICIT_LEAGUE.exec(decoded);
  if (explicit?.[1] !== undefined) {
    const token = explicit[1].toUpperCase();
    return {
      league: CANONICAL_LEAGUE_TOKENS[token] ?? null,
      source: "token",
    };
  }
  const { legs } = parseShortDesc(peelPointMoves(decoded).text);
  const matches = new Set<string>();
  const sports = new Set<string>();
  const registry = getUnifiedTeamRegistry();
  for (const leg of legs) {
    const sport = leg.sport.trim();
    if (sport !== "" && sport.toLowerCase() !== "live") sports.add(sport);
    const allowed = SPORT_LEAGUE_SCOPE[sport.toLowerCase()] ?? null;
    const candidates: string[] = [];
    const game = leg.game.trim();
    if (game !== "") {
      const pair = splitMatchupPair(game);
      if (pair !== null) candidates.push(pair.awayTeam, pair.homeTeam);
    }
    const pick = leg.pick.trim();
    if (pick !== "") {
      const selection = splitPickSelection(pick)
        .selection.replace(/\s*\(live\)\s*$/iu, "")
        .trim();
      if (selection.includes("/")) {
        for (const part of selection.split("/")) {
          if (part.trim() !== "") candidates.push(part.trim());
        }
      } else if (selection !== "") {
        candidates.push(selection);
      }
    }
    for (const candidate of candidates) {
      for (const league of registry.leaguesForTeamToken(candidate)) {
        if (allowed === null || allowed.has(league)) matches.add(league);
      }
    }
  }
  if (matches.size > 0) {
    return { league: [...matches].join(" · "), source: "registry" };
  }
  const sport = [...sports].join(" · ");
  return {
    league: null,
    source: "sport",
    ...(sport === "" ? {} : { sport }),
  };
}

/** Canonical league for display; null when only the sport is known. */
export function inferTickerLeague(row: F402TickerRow): string | null {
  return inferTickerLeagueSource(row).league;
}

/** Rotation per leg in leg order; null for a leg without a <=5-digit rotation. */
export function tickerLegRotations(
  row: F402TickerRow,
): readonly (string | null)[] {
  const decoded = decodePickText(row.shortDesc);
  const { legs } = parseShortDesc(peelPointMoves(decoded).text);
  return legs.map((leg) => {
    const rotation = rotationNumber(leg);
    return rotation !== null && /^\d{1,5}$/u.test(rotation) ? rotation : null;
  });
}

export function tickerRotationNumbers(row: F402TickerRow): readonly string[] {
  const seen = new Set<string>();
  const rotations: string[] = [];
  for (const rotation of tickerLegRotations(row)) {
    if (rotation === null || seen.has(rotation)) continue;
    seen.add(rotation);
    rotations.push(rotation);
  }
  return rotations;
}

/**
 * Alert footer: `ROT #<single-leg rotation> · <code>#LOGIN</code> · #NICKNAME`.
 * Multi-leg cards carry ROT per leg heading instead, so the footer never picks
 * one ambiguous rotation. Missing rotations/nicknames drop cleanly.
 */
export function formatTickerIdentityFooter(
  row: F402TickerRow,
  nicknames?: TickerNicknameMap,
): string {
  const parts: string[] = [];
  const legRotations = tickerLegRotations(row);
  const rotations = legRotations.filter(
    (rotation): rotation is string => rotation !== null,
  );
  if (legRotations.length <= 1 && rotations.length === 1) {
    const rotation = rotations[0];
    if (rotation !== undefined) {
      parts.push(`<b>ROT #${Bun.escapeHTML(rotation)}</b>`);
    }
  }
  const login = row.login.trim();
  if (login !== "") {
    parts.push(`<code>#${Bun.escapeHTML(login)}</code>`);
  }
  const nickname = tickerNicknameFor(login, nicknames);
  if (nickname !== undefined && nickname !== "") {
    parts.push(`#${Bun.escapeHTML(nickname)}`);
  }
  return parts.join(" · ");
}

interface PointMove {
  readonly kind: "buy" | "sell";
  readonly points: string;
  /** Index of the restored ` - For ` in the peeled description. */
  readonly at: number;
}

function peelPointMoves(desc: string): {
  readonly text: string;
  readonly moves: readonly PointMove[];
} {
  const moves: PointMove[] = [];
  let removed = 0;
  const text = desc.replace(
    /\s+-\s+(buying|selling)\s+([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s+For\s+/giu,
    (match, kind: string, points: string, offset: number) => {
      const at = offset - removed;
      removed += match.length - " - For ".length;
      moves.push({
        kind: kind.toLowerCase() === "selling" ? "sell" : "buy",
        points,
        at,
      });
      return " - For ";
    },
  );
  return { text, moves };
}

function movesOnLeg(
  text: string,
  legRaw: string,
  from: number,
  moves: readonly PointMove[],
): { readonly moves: readonly PointMove[]; readonly next: number } {
  const start = text.indexOf(legRaw, from);
  const at = start < 0 ? from : start;
  const end = at + legRaw.length;
  return {
    moves: moves.filter((move) => move.at >= at && move.at < end),
    next: end,
  };
}

/** Spread number in the description is the bought line; the figure-date parser's orig is the board. */
function boardLineBeforeBuy(desc: string): string | null {
  // `½` is already `.5` here. The figure-date buy regex wants a leading digit.
  const parsed = parseSpreadAndBuyFromShortDesc(
    desc.replace(/(?<=\s)\.(?=\d)/gu, "0."),
  );
  if (
    parsed.marketKind !== "spread" ||
    parsed.buyPoints <= 0 ||
    parsed.origSpread === null ||
    parsed.adjSpread === null ||
    parsed.origSpread === parsed.adjSpread
  ) {
    return null;
  }
  const rounded = Math.round(parsed.origSpread * 100) / 100;
  if (rounded === 0) return "PK";
  return rounded > 0 ? `+${rounded}` : String(rounded);
}

function splitPlayerStat(
  selection: string,
  statWords: readonly string[],
): { readonly selection: string; readonly stat: string | null } {
  const slash = selection.indexOf("/");
  if (slash <= 0 || selection.indexOf("/", slash + 1) !== -1) {
    return { selection, stat: null };
  }
  const left = selection.slice(0, slash).trim();
  const right = selection.slice(slash + 1).trim();
  const lower = right.toLowerCase();
  if (left === "" || !statWords.some((word) => lower.includes(word))) {
    return { selection, stat: null };
  }
  return { selection: left, stat: right };
}

/** American price → decimal odds at 3 places, trailing zeros dropped. */
function formatDecimalOdds(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return rounded.toFixed(3).replace(/0+$/u, "").replace(/\.$/u, "");
}

/** American price → the book's implied probability, one decimal percent. */
function formatImpliedPct(value: number): string {
  return `${(Math.round(value * 1000) / 10).toFixed(1)}%`;
}

function priceDepth(price: string): readonly TickerLegField[] {
  if (!/^[+-]\d+$/u.test(price)) return [];
  const american = Number(price);
  const decimal = decimalFromAmerican(american);
  const implied = impliedFromAmerican(american);
  const fields: TickerLegField[] = [];
  if (decimal !== null) {
    fields.push({ label: "Decimal", value: formatDecimalOdds(decimal) });
  }
  if (implied !== null) {
    fields.push({ label: "Implied", value: formatImpliedPct(implied) });
  }
  return fields;
}

/**
 * Compact totals name both clubs as `A/B` in the pick. The market parser's team
 * pair is the event. A slash leg that already filled Event from its game slot
 * is left alone.
 */
function compactRead(leg: LiveWagerLeg): {
  readonly event: string | null;
  readonly slash: string | null;
  readonly teamTotal: boolean;
} {
  if (leg.game.trim() !== "") {
    return { event: null, slash: null, teamTotal: false };
  }
  const parsed = parseBetMarket(leg.raw);
  const teams = parsed.teams;
  return {
    event: teams === null ? null : `${teams[0]} vs ${teams[1]}`,
    slash: teams === null ? null : `${teams[0]}/${teams[1]}`,
    teamTotal: parsed.marketType === "team_total",
  };
}

function inferredMarket(
  line: string | null,
  price: string | null,
): string | null {
  if (line !== null) {
    const side = line.split(/\s+/u)[0]?.toLowerCase() ?? "";
    if (DESC_GRAMMAR.totalSides.includes(side)) return "Total";
    return "Spread";
  }
  if (price !== null) return "Moneyline";
  return null;
}

/**
 * One leg as labeled fields. Empty fields are omitted. When the description has
 * no market segment, Market is the pick's shape: a total side, a line under the
 * odds floor, or a price alone. That is the same price-versus-line split the
 * tick producer uses.
 */
export function tickerLegFields(
  leg: LiveWagerLeg,
  typeLabel = "",
): readonly TickerLegField[] {
  const fields: TickerLegField[] = [];
  const sport = leg.sport.trim();
  if (sport !== "") fields.push({ label: "Sport", value: sport });
  const paired = compactRead(leg);
  if (paired.event !== null)
    fields.push({ label: "Event", value: paired.event });
  const game = leg.game.trim();
  if (game !== "") {
    const subSport =
      SUB_SPORTS.has(game.toLowerCase()) ||
      (!isMatchup(game) && game.length <= 24);
    fields.push({ label: subSport ? "Sub sport" : "Event", value: game });
  }
  const periodRaw = leg.period.trim();
  const period = periodRaw === "" ? "" : periodCode(periodRaw);
  const rotation = rotationNumber(leg);
  if (rotation !== null) fields.push(...rotationSeriesFields(rotation, period));
  if (period !== "") fields.push({ label: "Period", value: period });
  const pick = leg.pick.trim();
  const split = pick === "" ? null : splitPickSelection(pick);
  const explicitMarket = leg.market.trim();
  const inferred =
    split === null ? null : inferredMarket(split.line, split.price);
  const teamTotal =
    paired.teamTotal && typeLabel !== "Team Total" ? "Team Total" : "";
  // Market is always shown when the leg has one, even when Type already names it
  // (Spread/Moneyline/...): operators scan for Market, so it is never deduplicated away.
  const market = explicitMarket || teamTotal || (inferred ?? "");
  if (market !== "") fields.push({ label: "Market", value: market });
  if (split !== null) {
    if (split.line === null && split.price === null) {
      fields.push({ label: "Pick", value: pick });
    } else {
      const named = splitPlayerStat(split.selection, DESC_GRAMMAR.statWords);
      if (named.selection !== "" && named.selection !== paired?.slash) {
        fields.push({ label: "Selection", value: named.selection });
      }
      if (named.stat !== null)
        fields.push({ label: "Stat", value: named.stat });
      if (split.line !== null) {
        const line = presentLine(split.line);
        fields.push({ label: "Line", value: line });
        const asian = asianPair(line);
        if (asian !== null) fields.push({ label: "Asian", value: asian });
      }
      if (split.price !== null) {
        fields.push({ label: "Price", value: split.price });
        fields.push(...priceDepth(split.price));
      }
    }
  }
  const kind = fields.find((field) => field.label === "Kind")?.value;
  if (leg.live && kind !== "Live") fields.push({ label: "Live", value: "Yes" });
  return fields;
}

function legAmericanPrices(
  legs: readonly LiveWagerLeg[],
): readonly number[] | null {
  const prices: number[] = [];
  for (const leg of legs) {
    const pick = leg.pick.trim();
    if (pick === "") return null;
    const price = splitPickSelection(pick).price;
    if (price === null || !/^[+-]\d+$/u.test(price)) return null;
    const american = Number(price);
    if (!Number.isInteger(american) || american === 0) return null;
    prices.push(american);
  }
  return prices.length === 0 ? null : prices;
}

function decimalProduct(prices: readonly number[]): number | null {
  let product = 1;
  for (const american of prices) {
    const decimal = decimalFromAmerican(american);
    if (decimal === null) return null;
    product *= decimal;
  }
  return product;
}

/** Wire to-win the vendor formula implies from the leg prices and the risk. */
function atPriceAmount(
  risk: number | null,
  legs: readonly LiveWagerLeg[],
): number | null {
  if (risk === null || !Number.isFinite(risk)) return null;
  const prices = legAmericanPrices(legs);
  if (prices === null) return null;
  const first = prices[0];
  if (prices.length === 1 && first !== undefined) {
    const amount = calculateVendorToWinAmount({
      riskAmt: risk,
      priceType: F402_ODDS.AMERICAN,
      americanPrice: first,
    });
    // Wire money is integer cents: round to the cent, not to 2 decimals.
    return Number.isFinite(amount) ? Math.round(amount) : null;
  }
  const product = decimalProduct(prices);
  if (product === null) return null;
  const amount = calculateVendorToWinAmount({
    riskAmt: risk,
    priceType: F402_ODDS.DECIMAL,
    decimalPrice: product,
  });
  return Number.isFinite(amount) ? Math.round(amount) : null;
}

function fieldLine(label: TickerFieldLabel, value: string): string {
  return `<b>${label}:</b> ${Bun.escapeHTML(value)}`;
}

/** Colons live inside the bold label (`<b>Sport:</b>`); parsers strip it via this one helper. */
function fieldLabelText(raw: string): string {
  return raw.replace(/:$/u, "");
}

/**
 * One Telegram card for a ticker row.
 *
 * The bot chat draws ordinary text. Each leg is a block of labeled fields
 * (Sport, Sub sport or Event, Rotation, Kind, Board, Side, Period, Market,
 * Selection, Line, Asian, Price, Decimal, Implied), then the stake
 * and one identity line. No quote. Rebet and Pass are the buttons. After a tap,
 * `Confirmed REBET` or `Confirmed PASSED` sits under the legs. All row text is
 * HTML-escaped. The card is clipped to the message budget because one parlay's
 * legs can exceed Telegram's cap; `clipTickerHtml` never severs a tag and
 * re-closes containers opened before the cut.
 */
/** Ticker demux names that are the same ingestion channel under another spelling. */
const CHANNEL_CODE_ALIAS: Readonly<Record<string, string>> = {
  LIVE_CWS: "LIVEBETTINGCWS",
  HOUSE_BOOK: "HOUSE",
  NON_SPORTS_DROP: "NON_SPORTS",
};

function channelHex(code: string): string | null {
  const key = (CHANNEL_CODE_ALIAS[code] ?? code).toUpperCase();
  for (const channel of INGESTION_CHANNELS) {
    const names = [channel.channelCode, ...channel.wireAliases];
    if (names.some((name) => name.toUpperCase() === key)) return channel.hex;
  }
  return null;
}

/** `NO_COLOR` set to any non-empty value wins, including over `FORCE_COLOR`. */
function colorEnabled(env: Record<string, string | undefined>): boolean {
  const flag = env.NO_COLOR;
  return flag === undefined || flag === "";
}

/**
 * Inputs the Color page documents for `Bun.color`: CSS strings, `0xRRGGBB`
 * numbers, `{ r, g, b }` / `{ r, g, b, a }`, and `[r, g, b]` / `[r, g, b, a]`.
 * https://bun.com/docs/runtime/color#flexible-input
 */
type DocumentedColor =
  | string
  | number
  | {
      readonly r: number;
      readonly g: number;
      readonly b: number;
      readonly a?: number;
    }
  | readonly [number, number, number]
  | readonly [number, number, number, number];

/**
 * `[rgba]` channels are 0–255, so they fit one `Uint8Array`.
 * https://bun.com/docs/runtime/color#rgba-array
 * The array is the stored form. It is not passed back into `Bun.color`.
 */
export function rgbaColorBytes(input: DocumentedColor): Uint8Array | null {
  let rgba: [number, number, number, number] | null;
  try {
    rgba = color(input, "[rgba]");
  } catch {
    return null;
  }
  if (rgba === null) return null;
  const bytes = new Uint8Array(rgba);
  if (bytes.byteLength !== 4) return null;
  return bytes;
}

/** 24-bit integer. `Bun.color(0xff0000, "number")` is `16711680`. */
export function colorNumber(input: DocumentedColor): number | null {
  try {
    return color(input, "number");
  } catch {
    return null;
  }
}

/** `{ r, g, b }` with channels 0–255. Alpha is omitted. */
export function colorRgb(
  input: DocumentedColor,
): { readonly r: number; readonly g: number; readonly b: number } | null {
  try {
    return color(input, "{rgb}");
  } catch {
    return null;
  }
}

/**
 * `{ r, g, b, a }`. `r`, `g`, and `b` are 0–255. `a` is 0–1, not the 0–255
 * alpha of `"[rgba]"`. `Bun.color(0xff0000, "{rgba}")` is `{ r: 255, g: 0, b: 0, a: 1 }`.
 */
export function colorRgba(input: DocumentedColor): {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
} | null {
  try {
    return color(input, "{rgba}");
  } catch {
    return null;
  }
}

/** Packed `#rrggbb` from the documented `[r, g, b, a]` form of those bytes. */
export function rgbaColorHex(input: DocumentedColor): string | null {
  const bytes = rgbaColorBytes(input);
  if (bytes === null) return null;
  const r = bytes[0];
  const g = bytes[1];
  const b = bytes[2];
  const a = bytes[3];
  if (
    r === undefined ||
    g === undefined ||
    b === undefined ||
    a === undefined
  ) {
    return null;
  }
  return color([r, g, b, a], "hex");
}

function paintChannel(
  label: string,
  env: Record<string, string | undefined>,
): string {
  if (!colorEnabled(env)) return label;
  const hex = channelHex(label);
  if (hex === null) return label;
  // `"ansi"` is not pinned. The Color page table shows a 24-bit code, the 1.2
  // post shows `\x1b[31m` for `color("red", "ansi")`, and the same page says
  // `"ansi"` follows stdout and may return "". `"ansi-16m"` is the same
  // `\x1b[38;2;255;0;0m` on the page, the post, and this runtime.
  const open = color(hex, "ansi-16m");
  if (open === null || open === "") return label;
  return `${open}${label}\u001b[39m`;
}

function productClassFor(wagerType: string): ProductClass {
  switch (wagerType.trim().toUpperCase()) {
    case "P":
      return "parlay";
    case "T":
      return "teaser";
    case "I":
      return "if_bet";
    case "G":
      return "live";
    default:
      return "straight";
  }
}

function lineHundredthsOf(line: string | null): LineHundredths | null {
  if (line === null) return null;
  if (/^pk$/iu.test(line)) return parseLineHundredths(0);
  const numeric =
    line
      .replace(/^[a-z]+\s+/iu, "")
      .split(",")[0]
      ?.trim() ?? "";
  if (numeric === "" || /^pk$/iu.test(numeric)) return parseLineHundredths(0);
  try {
    return parseLineHundredths(numeric);
  } catch {
    return null;
  }
}

function canonicalLeg(
  leg: LiveWagerLeg,
  productClass: ProductClass,
): CanonicalLeg {
  const pick = leg.pick.trim();
  const split = pick === "" ? null : splitPickSelection(pick);
  const named =
    split === null
      ? null
      : splitPlayerStat(split.selection, DESC_GRAMMAR.statWords);
  const subjectRaw = (named?.selection || split?.selection || leg.sport)
    .replace(/\(live\)/giu, "")
    .trim();
  const subject = normalizeCanonicalSubject(subjectRaw);
  const rotation = rotationNumber(leg);
  const norm =
    rotation !== null && /^\d{1,10}$/u.test(rotation)
      ? normalizeRotationNumber(Number(rotation))
      : null;
  const onBoard =
    norm !== null &&
    norm.parentRotation >= 100 &&
    norm.parentRotation < 1000 &&
    norm.rotationKind !== "CUSTOM_PROPOSITION";
  const gameId = onBoard
    ? `ROT:${norm.parentRotation}`
    : deriveGameIdentifier(leg.sport === "" ? "SPORTS" : leg.sport, subject);
  const line = split?.line ?? null;
  const head = line?.split(/\s+/u)[0]?.toLowerCase() ?? "";
  let marketKind: MarketKind = "unknown";
  if (compactRead(leg).teamTotal) marketKind = "team_total";
  else if (named?.stat !== null && named?.stat !== undefined)
    marketKind = "player_prop";
  else if (
    head === "o" ||
    head === "u" ||
    head === "over" ||
    head === "under"
  ) {
    marketKind = "total";
  } else if (line !== null) marketKind = "spread";
  else if (split?.price !== null && split?.price !== undefined)
    marketKind = "moneyline";
  let side: MarketSide = "UNKNOWN";
  if (head === "o" || head === "over") side = "OVER";
  else if (head === "u" || head === "under") side = "UNDER";
  else if (onBoard && norm !== null && norm.isAwayTeam) side = "AWAY";
  else if (onBoard && norm !== null) side = "HOME";
  return {
    gameId,
    period: normalizeCanonicalPeriod(leg.period),
    subject,
    marketKind,
    side,
    lineHundredths: lineHundredthsOf(line),
    productClass,
  };
}

export interface ParlayComboLadder {
  /** Exact canonical legs, joined in hash order. This string is the identity preimage. */
  readonly identityKey: string;
  readonly identity: Sha256Hex;
  /** Same legs with the line removed. This string is the shape preimage. */
  readonly shapeKey: string;
  readonly shape: Sha256Hex;
  /** Same legs with the line and the product class removed. */
  readonly pickKey: string;
  readonly pickShape: Sha256Hex;
}

/** Identity, shape, and pick-shape SHA-256 over the ticket's canonical legs. */
export function parlayComboLadder(
  row: F402TickerRow,
): ParlayComboLadder | null {
  const decoded = decodePickText(row.shortDesc);
  const peeled = peelPointMoves(decoded);
  const { legs } = parseShortDesc(peeled.text);
  if (legs.length === 0) return null;
  const productClass = productClassFor(row.wagerType);
  const hashes = computeComboIdentityHashes(
    legs.map((leg) => canonicalLeg(leg, productClass)),
  );
  return {
    identityKey: hashes.sortedExactKeys.join(";"),
    identity: hashes.identitySha256,
    shapeKey: hashes.sortedShapeKeys.join(";"),
    shape: hashes.shapeSha256,
    pickKey: hashes.sortedPickShapeKeys.join(";"),
    pickShape: hashes.pickShapeSha256,
  };
}

/** Trimmed, whitespace-collapsed, upper-case key for a team name. */
export function normalizeTeamLookupKey(raw: string): string {
  return raw.trim().replace(/\s+/gu, " ").toUpperCase();
}

/**
 * Team name headed by a compact single summary line, e.g. `Los Angeles RamsML +200`
 * or `Mavericks O 107.5 -115`. Trailing odds, moneyline marker, spread, and a
 * standalone total side are stripped in that order; `null` when nothing remains.
 */
export function extractTeamFromCompactSingle(
  summaryLine: string,
): string | null {
  let out = summaryLine.trim();
  if (out === "") return null;
  out = out.replace(/\s+([+-]\d+|EV|EVEN)$/iu, "").trim();
  out = out.replace(/(?:\s+|(?=[A-Z]{2}$))ML$/iu, "").trim();
  out = out.replace(/\s+[+-]?\d+(?:\.\d+|½|¼|¾)?$/u, "").trim();
  out = out.replace(/\s+[OU]$/iu, "").trim();
  return out === "" ? null : out;
}

export interface F402SelectionField {
  readonly subSport: string;
  readonly rotNum: number;
  readonly periodAndMarket: string;
}

/** Expanded graded-wager selection field, e.g. `NBA - 540 Game Spread`. */
export function parseF402SelectionField(
  raw: string,
): F402SelectionField | null {
  const match = /^([A-Za-z0-9_]+)\s+-\s+(\d+)\s+(.+)$/u.exec(raw.trim());
  if (match === null) return null;
  const subSport = match[1];
  const rotText = match[2];
  const periodAndMarket = match[3];
  if (
    subSport === undefined ||
    rotText === undefined ||
    periodAndMarket === undefined
  ) {
    return null;
  }
  const rotNum = Number(rotText);
  if (!Number.isSafeInteger(rotNum)) return null;
  const tail = periodAndMarket.trim();
  if (tail === "") return null;
  return { subSport: subSport.toUpperCase(), rotNum, periodAndMarket: tail };
}

export interface GsliveSlashPayload {
  readonly betGroupId: string;
  readonly sport: string;
  readonly away: string;
  readonly home: string;
  readonly awayTeam: string;
  readonly homeTeam: string;
  readonly event: string;
  readonly period: string;
  readonly market: string;
  readonly selection: string;
  readonly selectionWithOdds: string;
  readonly odds: string | null;
}

/**
 * Slash-grammar payload, e.g.
 * `NBA - Los Angeles Rams vs Los Angeles Chargers / Game / Winner (2 way) / Los Angeles Rams -140`.
 */
export function parseGsliveSlashPayload(
  betGroupId: string,
  slashLine: string,
): GsliveSlashPayload | null {
  const parts = slashLine.split(" / ");
  if (parts.length < 4) return null;
  const head = parts[0];
  const period = parts[1];
  const market = parts[2];
  if (head === undefined || period === undefined || market === undefined) {
    return null;
  }
  const sep = head.indexOf(" - ");
  if (sep < 0) return null;
  const sport = head.slice(0, sep).trim();
  const matchup = head.slice(sep + 3).trim();
  if (sport === "" || matchup === "") return null;
  const sides = matchup.split(/\s+vs\s+/iu);
  if (sides.length !== 2) return null;
  const away = sides[0]?.trim() ?? "";
  const home = sides[1]?.trim() ?? "";
  if (away === "" || home === "") return null;
  const periodText = period.trim();
  const marketText = market.trim();
  if (periodText === "" || marketText === "") return null;
  const selectionWithOdds = parts.slice(3).join(" / ").trim();
  if (selectionWithOdds === "") return null;
  const oddsMatch = /\s+([+-]\d+|EV|EVEN)$/iu.exec(selectionWithOdds);
  const odds = oddsMatch?.[1] ?? null;
  const selection =
    oddsMatch === null
      ? selectionWithOdds
      : selectionWithOdds.slice(0, oddsMatch.index).trim();
  if (selection === "") return null;
  return {
    betGroupId,
    sport,
    away,
    home,
    awayTeam: away,
    homeTeam: home,
    event: `${away} vs ${home}`,
    period: periodText,
    market: marketText,
    selection,
    selectionWithOdds,
    odds,
  };
}

export interface BoardMatchupEntry {
  awayRot?: number | string;
  homeRot?: number | string;
  awayTeam: string;
  homeTeam: string;
  /** Raw sport or sub-sport spelling (`Football`, `NFL`, `Hockey`, …); scopes both board keys. */
  sport?: string;
  subSport?: string;
}

/**
 * Canonical board scope for a raw sport/sub-sport spelling, via the portal
 * sport taxonomy (`sportCategoryFor`): `"NFL"` and `"Football"` both scope to
 * `"FOOTBALL"`. `""` means unknown sport — the unscoped legacy bucket.
 */
export function boardSportKey(input: {
  readonly sport?: string | undefined;
  readonly subSport?: string | undefined;
}): string {
  const direct = sportCategoryFor({
    sport: input.sport,
    sportSubType: input.subSport,
  });
  if (direct !== "Other") return direct.toUpperCase();
  const hinted = sportCategoryFor({ sportSubType: input.sport });
  return hinted === "Other" ? "" : hinted.toUpperCase();
}

function normalizeLeagueCode(raw: string | undefined): string {
  if (raw === undefined) return "";
  const code = raw.trim().toUpperCase().replace(/\s+/gu, " ");
  return code === "" || code.length > 24 ? "" : code;
}

/**
 * League-level board scope when a league shortcode is known (`NFL`, `NCAAB`,
 * …): finer than the sport category, so NFL and CFB rotations never share a
 * bucket. Falls back to the category key (`FOOTBALL`), then `""` (unscoped).
 * A `sport` spelling that only resolves via the subtype-hint table (e.g.
 * `"NFL"` passed as sport) counts as a league code; a plain category
 * spelling (`"Football"`) does not.
 */
export function boardScopeKey(input: {
  readonly sport?: string | undefined;
  readonly subSport?: string | undefined;
}): string {
  const league = normalizeLeagueCode(input.subSport);
  if (league !== "") return league;
  if (
    input.sport !== undefined &&
    sportCategoryFor({ sport: input.sport }) === "Other" &&
    sportCategoryFor({ sportSubType: input.sport }) !== "Other"
  ) {
    return normalizeLeagueCode(input.sport);
  }
  return boardSportKey(input);
}

function legBoardSportInput(leg: LiveWagerLeg): {
  readonly sport?: string;
  readonly subSport?: string;
} {
  const game = leg.game.trim();
  const subSport =
    game !== "" &&
    (SUB_SPORTS.has(game.toLowerCase()) ||
      (!isMatchup(game) && game.length <= 24))
      ? game
      : undefined;
  return {
    ...(leg.sport.trim() === "" ? {} : { sport: leg.sport.trim() }),
    ...(subSport === undefined ? {} : { subSport }),
  };
}

function splitMatchupPair(
  label: string,
): { readonly awayTeam: string; readonly homeTeam: string } | null {
  const text = label.trim();
  if (text === "") return null;
  const vsParts = text.split(/\s+vs\s+/iu);
  const parts =
    vsParts.length === 2
      ? vsParts
      : text.includes(" @ ")
        ? text.split(/\s@\s/u)
        : text.split(" / ");
  if (parts.length !== 2) return null;
  const awayTeam = parts[0]?.trim() ?? "";
  const homeTeam = parts[1]?.trim() ?? "";
  if (awayTeam === "" || homeTeam === "") return null;
  return { awayTeam, homeTeam };
}

/**
 * Process-lifetime map from rotation numbers and team names to matchup labels
 * (`Away vs Home`), learned from rows that name both sides. It only supplies
 * the Event field compact singles lack; it never persists across restarts.
 */
/** Intake bound for board team names: real team names are far shorter; longer wire text is garbage. */
export const MAX_BOARD_TEAM_CHARS = 64;

/** Distinct team keys across scoped+unscoped buckets; legit boards need a few hundred. */
export const MAX_BOARD_TEAM_KEYS = 8192;

/** Rows longer than this teach nothing: legit legs are far shorter; parsing them is wasted work. */
export const MAX_BOARD_LEARN_DESC_CHARS = 4096;

/**
 * Rotation keys are packed integers internally: `(scopeId << 10) | parentRotation`.
 * Parent rotations are 100–999 (<1024), scope ids are interned from taxonomy
 * scope strings (league/category, `0` = unscoped) and capped far below 2^21,
 * so packed keys stay positive int32 and distinct scopes can never collide
 * at the same rotation. String scopes remain the API at the boundaries.
 */
const BOARD_ROT_BITS = 10;
const BOARD_ROT_MASK = (1 << BOARD_ROT_BITS) - 1;
const MAX_BOARD_SCOPES = 4096;

export class MatchupBoardIndex {
  private readonly byRotation = new Map<number, string>();
  private readonly byTeam = new Map<string, string>();
  private readonly scopeIds = new Map<string, number>();
  private nextScopeId = 1;

  /** Interns a scope for writing; `null` when the registry is full (never aliases unscoped 0). */
  private scopeIdForStore(scopeKey: string): number | null {
    if (scopeKey === "") return 0;
    const existing = this.scopeIds.get(scopeKey);
    if (existing !== undefined) return existing;
    if (this.nextScopeId > MAX_BOARD_SCOPES) return null;
    const id = this.nextScopeId;
    this.nextScopeId += 1;
    this.scopeIds.set(scopeKey, id);
    return id;
  }

  /** Resolves an interned scope for reading; never interns on lookup. */
  private scopeIdForLookup(scopeKey: string): number | undefined {
    if (scopeKey === "") return 0;
    return this.scopeIds.get(scopeKey);
  }

  private packRotationForStore(scopeKey: string, canon: number): number | null {
    const id = this.scopeIdForStore(scopeKey);
    return id === null ? null : (id << BOARD_ROT_BITS) | canon;
  }

  private packRotationForLookup(
    scopeKey: string,
    canon: number,
  ): number | undefined {
    const id = this.scopeIdForLookup(scopeKey);
    return id === undefined ? undefined : (id << BOARD_ROT_BITS) | canon;
  }

  /** Canonical parent rotation (100–999) for a board-series number, else `null`. */
  canonicalRot(raw: unknown): number | null {
    let n: number | null = null;
    if (typeof raw === "number") {
      n = raw;
    } else if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!/^[+-]?\d+$/u.test(trimmed)) return null;
      n = Number(trimmed);
    } else {
      return null;
    }
    if (!Number.isSafeInteger(n)) return null;
    const norm = normalizeRotationNumber(n);
    if (norm.rotationKind === "CUSTOM_PROPOSITION") return null;
    if (norm.parentRotation < 100 || norm.parentRotation > 999) return null;
    return norm.parentRotation;
  }

  upsert(entry: BoardMatchupEntry): string | null {
    const awayTeam = entry.awayTeam.trim();
    const homeTeam = entry.homeTeam.trim();
    if (awayTeam === "" || homeTeam === "") return null;
    // Intake bound, validated before any write so a rejected entry teaches nothing.
    if (
      awayTeam.length > MAX_BOARD_TEAM_CHARS ||
      homeTeam.length > MAX_BOARD_TEAM_CHARS
    ) {
      return null;
    }
    const label = `${awayTeam} vs ${homeTeam}`;
    // Keys are league-scoped (`NFL|540`), then category (`FOOTBALL|540`), then
    // the unscoped legacy bucket (`|540`): rotation numbers and team names
    // repeat across leagues and sports, and lookups prefer the finest scope
    // they know. All known scopes are written; lookup falls league->category.
    const leagueKey = boardScopeKey({
      sport: entry.sport,
      subSport: entry.subSport,
    });
    const categoryKey = boardSportKey({
      sport: entry.sport,
      subSport: entry.subSport,
    });
    const scopes = [...new Set([leagueKey, categoryKey, ""])];
    const teamKeys: string[] = [];
    for (const scope of scopes) {
      teamKeys.push(`${scope}|${normalizeTeamLookupKey(awayTeam)}`);
      teamKeys.push(`${scope}|${normalizeTeamLookupKey(homeTeam)}`);
    }
    // Distinct-key bound, checked before any write so a rejected entry
    // teaches nothing in either map.
    const newKeys = teamKeys.filter((key) => !this.byTeam.has(key)).length;
    if (this.byTeam.size + newKeys > MAX_BOARD_TEAM_KEYS) return null;
    for (const key of teamKeys) this.byTeam.set(key, label);
    // Each team keeps its OWN rotation key: away and home rotations are
    // different numbers (539 vs 540), so no sibling is derived and a pair
    // learned at one rotation never answers for the adjacent one.
    const awayCanon = this.canonicalRot(entry.awayRot);
    const homeCanon = this.canonicalRot(entry.homeRot);
    const rotKeys: number[] = [];
    for (const canon of [awayCanon, homeCanon]) {
      if (canon === null) continue;
      for (const scope of scopes) {
        const packed = this.packRotationForStore(scope, canon);
        if (packed !== null) rotKeys.push(packed);
      }
    }
    for (const key of rotKeys) this.byRotation.set(key, label);
    return label;
  }

  learnFromExpandedF402(
    gameField: string,
    selectionField?: string,
  ): string | null {
    const parts = gameField.split(" / ");
    if (parts.length !== 2) return null;
    const awayTeam = parts[0]?.trim() ?? "";
    const homeTeam = parts[1]?.trim() ?? "";
    if (awayTeam === "" || homeTeam === "") return null;
    const parsed =
      selectionField === undefined
        ? null
        : parseF402SelectionField(selectionField);
    return this.upsert({
      awayTeam,
      homeTeam,
      ...(parsed === null
        ? {}
        : { awayRot: parsed.rotNum, subSport: parsed.subSport }),
    });
  }

  learnFromGsliveRow(
    parsed: Pick<GsliveSlashPayload, "awayTeam" | "homeTeam" | "sport">,
  ): string | null {
    return this.upsert({
      awayTeam: parsed.awayTeam,
      homeTeam: parsed.homeTeam,
      sport: parsed.sport,
    });
  }

  lookupByRotation(raw: unknown, sport?: string): string | undefined {
    const canon = this.canonicalRot(raw);
    if (canon === null) return undefined;
    // Exact rotation only: the adjacent rotation is the other team's own
    // number (and possibly another game's), never a fallback answer.
    const rotations = [canon];
    const scopes = [
      ...new Set(
        [boardScopeKey({ sport }), boardSportKey({ sport })].filter(
          (scope) => scope !== "",
        ),
      ),
    ];
    if (scopes.length > 0) {
      // Scoped lookup is scoped-only (league, then category): falling back to
      // the unscoped bucket would resurrect cross-sport collisions.
      for (const scope of scopes) {
        for (const rot of rotations) {
          const packed = this.packRotationForLookup(scope, rot);
          if (packed === undefined) continue;
          const hit = this.byRotation.get(packed);
          if (hit !== undefined) return hit;
        }
      }
      return undefined;
    }
    for (const rot of rotations) {
      const packed = this.packRotationForLookup("", rot);
      if (packed === undefined) continue;
      const hit = this.byRotation.get(packed);
      if (hit !== undefined) return hit;
    }
    // Sport-less lookup: any scoped bucket for this rotation (first learned wins).
    for (const rot of rotations) {
      for (const [packed, label] of this.byRotation) {
        if ((packed & BOARD_ROT_MASK) === rot) return label;
      }
    }
    return undefined;
  }

  lookupByTeam(team: string, sport?: string): string | undefined {
    // Lookup-side mirror of the intake bound: stored keys are <= MAX chars
    // after trimming, so a longer candidate can never hit — reject before
    // normalizing allocates a full copy of unbounded wire text.
    if (team.trim().length > MAX_BOARD_TEAM_CHARS) return undefined;
    const key = normalizeTeamLookupKey(team);
    if (key === "") return undefined;
    const scopes = [
      ...new Set(
        [boardScopeKey({ sport }), boardSportKey({ sport })].filter(
          (scope) => scope !== "",
        ),
      ),
    ];
    if (scopes.length > 0) {
      // Scoped-only league->category (see lookupByRotation).
      for (const scope of scopes) {
        const hit = this.byTeam.get(`${scope}|${key}`);
        if (hit !== undefined) return hit;
      }
      return undefined;
    }
    return this.byTeam.get(`|${key}`);
  }

  resolveForLeg(leg: LiveWagerLeg): string | undefined {
    const sportInput = legBoardSportInput(leg);
    // Prefer the league shortcode when the leg carries one (slash legs).
    const sport = sportInput.subSport ?? sportInput.sport;
    const rotation = rotationNumber(leg);
    if (rotation !== null) {
      const byRotation = this.lookupByRotation(rotation, sport);
      if (byRotation !== undefined) return byRotation;
    }
    const pick = leg.pick.trim();
    if (pick !== "") {
      const selection = splitPickSelection(pick).selection.trim();
      const candidate = selection.split("/")[0]?.trim() ?? "";
      if (candidate !== "") {
        const byTeam = this.lookupByTeam(candidate, sport);
        if (byTeam !== undefined) return byTeam;
      }
      const extracted = extractTeamFromCompactSingle(pick);
      if (extracted !== null) return this.lookupByTeam(extracted, sport);
    }
    return undefined;
  }

  learnFromRows(rows: readonly F402TickerRow[]): void {
    for (const row of rows) {
      // Parse-cost bound: oversized wire text teaches nothing, skip before decoding.
      if (row.shortDesc.length > MAX_BOARD_LEARN_DESC_CHARS) continue;
      const decoded = decodePickText(row.shortDesc);
      const peeled = peelPointMoves(decoded);
      const { legs } = parseShortDesc(peeled.text);
      for (const leg of legs) {
        let pair: {
          readonly awayTeam: string;
          readonly homeTeam: string;
        } | null = null;
        const game = leg.game.trim();
        if (game !== "" && isMatchup(game)) {
          pair = splitMatchupPair(game);
        }
        if (pair === null) {
          const event = compactRead(leg).event;
          if (event !== null) pair = splitMatchupPair(event);
        }
        if (pair === null) continue;
        const rotation = rotationNumber(leg);
        this.upsert({
          awayTeam: pair.awayTeam,
          homeTeam: pair.homeTeam,
          ...legBoardSportInput(leg),
          ...(rotation === null ? {} : { awayRot: rotation }),
        });
      }
    }
  }
}

function ticketCardLines(
  row: F402TickerRow,
  confirmation?: TickerConfirmation,
  boardIndex?: MatchupBoardIndex,
): readonly string[] {
  const decoded = decodePickText(row.shortDesc);
  const peeled = peelPointMoves(decoded);
  const { legs } = parseShortDesc(peeled.text);
  const typeLabel = wagerTypeLabel(row.wagerType);
  const lines: string[] = [];
  if (typeLabel !== "Other") lines.push(fieldLine("Type", typeLabel));
  if (legs.length > 0) {
    let cursor = 0;
    legs.forEach((leg, index) => {
      if (legs.length > 1) {
        if (index > 0) lines.push("");
        lines.push(`<b>${index + 1}</b>`);
      }
      const fields: TickerLegField[] = [...tickerLegFields(leg, typeLabel)];
      if (
        boardIndex !== undefined &&
        !fields.some((field) => field.label === "Event")
      ) {
        const resolved = boardIndex.resolveForLeg(leg);
        if (resolved !== undefined) {
          let insertAt = 0;
          while (insertAt < fields.length) {
            const label = fields[insertAt]?.label;
            if (label === "Sport" || label === "Sub sport") {
              insertAt += 1;
            } else {
              break;
            }
          }
          fields.splice(insertAt, 0, { label: "Event", value: resolved });
        }
      }
      for (const field of fields) {
        lines.push(fieldLine(field.label, field.value));
      }
      const placed = movesOnLeg(peeled.text, leg.raw, cursor, peeled.moves);
      cursor = placed.next;
      const buys = placed.moves
        .filter((move) => move.kind === "buy")
        .map((move) => move.points);
      const sells = placed.moves
        .filter((move) => move.kind === "sell")
        .map((move) => move.points);
      if (buys.length > 0) {
        lines.push(fieldLine("Buy", buys.join(" · ")));
        const onlyBuy = buys.length === 1 ? buys[0] : undefined;
        if (onlyBuy !== undefined && sells.length === 0) {
          const restored = leg.raw.replace(
            /\s+-\s+For\s+/iu,
            ` - buying ${onlyBuy} For `,
          );
          const board = boardLineBeforeBuy(restored);
          if (board !== null) lines.push(fieldLine("Board line", board));
        }
      }
      if (sells.length > 0) lines.push(fieldLine("Sell", sells.join(" · ")));
    });
  } else if (row.shortDesc !== "") {
    lines.push(Bun.escapeHTML(row.shortDesc.trim()));
  }
  if (typeLabel === "Parlay") {
    const prices = legAmericanPrices(legs);
    const product =
      prices === null || prices.length < 2 ? null : decimalProduct(prices);
    if (product !== null && product > 0) {
      lines.push(fieldLine("Combined", formatDecimalOdds(product)));
      lines.push(fieldLine("Combined implied", formatImpliedPct(1 / product)));
    }
  }
  if (confirmation === "rebet") lines.push("<b>Confirmed REBET</b>");
  else if (confirmation === "passed") lines.push("<b>Confirmed PASSED</b>");
  const ladder = parlayComboLadder(row);
  if (ladder !== null) {
    lines.push(fieldLine("Identity key", ladder.identityKey));
    lines.push(fieldLine("Identity", ladder.identity));
    lines.push(fieldLine("Shape key", ladder.shapeKey));
    lines.push(fieldLine("Shape", ladder.shape));
    lines.push(fieldLine("Pick key", ladder.pickKey));
    lines.push(fieldLine("Pick shape", ladder.pickShape));
  }
  if (row.agentLogin !== "" && row.agentLogin !== row.login) {
    lines.push(fieldLine("Agent", row.agentLogin));
  }
  if (row.customerId !== "" && row.customerId !== row.login) {
    lines.push(fieldLine("Customer", row.customerId));
  }
  const channel = demuxChannel(row.ticketWriter);
  if (channel !== "other") lines.push(fieldLine("Channel", channel));
  if (row.volumeAmount !== null && row.volumeAmount !== row.amountWagered) {
    lines.push(fieldLine("Volume", usd(row.volumeAmount)));
  }
  const priced = atPriceAmount(row.amountWagered, legs);
  if (
    priced !== null &&
    row.toWinAmount !== null &&
    Math.round(row.toWinAmount) !== priced
  ) {
    lines.push(fieldLine("At price", usd(priced)));
  }
  lines.push(
    `<b>Risk:</b> ${usd(row.amountWagered)} · <b>To win:</b> ${usd(row.toWinAmount)}`,
  );
  const identity = [
    row.login,
    row.wagerNumber === "" ? "" : `#${row.wagerNumber}`,
    row.ticketNumber !== "" && row.ticketNumber !== row.wagerNumber
      ? `ticket ${row.ticketNumber}`
      : "",
    row.insertedAt,
  ].filter((part) => part !== "");
  if (identity.length > 0) lines.push(Bun.escapeHTML(identity.join(" · ")));
  if (row.vip !== "") lines.push(`VIP ${Bun.escapeHTML(row.vip)}`);
  return lines;
}

/** Loom rows for the same card the bot sends. `Label · value`, leg numbers bare. */
export function tickerWidgetRows(
  row: F402TickerRow,
  confirmation?: TickerConfirmation,
  boardIndex?: MatchupBoardIndex,
): readonly string[] {
  const rows: string[] = [];
  for (const line of ticketCardLines(row, confirmation, boardIndex)) {
    if (line === "") {
      rows.push("");
      continue;
    }
    const index = /^<b>(\d+)<\/b>$/u.exec(line);
    if (index !== null) {
      rows.push(index[1] ?? "");
      continue;
    }
    const parts = [...line.matchAll(/<b>([^<]+)<\/b> ([^<]*)/gu)];
    if (parts.length === 0) {
      rows.push(line);
      continue;
    }
    rows.push(
      parts
        .map((part) => {
          const value = (part[2] ?? "").replace(/\s*·\s*$/u, "").trim();
          const label = fieldLabelText(part[1] ?? "");
          return `${label} · ${value}`;
        })
        .join(" · "),
    );
  }
  return rows;
}

/** Separator line in the Telegram (chat) card, matching `lib/telegram.ts`. */
export const TELEGRAM_CARD_SEPARATOR = "━".repeat(28);

const TELEGRAM_CARD_GROUPING_LABELS = [
  "Sport",
  "Sub sport",
  "Event",
  "Rotation",
  "Kind",
  "Board",
  "Side",
  "Period",
  "Market",
] as const;

const TELEGRAM_CARD_GROUPING_SET: ReadonlySet<string> = new Set(
  TELEGRAM_CARD_GROUPING_LABELS,
);

const TELEGRAM_CARD_FIELD = /^<b>([^<]+)<\/b> (.*)$/u;
const TELEGRAM_CARD_TYPE_FIELD = /^<b>Type:<\/b> /u;
const TELEGRAM_CARD_LEG_MARKER = /^<b>Leg \d+(?: · ROT #\d{1,5})?<\/b>$/u;

function telegramLegBlock(
  marker: string | null,
  lines: readonly string[],
): string[] {
  const grouping = new Map<string, string[]>();
  const rest: string[] = [];
  for (const line of lines) {
    const field = TELEGRAM_CARD_FIELD.exec(line);
    const label =
      field?.[1] === undefined ? undefined : fieldLabelText(field[1]);
    if (
      field !== null &&
      label !== undefined &&
      TELEGRAM_CARD_GROUPING_SET.has(label)
    ) {
      const values = grouping.get(label);
      if (values === undefined) grouping.set(label, [field[2] ?? ""]);
      else values.push(field[2] ?? "");
    } else {
      rest.push(line);
    }
  }
  const coordinates: string[] = [];
  for (const label of TELEGRAM_CARD_GROUPING_LABELS) {
    for (const value of grouping.get(label) ?? []) {
      coordinates.push(label === "Rotation" ? `#${value}` : value);
    }
  }
  if (coordinates.length === 0) {
    return marker === null ? rest : [marker, ...rest];
  }
  return [
    TELEGRAM_CARD_SEPARATOR,
    coordinates.join(" · "),
    ...(marker === null ? [] : [marker]),
    ...rest,
  ];
}

/**
 * Folds each leg's grouping fields into one coordinate line under a separator.
 * The card-level Type line stays above the first separator; a leg with no
 * grouping fields gets no separator. Interior blanks are dropped: the
 * separator is the break between legs.
 */
function telegramBodyWithTaxonomySeparators(body: readonly string[]): string[] {
  const segments: { marker: string | null; lines: string[] }[] = [
    { marker: null, lines: [] },
  ];
  for (const line of body) {
    if (line === "") continue;
    if (TELEGRAM_CARD_LEG_MARKER.test(line)) {
      segments.push({ marker: line, lines: [] });
    } else {
      const segment = segments[segments.length - 1];
      if (segment !== undefined) segment.lines.push(line);
    }
  }
  const hasLegMarker = segments.some((segment) => segment.marker !== null);
  const out: string[] = [];
  for (const segment of segments) {
    if (segment.marker !== null) {
      out.push(...telegramLegBlock(segment.marker, segment.lines));
      continue;
    }
    const typeLines = segment.lines.filter((line) =>
      TELEGRAM_CARD_TYPE_FIELD.test(line),
    );
    const rest = segment.lines.filter(
      (line) => !TELEGRAM_CARD_TYPE_FIELD.test(line),
    );
    out.push(...typeLines);
    if (hasLegMarker) {
      out.push(...rest);
    } else {
      out.push(...telegramLegBlock(null, rest));
    }
  }
  return out;
}

/**
 * Operator-facing Telegram layout over {@link ticketCardLines}: account header first, legs as
 * blocks under taxonomy separators, then stake and a one-line meta footer, confirmation last. The combo-ladder hashes,
 * customer, and volume lines stay in the shared lines (loom widget) but not in the chat card —
 * an operator deciding Rebet/Pass needs who/what/how much, not identity digests.
 */
function telegramCardLines(
  row: F402TickerRow,
  confirmation?: TickerConfirmation,
  boardIndex?: MatchupBoardIndex,
  respondedInMs?: number | null,
  nicknames?: TickerNicknameMap,
): readonly string[] {
  const dropped = new Set([
    "Identity key",
    "Identity",
    "Shape key",
    "Shape",
    "Pick key",
    "Pick shape",
    "Volume",
    "Customer",
  ]);
  const body: string[] = [];
  let riskLine: string | null = null;
  let agentLine: string | null = null;
  let channelLine: string | null = null;
  let vipLine: string | null = null;
  let confirmationLine: string | null = null;
  const identityPrefix = `${Bun.escapeHTML(row.login)} · #${Bun.escapeHTML(row.wagerNumber)}`;
  const legRotations = tickerLegRotations(row);
  for (const line of ticketCardLines(row, confirmation, boardIndex)) {
    if (
      line === "<b>Confirmed REBET</b>" ||
      line === "<b>Confirmed PASSED</b>"
    ) {
      confirmationLine = line;
      continue;
    }
    const leg = /^<b>(\d+)<\/b>$/u.exec(line);
    if (leg !== null) {
      const legNumber = leg[1] ?? "";
      const rotation = legRotations[Number(legNumber) - 1] ?? null;
      body.push(
        rotation === null
          ? `<b>Leg ${legNumber}</b>`
          : `<b>Leg ${legNumber} · ROT #${Bun.escapeHTML(rotation)}</b>`,
      );
      continue;
    }
    const field = /^<b>([^<]+)<\/b> (.*)$/u.exec(line);
    if (field !== null) {
      const label = fieldLabelText(field[1] ?? "");
      const value = field[2] ?? "";
      if (dropped.has(label)) continue;
      if (label === "Risk") {
        riskLine = line;
        continue;
      }
      if (label === "Agent") {
        agentLine = value;
        continue;
      }
      if (label === "Channel") {
        channelLine = value;
        continue;
      }
      body.push(line);
      continue;
    }
    if (line.startsWith(identityPrefix)) continue;
    if (line.startsWith("VIP ")) {
      const vip = line.slice(4);
      if (vip !== "" && vip !== "0") vipLine = vip;
      continue;
    }
    body.push(line);
  }
  while (body[0] === "") body.shift();
  while (body[body.length - 1] === "") body.pop();
  const league = inferTickerLeague(row);
  const headerParts = [
    row.login.trim() === "" ? "" : `#${Bun.escapeHTML(row.login)}`,
    row.wagerNumber === "" ? "" : `#${Bun.escapeHTML(row.wagerNumber)}`,
    row.ticketNumber !== "" && row.ticketNumber !== row.wagerNumber
      ? `ticket ${Bun.escapeHTML(row.ticketNumber)}`
      : "",
  ].filter((part) => part !== "");
  const placedAt = Bun.escapeHTML(row.insertedAt).replace(/\.\d+$/, "");
  const loginUpper = row.login.trim().toUpperCase();
  const metaParts = [
    channelLine === null ? "" : `Channel: ${channelLine}`,
    agentLine === null ? "" : `Agent: ${agentLine}`,
    vipLine === null || vipLine.toUpperCase() === loginUpper
      ? ""
      : `VIP: ${vipLine}`,
  ].filter((part) => part !== "");
  const lines: string[] = [];
  if (headerParts.length > 0)
    lines.push(`<b>${headerParts.join(" · ")}</b>`, "");
  if (league !== null) lines.push(fieldLine("League", league));
  lines.push(...telegramBodyWithTaxonomySeparators(body));
  if (riskLine !== null) lines.push(TELEGRAM_CARD_SEPARATOR, riskLine);
  if (placedAt !== "") {
    const unix = parseInsertedAtUnixSeconds(row.insertedAt);
    lines.push(
      unix === null
        ? `Placed: ${placedAt}`
        : `Placed: <tg-time unix="${unix}" format="wDT">${placedAt}</tg-time>`,
    );
  }
  if (metaParts.length > 0) lines.push(metaParts.join(" · "));
  const identityFooter = formatTickerIdentityFooter(row, nicknames);
  if (identityFooter !== "") lines.push(identityFooter);
  if (confirmationLine !== null) {
    const response =
      respondedInMs !== undefined &&
      respondedInMs !== null &&
      Number.isFinite(respondedInMs)
        ? ` · Responded in ${formatDurationMs(Math.max(0, respondedInMs))}`
        : "";
    lines.push("", `${confirmationLine}${response}`);
  }
  return lines;
}

export function formatTickerRowHtml(
  row: F402TickerRow,
  confirmation?: TickerConfirmation,
  boardIndex?: MatchupBoardIndex,
  respondedInMs?: number | null,
  reminder?: TickerReminderDisplay,
  nicknames?: TickerNicknameMap,
): string {
  const lines = telegramCardLines(
    row,
    confirmation,
    boardIndex,
    respondedInMs,
    nicknames,
  );
  if (reminder === undefined) {
    return clipTickerHtml(lines.join("\n"));
  }
  const banner = reminderBannerLines(row, reminder).flatMap((line, index) =>
    index === 0 ? [line] : ["", line],
  );
  return clipTickerHtml([...banner, "", ...lines].join("\n"));
}

export interface TickerReminderDisplay {
  /** 1 for the first resend after the original alert. */
  readonly attempt: number;
  /** Resend cadence, shown to the operator so the repeat is self-explanatory. */
  readonly intervalMs: number;
  /** Time without a Rebet/Pass decision since the original alert, when known. */
  readonly waitingMs?: number;
  /** Set on the confirmed edit of a reminder card so its banner stays visible. */
  readonly acknowledged?: true;
}

function reminderBannerLines(
  row: F402TickerRow,
  reminder: TickerReminderDisplay,
): readonly string[] {
  const seconds = Math.max(1, Math.round(reminder.intervalMs / 1000));
  const login = Bun.escapeHTML(row.login);
  const wager =
    row.wagerNumber === "" ? "" : `Wager #${Bun.escapeHTML(row.wagerNumber)}`;
  const waiting =
    reminder.waitingMs !== undefined && Number.isFinite(reminder.waitingMs)
      ? ` after ${formatDurationMs(Math.max(0, reminder.waitingMs))}`
      : "";
  const identity = [`<code>#${login}</code>`];
  if (wager !== "") identity.push(wager);
  if (reminder.acknowledged === true) {
    return [
      `⏰ <b>REMINDER ${reminder.attempt} · ACKNOWLEDGED</b>`,
      ...identity,
      `Response recorded${waiting}.`,
    ];
  }
  return [
    `⏰ <b>UNACKNOWLEDGED · REMINDER ${reminder.attempt}</b>`,
    ...identity,
    `No Rebet/Pass yet${waiting}.`,
    `Repeats every ${seconds}s until acknowledged.`,
  ];
}

/**
 * A repeat of an unacknowledged card. The reminder banner sits above the same
 * account/legs/stake layout and the card keeps the Rebet/Pass buttons, so a tap
 * on the newest copy acknowledges the bet and stops the repeats.
 */
export function formatTickerReminderHtml(
  row: F402TickerRow,
  reminder: TickerReminderDisplay,
  boardIndex?: MatchupBoardIndex,
  nicknames?: TickerNicknameMap,
): string {
  return formatTickerRowHtml(
    row,
    undefined,
    boardIndex,
    undefined,
    reminder,
    nicknames,
  );
}

export type RichText =
  string | readonly RichText[] | RichTextBold | RichTextCode | RichTextDateTime;

export interface RichTextBold {
  readonly type: "bold";
  readonly text: RichText;
}

export interface RichTextCode {
  readonly type: "code";
  readonly text: RichText;
}

export interface RichTextDateTime {
  readonly type: "date_time";
  readonly text: RichText;
  readonly unix_time: number;
  readonly date_time_format: string;
}

export interface RichBlockTableCell {
  readonly text?: RichText;
  readonly is_header?: true;
  readonly colspan?: number;
  readonly rowspan?: number;
  readonly align?: "left" | "center" | "right";
  readonly valign?: "top" | "middle" | "bottom";
}

export interface RichBlockParagraph {
  readonly type: "paragraph";
  readonly text: RichText;
}

export interface RichBlockSectionHeading {
  readonly type: "heading";
  readonly text: RichText;
  readonly size: 1 | 2 | 3 | 4 | 5 | 6;
}

export interface RichBlockDivider {
  readonly type: "divider";
}

export interface RichBlockTable {
  readonly type: "table";
  readonly cells: readonly (readonly RichBlockTableCell[])[];
  readonly is_bordered?: true;
  readonly is_striped?: true;
  readonly is_compact?: true;
  readonly caption?: RichText;
}

export interface RichBlockDetails {
  readonly type: "details";
  readonly summary: RichText;
  readonly blocks: readonly InputRichBlock[];
  readonly is_open?: true;
}

export interface RichBlockExpandableBlockQuotation {
  readonly type: "expandable_blockquote";
  readonly blocks: readonly InputRichBlock[];
  readonly credit?: RichText;
}

export interface RichBlockPreformatted {
  readonly type: "pre";
  readonly text: RichText;
  readonly language?: string;
}

export interface RichBlockFooter {
  readonly type: "footer";
  readonly text: RichText;
}

export type InputRichBlock =
  | RichBlockParagraph
  | RichBlockSectionHeading
  | RichBlockDivider
  | RichBlockTable
  | RichBlockDetails
  | RichBlockExpandableBlockQuotation
  | RichBlockPreformatted
  | RichBlockFooter;

export interface InputRichMessage {
  readonly blocks?: readonly InputRichBlock[];
  readonly html?: string;
  readonly markdown?: string;
}

const RICH_TEXT_SEGMENT_LIMIT = 1200;

function decodeTelegramHtmlText(raw: string): string {
  return raw.replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/giu,
    (match, entity: string) => {
      const lower = entity.toLowerCase();
      if (lower === "amp") return "&";
      if (lower === "lt") return "<";
      if (lower === "gt") return ">";
      if (lower === "quot") return '"';
      if (lower === "apos") return "'";
      const codePoint = lower.startsWith("#x")
        ? Number.parseInt(lower.slice(2), 16)
        : Number.parseInt(lower.slice(1), 10);
      return Number.isSafeInteger(codePoint) &&
        codePoint >= 0 &&
        codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    },
  );
}

function clipRichPlain(value: string): string {
  if (value.length <= RICH_TEXT_SEGMENT_LIMIT) return value;
  return `${value.slice(0, RICH_TEXT_SEGMENT_LIMIT - 1)}…`;
}

function htmlLineToRichText(line: string): RichText {
  const parts: RichText[] = [];
  const styled = /<(b|code)>([^<]*)<\/\1>/gu;
  let last = 0;
  for (const match of line.matchAll(styled)) {
    const index = match.index ?? 0;
    if (index > last) {
      const plain = clipRichPlain(
        decodeTelegramHtmlText(line.slice(last, index)),
      );
      if (plain !== "") parts.push(plain);
    }
    const tag = match[1] === "code" ? "code" : "bold";
    const inner = clipRichPlain(decodeTelegramHtmlText(match[2] ?? ""));
    if (inner !== "") parts.push({ type: tag, text: inner });
    last = index + match[0].length;
  }
  if (last < line.length) {
    const plain = clipRichPlain(decodeTelegramHtmlText(line.slice(last)));
    if (plain !== "") parts.push(plain);
  }
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0] ?? "";
  return parts;
}

function parseInsertedAtUnixSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const ms = Date.parse(trimmed.replace(" ", "T"));
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}

function riskToWinTable(row: F402TickerRow): RichBlockTable {
  return {
    type: "table",
    is_bordered: true,
    is_compact: true,
    cells: [
      [
        {
          text: { type: "bold", text: "Risk" },
          is_header: true,
          align: "left",
        },
        {
          text: { type: "bold", text: "To win" },
          is_header: true,
          align: "right",
        },
      ],
      [
        { text: usd(row.amountWagered), align: "left" },
        { text: usd(row.toWinAmount), align: "right" },
      ],
    ],
  };
}

function appendMetaFooterPart(parts: RichText[], part: string): void {
  if (part === "") return;
  if (parts.length > 0) parts.push(" · ");
  const colon = part.indexOf(": ");
  if (colon <= 0) {
    parts.push(clipRichPlain(part));
    return;
  }
  parts.push(
    { type: "bold", text: part.slice(0, colon + 1) },
    ` ${clipRichPlain(part.slice(colon + 2))}`,
  );
}

function auditSummaryRichText(row: F402TickerRow): RichText {
  const agent = (row.agentLogin.trim() || row.login.trim()).trim();
  const time = /(?:^|\s)(\d{2}:\d{2})/u.exec(row.insertedAt)?.[1] ?? "";
  const suffix = [agent, time].filter((part) => part !== "").join(" · ");
  if (suffix === "") return { type: "bold", text: "Audit metadata" };
  return [
    { type: "bold", text: "Audit metadata" },
    ` · ${clipRichPlain(suffix)}`,
  ];
}

export const RICH_MESSAGE_MAX_UTF8_BYTES = 32_768;
export const RICH_MESSAGE_MAX_BLOCKS = 500;
export const RICH_MESSAGE_MAX_DEPTH = 16;

export interface RichMessageValidation {
  readonly ok: boolean;
  readonly bytes: number;
  readonly blockCount: number;
  readonly maxDepth: number;
  readonly errors: readonly string[];
}

const RICH_TEXT_ENCODER = new TextEncoder();

function richTextUtf8Bytes(text: RichText): number {
  if (typeof text === "string") {
    return RICH_TEXT_ENCODER.encode(text).byteLength;
  }
  if (Array.isArray(text)) {
    let total = 0;
    for (const part of text) total += richTextUtf8Bytes(part);
    return total;
  }
  const styled = text as RichTextBold | RichTextCode | RichTextDateTime;
  return richTextUtf8Bytes(styled.text);
}

function collectRichBlockStats(
  blocks: readonly InputRichBlock[],
  depth: number,
  parent: "root" | "details" | "quote",
  stats: {
    bytes: number;
    blockCount: number;
    maxDepth: number;
    errors: string[];
  },
): void {
  for (const block of blocks) {
    stats.blockCount += 1;
    stats.maxDepth = Math.max(stats.maxDepth, depth);
    switch (block.type) {
      case "paragraph":
      case "footer":
        stats.bytes += richTextUtf8Bytes(block.text);
        break;
      case "heading":
        stats.bytes += richTextUtf8Bytes(block.text);
        break;
      case "pre":
        stats.bytes += richTextUtf8Bytes(block.text);
        break;
      case "divider":
        break;
      case "table":
        stats.blockCount += block.cells.length;
        if (block.caption !== undefined) {
          stats.bytes += richTextUtf8Bytes(block.caption);
        }
        for (const row of block.cells) {
          for (const cell of row) {
            if (cell.text !== undefined) {
              stats.bytes += richTextUtf8Bytes(cell.text);
            }
          }
        }
        break;
      case "details":
        stats.bytes += richTextUtf8Bytes(block.summary);
        collectRichBlockStats(block.blocks, depth + 1, "details", stats);
        break;
      case "expandable_blockquote":
        if (parent === "quote") {
          stats.errors.push("expandable_blockquote cannot be nested");
        }
        if (block.credit !== undefined) {
          stats.bytes += richTextUtf8Bytes(block.credit);
        }
        collectRichBlockStats(block.blocks, depth + 1, "quote", stats);
        break;
    }
  }
}

/**
 * Preflight check for Bot API rich message limits: 32,768 UTF-8 bytes of text,
 * 500 blocks (including nested blocks and table rows), 16 levels of nesting,
 * no blockquote nesting, and exactly one of blocks/html/markdown.
 */
export function validateInputRichMessage(
  message: InputRichMessage,
): RichMessageValidation {
  const errors: string[] = [];
  const stats = { bytes: 0, blockCount: 0, maxDepth: 0, errors };
  const present = [
    message.blocks !== undefined,
    message.html !== undefined,
    message.markdown !== undefined,
  ].filter(Boolean).length;
  if (present !== 1) {
    errors.push(
      "InputRichMessage must set exactly one of blocks/html/markdown",
    );
  }
  if (message.blocks !== undefined) {
    collectRichBlockStats(message.blocks, 1, "root", stats);
  }
  if (message.html !== undefined) {
    stats.bytes += RICH_TEXT_ENCODER.encode(message.html).byteLength;
  }
  if (message.markdown !== undefined) {
    stats.bytes += RICH_TEXT_ENCODER.encode(message.markdown).byteLength;
  }
  if (stats.bytes > RICH_MESSAGE_MAX_UTF8_BYTES) {
    errors.push(
      `rich message text ${stats.bytes} bytes exceeds ${RICH_MESSAGE_MAX_UTF8_BYTES}`,
    );
  }
  if (stats.blockCount > RICH_MESSAGE_MAX_BLOCKS) {
    errors.push(
      `rich message has ${stats.blockCount} blocks, limit ${RICH_MESSAGE_MAX_BLOCKS}`,
    );
  }
  if (stats.maxDepth > RICH_MESSAGE_MAX_DEPTH) {
    errors.push(
      `rich message nesting ${stats.maxDepth} exceeds ${RICH_MESSAGE_MAX_DEPTH}`,
    );
  }
  return {
    ok: errors.length === 0,
    bytes: stats.bytes,
    blockCount: stats.blockCount,
    maxDepth: stats.maxDepth,
    errors,
  };
}

export interface TickerRichCardOptions {
  readonly confirmation?: TickerConfirmation;
  readonly boardIndex?: MatchupBoardIndex;
  readonly respondedInMs?: number | null;
  readonly reminder?: TickerReminderDisplay;
  readonly nicknames?: TickerNicknameMap;
}

/**
 * Rich-block version of the ticker card for Bot API `sendRichMessage`.
 * Uses native headings, dividers, a bordered 2×2 Risk/To-win table, a visible
 * footer for Channel/Agent/VIP, collapsed details for the Placed timestamp,
 * a date-time entity, and a collapsible quotation for response timing while
 * keeping the confirmed status visible as a heading. The plain HTML card
 * remains the fallback when rich messages are unavailable.
 */
export function formatTickerRowRichMessage(
  row: F402TickerRow,
  options: TickerRichCardOptions = {},
): InputRichMessage & { readonly blocks: readonly InputRichBlock[] } {
  const blocks: InputRichBlock[] = [];
  if (options.reminder !== undefined) {
    const bannerLines = reminderBannerLines(row, options.reminder);
    bannerLines.forEach((line, index) => {
      if (index === 0) {
        blocks.push({
          type: "heading",
          size: 3,
          text: htmlLineToRichText(line),
        });
      } else {
        blocks.push({
          type: "paragraph",
          text: htmlLineToRichText(line),
        });
      }
    });
  }
  const lines = telegramCardLines(
    row,
    options.confirmation,
    options.boardIndex,
    options.respondedInMs,
    options.nicknames,
  );
  const identityFooter = formatTickerIdentityFooter(row, options.nicknames);
  const auditBlocks: InputRichBlock[] = [];
  const footerParts: RichText[] = [];
  const confirmationBlocks: InputRichBlock[] = [];
  let identityFooterLine: string | null = null;
  let firstLine = true;
  for (const line of lines) {
    if (line === "") continue;
    if (line === TELEGRAM_CARD_SEPARATOR) {
      blocks.push({ type: "divider" });
      continue;
    }
    if (firstLine) {
      firstLine = false;
      blocks.push({
        type: "heading",
        size: 2,
        text: htmlLineToRichText(line),
      });
      continue;
    }
    const legMarker = /^<b>Leg (\d+)(?: · ROT #(\d{1,5}))?<\/b>$/u.exec(line);
    if (legMarker !== null) {
      const legNumber = legMarker[1] ?? "";
      const rotation = legMarker[2];
      blocks.push({
        type: "heading",
        size: 3,
        text:
          rotation === undefined
            ? `Leg ${legNumber}`
            : `Leg ${legNumber} · ROT #${rotation}`,
      });
      continue;
    }
    const confirmed = /^<b>Confirmed (REBET|PASSED)<\/b>(.*)$/u.exec(line);
    if (confirmed !== null) {
      const decision = confirmed[1] ?? "";
      const rest = (confirmed[2] ?? "").replace(/^\s*·\s*/u, "").trim();
      confirmationBlocks.push({
        type: "heading",
        size: 3,
        text: { type: "bold", text: `Confirmed ${decision}` },
      });
      if (rest !== "") {
        confirmationBlocks.push({
          type: "expandable_blockquote",
          blocks: [
            {
              type: "paragraph",
              text: htmlLineToRichText(rest),
            },
          ],
        });
      }
      continue;
    }
    if (line.startsWith("<b>Risk:</b>")) {
      blocks.push(riskToWinTable(row));
      continue;
    }
    if (line.startsWith("Placed: ")) {
      const placed = row.insertedAt.replace(/\.\d+$/, "");
      const unix = parseInsertedAtUnixSeconds(row.insertedAt);
      auditBlocks.push({
        type: "paragraph",
        text:
          unix === null
            ? [{ type: "bold", text: "Placed:" }, ` ${placed}`]
            : [
                { type: "bold", text: "Placed:" },
                " ",
                {
                  type: "date_time",
                  text: placed,
                  unix_time: unix,
                  date_time_format: "wDT",
                },
              ],
      });
      continue;
    }
    if (
      line.startsWith("Channel: ") ||
      line.startsWith("Agent: ") ||
      line.startsWith("VIP: ")
    ) {
      for (const part of decodeTelegramHtmlText(line).split(" · ")) {
        appendMetaFooterPart(footerParts, part);
      }
      continue;
    }
    if (identityFooter !== "" && line === identityFooter) {
      identityFooterLine = line;
      continue;
    }
    blocks.push({ type: "paragraph", text: htmlLineToRichText(line) });
  }
  if (footerParts.length > 0) {
    blocks.push({ type: "footer", text: footerParts });
  }
  if (identityFooterLine !== null) {
    blocks.push({
      type: "footer",
      text: htmlLineToRichText(identityFooterLine),
    });
  }
  if (auditBlocks.length > 0) {
    blocks.push({
      type: "details",
      summary: auditSummaryRichText(row),
      blocks: auditBlocks,
    });
  }
  blocks.push(...confirmationBlocks);
  return { blocks };
}

function richHtmlHeadingText(line: string): string {
  return line.replace(/<\/?b>/gu, "");
}

function auditSummaryRichHtml(row: F402TickerRow): string {
  const agent = (row.agentLogin.trim() || row.login.trim()).trim();
  const time = /(?:^|\s)(\d{2}:\d{2})/u.exec(row.insertedAt)?.[1] ?? "";
  const suffix = [agent, time].filter((part) => part !== "").join(" · ");
  if (suffix === "") return "<b>Audit metadata</b>";
  return `<b>Audit metadata</b> · ${Bun.escapeHTML(suffix)}`;
}

function metaPartRichHtml(part: string): string {
  const match = /^([^:]+): (.*)$/u.exec(part);
  if (match === null) return part;
  return `<b>${match[1]}:</b> ${match[2] ?? ""}`;
}

function riskToWinTableRichHtml(row: F402TickerRow): string {
  const risk = Bun.escapeHTML(usd(row.amountWagered));
  const win = Bun.escapeHTML(usd(row.toWinAmount));
  return (
    "<table bordered compact>" +
    '<tr><th align="left">Risk</th><th align="right">To win</th></tr>' +
    `<tr><td align="left">${risk}</td><td align="right">${win}</td></tr>` +
    "</table>"
  );
}

/**
 * Rich-HTML version (`InputRichMessage.html`) of the same ticker card. This is
 * the second rich attempt when Telegram rejects a locally valid `blocks`
 * payload as content-invalid: it keeps native headings, `<hr/>` dividers, a
 * bordered compact Risk/To-win table, collapsed `<details>` audit metadata
 * with `<tg-time>`, footers, and an expandable confirmation blockquote.
 */
export function formatTickerRowRichHtml(
  row: F402TickerRow,
  options: TickerRichCardOptions = {},
): string {
  const out: string[] = [];
  if (options.reminder !== undefined) {
    const bannerLines = reminderBannerLines(row, options.reminder);
    bannerLines.forEach((line, index) => {
      if (index === 0) {
        out.push(`<h3>${richHtmlHeadingText(line)}</h3>`);
      } else {
        out.push(`<p>${line}</p>`);
      }
    });
  }
  const lines = telegramCardLines(
    row,
    options.confirmation,
    options.boardIndex,
    options.respondedInMs,
    options.nicknames,
  );
  const identityFooter = formatTickerIdentityFooter(row, options.nicknames);
  let firstLine = true;
  for (const line of lines) {
    if (line === "") continue;
    if (line === TELEGRAM_CARD_SEPARATOR) {
      out.push("<hr/>");
      continue;
    }
    if (firstLine) {
      firstLine = false;
      out.push(`<h2>${richHtmlHeadingText(line)}</h2>`);
      continue;
    }
    const legMarker = /^<b>Leg (\d+)(?: · ROT #(\d{1,5}))?<\/b>$/u.exec(line);
    if (legMarker !== null) {
      const legNumber = legMarker[1] ?? "";
      const rotation = legMarker[2];
      out.push(
        `<h3>${
          rotation === undefined
            ? `Leg ${legNumber}`
            : `Leg ${legNumber} · ROT #${rotation}`
        }</h3>`,
      );
      continue;
    }
    const confirmed = /^<b>Confirmed (REBET|PASSED)<\/b>(.*)$/u.exec(line);
    if (confirmed !== null) {
      const decision = confirmed[1] ?? "";
      const rest = (confirmed[2] ?? "").replace(/^\s*·\s*/u, "").trim();
      out.push(`<h3>Confirmed ${decision}</h3>`);
      if (rest !== "") {
        out.push(`<blockquote expandable>${rest}</blockquote>`);
      }
      continue;
    }
    if (line.startsWith("<b>Risk:</b>")) {
      out.push(riskToWinTableRichHtml(row));
      continue;
    }
    if (line.startsWith("Placed: ")) {
      const placed = Bun.escapeHTML(row.insertedAt).replace(/\.\d+$/u, "");
      const unix = parseInsertedAtUnixSeconds(row.insertedAt);
      const placedHtml =
        unix === null
          ? `<b>Placed:</b> ${placed}`
          : `<b>Placed:</b> <tg-time unix="${unix}" format="wDT">${placed}</tg-time>`;
      out.push(
        `<details><summary>${auditSummaryRichHtml(row)}</summary><p>${placedHtml}</p></details>`,
      );
      continue;
    }
    if (
      line.startsWith("Channel: ") ||
      line.startsWith("Agent: ") ||
      line.startsWith("VIP: ")
    ) {
      const footer = line.split(" · ").map(metaPartRichHtml).join(" · ");
      out.push(`<footer>${footer}</footer>`);
      continue;
    }
    if (identityFooter !== "" && line === identityFooter) {
      out.push(`<footer>${line}</footer>`);
      continue;
    }
    out.push(`<p>${line}</p>`);
  }
  return out.join("");
}

/**
 * The same card as {@link formatTickerRowHtml}, with the ingestion-channel
 * name painted from `design/tokens.toml` (via the generated channel registry).
 * A non-empty `NO_COLOR` leaves the channel name uncolored.
 */
export function formatParlayTicketCard(
  row: F402TickerRow,
  options?: {
    readonly confirmation?: TickerConfirmation;
    readonly env?: Record<string, string | undefined>;
    readonly boardIndex?: MatchupBoardIndex;
  },
): string {
  const env = options?.env ?? Bun.env;
  const lines = ticketCardLines(
    row,
    options?.confirmation,
    options?.boardIndex,
  ).map((line) => {
    const match = /^<b>Channel:<\/b> (.+)$/u.exec(line);
    if (match === null) return line;
    const label = match[1] ?? "";
    return fieldLine("Channel", paintChannel(label, env));
  });
  return clipTickerHtml(lines.join("\n"));
}

/** Telegram numeric chat ids: users positive, groups/channels negative. `@names` are rejected. */
export const TELEGRAM_CHAT_ID_PATTERN = /^-?\d{1,20}$/;

export function isValidTelegramChatId(chatId: string): boolean {
  return TELEGRAM_CHAT_ID_PATTERN.test(chatId.trim());
}

/**
 * Exponential backoff before the next session-refresh (login) attempt:
 * 0 failures → now, then 30s, 60s, 120s, … capped at 30 minutes. A dead session must
 * never turn into a login-attempt loop against the portal (see the 2026-11-28 incident
 * in docs/runbooks/f402_session_refresh.md).
 */
export function sessionRefreshBackoffMs(consecutiveFailures: number): number {
  if (!Number.isSafeInteger(consecutiveFailures) || consecutiveFailures <= 0) {
    return 0;
  }
  return Math.min(30_000 * 2 ** (consecutiveFailures - 1), 1_800_000);
}

/**
 * Coalesces repeated identical error log lines. A poller whose session is dead
 * would otherwise emit the same line every poll (every 5s, unbounded) into the
 * stderr log; instead the first occurrence logs, repeats are counted silently,
 * and one summary line is emitted when the error changes, clears, or the
 * process ends. Pure and clock-free so the daemon loop stays trivially testable
 * at this seam.
 */
export class RepeatedLogCoalescer {
  #lastKey: string | null = null;
  #suppressed = 0;

  get suppressedCount(): number {
    return this.#suppressed;
  }

  /** Lines to emit for this occurrence (summary first, then the new line); repeats emit nothing. */
  record(key: string): readonly string[] {
    if (key === this.#lastKey) {
      this.#suppressed += 1;
      return [];
    }
    const lines: string[] = [];
    if (this.#lastKey !== null && this.#suppressed > 0) {
      lines.push(summaryLine(this.#suppressed));
    }
    this.#lastKey = key;
    this.#suppressed = 0;
    lines.push(key);
    return lines;
  }

  /** End the current streak (recovery or shutdown): emit any pending summary and reset. */
  clear(): readonly string[] {
    const lines =
      this.#lastKey !== null && this.#suppressed > 0
        ? [summaryLine(this.#suppressed)]
        : [];
    this.#lastKey = null;
    this.#suppressed = 0;
    return lines;
  }
}

function summaryLine(suppressed: number): string {
  return `(previous error repeated ${suppressed} time${suppressed === 1 ? "" : "s"} suppressed)`;
}

export interface SessionBackoffProbeDeps<S> {
  /** Current cached session, or `null` when none exists. */
  readonly readSession: () => S | null;
  /** Mint a fresh session (a portal login in production); throws on failure. */
  readonly refreshSession: () => Promise<S>;
  /** One ticker read with the given session. */
  readonly runProbe: (session: S, wagerNumber: string) => Promise<F402Probe>;
  /** Drop any transport state bound to the old session; called after a refresh on a 401. */
  readonly resetTransport?: () => Promise<void>;
  /** Clock seam for tests; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Drain-visible result for a transport-layer fault; sends nothing, advances nothing. */
function transportFaultProbeResult(error: unknown, nowMs: number): F402Probe {
  return {
    endpoint: "transport-fault",
    httpStatus: 0,
    rows: 0,
    fields: [],
    ticks: [],
    durationMs: 0,
    fetchedAtIso: new Date(nowMs).toISOString(),
    error:
      error instanceof Error
        ? `transport: ${error.message}`
        : `transport: ${String(error)}`,
  };
}

/** Drain-visible result while a session refresh is backing off; sends nothing, advances nothing. */
function sessionBackoffProbeResult(nowMs: number): F402Probe {
  return {
    endpoint: "session-refresh-backoff",
    httpStatus: 401,
    rows: 0,
    fields: [],
    ticks: [],
    durationMs: 0,
    fetchedAtIso: new Date(nowMs).toISOString(),
    error: "unauthorized: session refresh backing off",
  };
}

/**
 * Session-aware ticker probe with login backoff, extracted from the daemon so the
 * state machine is unit-testable. Two failure streaks back off independently:
 * refresh *attempts* that throw, and refreshes that succeed while the ticker still
 * rejects the new session with 401 — the second streak is what stops a
 * login-per-poll loop when the portal keeps rejecting a freshly minted session.
 * A failed refresh is reported as an `unauthorized` probe result (never thrown), so
 * a long-lived caller's in-memory schedule survives instead of crash-looping.
 */
/**
 * Annotate a 401/403 probe result with its HTTP status. The probe layer
 * collapses both to `error: "unauthorized"` (load-bearing for the equality
 * checks inside `SessionBackoffProbe`); the status is preserved here, at
 * the boundary callers log, so 401 vs 403 stays diagnosable.
 */
function unauthorizedWithStatus(result: F402Probe): F402Probe {
  if (result.error !== "unauthorized") return result;
  return { ...result, error: `unauthorized (HTTP ${result.httpStatus})` };
}

type RefreshOutcome<S> =
  | { readonly kind: "session"; readonly session: S }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "backoff" };

export class SessionBackoffProbe<S> {
  readonly #deps: SessionBackoffProbeDeps<S>;
  #refreshFailures = 0;
  #unauthorizedStreak = 0;
  #nextRefreshAtMs = 0;

  constructor(deps: SessionBackoffProbeDeps<S>) {
    this.#deps = deps;
  }

  get refreshFailures(): number {
    return this.#refreshFailures;
  }

  get unauthorizedStreak(): number {
    return this.#unauthorizedStreak;
  }

  get nextRefreshAtMs(): number {
    return this.#nextRefreshAtMs;
  }

  async probe(wagerNumber: string): Promise<F402Probe> {
    const session = this.#deps.readSession();
    if (session === null) {
      const outcome = await this.#refreshOutcome();
      if (outcome.kind === "failed") {
        return {
          ...sessionBackoffProbeResult(this.#now()),
          error: `unauthorized: session refresh failed: ${outcome.reason}`,
        };
      }
      if (outcome.kind === "backoff") {
        return sessionBackoffProbeResult(this.#now());
      }
      const first = await this.#deps.runProbe(outcome.session, wagerNumber);
      if (first.error === "unauthorized") {
        this.#noteUnauthorizedAfterRefresh();
      } else {
        this.#unauthorizedStreak = 0;
      }
      return unauthorizedWithStatus(first);
    }

    // Inside a failure backoff window, do not touch the network at all:
    // previously every poll still made a live run (only the *refresh* was
    // backed off), hammering a rejecting portal at poll cadence
    // indefinitely. The synthetic result fails closed exactly like a real
    // unauthorized; the next real attempt happens when the window passes.
    if (
      (this.#unauthorizedStreak > 0 || this.#refreshFailures > 0) &&
      this.#now() < this.#nextRefreshAtMs
    ) {
      return sessionBackoffProbeResult(this.#now());
    }

    let first: F402Probe;
    try {
      first = await this.#deps.runProbe(session, wagerNumber);
    } catch (error) {
      // Transport faults (create/teardown failures) surface as drain errors,
      // never as thrown exceptions: a long-lived caller's loop must survive
      // a transient fault instead of dying and re-baselining on restart.
      return transportFaultProbeResult(error, this.#now());
    }
    if (first.error !== "unauthorized") {
      this.#unauthorizedStreak = 0;
      return first;
    }
    const outcome = await this.#refreshOutcome();
    if (outcome.kind === "failed") {
      return {
        ...first,
        error: `unauthorized (HTTP ${first.httpStatus}): session refresh failed: ${outcome.reason}`,
      };
    }
    if (outcome.kind === "backoff") return unauthorizedWithStatus(first);
    try {
      await this.#deps.resetTransport?.();
    } catch (error) {
      return transportFaultProbeResult(error, this.#now());
    }
    let second: F402Probe;
    try {
      second = await this.#deps.runProbe(outcome.session, wagerNumber);
    } catch (error) {
      return transportFaultProbeResult(error, this.#now());
    }
    if (second.error === "unauthorized") {
      this.#noteUnauthorizedAfterRefresh();
    } else {
      this.#unauthorizedStreak = 0;
    }
    return unauthorizedWithStatus(second);
  }

  /**
   * One refresh attempt per backoff window. A failed attempt reports its
   * reason (never swallowed): the caller surfaces it in the probe result so
   * a permanently misconfigured refresh (e.g. the live-login gate) is
   * diagnosable from logs instead of masquerading as a portal rejection.
   */
  async #refreshOutcome(): Promise<RefreshOutcome<S>> {
    if (this.#now() < this.#nextRefreshAtMs) return { kind: "backoff" };
    try {
      const session = await this.#deps.refreshSession();
      this.#refreshFailures = 0;
      return { kind: "session", session };
    } catch (error) {
      this.#refreshFailures += 1;
      this.#schedule(this.#refreshFailures);
      return {
        kind: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** A refresh succeeded but the ticker still rejected it: back off the *next* refresh. */
  #noteUnauthorizedAfterRefresh(): void {
    this.#unauthorizedStreak += 1;
    this.#schedule(this.#unauthorizedStreak);
  }

  #schedule(consecutiveFailures: number): void {
    const until = this.#now() + sessionRefreshBackoffMs(consecutiveFailures);
    if (until > this.#nextRefreshAtMs) this.#nextRefreshAtMs = until;
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }
}

/**
 * Failure taxonomy for one Telegram send. `transport` means the request never got a
 * Telegram answer (network/timeout) — every remaining send in a batch would fail the
 * same way, so the poller stops the batch. `content` means Telegram answered and
 * rejected this message; only this row is skipped. The poller must not have to guess
 * this from free-form error strings.
 */
export type TelegramFailureClass =
  | "rate_limited"
  | "not_configured"
  | "invalid_chat_id"
  | "transport"
  | "thread_not_found"
  | "content";

export interface TelegramSendResult {
  readonly ok: boolean;
  readonly messageId?: number;
  /** Telegram `description` or a local failure class; never carries the bot token. */
  readonly error?: string;
  readonly retryAfterSec?: number;
  /** Set on every failure the real sender produces; absent only in injected test doubles. */
  readonly failureClass?: TelegramFailureClass;
  /** True when the rich message was rejected and the HTML fallback succeeded. */
  readonly richFallback?: true;
}

export interface TelegramSendOptions {
  readonly botToken: string;
  readonly chatId: string;
  readonly fetchFn?: typeof fetch;
  readonly apiBaseUrl?: string;
  /** Present on an unconfirmed card. Omitted once the card is confirmed. */
  readonly replyMarkup?: TickerReplyMarkup | undefined;
  /** Rich-block message for Bot API 10.x `sendRichMessage`; falls back to `text` HTML. */
  readonly richMessage?: InputRichMessage | undefined;
  /** Rich-HTML payload (`InputRichMessage.html`) used when the blocks payload is rejected. */
  readonly richHtml?: string | undefined;
  /** Legacy HTML fallback used only when rich delivery is unavailable or locally invalid. */
  readonly fallbackText?: string | undefined;
  /** Optional daemon logger for the one-time capability latch line. */
  readonly log?: ((line: string) => void) | undefined;
  /** Forum topic to post into. Omit/null for General topic or non-forum chats
   * (explicit thread 1 for General is rejected by Telegram — omit instead). */
  readonly messageThreadId?: number | null | undefined;
  /** Reply threading (reminders reply to the original card message). */
  readonly replyParameters?:
    { readonly messageId: number; readonly chatId?: string } | undefined;
}

/**
 * Validates a Telegram API base URL. The bot token travels in the URL path, so a
 * plaintext `http://` base would send it in the clear to any host (or any
 * network observer): only `https://` is accepted, with `http://` allowed solely
 * for loopback test doubles. Userinfo, backslashes, and query/fragment parts
 * are rejected outright. Returns the normalized base (never the caller's raw
 * spelling), or `null` when the URL is unusable — callers fail closed without
 * making a request.
 */
export function resolveTelegramApiBase(
  apiBaseUrl: string | undefined,
): string | null {
  const raw = (apiBaseUrl ?? "https://api.telegram.org").trim();
  // A literal backslash is a path separator to WHATWG parsers but means
  // something else to many humans and proxies; reject it rather than depend
  // on every downstream parser sharing the same reading.
  if (raw.includes("\\")) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // ignore: an unparseable base URL is an invalid base; null makes callers fail closed
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  // A query/fragment in the base would smuggle `?x=1` into the middle of the
  // request URL (`…?x=1/bot<token>/…`); reject it here instead of failing later
  // as a confusing content error.
  if (url.search !== "" || url.hash !== "") return null;
  if (!LoopbackAddress.isValidPort(url.port)) return null;
  // The one fail-closed loopback policy (lib/loopback.ts): accepts localhost,
  // the 127.0.0.0/8 family, ::1 in both spellings, IPv4-mapped loopback, and
  // one trailing DNS root dot.
  const loopback = LoopbackAddress.isHostname(url.hostname);
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) {
    // Return the normalized href (scheme/host lowercased, IPv6 compressed,
    // default port dropped), never the caller's raw spelling, so the string
    // that goes on the wire is the string that was validated.
    return url.href.replace(/\/+$/, "");
  }
  return null;
}

type InternalTelegramSendResult = TelegramSendResult & {
  readonly httpStatus?: number;
};

function stripTelegramHttpStatus(
  result: InternalTelegramSendResult,
): TelegramSendResult {
  if (result.httpStatus === undefined) return result;
  const { httpStatus, ...rest } = result;
  void httpStatus;
  return rest;
}

/**
 * One Telegram send to the dedicated bot. Uses Bot API `sendRichMessage` when
 * `options.richMessage` is present: first as `blocks`, then on a content-invalid
 * rejection as `html` (`InputRichMessage.html`), and only then as legacy
 * `sendMessage` HTML. A method-not-found response latches rich sends off
 * process-wide so later cards go straight to legacy HTML. Respects 429
 * `retry_after`; never logs the token.
 */
export async function sendTickerTelegramMessage(
  text: string,
  options: TelegramSendOptions,
): Promise<TelegramSendResult> {
  const botToken = options.botToken.trim();
  const chatId = options.chatId.trim();
  if (botToken === "" || chatId === "") {
    return {
      ok: false,
      error: "telegram_not_configured",
      failureClass: "not_configured",
    };
  }
  if (!isValidTelegramChatId(chatId)) {
    return {
      ok: false,
      error: "invalid_chat_id",
      failureClass: "invalid_chat_id",
    };
  }
  const base = resolveTelegramApiBase(options.apiBaseUrl);
  if (base === null) {
    return {
      ok: false,
      error: "invalid_api_base_url",
      failureClass: "not_configured",
    };
  }
  const fetcher = options.fetchFn ?? fetch;
  const threadParams =
    options.messageThreadId !== null && options.messageThreadId !== undefined
      ? { message_thread_id: options.messageThreadId }
      : {};
  const replyParams =
    options.replyParameters !== undefined
      ? {
          reply_parameters: {
            message_id: options.replyParameters.messageId,
            ...(options.replyParameters.chatId !== undefined
              ? { chat_id: options.replyParameters.chatId }
              : {}),
          },
        }
      : {};
  const post = async (
    method: string,
    payload: Record<string, unknown>,
  ): Promise<InternalTelegramSendResult> => {
    try {
      const res = await fetcher(`${base}/bot${botToken}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (res.status === 429) {
        let retryAfterSec = 5;
        try {
          const body = (await res.json()) as {
            parameters?: { retry_after?: number };
          };
          if (typeof body.parameters?.retry_after === "number") {
            retryAfterSec = Math.min(
              3600,
              Math.max(1, body.parameters.retry_after),
            );
          }
        } catch {
          // ignore: unreadable 429 body keeps the default 5s backoff above
        }
        return {
          ok: false,
          error: "rate_limited",
          retryAfterSec,
          failureClass: "rate_limited",
          httpStatus: res.status,
        };
      }
      if (!res.ok) {
        let description = `HTTP ${res.status}`;
        try {
          const body = (await res.json()) as { description?: string };
          if (typeof body.description === "string")
            description = body.description;
        } catch {
          // ignore: unreadable error body keeps the HTTP-status description above
        }
        return {
          ok: false,
          error: scrubSenderError(description),
          failureClass: description
            .toLowerCase()
            .includes("message thread not found")
            ? "thread_not_found"
            : "content",
          httpStatus: res.status,
        };
      }
      const body = (await res.json()) as {
        ok?: boolean;
        result?: { message_id?: number };
        description?: string;
      };
      if (!body.ok) {
        return {
          ok: false,
          error: scrubSenderError(body.description ?? "telegram_send_failed"),
          failureClass: "content",
          httpStatus: res.status,
        };
      }
      return {
        ok: true,
        ...(typeof body.result?.message_id === "number"
          ? { messageId: body.result.message_id }
          : {}),
      };
    } catch (error) {
      return {
        ok: false,
        // Scrubbed: a fetch error may embed the token-bearing request URL, and
        // this string reaches daemon logs (see TelegramSendResult contract).
        error: scrubSenderError(
          error instanceof Error ? error.message : String(error),
        ),
        failureClass: "transport",
      };
    }
  };
  const markup =
    options.replyMarkup === undefined
      ? {}
      : { reply_markup: options.replyMarkup };
  const sendLegacyHtml = async (
    fallback: string,
    markRichFallback: boolean,
  ): Promise<InternalTelegramSendResult> => {
    if (fallback === "") {
      return {
        ok: false,
        error: "rich_message_rejected",
        failureClass: "content",
      };
    }
    const result = await post("sendMessage", {
      chat_id: chatId,
      text: fallback,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...threadParams,
      ...replyParams,
      ...markup,
    });
    return markRichFallback && result.ok
      ? { ...result, richFallback: true }
      : result;
  };
  if (options.richMessage !== undefined && tickerRichCapability.available) {
    let tryRichHtml = false;
    const validation = validateInputRichMessage(options.richMessage);
    if (validation.ok) {
      const rich = await post("sendRichMessage", {
        chat_id: chatId,
        rich_message: options.richMessage,
        ...threadParams,
        ...replyParams,
        ...markup,
      });
      if (rich.ok) return stripTelegramHttpStatus(rich);
      if (isTelegramMethodNotFound(rich.error, rich.httpStatus)) {
        tickerRichCapability.latchOff(
          "sendRichMessage_method_not_found",
          options.log,
        );
        return stripTelegramHttpStatus(
          await sendLegacyHtml(options.fallbackText ?? text, false),
        );
      }
      if (
        rich.failureClass !== "content" ||
        !isRichPayloadRejection(rich.error, rich.httpStatus)
      ) {
        return stripTelegramHttpStatus(rich);
      }
      tryRichHtml = true;
    } else {
      tryRichHtml = true;
    }
    if (
      tryRichHtml &&
      options.richHtml !== undefined &&
      validateInputRichMessage({ html: options.richHtml }).ok
    ) {
      const rich = await post("sendRichMessage", {
        chat_id: chatId,
        rich_message: { html: options.richHtml },
        ...threadParams,
        ...replyParams,
        ...markup,
      });
      if (rich.ok) {
        return stripTelegramHttpStatus({ ...rich, richFallback: true });
      }
      if (isTelegramMethodNotFound(rich.error, rich.httpStatus)) {
        tickerRichCapability.latchOff(
          "sendRichMessage_method_not_found",
          options.log,
        );
        return stripTelegramHttpStatus(
          await sendLegacyHtml(options.fallbackText ?? text, false),
        );
      }
      // Content-invalid rich HTML stays in the rich path; only a method-level
      // rejection falls back to legacy text.
      return stripTelegramHttpStatus(rich);
    }
    return stripTelegramHttpStatus(
      await sendLegacyHtml(options.fallbackText ?? text, true),
    );
  }
  return stripTelegramHttpStatus(
    await post("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...threadParams,
      ...replyParams,
      ...markup,
    }),
  );
}

/**
 * Removes the inline keyboard from an earlier copy of a card after a repeat
 * alert supersedes it. Best-effort: returns false on any transport/content
 * failure so the caller can keep the reminder flow moving. Never throws.
 */
export async function clearTickerMessageKeyboard(options: {
  readonly botToken: string;
  readonly chatId: string;
  readonly messageId: number;
  readonly fetchFn?: typeof fetch;
  readonly apiBaseUrl?: string;
}): Promise<boolean> {
  const botToken = options.botToken.trim();
  const chatId = options.chatId.trim();
  if (
    botToken === "" ||
    !isValidTelegramChatId(chatId) ||
    !Number.isSafeInteger(options.messageId)
  ) {
    return false;
  }
  const base = resolveTelegramApiBase(options.apiBaseUrl);
  if (base === null) return false;
  const result = await postTelegram(
    options.fetchFn ?? fetch,
    base,
    botToken,
    "editMessageReplyMarkup",
    {
      chat_id: chatId,
      message_id: options.messageId,
      reply_markup: { inline_keyboard: [] },
    },
  );
  return result.ok;
}

/**
 * Create a forum topic. Returns the thread id from the ForumTopic result —
 * the only record of a bot-created topic (no list method, no self-echo).
 * Network/timeout failures return ok:false with no httpStatus so callers
 * can classify the outcome as uncertain (never blindly retry a create).
 */
export async function createTickerForumTopic(options: {
  readonly botToken: string;
  readonly chatId: string;
  readonly name: string;
  readonly iconColor?: number | null | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<
  | { readonly ok: true; readonly threadId: number }
  | {
      readonly ok: false;
      readonly httpStatus?: number;
      readonly description?: string;
    }
> {
  const botToken = options.botToken.trim();
  const chatId = options.chatId.trim();
  if (botToken === "" || !isValidTelegramChatId(chatId)) {
    return { ok: false, description: "telegram_not_configured" };
  }
  const base = resolveTelegramApiBase(options.apiBaseUrl);
  if (base === null) return { ok: false, description: "invalid_api_base_url" };
  const fetcher = options.fetchFn ?? fetch;
  try {
    const res = await fetcher(`${base}/bot${botToken}/createForumTopic`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        name: options.name,
        ...(options.iconColor !== null && options.iconColor !== undefined
          ? { icon_color: options.iconColor }
          : {}),
      }),
      signal: options.signal ?? AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const payload: unknown = await res.json().catch(() => null);
    if (
      isRecord(payload) &&
      payload.ok === true &&
      res.ok &&
      isRecord(payload.result)
    ) {
      const threadId = payload.result.message_thread_id;
      if (typeof threadId === "number" && Number.isSafeInteger(threadId)) {
        return { ok: true, threadId };
      }
      return {
        ok: false,
        httpStatus: res.status,
        description: "missing message_thread_id in result",
      };
    }
    const description =
      isRecord(payload) && typeof payload.description === "string"
        ? payload.description
        : `HTTP ${res.status}`;
    return {
      ok: false,
      httpStatus: res.status,
      description: scrubSenderError(description),
    };
  } catch (error) {
    return {
      ok: false,
      description: scrubSenderError(
        error instanceof Error ? error.message : String(error),
      ),
    };
  }
}

/** Shared close/reopen call: POST {method} with chat_id + message_thread_id. */
async function callTopicLifecycle(
  method: "closeForumTopic" | "reopenForumTopic",
  options: {
    readonly botToken: string;
    readonly chatId: string;
    readonly threadId: number;
    readonly fetchFn?: typeof fetch | undefined;
    readonly apiBaseUrl?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly httpStatus?: number;
      readonly description?: string;
    }
> {
  const botToken = options.botToken.trim();
  const chatId = options.chatId.trim();
  if (
    botToken === "" ||
    !isValidTelegramChatId(chatId) ||
    !Number.isSafeInteger(options.threadId) ||
    options.threadId <= 0
  ) {
    return { ok: false, description: "telegram_not_configured" };
  }
  const base = resolveTelegramApiBase(options.apiBaseUrl);
  if (base === null) return { ok: false, description: "invalid_api_base_url" };
  const fetcher = options.fetchFn ?? fetch;
  try {
    const res = await fetcher(`${base}/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        message_thread_id: options.threadId,
      }),
      signal: options.signal ?? AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const payload: unknown = await res.json().catch(() => null);
    if (isRecord(payload) && payload.ok === true && res.ok) return { ok: true };
    const description =
      isRecord(payload) && typeof payload.description === "string"
        ? payload.description
        : `HTTP ${res.status}`;
    return {
      ok: false,
      httpStatus: res.status,
      description: scrubSenderError(description),
    };
  } catch (error) {
    return {
      ok: false,
      description: scrubSenderError(
        error instanceof Error ? error.message : String(error),
      ),
    };
  }
}

export function closeTickerForumTopic(options: {
  readonly botToken: string;
  readonly chatId: string;
  readonly threadId: number;
  readonly fetchFn?: typeof fetch | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}) {
  return callTopicLifecycle("closeForumTopic", options);
}

export function reopenTickerForumTopic(options: {
  readonly botToken: string;
  readonly chatId: string;
  readonly threadId: number;
  readonly fetchFn?: typeof fetch | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}) {
  return callTopicLifecycle("reopenForumTopic", options);
}

/** Frozen delivery destination of a card. threadId null = DM or General (omit). */
export interface TickerCardDest {
  readonly chatId: string;
  readonly threadId: number | null;
  readonly routeKey: string;
}

export interface OpenTickerCard {
  readonly messageId: number;
  readonly row: F402TickerRow;
  /** Frozen destination at send time; absent on legacy DM-only cards. */
  readonly dest?: TickerCardDest | undefined;
  /** Time the original alert for this bet was sent; starts response-time tracking. */
  readonly firstNotifiedAtMs?: number;
  /** Last time the original alert or a repeat for this card was sent. */
  readonly lastNotifiedAtMs?: number;
  /** Number of repeat alerts sent for this card so far. */
  readonly reminderCount?: number;
  /** Cadence used for the latest repeat, so confirmed edits keep the banner text. */
  readonly reminderIntervalMs?: number;
}

export interface DueTickerReminder {
  readonly wagerNumber: string;
  readonly card: OpenTickerCard;
}

/**
 * Unacknowledged open cards whose login is in `repeatLogins` and whose last
 * notification is at least `intervalMs` old. Ordered by message id so repeats
 * are deterministic. Empty repeat logins disable reminders.
 */
export function dueTickerReminders(
  cards: ReadonlyMap<string, OpenTickerCard>,
  repeatLogins: readonly string[],
  nowMs: number,
  intervalMs: number,
): readonly DueTickerReminder[] {
  if (!Number.isFinite(nowMs)) {
    throw new Error(`invalid reminder clock ${String(nowMs)}`);
  }
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`invalid reminder interval ${String(intervalMs)}`);
  }
  if (repeatLogins.length === 0) return [];
  const repeat = new Set(
    repeatLogins.map((login) => login.trim().toUpperCase()),
  );
  const due: DueTickerReminder[] = [];
  for (const [wagerNumber, card] of cards) {
    if (!canConfirmTickerWager(wagerNumber)) continue;
    if (!repeat.has(card.row.login.trim().toUpperCase())) continue;
    const last = card.lastNotifiedAtMs;
    if (last === undefined || nowMs - last < intervalMs) continue;
    due.push({ wagerNumber, card });
  }
  due.sort((a, b) => {
    if (a.card.messageId !== b.card.messageId) {
      return a.card.messageId - b.card.messageId;
    }
    return a.wagerNumber < b.wagerNumber
      ? -1
      : a.wagerNumber > b.wagerNumber
        ? 1
        : 0;
  });
  return due;
}

export interface TickerReminderContext {
  readonly wagerNumber: string;
  readonly attempt: number;
  readonly dedupeKey: string;
}

export interface TickerReminderBatchOptions {
  readonly cards: Map<string, OpenTickerCard>;
  readonly repeatLogins: readonly string[];
  readonly intervalMs: number;
  readonly boardIndex?: MatchupBoardIndex;
  readonly nicknames?: TickerNicknameMap;
  readonly now: () => number;
  readonly send: (
    html: string,
    replyMarkup: TickerReplyMarkup | null,
    richMessage: InputRichMessage,
    richHtml: string,
    context: TickerReminderContext,
  ) => Promise<TelegramSendResult>;
  readonly clearKeyboard?: (
    messageId: number,
    wagerNumber: string,
  ) => Promise<boolean>;
  readonly persist?: () => Promise<void>;
  readonly log?: (line: string) => void;
  readonly maxPerRun?: number;
  readonly isStopping?: () => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface TickerReminderBatchSummary {
  readonly sent: number;
  readonly failed: number;
  readonly skipped: number;
  readonly stopped: boolean;
}

/**
 * Sends one repeat batch for due unacknowledged cards. State is updated and
 * persisted as soon as a repeat is accepted, before the superseded card's
 * keyboard is cleared, so a slow cleanup cannot lose the new live message id.
 * A content failure skips only that card; transport/rate-limit/auth failures
 * stop the batch (sleeping out `retry_after`) so an outage never burns the
 * rate budget or stalls the poll loop on every due card. Bounded by
 * `maxPerRun` (`TELEGRAM_TICKER_MAX_REMINDERS_PER_RUN` by default).
 */
export async function runTickerReminderBatch(
  options: TickerReminderBatchOptions,
): Promise<TickerReminderBatchSummary> {
  const maxPerRun = options.maxPerRun ?? TELEGRAM_TICKER_MAX_REMINDERS_PER_RUN;
  if (!Number.isSafeInteger(maxPerRun) || maxPerRun <= 0) {
    throw new Error(`invalid reminder batch cap ${String(maxPerRun)}`);
  }
  const cycleNowMs = options.now();
  const due = dueTickerReminders(
    options.cards,
    options.repeatLogins,
    cycleNowMs,
    options.intervalMs,
  );
  const batch = due.slice(0, maxPerRun);
  let sent = 0;
  let failed = 0;
  let stopped = false;
  for (const { wagerNumber, card } of batch) {
    if (options.isStopping?.() === true) {
      stopped = true;
      break;
    }
    if (!options.cards.has(wagerNumber)) continue;
    const attempt = (card.reminderCount ?? 0) + 1;
    const replyMarkup = tickerConfirmationKeyboard(card.row.wagerNumber);
    const waitingMs =
      card.firstNotifiedAtMs === undefined
        ? undefined
        : Math.max(0, cycleNowMs - card.firstNotifiedAtMs);
    const display: TickerReminderDisplay = {
      attempt,
      intervalMs: options.intervalMs,
      ...(waitingMs === undefined ? {} : { waitingMs }),
    };
    const html = formatTickerReminderHtml(
      card.row,
      display,
      options.boardIndex,
      options.nicknames,
    );
    const richMessage = formatTickerRowRichMessage(card.row, {
      ...(options.boardIndex === undefined
        ? {}
        : { boardIndex: options.boardIndex }),
      ...(options.nicknames === undefined
        ? {}
        : { nicknames: options.nicknames }),
      reminder: display,
    });
    const richHtml = formatTickerRowRichHtml(card.row, {
      ...(options.boardIndex === undefined
        ? {}
        : { boardIndex: options.boardIndex }),
      ...(options.nicknames === undefined
        ? {}
        : { nicknames: options.nicknames }),
      reminder: display,
    });
    let result: TelegramSendResult;
    try {
      result = await options.send(html, replyMarkup, richMessage, richHtml, {
        wagerNumber,
        attempt,
        dedupeKey: `reminder:${wagerNumber}:${attempt}:v1`,
      });
    } catch (error) {
      result = {
        ok: false,
        error: scrubSenderError(
          error instanceof Error ? error.message : String(error),
        ),
        failureClass: "transport",
      };
    }
    const attemptedAtMs = options.now();
    if (
      result.ok &&
      result.messageId !== undefined &&
      replyMarkup !== null &&
      Number.isSafeInteger(result.messageId)
    ) {
      options.cards.set(wagerNumber, {
        ...card,
        messageId: result.messageId,
        lastNotifiedAtMs: attemptedAtMs,
        reminderCount: attempt,
        reminderIntervalMs: options.intervalMs,
      });
      if (options.persist !== undefined) {
        try {
          await options.persist();
        } catch {
          // The in-memory card remains live until this process exits.
        }
      }
      if (options.clearKeyboard !== undefined) {
        try {
          await options.clearKeyboard(card.messageId, wagerNumber);
        } catch {
          // Best effort: the state already points at the newest copy, so a
          // stale button on the old message answers "no longer open".
        }
      }
      sent += 1;
      options.log?.(
        `reminder=${attempt} login=${card.row.login} wager=${wagerNumber} messageId=${result.messageId}`,
      );
      continue;
    }
    options.cards.set(wagerNumber, {
      ...card,
      lastNotifiedAtMs: attemptedAtMs,
    });
    if (options.persist !== undefined) {
      try {
        await options.persist();
      } catch {
        // Best effort: the in-memory timestamp still throttles retries.
      }
    }
    failed += 1;
    const errorText = scrubSenderError(result.error ?? "telegram_send_failed");
    options.log?.(
      `reminder failed login=${card.row.login} wager=${wagerNumber} error=${errorText}`,
    );
    const fatal =
      result.failureClass === "transport" ||
      result.failureClass === "rate_limited" ||
      result.failureClass === "not_configured" ||
      result.failureClass === "invalid_chat_id" ||
      result.retryAfterSec !== undefined ||
      result.error === "rate_limited" ||
      result.error === "telegram_not_configured" ||
      result.error === "invalid_chat_id";
    if (fatal) {
      stopped = true;
      if (result.retryAfterSec !== undefined && options.sleep !== undefined) {
        await options.sleep(result.retryAfterSec * 1000);
      }
      break;
    }
  }
  return {
    sent,
    failed,
    skipped: Math.max(0, due.length - sent - failed),
    stopped,
  };
}

export type TickerConfirmationSource = "telegram" | "desk";

export interface ConfirmedTickerCard {
  readonly messageId: number;
  readonly decision: TickerConfirmation;
  readonly confirmedAt: string;
  readonly source: TickerConfirmationSource;
  readonly row: F402TickerRow;
  /** Original alert time, when tracked. */
  readonly firstNotifiedAtMs?: number;
  /** Time from the original alert to this Rebet/Pass decision. */
  readonly respondedInMs?: number;
  /** Frozen destination the card lived in; absent on legacy DM-only cards. */
  readonly dest?: TickerCardDest | undefined;
  /** Telegram user id that pressed the deciding tap, when source is telegram. */
  readonly decidedByUserId?: number | undefined;
}

function parseCardDest(value: unknown): TickerCardDest | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.chatId !== "string" || !isValidTelegramChatId(value.chatId))
    return undefined;
  if (typeof value.routeKey !== "string" || value.routeKey === "")
    return undefined;
  const threadId = value.threadId;
  if (
    threadId !== null &&
    !(
      typeof threadId === "number" &&
      Number.isSafeInteger(threadId) &&
      threadId > 0
    )
  ) {
    return undefined;
  }
  const thread = threadId === 1 ? null : threadId;
  return { chatId: value.chatId, threadId: thread, routeKey: value.routeKey };
}

export interface ConfirmIntent {
  readonly decision: TickerConfirmation;
  readonly requestedAt: string;
}

function isTickerConfirmation(value: unknown): value is TickerConfirmation {
  return value === "rebet" || value === "passed";
}

function isTickerConfirmationSource(
  value: unknown,
): value is TickerConfirmationSource {
  return value === "telegram" || value === "desk";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTickerRow(value: unknown): value is F402TickerRow {
  if (!isRecord(value)) return false;
  const strings = [
    "login",
    "customerId",
    "agentId",
    "agentLogin",
    "ticketWriter",
    "wagerNumber",
    "ticketNumber",
    "wagerType",
    "shortDesc",
    "insertedAt",
    "vip",
  ] as const;
  for (const key of strings) {
    if (typeof value[key] !== "string") return false;
  }
  for (const key of ["amountWagered", "toWinAmount", "volumeAmount"] as const) {
    const amount = value[key];
    if (amount !== null && typeof amount !== "number") return false;
  }
  return true;
}

/** JSON for the open-card file. Invalid entries are dropped on read. */
export function serializeOpenTickerCards(
  cards: ReadonlyMap<string, OpenTickerCard>,
): string {
  const payload: Record<string, OpenTickerCard> = {};
  for (const [wagerNumber, card] of cards) {
    if (!canConfirmTickerWager(wagerNumber)) continue;
    if (!Number.isSafeInteger(card.messageId)) continue;
    payload[wagerNumber] = card;
  }
  return `${JSON.stringify(payload)}\n`;
}

export function parseOpenTickerCards(
  text: string,
): Map<string, OpenTickerCard> {
  const cards = new Map<string, OpenTickerCard>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return cards;
  }
  if (!isRecord(parsed)) return cards;
  for (const [wagerNumber, value] of Object.entries(parsed)) {
    if (!canConfirmTickerWager(wagerNumber) || !isRecord(value)) continue;
    const messageId = value.messageId;
    if (typeof messageId !== "number" || !Number.isSafeInteger(messageId))
      continue;
    const row = value.row;
    if (!isTickerRow(row)) continue;
    const firstNotifiedAtMs = value.firstNotifiedAtMs;
    const lastNotifiedAtMs = value.lastNotifiedAtMs;
    const reminderCount = value.reminderCount;
    const reminderIntervalMs = value.reminderIntervalMs;
    const dest = parseCardDest(value.dest);
    cards.set(wagerNumber, {
      messageId,
      row,
      ...(dest !== undefined ? { dest } : {}),
      ...(typeof firstNotifiedAtMs === "number" &&
      Number.isSafeInteger(firstNotifiedAtMs) &&
      firstNotifiedAtMs >= 0
        ? { firstNotifiedAtMs }
        : {}),
      ...(typeof lastNotifiedAtMs === "number" &&
      Number.isSafeInteger(lastNotifiedAtMs) &&
      lastNotifiedAtMs >= 0
        ? { lastNotifiedAtMs }
        : {}),
      ...(typeof reminderCount === "number" &&
      Number.isSafeInteger(reminderCount) &&
      reminderCount >= 0
        ? { reminderCount }
        : {}),
      ...(typeof reminderIntervalMs === "number" &&
      Number.isSafeInteger(reminderIntervalMs) &&
      reminderIntervalMs > 0
        ? { reminderIntervalMs }
        : {}),
    });
  }
  return cards;
}

/** JSON for the confirmed-card ledger. Invalid entries are dropped; newest 500 kept. */
export function serializeConfirmedTickerCards(
  cards: ReadonlyMap<string, ConfirmedTickerCard>,
): string {
  const valid: [string, ConfirmedTickerCard][] = [];
  for (const [wagerNumber, card] of cards) {
    if (!canConfirmTickerWager(wagerNumber)) continue;
    if (!Number.isSafeInteger(card.messageId)) continue;
    if (!isTickerConfirmation(card.decision)) continue;
    if (!isTickerConfirmationSource(card.source)) continue;
    if (typeof card.confirmedAt !== "string") continue;
    if (!isTickerRow(card.row)) continue;
    valid.push([wagerNumber, card]);
  }
  let kept = valid;
  if (valid.length > 500) {
    const keep = new Set(
      [...valid]
        .sort((a, b) => {
          const aTime = Date.parse(a[1].confirmedAt);
          const bTime = Date.parse(b[1].confirmedAt);
          return (
            (Number.isNaN(bTime) ? 0 : bTime) -
            (Number.isNaN(aTime) ? 0 : aTime)
          );
        })
        .slice(0, 500)
        .map(([wagerNumber]) => wagerNumber),
    );
    kept = valid.filter(([wagerNumber]) => keep.has(wagerNumber));
  }
  const payload: Record<string, ConfirmedTickerCard> = {};
  for (const [wagerNumber, card] of kept) {
    payload[wagerNumber] = card;
  }
  return `${JSON.stringify(payload)}\n`;
}

export function parseConfirmedTickerCards(
  text: string,
): Map<string, ConfirmedTickerCard> {
  const cards = new Map<string, ConfirmedTickerCard>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return cards;
  }
  if (!isRecord(parsed)) return cards;
  for (const [wagerNumber, value] of Object.entries(parsed)) {
    if (!canConfirmTickerWager(wagerNumber) || !isRecord(value)) continue;
    const messageId = value.messageId;
    if (typeof messageId !== "number" || !Number.isSafeInteger(messageId))
      continue;
    if (!isTickerConfirmation(value.decision)) continue;
    if (!isTickerConfirmationSource(value.source)) continue;
    if (typeof value.confirmedAt !== "string") continue;
    if (!isTickerRow(value.row)) continue;
    const firstNotifiedAtMs = value.firstNotifiedAtMs;
    const respondedInMs = value.respondedInMs;
    cards.set(wagerNumber, {
      messageId,
      decision: value.decision,
      confirmedAt: value.confirmedAt,
      source: value.source,
      row: value.row,
      ...(typeof firstNotifiedAtMs === "number" &&
      Number.isSafeInteger(firstNotifiedAtMs) &&
      firstNotifiedAtMs >= 0
        ? { firstNotifiedAtMs }
        : {}),
      ...(typeof respondedInMs === "number" &&
      Number.isFinite(respondedInMs) &&
      respondedInMs >= 0
        ? { respondedInMs }
        : {}),
      ...(parseCardDest(value.dest) !== undefined
        ? { dest: parseCardDest(value.dest) }
        : {}),
      ...(typeof value.decidedByUserId === "number" &&
      Number.isSafeInteger(value.decidedByUserId) &&
      value.decidedByUserId > 0
        ? { decidedByUserId: value.decidedByUserId }
        : {}),
    });
  }
  return cards;
}

export function parseConfirmIntents(text: string): Map<string, ConfirmIntent> {
  const intents = new Map<string, ConfirmIntent>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return intents;
  }
  if (!isRecord(parsed)) return intents;
  for (const [wagerNumber, value] of Object.entries(parsed)) {
    if (!canConfirmTickerWager(wagerNumber) || !isRecord(value)) continue;
    if (!isTickerConfirmation(value.decision)) continue;
    if (typeof value.requestedAt !== "string") continue;
    intents.set(wagerNumber, {
      decision: value.decision,
      requestedAt: value.requestedAt,
    });
  }
  return intents;
}

export function serializeConfirmIntents(
  intents: ReadonlyMap<string, ConfirmIntent>,
): string {
  const payload: Record<string, ConfirmIntent> = {};
  for (const [wagerNumber, intent] of intents) {
    if (!canConfirmTickerWager(wagerNumber)) continue;
    if (!isTickerConfirmation(intent.decision)) continue;
    if (typeof intent.requestedAt !== "string") continue;
    payload[wagerNumber] = intent;
  }
  return `${JSON.stringify(payload)}\n`;
}

function confirmedReminderDisplay(
  card: OpenTickerCard,
  respondedInMs: number | null,
): TickerReminderDisplay | undefined {
  const attempt = card.reminderCount ?? 0;
  if (attempt <= 0) return undefined;
  return {
    attempt,
    intervalMs:
      card.reminderIntervalMs ?? TELEGRAM_TICKER_DEFAULT_REPEAT_INTERVAL_MS,
    ...(respondedInMs === null ? {} : { waitingMs: respondedInMs }),
    acknowledged: true,
  };
}

export async function editTickerCardMessage(options: {
  readonly fetcher: typeof fetch;
  readonly base: string;
  readonly botToken: string;
  readonly chatId: string;
  readonly messageId: number;
  readonly row: F402TickerRow;
  readonly confirmation: TickerConfirmation;
  readonly boardIndex?: MatchupBoardIndex;
  readonly respondedInMs: number | null;
  readonly reminder?: TickerReminderDisplay;
  readonly nicknames?: TickerNicknameMap;
  readonly log?: ((line: string) => void) | undefined;
}): Promise<{
  readonly ok: boolean;
  readonly failureClass?: string;
  readonly error?: string;
  readonly httpStatus?: number;
}> {
  const richOptions: TickerRichCardOptions = {
    confirmation: options.confirmation,
    ...(options.boardIndex === undefined
      ? {}
      : { boardIndex: options.boardIndex }),
    respondedInMs: options.respondedInMs,
    ...(options.reminder === undefined ? {} : { reminder: options.reminder }),
    ...(options.nicknames === undefined
      ? {}
      : { nicknames: options.nicknames }),
  };
  const editPayload = {
    chat_id: options.chatId,
    message_id: options.messageId,
    reply_markup: { inline_keyboard: [] },
  };
  const editRich = (richMessage: InputRichMessage) =>
    postTelegram(
      options.fetcher,
      options.base,
      options.botToken,
      "editMessageText",
      {
        ...editPayload,
        rich_message: richMessage,
      },
    );
  const editLegacyHtml = () =>
    postTelegram(
      options.fetcher,
      options.base,
      options.botToken,
      "editMessageText",
      {
        ...editPayload,
        text: formatTickerRowHtml(
          options.row,
          options.confirmation,
          options.boardIndex,
          options.respondedInMs,
          options.reminder,
          options.nicknames,
        ),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      },
    );
  if (tickerRichCapability.available) {
    const richMessage = formatTickerRowRichMessage(options.row, richOptions);
    const richHtml = formatTickerRowRichHtml(options.row, richOptions);
    let tryRichHtml = !validateInputRichMessage(richMessage).ok;
    if (!tryRichHtml) {
      const rich = await editRich(richMessage);
      if (rich.ok) return rich;
      if (isTelegramMethodNotFound(rich.error, rich.httpStatus)) {
        tickerRichCapability.latchOff(
          "editMessageText_method_not_found",
          options.log,
        );
        return editLegacyHtml();
      }
      if (
        rich.failureClass !== "content" ||
        !isRichPayloadRejection(rich.error, rich.httpStatus)
      ) {
        return rich;
      }
      tryRichHtml = true;
    }
    if (tryRichHtml && validateInputRichMessage({ html: richHtml }).ok) {
      const rich = await editRich({ html: richHtml });
      if (rich.ok) return rich;
      if (isTelegramMethodNotFound(rich.error, rich.httpStatus)) {
        tickerRichCapability.latchOff(
          "editMessageText_method_not_found",
          options.log,
        );
        return editLegacyHtml();
      }
      // Content-invalid or transient rich edits never fall back to legacy text:
      // only a method-level rejection does (handled above).
      return rich;
    }
    return {
      ok: false,
      error: "rich_message_rejected",
      failureClass: "content",
    };
  }
  return editLegacyHtml();
}

export interface ApplyTickerConfirmationsResult {
  readonly offset: number | undefined;
  readonly confirmed: number;
}

/**
 * Reads callback taps, and for a tap in the card's recorded destination
 * rewrites that card to `Confirmed REBET` or `Confirmed PASSED` and removes
 * the buttons. Other chats/threads/users are answered and ignored. The
 * open-card map loses a wager only after the edit succeeds. Message and
 * my_chat_member updates are routed to `onUpdate` (topic lifecycle,
 * membership) — the caller must persist the returned offset, because the
 * next poll's offset confirms everything below it, seen or not.
 */
export type TickerIngestedUpdate =
  | {
      readonly kind: "service_message";
      readonly updateId: number;
      readonly chatId: string;
      readonly threadId: number | null;
      readonly isTopicMessage: boolean;
      readonly messageId: number;
      readonly fromId: number | null;
      readonly forumTopicCreated?: {
        readonly name: string;
        readonly iconColor: number | null;
        readonly iconCustomEmojiId: string | null;
      };
      readonly forumTopicEdited?: {
        readonly name: string | null;
        readonly iconCustomEmojiId: string | null | undefined;
      };
      readonly forumTopicClosed?: boolean;
      readonly forumTopicReopened?: boolean;
      readonly replyToMessageId: number | null;
    }
  | {
      readonly kind: "chat_member";
      readonly updateId: number;
      readonly chatId: string;
      readonly fromId: number | null;
      readonly newStatus: string | null;
      readonly oldStatus: string | null;
    };

function normalizeTapThread(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 1 ? v : null;
}
export async function applyTickerConfirmations(options: {
  readonly botToken: string;
  readonly chatId: string;
  readonly cards: Map<string, OpenTickerCard>;
  readonly boardIndex?: MatchupBoardIndex;
  readonly nicknames?: TickerNicknameMap;
  readonly offset?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly now?: (() => number) | undefined;
  readonly log?: ((line: string) => void) | undefined;
  /** When non-empty, only these Telegram user ids may confirm a tap. */
  readonly operatorUserIds?: ReadonlySet<number> | undefined;
  /** Receives non-callback updates (service messages, membership changes). Isolated: handler errors never break tap flow. */
  readonly onUpdate?:
    ((event: TickerIngestedUpdate) => void | Promise<void>) | undefined;
  readonly onConfirmed?: (entry: {
    readonly wagerNumber: string;
    readonly messageId: number;
    readonly decision: TickerConfirmation;
    readonly row: F402TickerRow;
    readonly confirmedAtMs: number;
    readonly firstNotifiedAtMs?: number;
    readonly respondedInMs: number | null;
    readonly decidedByUserId: number | null;
    readonly dest: TickerCardDest | null;
  }) => void | Promise<void>;
}): Promise<ApplyTickerConfirmationsResult> {
  const botToken = options.botToken.trim();
  const chatId = options.chatId.trim();
  if (botToken === "" || !isValidTelegramChatId(chatId)) {
    return { offset: options.offset, confirmed: 0 };
  }
  const base = resolveTelegramApiBase(options.apiBaseUrl);
  if (base === null) return { offset: options.offset, confirmed: 0 };
  const fetcher = options.fetchFn ?? fetch;
  const nowMs = options.now ?? Date.now;
  const updates = await postTelegram(fetcher, base, botToken, "getUpdates", {
    timeout: 0,
    allowed_updates: ["callback_query", "message", "my_chat_member"],
    ...(options.offset === undefined ? {} : { offset: options.offset }),
  });
  if (!updates.ok || !Array.isArray(updates.result)) {
    return { offset: options.offset, confirmed: 0 };
  }
  let offset = options.offset;
  let confirmed = 0;
  for (const update of updates.result) {
    if (!isRecord(update)) continue;
    const updateId = update.update_id;
    if (typeof updateId === "number" && Number.isSafeInteger(updateId)) {
      offset = updateId + 1;
    }
    // Non-callback updates: route to the ingestor hook, never to tap logic.
    if (isRecord(update.message) && options.onUpdate !== undefined) {
      const m = update.message;
      const mChat = isRecord(m.chat) ? m.chat : null;
      const mFrom = isRecord(m.from) ? m.from : null;
      const created = isRecord(m.forum_topic_created)
        ? m.forum_topic_created
        : null;
      const edited = isRecord(m.forum_topic_edited)
        ? m.forum_topic_edited
        : null;
      const replyTo = isRecord(m.reply_to_message) ? m.reply_to_message : null;
      const event: TickerIngestedUpdate = {
        kind: "service_message",
        updateId: typeof updateId === "number" ? updateId : 0,
        chatId: typeof mChat?.id === "number" ? String(mChat.id) : "",
        threadId: normalizeTapThread(m.message_thread_id),
        isTopicMessage: m.is_topic_message === true,
        messageId: typeof m.message_id === "number" ? m.message_id : 0,
        fromId: typeof mFrom?.id === "number" ? mFrom.id : null,
        ...(created !== null
          ? {
              forumTopicCreated: {
                name: typeof created.name === "string" ? created.name : "",
                iconColor:
                  typeof created.icon_color === "number"
                    ? created.icon_color
                    : null,
                iconCustomEmojiId:
                  typeof created.icon_custom_emoji_id === "string"
                    ? created.icon_custom_emoji_id
                    : null,
              },
            }
          : {}),
        ...(edited !== null
          ? {
              forumTopicEdited: {
                name:
                  typeof edited.name === "string" && edited.name !== ""
                    ? edited.name
                    : null,
                iconCustomEmojiId:
                  typeof edited.icon_custom_emoji_id === "string"
                    ? edited.icon_custom_emoji_id
                    : undefined,
              },
            }
          : {}),
        ...(isRecord(m.forum_topic_closed) ? { forumTopicClosed: true } : {}),
        ...(isRecord(m.forum_topic_reopened)
          ? { forumTopicReopened: true }
          : {}),
        replyToMessageId:
          typeof replyTo?.message_id === "number" ? replyTo.message_id : null,
      };
      try {
        await options.onUpdate(event);
      } catch {
        // Ingestion errors must never break the tap flow.
      }
      continue;
    }
    if (isRecord(update.my_chat_member) && options.onUpdate !== undefined) {
      const mc = update.my_chat_member;
      const mcChat = isRecord(mc.chat) ? mc.chat : null;
      const mcFrom = isRecord(mc.from) ? mc.from : null;
      const newM = isRecord(mc.new_chat_member) ? mc.new_chat_member : null;
      const oldM = isRecord(mc.old_chat_member) ? mc.old_chat_member : null;
      try {
        await options.onUpdate({
          kind: "chat_member",
          updateId: typeof updateId === "number" ? updateId : 0,
          chatId: typeof mcChat?.id === "number" ? String(mcChat.id) : "",
          fromId: typeof mcFrom?.id === "number" ? mcFrom.id : null,
          newStatus: typeof newM?.status === "string" ? newM.status : null,
          oldStatus: typeof oldM?.status === "string" ? oldM.status : null,
        });
      } catch {
        // Ingestion errors must never break the tap flow.
      }
      continue;
    }
    const query = update.callback_query;
    if (!isRecord(query)) continue;
    const queryId = typeof query.id === "string" ? query.id : "";
    const data = typeof query.data === "string" ? query.data : "";
    const parsed = parseTickerConfirmationCallback(data);
    const message = isRecord(query.message) ? query.message : null;
    const messageChat =
      message !== null && isRecord(message.chat) ? message.chat : null;
    const tapChat =
      typeof messageChat?.id === "number" ? String(messageChat.id) : "";
    const tapThread = normalizeTapThread(message?.message_thread_id);
    const messageId =
      typeof message?.message_id === "number" ? message.message_id : null;
    const tapFrom = isRecord(query.from) ? query.from : null;
    const fromId = typeof tapFrom?.id === "number" ? tapFrom.id : null;
    if (queryId === "") continue;
    if (parsed === null || messageId === null) {
      await postTelegram(fetcher, base, botToken, "answerCallbackQuery", {
        callback_query_id: queryId,
      });
      continue;
    }
    const card = options.cards.get(parsed.wagerNumber);
    if (card === undefined || card.messageId !== messageId) {
      await postTelegram(fetcher, base, botToken, "answerCallbackQuery", {
        callback_query_id: queryId,
        text: "This card is no longer open",
      });
      continue;
    }
    const dest: TickerCardDest = card.dest ?? {
      chatId: chatId.trim(),
      threadId: null,
      routeKey: "dm",
    };
    const operatorOk =
      options.operatorUserIds === undefined ||
      options.operatorUserIds.size === 0 ||
      (fromId !== null && options.operatorUserIds.has(fromId));
    if (tapChat !== dest.chatId || tapThread !== dest.threadId || !operatorOk) {
      await postTelegram(fetcher, base, botToken, "answerCallbackQuery", {
        callback_query_id: queryId,
      });
      continue;
    }
    const confirmedAtMs = nowMs();
    const respondedInMs =
      card.firstNotifiedAtMs === undefined
        ? null
        : Math.max(0, confirmedAtMs - card.firstNotifiedAtMs);
    const reminder = confirmedReminderDisplay(card, respondedInMs);
    const edited = await editTickerCardMessage({
      fetcher,
      base,
      botToken,
      chatId: dest.chatId,
      messageId,
      row: card.row,
      confirmation: parsed.confirmation,
      ...(options.boardIndex === undefined
        ? {}
        : { boardIndex: options.boardIndex }),
      ...(options.nicknames === undefined
        ? {}
        : { nicknames: options.nicknames }),
      respondedInMs,
      ...(reminder === undefined ? {} : { reminder }),
      ...(options.log === undefined ? {} : { log: options.log }),
    });
    if (!edited.ok) {
      await postTelegram(fetcher, base, botToken, "answerCallbackQuery", {
        callback_query_id: queryId,
        text: "Couldn't update the card. Tap again.",
      });
      continue;
    }
    options.cards.delete(parsed.wagerNumber);
    if (options.onConfirmed !== undefined) {
      try {
        await options.onConfirmed({
          wagerNumber: parsed.wagerNumber,
          messageId,
          decision: parsed.confirmation,
          row: card.row,
          confirmedAtMs,
          ...(card.firstNotifiedAtMs === undefined
            ? {}
            : { firstNotifiedAtMs: card.firstNotifiedAtMs }),
          respondedInMs,
          decidedByUserId: fromId,
          dest: card.dest ?? null,
        });
      } catch {
        // ignore: a throwing hook must never break the tap flow
      }
    }
    confirmed += 1;
    await postTelegram(fetcher, base, botToken, "answerCallbackQuery", {
      callback_query_id: queryId,
      text:
        parsed.confirmation === "rebet"
          ? "Confirmed REBET"
          : "Confirmed PASSED",
    });
  }
  return { offset, confirmed };
}

/**
 * Consecutive edit failures after which a desk intent is dropped instead of
 * retried every poll forever (e.g. its Telegram message was deleted).
 */
export const MAX_INTENT_EDIT_FAILURES = 3;

/**
 * Write-back merge for one intent drain: `fresh` (re-read from disk) minus
 * wagers removed by this drain — except a wager whose fresh intent carries a
 * NEWER `requestedAt` than the snapshot (a desk re-post after the drop),
 * which survives. Failed intents still in `current` but missing from `fresh`
 * are restored. Pure; the daemon owns all file I/O around it.
 */
export function mergeConfirmIntents(
  snapshot: ReadonlyMap<string, ConfirmIntent>,
  fresh: ReadonlyMap<string, ConfirmIntent>,
  current: ReadonlyMap<string, ConfirmIntent>,
): Map<string, ConfirmIntent> {
  const removed = new Set(
    [...snapshot.keys()].filter((wagerNumber) => !current.has(wagerNumber)),
  );
  const merged = new Map<string, ConfirmIntent>();
  for (const [wagerNumber, intent] of fresh) {
    if (
      removed.has(wagerNumber) &&
      snapshot.get(wagerNumber)?.requestedAt === intent.requestedAt
    ) {
      continue;
    }
    merged.set(wagerNumber, intent);
  }
  for (const [wagerNumber, intent] of current) {
    if (!merged.has(wagerNumber)) merged.set(wagerNumber, intent);
  }
  return merged;
}

/**
 * Drains web-desk confirm intents identically to a Telegram tap: edits the card,
 * drops the buttons, and records the confirmed ledger with `source: "desk"`.
 * First confirmation wins: an intent for an already-confirmed wager, or for a
 * card that is no longer open, is dropped. A failed edit keeps its intent for
 * the next loop until `MAX_INTENT_EDIT_FAILURES` consecutive failures, then it
 * is dropped. Callers that drain repeatedly should pass a persistent
 * `intentFailures` map; without one each call starts a fresh counter.
 * Invalid credentials/base return zeros without mutating.
 */
export async function applyTickerConfirmIntents(options: {
  readonly botToken: string;
  readonly chatId: string;
  readonly cards: Map<string, OpenTickerCard>;
  readonly confirmed: Map<string, ConfirmedTickerCard>;
  readonly intents: Map<string, ConfirmIntent>;
  readonly intentFailures?: Map<string, number>;
  readonly boardIndex?: MatchupBoardIndex;
  readonly nicknames?: TickerNicknameMap;
  readonly fetchFn?: typeof fetch;
  readonly apiBaseUrl?: string;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
}): Promise<{ applied: number; dropped: number; failed: number }> {
  const botToken = options.botToken.trim();
  const chatId = options.chatId.trim();
  if (botToken === "" || !isValidTelegramChatId(chatId)) {
    return { applied: 0, dropped: 0, failed: 0 };
  }
  const base = resolveTelegramApiBase(options.apiBaseUrl);
  if (base === null) return { applied: 0, dropped: 0, failed: 0 };
  const fetcher = options.fetchFn ?? fetch;
  const now = options.now ?? ((): Date => new Date());
  const failures = options.intentFailures ?? new Map<string, number>();
  let applied = 0;
  let dropped = 0;
  let failed = 0;
  for (const [wagerNumber, intent] of [...options.intents.entries()]) {
    if (options.confirmed.has(wagerNumber)) {
      options.intents.delete(wagerNumber);
      failures.delete(wagerNumber);
      dropped += 1;
      continue;
    }
    const card = options.cards.get(wagerNumber);
    if (card === undefined) {
      options.intents.delete(wagerNumber);
      failures.delete(wagerNumber);
      dropped += 1;
      continue;
    }
    const confirmedAtDate = now();
    const confirmedAtMs = confirmedAtDate.getTime();
    const respondedInMs =
      card.firstNotifiedAtMs === undefined
        ? null
        : Math.max(0, confirmedAtMs - card.firstNotifiedAtMs);
    const reminder = confirmedReminderDisplay(card, respondedInMs);
    const edited = await editTickerCardMessage({
      fetcher,
      base,
      botToken,
      chatId: card.dest?.chatId ?? chatId,
      messageId: card.messageId,
      row: card.row,
      confirmation: intent.decision,
      ...(options.boardIndex === undefined
        ? {}
        : { boardIndex: options.boardIndex }),
      ...(options.nicknames === undefined
        ? {}
        : { nicknames: options.nicknames }),
      respondedInMs,
      ...(reminder === undefined ? {} : { reminder }),
      ...(options.log === undefined ? {} : { log: options.log }),
    });
    if (!edited.ok) {
      // Retryable failures (rate limit / transport) never count toward the
      // drop cap: only content failures (e.g. message deleted) can drop.
      if (
        edited.failureClass === "rate_limited" ||
        edited.failureClass === "transport"
      ) {
        failed += 1;
        continue;
      }
      const attempts = (failures.get(wagerNumber) ?? 0) + 1;
      if (attempts >= MAX_INTENT_EDIT_FAILURES) {
        options.intents.delete(wagerNumber);
        failures.delete(wagerNumber);
        dropped += 1;
      } else {
        failures.set(wagerNumber, attempts);
        failed += 1;
      }
      continue;
    }
    failures.delete(wagerNumber);
    options.cards.delete(wagerNumber);
    options.confirmed.set(wagerNumber, {
      messageId: card.messageId,
      decision: intent.decision,
      confirmedAt: confirmedAtDate.toISOString(),
      source: "desk",
      row: card.row,
      ...(card.firstNotifiedAtMs === undefined
        ? {}
        : { firstNotifiedAtMs: card.firstNotifiedAtMs }),
      ...(respondedInMs === null ? {} : { respondedInMs }),
      ...(card.dest !== undefined ? { dest: card.dest } : {}),
    });
    options.intents.delete(wagerNumber);
    applied += 1;
  }
  return { applied, dropped, failed };
}

/** True for Telegram's benign no-op edit response; treat as success. */
export function isTelegramMessageNotModified(
  error: string | undefined,
): boolean {
  return (error ?? "").toLowerCase().includes("message is not modified");
}

/**
 * True when Telegram reports that the rich-method endpoint itself is
 * unavailable (`Not Found` / HTTP 404 / unknown method). This is distinct from
 * a content-invalid rich payload (HTTP 400) and from benign edit errors.
 */
export function isTelegramMethodNotFound(
  error: string | undefined,
  httpStatus?: number,
): boolean {
  const description = (error ?? "").trim().toLowerCase();
  if (
    description.includes("message to edit not found") ||
    description.includes("message can't be edited") ||
    description.includes("message cannot be edited") ||
    description.includes("message_id_invalid") ||
    description.includes("message id invalid") ||
    description.includes("chat not found")
  ) {
    return false;
  }
  if (
    description.includes("unknown method") ||
    description.includes("method not found") ||
    description.includes("method_not_found") ||
    description.includes("http 404")
  ) {
    return true;
  }
  if (description.includes("not found")) return true;
  return httpStatus === 404;
}

/**
 * Narrow predicate for a content-invalid rich payload (HTTP 400 shape).
 * Benign edit errors (`message is not modified`, `message to edit not found`,
 * `message can't be edited`), 429/transport failures, and method-not-found
 * responses never match; those have their own control flow.
 */
export function isRichPayloadRejection(
  error: string | undefined,
  _httpStatus?: number,
): boolean {
  const description = (error ?? "").trim().toLowerCase();
  if (description === "") return false;
  if (isTelegramMessageNotModified(description)) return false;
  if (isTelegramMethodNotFound(description, _httpStatus)) return false;
  const benign = [
    "message to edit not found",
    "message can't be edited",
    "message cannot be edited",
    "message_id_invalid",
    "message id invalid",
  ];
  if (benign.some((pattern) => description.includes(pattern))) return false;
  const rejection = [
    "can't parse rich",
    "rich message",
    "rich_message",
    "rich block",
    "rich_block",
    "invalid rich",
    "unsupported rich",
  ];
  return rejection.some((pattern) => description.includes(pattern));
}

async function postTelegram(
  fetcher: typeof fetch,
  base: string,
  botToken: string,
  method: string,
  body: Record<string, unknown>,
): Promise<{
  readonly ok: boolean;
  readonly result?: unknown;
  readonly failureClass?: "rate_limited" | "transport" | "content";
  readonly error?: string;
  readonly httpStatus?: number;
}> {
  try {
    const res = await fetcher(`${base}/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const payload: unknown = await res.json().catch(() => null);
    if (isRecord(payload) && payload.ok === true && res.ok) {
      return { ok: true, result: payload.result };
    }
    const description =
      isRecord(payload) && typeof payload.description === "string"
        ? payload.description
        : `HTTP ${res.status}`;
    if (isTelegramMessageNotModified(description)) {
      return { ok: true, result: true, httpStatus: res.status };
    }
    return {
      ok: false,
      failureClass: res.status === 429 ? "rate_limited" : "content",
      error: scrubSenderError(description),
      httpStatus: res.status,
    };
  } catch {
    return { ok: false, failureClass: "transport" };
  }
}

/**
 * One chat that messaged the bot. Deliberately only id + type: sender usernames
 * and message text are third-party data that chat-id discovery does not need,
 * so they are not carried out of `getUpdates` at all.
 */
export interface DiscoveredChat {
  readonly chatId: string;
  readonly chatType: string;
}

/**
 * Setup helper: reads recent `getUpdates` for the dedicated bot and reports the chats
 * that have messaged it (`/start` first), so the operator can copy the numeric chat id
 * into `TELEGRAM_TICKER_CHAT_ID`. Returns `[]` when nobody has messaged the bot.
 */
export async function discoverTelegramChats(options: {
  readonly botToken: string;
  readonly fetchFn?: typeof fetch;
  readonly apiBaseUrl?: string;
}): Promise<readonly DiscoveredChat[]> {
  const botToken = options.botToken.trim();
  if (botToken === "") throw new Error("telegram_not_configured: no bot token");
  const base = resolveTelegramApiBase(options.apiBaseUrl);
  if (base === null) {
    throw new Error(
      "invalid_api_base_url: Telegram API base must be https (http only on loopback)",
    );
  }
  const fetcher = options.fetchFn ?? fetch;
  const res = await fetcher(`${base}/bot${botToken}/getUpdates`, {
    method: "GET",
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`getUpdates returned HTTP ${res.status}`);
  const body = (await res.json()) as {
    ok?: boolean;
    description?: string;
    result?: readonly {
      message?: {
        chat?: { id?: number; type?: string };
        from?: { username?: string };
        text?: string;
      };
    }[];
  };
  if (!body.ok) {
    throw new Error(body.description ?? "getUpdates failed");
  }
  const chats = new Map<string, DiscoveredChat>();
  for (const update of body.result ?? []) {
    const message = update.message;
    const chatId = message?.chat?.id;
    if (typeof chatId !== "number") continue;
    const key = String(chatId);
    if (!chats.has(key)) {
      chats.set(key, {
        chatId: key,
        chatType: message?.chat?.type ?? "unknown",
      });
    }
  }
  return [...chats.values()];
}

export type WatchedTickerPollOutcome =
  | {
      readonly status: "sent";
      readonly sent: number;
      readonly watched: number;
      readonly rows: number;
      readonly watermark: number;
    }
  | {
      readonly status: "baseline";
      readonly watched: number;
      readonly rows: number;
      readonly watermark: number;
    }
  | {
      readonly status: "noop";
      readonly rows: number;
      readonly watermark: number;
    }
  | {
      readonly status: "send_failed";
      readonly sent: number;
      readonly failedWagerNumber: string;
      readonly error: string;
      readonly retryAfterSec?: number;
      readonly watermark: number;
    }
  | {
      readonly status: "regressed" | "unsettled" | "error";
      readonly detail: string;
      readonly watermark: number;
    };

export interface PollWatchedTickerOptions {
  /** One `getBetTicker` request by wager-number cursor (the drain's probe). */
  readonly probe: (wagerNumber: string) => Promise<F402Probe>;
  readonly tracker: WatchedTickerTracker;
  readonly boardIndex?: MatchupBoardIndex;
  /** Resume cursor; `0` on a cold start. */
  readonly watermark?: number;
  /** Sends one formatted card; injected in tests, Telegram in production. */
  readonly send: (row: F402TickerRow) => Promise<TelegramSendResult>;
  /** Fired once per row silently committed by a true first-drain baseline
   * (not for seeded resumes, not for publishBaseline sends). Persistence hook. */
  readonly onBaselinedRow?: ((row: F402TickerRow) => void) | undefined;
  /** Fired for every watched non-sentinel row in each drain (including
   * already-seen rows). Tape-presence hook for last-seen tracking/expiry. */
  readonly onRowSeen?: ((row: F402TickerRow) => void) | undefined;
  readonly pageLimit?: number;
  readonly maxPages?: number;
}

/**
 * One fail-closed poll: drain → watched/new rows → send each in order → commit only on
 * success. A drain failure sends nothing and advances nothing. On a send failure the
 * row stays uncommitted and retries next poll, but it does not block the rest of the
 * batch — one permanently unparseable card must not suppress every later alert.
 * Transport-class failures (network error, 429 `retry_after`, missing/invalid
 * credentials — carried on the typed `failureClass`, not guessed from error strings)
 * still stop the batch: further sends would fail identically and only burn the budget.
 */
/**
 * Collapses credential-shaped substrings in a sender error message before
 * it becomes outcome/log text: Bot API token path segments
 * (`bot<id>:<secret>/`), Bearer tokens, and `name=value` credential pairs.
 * Mirrors the capture redactor's posture without importing it (this module
 * stays dependency-light); the daemon never needs the value itself.
 */
function scrubSenderError(message: string): string {
  return message
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}/g, "<redacted>")
    .replace(/\bbot\d+:[A-Za-z0-9_-]+/g, "bot<redacted>")
    .replace(/\bBearer\s+\S+/gi, "Bearer <redacted>")
    .replace(
      /(?<![\w.-])((?:[\w.]*[_.-])?(?:password|passwd|pwd|secret|token|session|sid|authorization|cookie|api[_-]?key))(\s*=\s*)("[^"\n]+"|'[^'\n]+'|[^\s;&,"']{1,})/gi,
      (_m, name: string, assign: string, value: string) => {
        const quote = value.startsWith('"')
          ? '"'
          : value.startsWith("'")
            ? "'"
            : "";
        return `${name}${assign}${quote}<redacted>${quote}`;
      },
    );
}

export async function pollWatchedTickerOnce(
  options: PollWatchedTickerOptions,
): Promise<WatchedTickerPollOutcome> {
  const watermark = options.watermark ?? 0;
  const drain = await drainF402BetTicker({
    probe: options.probe,
    watermark,
    ...(options.pageLimit === undefined
      ? {}
      : { pageLimit: options.pageLimit }),
    ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
  });
  if (drain.status === "error") {
    return { status: "error", detail: drain.error, watermark };
  }
  if (drain.status === "regressed") {
    return {
      status: "regressed",
      detail: `watermark=${drain.watermark} pageMax=${drain.pageMax}`,
      watermark,
    };
  }
  if (drain.status === "unsettled") {
    return {
      status: "unsettled",
      detail: `pages=${drain.pages}`,
      watermark,
    };
  }
  if (drain.status === "empty") {
    // An empty drain still establishes the baseline: there was nothing to alert.
    options.tracker.newWatchedRows([]);
    return { status: "noop", rows: 0, watermark: drain.watermark };
  }

  options.boardIndex?.learnFromRows(drain.rows);
  if (options.onRowSeen !== undefined) {
    for (const row of options.tracker.watchedRows(drain.rows)) {
      try {
        options.onRowSeen(row);
      } catch {
        // Persistence hooks must never break the poll.
      }
    }
  }
  const wasBaseline = !options.tracker.baselineEstablished;
  const fresh = options.tracker.newWatchedRows(drain.rows);
  if (wasBaseline && fresh.length === 0) {
    const baselined = options.tracker.watchedRows(drain.rows);
    if (options.onBaselinedRow !== undefined) {
      for (const row of baselined) {
        try {
          options.onBaselinedRow(row);
        } catch {
          // Persistence hooks must never break the poll.
        }
      }
    }
    return {
      status: "baseline",
      watched: baselined.length,
      rows: drain.rows.length,
      watermark: drain.watermark,
    };
  }
  if (fresh.length === 0) {
    return {
      status: "noop",
      rows: drain.rows.length,
      watermark: drain.watermark,
    };
  }

  let sent = 0;
  let firstFailure: {
    readonly wagerNumber: string;
    readonly error: string;
  } | null = null;
  // The largest retry-after seen anywhere in the batch, reported even when an earlier
  // content failure is the one named in `error` — the caller must sleep it out.
  let retryAfterSec: number | undefined;
  for (const row of fresh) {
    let result: TelegramSendResult;
    try {
      result = await options.send(row);
    } catch (error) {
      // A throwing sender is a transport fault by definition (the real
      // sender already converts fetch throws; this covers injected or
      // future senders): stop the batch, name the row, retry next poll.
      // The message is scrubbed first — a fetch error can embed the
      // token-bearing Bot API URL, and outcome text reaches daemon logs.
      result = {
        ok: false,
        error: scrubSenderError(
          error instanceof Error ? error.message : String(error),
        ),
        failureClass: "transport",
      };
    }
    if (!result.ok) {
      if (result.retryAfterSec !== undefined) {
        retryAfterSec =
          retryAfterSec === undefined
            ? result.retryAfterSec
            : Math.max(retryAfterSec, result.retryAfterSec);
      }
      firstFailure ??= {
        wagerNumber: row.wagerNumber,
        // Returned errors bypass the throw-scrub above; scrub here too so no
        // sender (injected or future) can put a token-bearing URL in logs.
        error: scrubSenderError(result.error ?? "telegram_send_failed"),
      };
      // Transport-class failures doom every remaining send identically; stop here.
      // Content-class failures (e.g. a Telegram 400 on one card) skip only this row.
      // The typed failureClass decides; the legacy error-string checks remain for
      // injected senders (tests) that predates the taxonomy.
      const stopBatch =
        result.failureClass === "transport" ||
        result.failureClass === "rate_limited" ||
        result.failureClass === "not_configured" ||
        result.failureClass === "invalid_chat_id" ||
        result.retryAfterSec !== undefined ||
        result.error === "rate_limited" ||
        result.error === "telegram_not_configured" ||
        result.error === "invalid_chat_id";
      if (stopBatch) break;
      continue;
    }
    options.tracker.commit(row);
    sent += 1;
  }
  if (firstFailure !== null) {
    return {
      status: "send_failed",
      sent,
      failedWagerNumber: firstFailure.wagerNumber,
      error: firstFailure.error,
      ...(retryAfterSec === undefined ? {} : { retryAfterSec }),
      watermark: drain.watermark,
    };
  }
  return {
    status: wasBaseline ? "baseline" : "sent",
    sent,
    watched: fresh.length,
    rows: drain.rows.length,
    watermark: drain.watermark,
  };
}
