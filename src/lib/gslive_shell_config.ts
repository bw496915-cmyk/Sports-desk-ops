/**
 * @file src/lib/gslive_shell_config.ts
 * @description Normalizer and zero-eval shell parser for Partner 118 (`gsLive` AngularJS + React)
 * `FLAVOR='prematch'` and `FLAVOR='live'` HTML configs, `HIDE_STATSCORE` / `statScoreIdv3`
 * extraction, credential redaction, and raw `LINE_SET` Diffusion topic key construction.
 */

import type { Brand } from "../../lib/brand.ts";

export type GsliveShellFlavor = "prematch" | "live";

export type GsliveCacheName =
  "eventData" | "eventCoefficients" | "marketData" | "scores" | "liveStats";

/** Raw wire LINE_SET token (e.g. `"U0VWU1NWUkJSMFU9"`). Never decode before topic matching. */
export type RawLineSetToken = Brand<string, "RawLineSetToken">;

/** Human-readable decoded LINE_SET bookmaker label (e.g. `"HERITAGE"`), for display only. */
export type DisplayLineSetLabel = Brand<string, "DisplayLineSetLabel">;

/** Validated StatScore v3 widget identifier. */
export type StatScoreIdV3 = Brand<string, "StatScoreIdV3">;

/** Validated Diffusion / Socket.IO topic key (`<flavor>.<linesService>.<rawLineSet>.<cacheName>[.<eventId>]`). */
export type DiffusionTopicKey = Brand<string, "DiffusionTopicKey">;

/** Validated positive integer event identifier string inside a topic key. */
export type DiffusionEventId = Brand<string, "DiffusionEventId">;

export class GsliveShellConfigError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "GsliveShellConfigError";
    this.code = code;
  }
}

export interface PartnerPreferencesInput {
  readonly linesService?: unknown;
  readonly preferQueueMarketCoefficients?: unknown;
  readonly roundUSOddsDown?: unknown;
  readonly useCustomWebSocket?: unknown;
  readonly customWebSocketUrl?: unknown;
  readonly statScoreIdv3?: unknown;
  readonly STATSCORE_ID_V3?: unknown;
  readonly hideStatScore?: unknown;
  readonly HIDE_STATSCORE?: unknown;
  readonly siteName?: unknown;
  readonly companyName?: unknown;
  readonly oddsFormat?: unknown;
  readonly defaultWagerAmount?: unknown;
  readonly defaultFreeBetId?: unknown;
  readonly useHouseSettings?: unknown;
  readonly [key: string]: unknown;
}

export interface RawGsliveShellInput {
  readonly FLAVOR?: unknown;
  readonly LINE_SET?: unknown;
  readonly PARTNER_ID?: unknown;
  readonly INITIAL_GROUP_ID?: unknown;
  readonly ESPORTS_ID?: unknown;
  readonly TRANSLATIONS_VERSION?: unknown;
  readonly PARTNER_NAME?: unknown;
  readonly PARTNER_COMPANY_NAME?: unknown;
  readonly CURRENCY?: unknown;
  readonly ROUND_US_ODDS_DOWN?: unknown;
  readonly DIFFUSION_HOST?: unknown;
  readonly DIFFUSION_PRINCIPAL?: unknown;
  readonly DIFFUSION_CREDENTIALS?: unknown;
  readonly HIDE_STATSCORE?: unknown;
  readonly STATSCORE_ID_V3?: unknown;
  readonly statScoreIdv3?: unknown;
  readonly IS_VERBOSE?: unknown;
  readonly PARTNER_PREFERENCES?: PartnerPreferencesInput | unknown;
  readonly pageTitle?: string | null;
  readonly leftSideBarPropTypoDetected?: boolean;
  readonly hasExposedDiffusionCredentials?: boolean;
  readonly [key: string]: unknown;
}

export interface NormalizedGsliveShellConfig {
  readonly flavor: GsliveShellFlavor;
  readonly linesService: string;
  readonly lineSetRaw: RawLineSetToken;
  readonly lineSetDisplay: DisplayLineSetLabel;
  readonly partnerId: number | null;
  readonly initialGroupId: number | null;
  readonly esportsId: number | null;
  readonly translationsVersion: number | null;
  readonly partnerName: string | null;
  readonly companyName: string | null;
  readonly currency: string;
  readonly oddsFormat: string;
  readonly roundUsOddsDown: boolean;
  readonly roundUsOddsDownConflict: boolean;
  readonly preferQueueMarketCoefficients: boolean;
  readonly useCustomWebSocket: boolean;
  readonly customWebSocketUrl: string | null;
  readonly diffusionHost: string | null;
  readonly diffusionPrincipal: string | null;
  readonly hasExposedDiffusionCredentials: boolean;
  readonly hideStatScore: boolean;
  readonly statScoreIdv3: StatScoreIdV3 | null;
  readonly statScoreEnabled: boolean;
  readonly defaultWagerAmount: number | null;
  readonly defaultFreeBetId: number | null;
  readonly useHouseSettings: readonly string[];
  readonly leftSideBarPropTypoDetected: boolean;
  readonly pageTitle: string | null;
}

export type DiffusionTopicScope = Pick<
  NormalizedGsliveShellConfig,
  "flavor" | "linesService" | "lineSetRaw"
>;

export interface EventDiffusionTopicSet {
  readonly eventData: DiffusionTopicKey;
  readonly eventCoefficients: DiffusionTopicKey;
  readonly marketData: DiffusionTopicKey;
  readonly scores: DiffusionTopicKey;
  readonly liveStats: DiffusionTopicKey;
}

export interface ParsedDiffusionTopicKey {
  readonly flavor: GsliveShellFlavor;
  readonly linesService: string;
  readonly lineSetRaw: RawLineSetToken;
  readonly lineSetDisplay: DisplayLineSetLabel;
  readonly cacheName: GsliveCacheName;
  readonly eventId: DiffusionEventId | null;
}

const VALID_CACHE_NAMES: ReadonlySet<string> = new Set([
  "eventData",
  "eventCoefficients",
  "marketData",
  "scores",
  "liveStats",
]);

const BASE64_SHAPE_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const INVALID_TOPIC_SEGMENT_RE = /[\s./?#\\]/;
const POSITIVE_INT_STRING_RE = /^[1-9]\d*$/;
const DIGIT_STRING_RE = /^\d+$/;
const TITLE_TAG_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;
const GSDATA_SCRIPT_RE =
  /<script\b[^>]*\bid=(["'])gsLiveCfg\1[^>]*>([\s\S]*?)<\/script>/i;
const LEFTSIDEBAR_PROP_TYPO_RE =
  /<react-interface\b[^>]*\bLeftSideBar\b[^>]*\bprop\s*:/i;

const DIFFUSION_CONSTANT_SINGLE_RE =
  /(\.constant\s*\(\s*['"]DIFFUSION_CREDENTIALS['"]\s*,\s*)'(?:\\.|[^'\\])*'(\s*\))/g;
const DIFFUSION_CONSTANT_DOUBLE_RE =
  /(\.constant\s*\(\s*['"]DIFFUSION_CREDENTIALS['"]\s*,\s*)"(?:\\.|[^"\\])*"(\s*\))/g;
const DIFFUSION_JSON_RE =
  /(["']DIFFUSION_CREDENTIALS["']\s*:\s*["'])(?:\\.|[^"'\\])*(["'])/g;

/**
 * Redacts plaintext `DIFFUSION_CREDENTIALS` literals from raw HTML, JS snippets, or JSON logs
 * before storage, fixture generation, or display.
 */
export function scrubGsliveShellSecrets(raw: string): string {
  return raw
    .replace(
      DIFFUSION_CONSTANT_SINGLE_RE,
      "$1'[REDACTED_DIFFUSION_CREDENTIAL]'$2",
    )
    .replace(
      DIFFUSION_CONSTANT_DOUBLE_RE,
      '$1"[REDACTED_DIFFUSION_CREDENTIAL]"$2',
    )
    .replace(DIFFUSION_JSON_RE, "$1[REDACTED_DIFFUSION_CREDENTIAL]$2");
}

/** Normalizes `FLAVOR` to `"prematch"` or `"live"`, failing closed on any unknown flavor. */
export function normalizeGsliveFlavor(raw: unknown): GsliveShellFlavor {
  if (typeof raw !== "string") {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_FLAVOR",
      `Unsupported FLAVOR type (${typeof raw}); expected "prematch" or "live"`,
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "prematch" || normalized === "live") {
    return normalized;
  }
  throw new GsliveShellConfigError(
    "ERR_GSLIVE_SHELL_FLAVOR",
    `Unsupported FLAVOR "${raw}"; expected "prematch" or "live"`,
  );
}

/**
 * Normalizes Angular/JS shell boolean idioms (`false`, `0`, `1`, `""`, `"!!0"`, `"!!1"`,
 * `"true"`, `"false"`, `"yes"`, `"no"`).
 */
export function normalizeGsliveBoolean(
  raw: unknown,
  fallback = false,
): boolean {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") {
    if (Number.isNaN(raw)) return fallback;
    return raw !== 0;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (
      trimmed === "" ||
      trimmed === "false" ||
      trimmed === "0" ||
      trimmed === "!!0" ||
      trimmed === "!1" ||
      trimmed === "no"
    ) {
      return false;
    }
    if (
      trimmed === "true" ||
      trimmed === "1" ||
      trimmed === "!!1" ||
      trimmed === "!0" ||
      trimmed === "yes"
    ) {
      return true;
    }
  }
  return fallback;
}

/**
 * Normalizes integer constants that arrive inconsistently as strings or numbers
 * (`TRANSLATIONS_VERSION: '1797179821'`, `PARTNER_ID: '118'`, `INITIAL_GROUP_ID: '11869'`).
 */
export function normalizeGsliveInt(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || !DIGIT_STRING_RE.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Validates and brands the raw wire `LINE_SET` constant (e.g. `"U0VWU1NWUkJSMFU9"`).
 * Topic matching MUST use this raw value, never the decoded human label.
 */
export function brandRawLineSet(raw: string): RawLineSetToken {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || INVALID_TOPIC_SEGMENT_RE.test(trimmed)) {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_LINESET",
      `Invalid raw LINE_SET token "${raw}"`,
    );
  }
  return trimmed as RawLineSetToken;
}

function decodeBase64AsciiIfPrintable(candidate: string): string | null {
  if (
    candidate.length === 0 ||
    candidate.length % 4 !== 0 ||
    !BASE64_SHAPE_RE.test(candidate)
  ) {
    return null;
  }
  const decoded = Buffer.from(candidate, "base64");
  if (decoded.byteLength === 0) return null;
  for (let i = 0; i < decoded.byteLength; i++) {
    const code = decoded[i] ?? 0;
    if (code < 0x20 || code > 0x7e) {
      return null;
    }
  }
  return decoded.toString("latin1");
}

/**
 * Decodes nested base64 `LINE_SET` tokens strictly for display (`U0VWU1NWUkJSMFU9` ->
 * `SEVSSVRBR0U=` -> `HERITAGE`). Stops once decoding yields non-base64 or non-printable text.
 */
export function decodeLineSetDisplayLabel(
  rawLineSet: RawLineSetToken,
  maxRounds = 3,
): DisplayLineSetLabel {
  let current: string = rawLineSet;
  for (let round = 0; round < maxRounds; round++) {
    const decoded = decodeBase64AsciiIfPrintable(current);
    if (decoded === null || decoded === current) {
      break;
    }
    current = decoded;
  }
  return current as DisplayLineSetLabel;
}

/** Extracts and brands `statScoreIdv3` while rejecting `"undefined"`, `"null"`, and blanks. */
export function normalizeStatScoreIdV3(raw: unknown): StatScoreIdV3 | null {
  if (typeof raw === "number") {
    if (Number.isSafeInteger(raw) && raw > 0) {
      return String(raw) as StatScoreIdV3;
    }
    return null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const lower = trimmed.toLowerCase();
    if (
      trimmed.length === 0 ||
      lower === "undefined" ||
      lower === "null" ||
      lower === "false" ||
      INVALID_TOPIC_SEGMENT_RE.test(trimmed)
    ) {
      return null;
    }
    return trimmed as StatScoreIdV3;
  }
  return null;
}

/** Validates remote ticker WebSocket URLs (`wss:` / `https:` only; blocks `ws+unix:` / `javascript:`). */
export function normalizeSafeWebSocketUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_WS_URL",
      `Expected string WebSocket URL, got ${typeof raw}`,
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_WS_URL",
      `Malformed customWebSocketUrl "${trimmed}"`,
    );
  }

  if (parsed.protocol !== "wss:" && parsed.protocol !== "https:") {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_WS_URL",
      `Disallowed WebSocket protocol "${parsed.protocol}" in "${trimmed}"`,
    );
  }
  return parsed.href.replace(/\/$/, "");
}

function asNonEmptyString(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const s = asNonEmptyString(raw[i]);
    if (s !== null) out.push(s);
  }
  return out;
}

function asPrefsObject(raw: unknown): PartnerPreferencesInput {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    return raw as PartnerPreferencesInput;
  }
  return {};
}

function validateTopicSegment(segment: string, label: string): string {
  const trimmed = segment.trim();
  if (trimmed.length === 0 || INVALID_TOPIC_SEGMENT_RE.test(trimmed)) {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_TOPIC_SEGMENT",
      `Invalid ${label} segment "${segment}"`,
    );
  }
  return trimmed;
}

function parsePositiveEventId(raw: number | string): DiffusionEventId {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw new GsliveShellConfigError(
        "ERR_GSLIVE_SHELL_EVENT_ID",
        `Invalid numeric eventId "${String(raw)}"`,
      );
    }
    return String(raw) as DiffusionEventId;
  }
  const trimmed = raw.trim();
  if (!POSITIVE_INT_STRING_RE.test(trimmed)) {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_EVENT_ID",
      `Invalid string eventId "${raw}"`,
    );
  }
  return trimmed as DiffusionEventId;
}

/**
 * Normalizes a parsed Partner 118 `gsLive` constant map (either `FLAVOR="prematch"` or
 * `FLAVOR="live"`), extracting `HIDE_STATSCORE`, `statScoreIdv3`, raw `LINE_SET`, and
 * security/consistency diagnostics while never retaining plaintext `DIFFUSION_CREDENTIALS`.
 */
export function normalizeGsliveShellConfig(
  input: RawGsliveShellInput,
): NormalizedGsliveShellConfig {
  const prefs = asPrefsObject(input.PARTNER_PREFERENCES);
  const flavor = normalizeGsliveFlavor(input.FLAVOR);

  const linesServiceRaw = asNonEmptyString(prefs.linesService) ?? "main";
  const linesService = validateTopicSegment(linesServiceRaw, "linesService");

  const lineSetInput = asNonEmptyString(input.LINE_SET);
  if (lineSetInput === null) {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_LINESET",
      "Missing required LINE_SET constant",
    );
  }
  const lineSetRaw = brandRawLineSet(lineSetInput);
  const lineSetDisplay = decodeLineSetDisplayLabel(lineSetRaw);

  const hideStatScore =
    input.HIDE_STATSCORE !== undefined
      ? normalizeGsliveBoolean(input.HIDE_STATSCORE)
      : prefs.hideStatScore !== undefined
        ? normalizeGsliveBoolean(prefs.hideStatScore)
        : normalizeGsliveBoolean(prefs.HIDE_STATSCORE, false);

  const statScoreIdv3 =
    normalizeStatScoreIdV3(prefs.statScoreIdv3) ??
    normalizeStatScoreIdV3(prefs.STATSCORE_ID_V3) ??
    normalizeStatScoreIdV3(input.STATSCORE_ID_V3) ??
    normalizeStatScoreIdV3(input.statScoreIdv3);

  const topRound =
    input.ROUND_US_ODDS_DOWN !== undefined
      ? normalizeGsliveBoolean(input.ROUND_US_ODDS_DOWN)
      : null;
  const prefRound =
    prefs.roundUSOddsDown !== undefined
      ? normalizeGsliveBoolean(prefs.roundUSOddsDown)
      : null;
  const roundUsOddsDownConflict =
    topRound !== null && prefRound !== null && topRound !== prefRound;

  const hasRawCred = asNonEmptyString(input.DIFFUSION_CREDENTIALS) !== null;

  return {
    flavor,
    linesService,
    lineSetRaw,
    lineSetDisplay,
    partnerId: normalizeGsliveInt(input.PARTNER_ID),
    initialGroupId: normalizeGsliveInt(input.INITIAL_GROUP_ID),
    esportsId: normalizeGsliveInt(input.ESPORTS_ID),
    translationsVersion: normalizeGsliveInt(input.TRANSLATIONS_VERSION),
    partnerName: asNonEmptyString(input.PARTNER_NAME),
    companyName:
      asNonEmptyString(input.PARTNER_COMPANY_NAME) ??
      asNonEmptyString(prefs.companyName) ??
      asNonEmptyString(prefs.siteName),
    currency: (asNonEmptyString(input.CURRENCY) ?? "USD").toUpperCase(),
    oddsFormat: (
      asNonEmptyString(prefs.oddsFormat) ?? "american"
    ).toLowerCase(),
    roundUsOddsDown: topRound ?? prefRound ?? false,
    roundUsOddsDownConflict,
    preferQueueMarketCoefficients: normalizeGsliveBoolean(
      prefs.preferQueueMarketCoefficients,
      false,
    ),
    useCustomWebSocket: normalizeGsliveBoolean(prefs.useCustomWebSocket, false),
    customWebSocketUrl: normalizeSafeWebSocketUrl(prefs.customWebSocketUrl),
    diffusionHost: asNonEmptyString(input.DIFFUSION_HOST),
    diffusionPrincipal: asNonEmptyString(input.DIFFUSION_PRINCIPAL),
    hasExposedDiffusionCredentials: Boolean(
      input.hasExposedDiffusionCredentials || hasRawCred,
    ),
    hideStatScore,
    statScoreIdv3,
    statScoreEnabled: !hideStatScore && statScoreIdv3 !== null,
    defaultWagerAmount: normalizeGsliveInt(prefs.defaultWagerAmount),
    defaultFreeBetId: normalizeGsliveInt(prefs.defaultFreeBetId),
    useHouseSettings: asStringArray(prefs.useHouseSettings),
    leftSideBarPropTypoDetected: Boolean(input.leftSideBarPropTypoDetected),
    pageTitle: asNonEmptyString(input.pageTitle),
  };
}

// ---------------------------------------------------------------------------
// Zero-eval recursive-descent JS literal scanner for Angular `.constant(...)`
// ---------------------------------------------------------------------------

interface ScanCursor {
  readonly src: string;
  pos: number;
}

function skipWsAndComments(cur: ScanCursor): void {
  const { src } = cur;
  while (cur.pos < src.length) {
    const ch = src.charCodeAt(cur.pos);
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      cur.pos++;
      continue;
    }
    if (ch === 0x2f && src.charCodeAt(cur.pos + 1) === 0x2f) {
      cur.pos += 2;
      while (cur.pos < src.length && src.charCodeAt(cur.pos) !== 0x0a) {
        cur.pos++;
      }
      continue;
    }
    if (ch === 0x2f && src.charCodeAt(cur.pos + 1) === 0x2a) {
      cur.pos += 2;
      while (
        cur.pos + 1 < src.length &&
        !(
          src.charCodeAt(cur.pos) === 0x2a &&
          src.charCodeAt(cur.pos + 1) === 0x2f
        )
      ) {
        cur.pos++;
      }
      cur.pos = Math.min(src.length, cur.pos + 2);
      continue;
    }
    break;
  }
}

function scanQuotedString(cur: ScanCursor): string {
  const { src } = cur;
  const quote = src[cur.pos];
  cur.pos++;
  let out = "";
  while (cur.pos < src.length) {
    const ch = src[cur.pos];
    if (ch === quote) {
      cur.pos++;
      return out;
    }
    if (ch === "\\") {
      cur.pos++;
      const esc = src[cur.pos];
      if (esc === undefined) break;
      cur.pos++;
      if (esc === "n") out += "\n";
      else if (esc === "r") out += "\r";
      else if (esc === "t") out += "\t";
      else if (esc === "u") {
        const hex = src.slice(cur.pos, cur.pos + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          cur.pos += 4;
        }
      } else {
        out += esc;
      }
      continue;
    }
    out += ch;
    cur.pos++;
  }
  throw new GsliveShellConfigError(
    "ERR_GSLIVE_SHELL_PARSE",
    "Unterminated string literal inside gsLiveCfg",
  );
}

function scanIdentifierToken(cur: ScanCursor): string {
  const start = cur.pos;
  while (cur.pos < cur.src.length) {
    const code = cur.src.charCodeAt(cur.pos);
    const isWord =
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x5f ||
      code === 0x24;
    if (!isWord) break;
    cur.pos++;
  }
  return cur.src.slice(start, cur.pos);
}

function scanJsValue(cur: ScanCursor, depth = 0): unknown {
  if (depth > 16) {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_PARSE",
      "Exceeded nesting depth while parsing gsLiveCfg literal",
    );
  }
  skipWsAndComments(cur);
  const { src } = cur;
  if (cur.pos >= src.length) return undefined;

  const ch = src[cur.pos];
  if (ch === "'" || ch === '"') {
    return scanQuotedString(cur);
  }
  if (ch === "[") {
    cur.pos++;
    const arr: unknown[] = [];
    skipWsAndComments(cur);
    while (cur.pos < src.length && src[cur.pos] !== "]") {
      arr.push(scanJsValue(cur, depth + 1));
      skipWsAndComments(cur);
      if (src[cur.pos] === ",") {
        cur.pos++;
        skipWsAndComments(cur);
      } else {
        break;
      }
    }
    if (src[cur.pos] === "]") cur.pos++;
    return arr;
  }
  if (ch === "{") {
    cur.pos++;
    const obj: Record<string, unknown> = {};
    skipWsAndComments(cur);
    while (cur.pos < src.length && src[cur.pos] !== "}") {
      const kChar = src[cur.pos];
      const key =
        kChar === "'" || kChar === '"'
          ? scanQuotedString(cur)
          : scanIdentifierToken(cur);
      if (key.length === 0) break;
      skipWsAndComments(cur);
      if (src[cur.pos] === ":") {
        cur.pos++;
        obj[key] = scanJsValue(cur, depth + 1);
      }
      skipWsAndComments(cur);
      if (src[cur.pos] === ",") {
        cur.pos++;
        skipWsAndComments(cur);
      } else {
        break;
      }
    }
    if (src[cur.pos] === "}") cur.pos++;
    return obj;
  }
  if (src.startsWith("!!0", cur.pos)) {
    cur.pos += 3;
    return false;
  }
  if (src.startsWith("!!1", cur.pos)) {
    cur.pos += 3;
    return true;
  }
  if (src.startsWith("!0", cur.pos)) {
    cur.pos += 2;
    return true;
  }
  if (src.startsWith("!1", cur.pos)) {
    cur.pos += 2;
    return false;
  }

  const numMatch = /^-?\d+(?:\.\d+)?/.exec(src.slice(cur.pos));
  if (numMatch) {
    cur.pos += numMatch[0].length;
    return Number(numMatch[0]);
  }

  const ident = scanIdentifierToken(cur);
  if (ident === "true") return true;
  if (ident === "false") return false;
  if (ident === "null") return null;
  if (ident === "undefined") return undefined;

  throw new GsliveShellConfigError(
    "ERR_GSLIVE_SHELL_PARSE",
    `Unsupported literal token near "${src.slice(cur.pos - ident.length, cur.pos + 24)}"`,
  );
}

/**
 * Parses a Partner 118 AngularJS HTML shell (`FLAVOR='prematch'` or `FLAVOR='live'`) without `eval`:
 * extracts `<title>`, detects `<react-interface>` `LeftSideBar` `prop:` typos, parses
 * `.constant('KEY', <literal>)` calls inside `#gsLiveCfg`, drops `DIFFUSION_CREDENTIALS`,
 * and returns a normalized `NormalizedGsliveShellConfig`.
 */
export function parseGsliveShellHtml(
  html: string,
): NormalizedGsliveShellConfig {
  const titleMatch = TITLE_TAG_RE.exec(html);
  const pageTitle = titleMatch?.[1] ? titleMatch[1].trim() : null;
  const leftSideBarPropTypoDetected = LEFTSIDEBAR_PROP_TYPO_RE.test(html);

  const scriptMatch = GSDATA_SCRIPT_RE.exec(html);
  const scriptBody = scriptMatch?.[2] ?? html;

  const rawMap: Record<string, unknown> = {
    pageTitle,
    leftSideBarPropTypoDetected,
  };

  let exposedCred = false;
  const constantRe = /\.constant\s*\(/g;
  let match: RegExpExecArray | null = constantRe.exec(scriptBody);
  while (match !== null) {
    const cur: ScanCursor = {
      src: scriptBody,
      pos: match.index + match[0].length,
    };
    skipWsAndComments(cur);
    const keyChar = cur.src[cur.pos];
    if (keyChar === "'" || keyChar === '"') {
      const key = scanQuotedString(cur);
      skipWsAndComments(cur);
      if (cur.src[cur.pos] === ",") {
        cur.pos++;
        const value = scanJsValue(cur);
        if (key === "DIFFUSION_CREDENTIALS") {
          if (typeof value === "string" && value.trim().length > 0) {
            exposedCred = true;
          }
        } else {
          rawMap[key] = value;
        }
      }
    }
    match = constantRe.exec(scriptBody);
  }

  rawMap.hasExposedDiffusionCredentials = exposedCred;
  return normalizeGsliveShellConfig(rawMap);
}

// ---------------------------------------------------------------------------
// Diffusion / Socket.IO Topic Key Builders & Parser
// ---------------------------------------------------------------------------

/**
 * Builds a validated Diffusion / Socket.IO topic key:
 * `${flavor}.${linesService}.${lineSetRaw}.${cacheName}[.${eventId}]`.
 * Always preserves the raw `LINE_SET` token (e.g. `U0VWU1NWUkJSMFU9`).
 */
export function buildDiffusionTopicKey(
  scope: DiffusionTopicScope,
  cacheName: GsliveCacheName,
  eventId?: number | string,
  flavorOverride?: GsliveShellFlavor,
): DiffusionTopicKey {
  if (!VALID_CACHE_NAMES.has(cacheName)) {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_CACHE_NAME",
      `Unsupported Diffusion cacheName "${String(cacheName)}"`,
    );
  }
  const flavor = normalizeGsliveFlavor(flavorOverride ?? scope.flavor);
  const linesService = validateTopicSegment(scope.linesService, "linesService");
  const lineSetRaw = brandRawLineSet(scope.lineSetRaw);

  if (eventId === undefined) {
    return `${flavor}.${linesService}.${lineSetRaw}.${cacheName}` as DiffusionTopicKey;
  }
  const validEventId = parsePositiveEventId(eventId);
  return `${flavor}.${linesService}.${lineSetRaw}.${cacheName}.${validEventId}` as DiffusionTopicKey;
}

/** Builds a `"live"` Diffusion topic key from either a prematch or live shell config. */
export function buildLiveDiffusionTopicKey(
  scope: DiffusionTopicScope,
  cacheName: GsliveCacheName,
  eventId?: number | string,
): DiffusionTopicKey {
  return buildDiffusionTopicKey(scope, cacheName, eventId, "live");
}

/** Builds a `"prematch"` Diffusion topic key from either a prematch or live shell config. */
export function buildPrematchDiffusionTopicKey(
  scope: DiffusionTopicScope,
  cacheName: GsliveCacheName,
  eventId?: number | string,
): DiffusionTopicKey {
  return buildDiffusionTopicKey(scope, cacheName, eventId, "prematch");
}

/** Builds all per-event Diffusion topic keys (`eventData`, `eventCoefficients`, `marketData`, `scores`, `liveStats`). */
export function buildEventDiffusionTopics(
  scope: DiffusionTopicScope,
  eventId: number | string,
  flavorOverride?: GsliveShellFlavor,
): EventDiffusionTopicSet {
  return {
    eventData: buildDiffusionTopicKey(
      scope,
      "eventData",
      undefined,
      flavorOverride,
    ),
    eventCoefficients: buildDiffusionTopicKey(
      scope,
      "eventCoefficients",
      eventId,
      flavorOverride,
    ),
    marketData: buildDiffusionTopicKey(
      scope,
      "marketData",
      eventId,
      flavorOverride,
    ),
    scores: buildDiffusionTopicKey(scope, "scores", eventId, flavorOverride),
    liveStats: buildDiffusionTopicKey(
      scope,
      "liveStats",
      eventId,
      flavorOverride,
    ),
  };
}

/** Parses and validates a Diffusion / Socket.IO topic key (`prematch|live.<service>.<lineSet>.<cache>[.<eventId>]`). */
export function parseDiffusionTopicKey(
  rawTopic: string,
): ParsedDiffusionTopicKey {
  const trimmed = rawTopic.trim();
  const parts = trimmed.split(".");
  if (parts.length !== 4 && parts.length !== 5) {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_TOPIC_FORMAT",
      `Expected 4 or 5 dot-separated Diffusion topic segments, got ${parts.length} in "${rawTopic}"`,
    );
  }
  const flavor = normalizeGsliveFlavor(parts[0]);
  const linesService = validateTopicSegment(parts[1] ?? "", "linesService");
  const lineSetRaw = brandRawLineSet(parts[2] ?? "");
  const cacheCandidate = parts[3] ?? "";
  if (!VALID_CACHE_NAMES.has(cacheCandidate)) {
    throw new GsliveShellConfigError(
      "ERR_GSLIVE_SHELL_CACHE_NAME",
      `Unsupported Diffusion cacheName "${cacheCandidate}" in topic "${rawTopic}"`,
    );
  }
  const cacheName = cacheCandidate as GsliveCacheName;
  const eventId =
    parts.length === 5 && parts[4] !== undefined
      ? parsePositiveEventId(parts[4])
      : null;

  return {
    flavor,
    linesService,
    lineSetRaw,
    lineSetDisplay: decodeLineSetDisplayLabel(lineSetRaw),
    cacheName,
    eventId,
  };
}
