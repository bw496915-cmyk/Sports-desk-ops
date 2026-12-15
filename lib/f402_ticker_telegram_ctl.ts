/**
 * @file f402_ticker_telegram_ctl.ts
 * @description Pure helpers for managing the F402 live-bet Telegram ticker: env-file
 * parsing/atomic updates, a redacted config summary, launchctl status parsing, and log
 * tailing. The CLI (`scripts/f402_ticker_telegram_cli.ts`) owns process spawning only.
 */
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  TELEGRAM_TICKER_BOT_TOKEN_ENV,
  TELEGRAM_TICKER_CHAT_ID_ENV,
  TELEGRAM_TICKER_DEFAULT_INTERVAL_MS,
  TELEGRAM_TICKER_DEFAULT_REPEAT_INTERVAL_MS,
  TELEGRAM_TICKER_INTERVAL_MS_ENV,
  TELEGRAM_TICKER_MIN_INTERVAL_MS,
  TELEGRAM_TICKER_MIN_REPEAT_INTERVAL_MS,
  TELEGRAM_TICKER_NICKNAMES_ENV,
  TELEGRAM_TICKER_REPEAT_INTERVAL_MS_ENV,
  TELEGRAM_TICKER_REPEAT_LOGINS_ENV,
  TELEGRAM_TICKER_RICH_MESSAGES_ENV,
  TELEGRAM_TICKER_STATE_DIR_ENV,
  TELEGRAM_TICKER_WATCH_LOGINS_ENV,
  isValidTelegramChatId,
  parseRepeatLogins,
  parseRichMessagesEnabled,
  parseTickerNicknames,
  parseWatchLogins,
} from "./f402_ticker_telegram.ts";

export const F402_TICKER_TELEGRAM_LABEL =
  "com.bookdeskops.sportsdesk.f402-ticker-telegram" as const;

export function defaultTickerTelegramEnvFile(home: string = homedir()): string {
  return join(
    home,
    ".local",
    "state",
    "sportsdesk",
    "f402-ticker-telegram.env",
  );
}

export function defaultTickerTelegramPlistPath(
  home: string = homedir(),
): string {
  return join(
    home,
    "Library",
    "LaunchAgents",
    `${F402_TICKER_TELEGRAM_LABEL}.plist`,
  );
}

export const TICKER_TELEGRAM_REQUIRED_ENV_KEYS = [
  TELEGRAM_TICKER_BOT_TOKEN_ENV,
  TELEGRAM_TICKER_CHAT_ID_ENV,
  TELEGRAM_TICKER_WATCH_LOGINS_ENV,
  "F402_AGENT_ID",
  "F402_BASE_URL",
] as const;

const SECRET_KEY_PATTERN =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASS|KEY|COOKIE|AUTHORIZATION)(?:_|$)/iu;

export function isTickerTelegramSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

const ENV_LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/u;

function parseEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/** Parse the KEY=VALUE lines of a ticker env file; comments/blank/unknown syntax ignored. */
export function parseTickerEnvText(text: string): Map<string, string> {
  const env = new Map<string, string>();
  for (const line of text.split(/\r?\n/u)) {
    const match = ENV_LINE_RE.exec(line);
    if (match === null) continue;
    env.set(match[1]!, parseEnvValue(match[2] ?? ""));
  }
  return env;
}

export type TickerEnvUpdate = string | null;

function assertEnvScalar(key: string, value: string): void {
  if (/[\r\n\0]/u.test(value)) {
    throw new Error(
      `invalid env value for ${key}: expected a single line without control characters`,
    );
  }
}

/**
 * Rewrite only the named keys in an env file, preserving comments, blank lines and
 * unmanaged keys. A null update removes the key; duplicate lines collapse to one.
 */
export function updateTickerEnvText(
  text: string,
  updates: Readonly<Record<string, TickerEnvUpdate | undefined>>,
): string {
  const defined = new Map<string, TickerEnvUpdate>();
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    if (value !== null) assertEnvScalar(key, value);
    defined.set(key, value);
  }
  const normalized = text.replace(/\r\n/gu, "\n");
  const lines =
    normalized === "" ? [] : normalized.replace(/\n$/u, "").split("\n");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const match = ENV_LINE_RE.exec(line);
    if (match === null) {
      out.push(line);
      continue;
    }
    const key = match[1]!;
    if (!defined.has(key)) {
      out.push(line);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    const value = defined.get(key)!;
    if (value === null) continue;
    out.push(`${key}=${value}`);
  }
  for (const [key, value] of defined) {
    if (value === null || seen.has(key)) continue;
    out.push(`${key}=${value}`);
  }
  return out.length === 0 ? "" : `${out.join("\n")}\n`;
}

export function writeTickerEnvFileAtomic(path: string, content: string): void {
  const tmp = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${Date.now()}.tmp`,
  );
  let renamed = false;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    renamed = true;
  } finally {
    if (!renamed) rmSync(tmp, { force: true });
  }
}

export function isBareHttpOrigin(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return (
      parsed.pathname === "/" && parsed.search === "" && parsed.hash === ""
    );
  } catch {
    return false;
  }
}

export interface TickerConfigSummary {
  readonly envFile: string;
  readonly exists: boolean;
  readonly mode: string | null;
  readonly permissionsOk: boolean | null;
  readonly botToken: "set" | "missing";
  readonly chatId: string | null;
  readonly watchLogins: readonly string[];
  readonly repeatLogins: readonly string[];
  readonly repeatIntervalMs: number;
  readonly repeatIntervalDefaulted: boolean;
  readonly intervalMs: number;
  readonly intervalDefaulted: boolean;
  readonly richMessages: boolean;
  readonly nicknames: Readonly<Record<string, string>>;
  readonly agentId: string | null;
  readonly baseUrl: string | null;
  readonly missingRequired: readonly string[];
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
}

function parseIntervalValue(
  raw: string,
  fallback: number,
  min: number,
  key: string,
  errors: string[],
  warnings: string[],
): { value: number; defaulted: boolean } {
  if (raw === "") return { value: fallback, defaulted: true };
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    errors.push(`${key} must be an integer`);
    return { value: fallback, defaulted: true };
  }
  if (parsed < min) {
    warnings.push(`${key}=${parsed} is below the floor; daemon uses ${min}`);
  }
  return { value: Math.max(min, parsed), defaulted: false };
}

export interface TickerConfigFileFacts {
  readonly mode: string | null;
  readonly permissionsOk: boolean | null;
}

/**
 * Build a safe view of the ticker env. Secret values are never copied into the
 * summary; only the presence of the bot token is reported.
 */
export function summarizeTickerConfig(options: {
  readonly envFile: string;
  readonly text: string | null;
  readonly file?: TickerConfigFileFacts;
}): TickerConfigSummary {
  const text = options.text;
  const exists = text !== null;
  const env =
    text === null ? new Map<string, string>() : parseTickerEnvText(text);
  const get = (key: string): string => (env.get(key) ?? "").trim();
  const errors: string[] = [];
  const warnings: string[] = [];

  const watchRaw = get(TELEGRAM_TICKER_WATCH_LOGINS_ENV);
  let watchLogins: string[] = [];
  if (watchRaw !== "") {
    try {
      watchLogins = [...parseWatchLogins(watchRaw)];
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  const repeatRaw = get(TELEGRAM_TICKER_REPEAT_LOGINS_ENV);
  let repeatLogins: string[] = [];
  if (repeatRaw !== "") {
    try {
      repeatLogins = [...parseRepeatLogins(repeatRaw)];
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  for (const login of repeatLogins) {
    if (!watchLogins.includes(login)) {
      errors.push(
        `repeat login ${login} is not in ${TELEGRAM_TICKER_WATCH_LOGINS_ENV}`,
      );
    }
  }

  const nicknamesRaw = get(TELEGRAM_TICKER_NICKNAMES_ENV);
  let nicknames: Record<string, string> = {};
  try {
    nicknames = Object.fromEntries(
      parseTickerNicknames(nicknamesRaw === "" ? undefined : nicknamesRaw),
    );
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  const interval = parseIntervalValue(
    get(TELEGRAM_TICKER_INTERVAL_MS_ENV),
    TELEGRAM_TICKER_DEFAULT_INTERVAL_MS,
    TELEGRAM_TICKER_MIN_INTERVAL_MS,
    TELEGRAM_TICKER_INTERVAL_MS_ENV,
    errors,
    warnings,
  );
  const repeatInterval = parseIntervalValue(
    get(TELEGRAM_TICKER_REPEAT_INTERVAL_MS_ENV),
    TELEGRAM_TICKER_DEFAULT_REPEAT_INTERVAL_MS,
    TELEGRAM_TICKER_MIN_REPEAT_INTERVAL_MS,
    TELEGRAM_TICKER_REPEAT_INTERVAL_MS_ENV,
    errors,
    warnings,
  );

  const chatIdRaw = get(TELEGRAM_TICKER_CHAT_ID_ENV);
  if (chatIdRaw !== "" && !isValidTelegramChatId(chatIdRaw)) {
    errors.push(
      `invalid ${TELEGRAM_TICKER_CHAT_ID_ENV}: expected a numeric Telegram chat id`,
    );
  }
  const baseUrlRaw = get("F402_BASE_URL");
  if (baseUrlRaw !== "" && !isBareHttpOrigin(baseUrlRaw)) {
    errors.push("F402_BASE_URL must be a bare http(s) origin");
  }

  const missingRequired = TICKER_TELEGRAM_REQUIRED_ENV_KEYS.filter(
    (key) => get(key) === "",
  );

  return {
    envFile: options.envFile,
    exists,
    mode: options.file?.mode ?? null,
    permissionsOk: options.file?.permissionsOk ?? null,
    botToken: get(TELEGRAM_TICKER_BOT_TOKEN_ENV) === "" ? "missing" : "set",
    chatId: chatIdRaw === "" ? null : chatIdRaw,
    watchLogins,
    repeatLogins,
    repeatIntervalMs: repeatInterval.value,
    repeatIntervalDefaulted: repeatInterval.defaulted,
    intervalMs: interval.value,
    intervalDefaulted: interval.defaulted,
    richMessages: parseRichMessagesEnabled(
      get(TELEGRAM_TICKER_RICH_MESSAGES_ENV) || undefined,
    ),
    nicknames,
    agentId: get("F402_AGENT_ID") === "" ? null : get("F402_AGENT_ID"),
    baseUrl: baseUrlRaw === "" ? null : baseUrlRaw,
    missingRequired,
    warnings,
    errors,
  };
}

export function formatTickerConfigLines(
  summary: TickerConfigSummary,
): readonly string[] {
  const mode =
    summary.mode === null
      ? "mode=unknown"
      : `mode=${summary.mode}${summary.permissionsOk === false ? " (insecure; expected 0600)" : ""}`;
  const nicknameText = Object.entries(summary.nicknames)
    .map(([login, nickname]) => `${login}=${nickname}`)
    .join(",");
  const lines = [
    `env_file: ${summary.envFile} (${summary.exists ? mode : "missing"})`,
    `bot_token: ${summary.botToken}`,
    `chat_id: ${summary.chatId ?? "missing"}`,
    `watch_logins: ${summary.watchLogins.length > 0 ? summary.watchLogins.join(",") : "(none)"}`,
    `repeat_logins: ${summary.repeatLogins.length > 0 ? summary.repeatLogins.join(",") : "off"} (interval_ms=${summary.repeatIntervalMs}${summary.repeatIntervalDefaulted ? ", default" : ""})`,
    `poll_interval_ms: ${summary.intervalMs}${summary.intervalDefaulted ? " (default)" : ""}`,
    `rich_messages: ${summary.richMessages ? "on" : "off"}`,
    `nicknames: ${nicknameText === "" ? "(none)" : nicknameText}`,
    `agent_id: ${summary.agentId ?? "missing"}`,
    `base_url: ${summary.baseUrl ?? "missing"}`,
  ];
  if (summary.missingRequired.length > 0) {
    lines.push(`missing_required: ${summary.missingRequired.join(",")}`);
  }
  for (const warning of summary.warnings) lines.push(`warning: ${warning}`);
  for (const error of summary.errors) lines.push(`error: ${error}`);
  return lines;
}

export interface LaunchctlPrintStatus {
  readonly loaded: boolean;
  readonly state: string | null;
  readonly pid: number | null;
  readonly runs: number | null;
  readonly lastExitCode: number | null;
}

export function parseLaunchctlPrint(output: string): LaunchctlPrintStatus {
  const state = /^\s*state = (.+)$/mu.exec(output)?.[1]?.trim() ?? null;
  const pidRaw = /^\s*pid = (\d+)$/mu.exec(output)?.[1];
  const runsRaw = /^\s*runs = (\d+)$/mu.exec(output)?.[1];
  const exitRaw = /^\s*last exit code = (-?\d+)$/mu.exec(output)?.[1];
  return {
    loaded: true,
    state,
    pid: pidRaw === undefined ? null : Number(pidRaw),
    runs: runsRaw === undefined ? null : Number(runsRaw),
    lastExitCode: exitRaw === undefined ? null : Number(exitRaw),
  };
}

export const NOT_LOADED_STATUS: LaunchctlPrintStatus = {
  loaded: false,
  state: null,
  pid: null,
  runs: null,
  lastExitCode: null,
};

export function tailLogLines(text: string, lines: number): string {
  if (lines <= 0) return "";
  const parts = text.replace(/\r\n/gu, "\n").split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts.slice(Math.max(0, parts.length - lines)).join("\n");
}

export function normalizeWatchLoginsFlag(raw: string): string {
  return parseWatchLogins(raw).join(",");
}

export function normalizeRepeatLoginsFlag(raw: string): TickerEnvUpdate {
  const parsed = parseRepeatLogins(raw);
  return parsed.length === 0 ? null : parsed.join(",");
}

export function normalizeIntervalMsFlag(
  key: string,
  raw: string,
  min: number,
): string {
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (trimmed === "" || !Number.isSafeInteger(parsed)) {
    throw new Error(`${key} must be an integer`);
  }
  if (parsed < min) {
    throw new Error(`${key} must be at least ${min}`);
  }
  return String(parsed);
}

export function normalizeNicknamesFlag(raw: string): TickerEnvUpdate {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  parseTickerNicknames(trimmed);
  return trimmed;
}

export function normalizeRichMessagesFlag(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (value === "on" || value === "true" || value === "1") return "1";
  if (value === "off" || value === "false" || value === "0") return "0";
  throw new Error("--rich-messages must be on or off");
}

export function normalizeChatIdFlag(raw: string): string {
  const trimmed = raw.trim();
  if (!isValidTelegramChatId(trimmed)) {
    throw new Error("invalid --chat-id: expected a numeric Telegram chat id");
  }
  return trimmed;
}

export function normalizeBaseUrlFlag(raw: string): string {
  const trimmed = raw.trim();
  if (!isBareHttpOrigin(trimmed)) {
    throw new Error(
      "--base-url must be a bare http(s) origin (no path, query, or fragment)",
    );
  }
  return new URL(trimmed).origin;
}

export const TICKER_TELEGRAM_CONFIG_KEY_ALIASES: Readonly<
  Record<string, string>
> = {
  "watch-logins": TELEGRAM_TICKER_WATCH_LOGINS_ENV,
  "repeat-logins": TELEGRAM_TICKER_REPEAT_LOGINS_ENV,
  "repeat-interval-ms": TELEGRAM_TICKER_REPEAT_INTERVAL_MS_ENV,
  "interval-ms": TELEGRAM_TICKER_INTERVAL_MS_ENV,
  nicknames: TELEGRAM_TICKER_NICKNAMES_ENV,
  "rich-messages": TELEGRAM_TICKER_RICH_MESSAGES_ENV,
  "chat-id": TELEGRAM_TICKER_CHAT_ID_ENV,
  "agent-id": "F402_AGENT_ID",
  "base-url": "F402_BASE_URL",
  "state-dir": TELEGRAM_TICKER_STATE_DIR_ENV,
};

export const TICKER_TELEGRAM_UNSETTABLE_CONFIG_KEYS: ReadonlySet<string> =
  new Set([
    "repeat-logins",
    "repeat-interval-ms",
    "interval-ms",
    "nicknames",
    "rich-messages",
    "state-dir",
  ]);

export function resolveTickerConfigKeyAlias(raw: string): string | null {
  const key = raw.trim();
  if (key in TICKER_TELEGRAM_CONFIG_KEY_ALIASES) {
    return TICKER_TELEGRAM_CONFIG_KEY_ALIASES[key] ?? null;
  }
  for (const envKey of Object.values(TICKER_TELEGRAM_CONFIG_KEY_ALIASES)) {
    if (envKey === key) return envKey;
  }
  return null;
}
