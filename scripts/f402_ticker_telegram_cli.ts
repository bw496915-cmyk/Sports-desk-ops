#!/usr/bin/env bun
/**
 * @file scripts/f402_ticker_telegram_cli.ts
 * @description Manage the F402 live-bet Telegram ticker: status, launchd start/stop/
 * restart, env-file config edits, log tailing, daemon one-shot commands, and installer
 * passthrough. Secret values (the bot token) are never printed or accepted in argv.
 *
 * Usage:
 *   bun run telegram:ticker:ctl status [--json] [--env-file <path>]
 *   bun run telegram:ticker:ctl start|stop|restart
 *   bun run telegram:ticker:ctl config show [--json]
 *   bun run telegram:ticker:ctl config set --watch-logins <csv> ... [--restart] [--dry-run]
 *   bun run telegram:ticker:ctl config unset <key> [--restart]
 *   bun run telegram:ticker:ctl logs [--follow] [--lines <n>] [--stdout] [--log-dir <path>]
 *   bun run telegram:ticker:ctl test-send|discover-chat
 *   bun run telegram:ticker:ctl dry-run [--from-body <path>]
 *   bun run telegram:ticker:ctl install [--create-env] [--no-load] [--dry-run] [--print]
 *   bun run telegram:ticker:ctl uninstall
 *
 * Exit codes: 0 ok, 1 operation/config/service failure, 2 usage error.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  F402_TICKER_TELEGRAM_LABEL,
  NOT_LOADED_STATUS,
  TICKER_TELEGRAM_CONFIG_KEY_ALIASES,
  TICKER_TELEGRAM_UNSETTABLE_CONFIG_KEYS,
  defaultTickerTelegramEnvFile,
  defaultTickerTelegramPlistPath,
  formatTickerConfigLines,
  normalizeBaseUrlFlag,
  normalizeChatIdFlag,
  normalizeIntervalMsFlag,
  normalizeNicknamesFlag,
  normalizeRepeatLoginsFlag,
  normalizeRichMessagesFlag,
  normalizeWatchLoginsFlag,
  parseLaunchctlPrint,
  parseTickerEnvText,
  resolveTickerConfigKeyAlias,
  summarizeTickerConfig,
  tailLogLines,
  updateTickerEnvText,
  writeTickerEnvFileAtomic,
  type LaunchctlPrintStatus,
  type TickerConfigSummary,
  type TickerEnvUpdate,
} from "../lib/f402_ticker_telegram_ctl.ts";
import {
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
  parseConfirmIntents,
  parseConfirmedTickerCards,
  parseOpenTickerCards,
  resolveTickerStatePath,
  createTickerForumTopic,
  closeTickerForumTopic,
  reopenTickerForumTopic,
  TELEGRAM_TICKER_BOT_TOKEN_ENV,
} from "../lib/f402_ticker_telegram.ts";
import { TickerLedger, ensureTopicFlow } from "../lib/ticker_ledger.ts";
import { formatTable, inspectPretty } from "../lib/debug.ts";
import {
  BUILTIN_ROUTE_KEYS,
  parseSupergroupChatId,
  topicDisplayName,
  topicIconColorFor,
} from "../lib/ticker_rules.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const ROOT = resolve(import.meta.dir, "..");
const DAEMON_PATH = join(ROOT, "scripts", "f402_ticker_telegram_daemon.ts");
const INSTALLER_PATH = join(
  ROOT,
  "scripts",
  "install_f402_ticker_telegram_agent.sh",
);
const DEFAULT_LOG_DIR = join(ROOT, "scratch");

const HELP = `F402 live-bet Telegram ticker manager

Usage:
  bun run telegram:ticker:ctl status [--json]
  bun run telegram:ticker:ctl start|stop|restart
  bun run telegram:ticker:ctl config show [--json]
  bun run telegram:ticker:ctl config set [options] [--restart] [--dry-run] [--json]
  bun run telegram:ticker:ctl config unset <key> [--restart] [--json]
  bun run telegram:ticker:ctl logs [--follow] [--lines <n>] [--stdout] [--log-dir <path>]
  bun run telegram:ticker:ctl test-send|discover-chat
  bun run telegram:ticker:ctl dry-run [--from-body <path>]
  bun run telegram:ticker:ctl ticket <wagerNumber>
  bun run telegram:ticker:ctl inspect <wagerNumber> [--json]
  bun run telegram:ticker:ctl tickets [state] [--json]
  bun run telegram:ticker:ctl topic list|health [--json]
  bun run telegram:ticker:ctl topic ensure <slug>
  bun run telegram:ticker:ctl topic ensure-all
  bun run telegram:ticker:ctl topic reconcile <opId> <threadId>
  bun run telegram:ticker:ctl install [--create-env] [--no-load] [--dry-run] [--print]
  bun run telegram:ticker:ctl uninstall

Options:
  --env-file <path>          Runtime env file (default ~/.local/state/sportsdesk/f402-ticker-telegram.env)
  --json                     Machine-readable output (status, config)
  --watch-logins <csv>       Set watched logins (validated, normalized)
  --repeat-logins <csv>      Set repeat logins; empty clears (must be watched)
  --repeat-interval-ms <n>   Set repeat cadence (min ${TELEGRAM_TICKER_MIN_REPEAT_INTERVAL_MS}, default ${TELEGRAM_TICKER_DEFAULT_REPEAT_INTERVAL_MS})
  --interval-ms <n>          Set poll cadence (min ${TELEGRAM_TICKER_MIN_INTERVAL_MS}, default ${TELEGRAM_TICKER_DEFAULT_INTERVAL_MS})
  --nicknames <LOGIN=NICK>   Set footer nickname entries; empty clears
  --rich-messages on|off     Toggle Bot API rich cards
  --chat-id <id>             Set the numeric Telegram chat id
  --agent-id <id>            Set F402_AGENT_ID
  --base-url <origin>        Set bare F402_BASE_URL origin
  --state-dir <path>         Set F402_TICKER_STATE_DIR
  --restart                  Restart the LaunchAgent after config set/unset
  --dry-run                  config set: print plan without writing; install: installer dry run
  --from-body <path>         dry-run: replay a saved ticker body (never sends)
  --log-dir <path>           Log directory (default <repo>/scratch)
  --lines <n>                Log lines to print (default 50)
  -f, --follow               Follow the log with tail -f
  --stdout                   Read the stdout log instead of stderr
  --create-env               install: create the env file interactively at 0600
  --no-load                  install: write plist without bootstrapping
  --print                    install: render plist to stdout only
  -h, --help                 Show this help

Config keys for 'config unset': ${[...TICKER_TELEGRAM_UNSETTABLE_CONFIG_KEYS].join(", ")}
(env names such as ${TELEGRAM_TICKER_REPEAT_LOGINS_ENV} are accepted too)

Examples:
  bun run telegram:ticker:ctl status
  bun run telegram:ticker:ctl config set --watch-logins CCC88412,CCC88413 --repeat-logins CCC88412 --restart
  bun run telegram:ticker:ctl config set --nicknames CCC88412=GREAT_DANES --rich-messages on
  bun run telegram:ticker:ctl config unset repeat-logins --restart
  bun run telegram:ticker:ctl logs -f --lines 100
  bun run telegram:ticker:ctl dry-run --from-body scratch/ticker.json
  bun run telegram:ticker:ctl test-send
`;

class CliUsageError extends Error {}

const CLI_OPTIONS = {
  "env-file": { type: "string" },
  json: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
  restart: { type: "boolean", default: false },
  "dry-run": { type: "boolean", default: false },
  "watch-logins": { type: "string" },
  "repeat-logins": { type: "string" },
  "repeat-interval-ms": { type: "string" },
  "interval-ms": { type: "string" },
  nicknames: { type: "string" },
  "rich-messages": { type: "string" },
  "chat-id": { type: "string" },
  "agent-id": { type: "string" },
  "base-url": { type: "string" },
  "state-dir": { type: "string" },
  follow: { type: "boolean", short: "f", default: false },
  stdout: { type: "boolean", default: false },
  lines: { type: "string" },
  "log-dir": { type: "string" },
  "from-body": { type: "string" },
  "create-env": { type: "boolean", default: false },
  "no-load": { type: "boolean", default: false },
  print: { type: "boolean", default: false },
} as const;

type CliValues = {
  readonly [K in keyof typeof CLI_OPTIONS]?: (typeof CLI_OPTIONS)[K] extends {
    type: "boolean";
  }
    ? boolean
    : string;
};

interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly spawnError: string | null;
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function resolveEnvFile(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (value === "") return defaultTickerTelegramEnvFile();
  return resolve(expandHome(value));
}

function readEnvFileText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(
      `cannot read env file ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function readConfigSummary(envFile: string): TickerConfigSummary {
  if (!existsSync(envFile)) {
    return summarizeTickerConfig({
      envFile,
      text: null,
      file: { mode: null, permissionsOk: null },
    });
  }
  const stats = statSync(envFile);
  const perms = stats.mode & 0o777;
  const text = readEnvFileText(envFile);
  return summarizeTickerConfig({
    envFile,
    text,
    file: {
      mode: perms.toString(8).padStart(4, "0"),
      permissionsOk: (perms & 0o077) === 0,
    },
  });
}

function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

function runLaunchctl(args: readonly string[]): CommandResult {
  try {
    const proc = spawnSyncBounded({
      cmd: ["launchctl", ...args],
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: proc.exitCode ?? -1,
      stdout: new TextDecoder().decode(proc.stdout),
      stderr: new TextDecoder().decode(proc.stderr),
      spawnError: null,
    };
  } catch (error) {
    return {
      code: -1,
      stdout: "",
      stderr: "",
      spawnError: error instanceof Error ? error.message : String(error),
    };
  }
}

interface ServiceStatusView extends LaunchctlPrintStatus {
  readonly label: string;
  readonly plistPath: string;
  readonly plistInstalled: boolean;
  readonly error: string | null;
}

function readServiceStatus(): ServiceStatusView {
  const plistPath = defaultTickerTelegramPlistPath();
  const plistInstalled = existsSync(plistPath);
  const result = runLaunchctl([
    "print",
    `gui/${currentUid()}/${F402_TICKER_TELEGRAM_LABEL}`,
  ]);
  if (result.spawnError !== null) {
    return {
      ...NOT_LOADED_STATUS,
      label: F402_TICKER_TELEGRAM_LABEL,
      plistPath,
      plistInstalled,
      error: result.spawnError,
    };
  }
  if (result.code !== 0) {
    return {
      ...NOT_LOADED_STATUS,
      label: F402_TICKER_TELEGRAM_LABEL,
      plistPath,
      plistInstalled,
      error: null,
    };
  }
  return {
    ...parseLaunchctlPrint(result.stdout),
    label: F402_TICKER_TELEGRAM_LABEL,
    plistPath,
    plistInstalled,
    error: null,
  };
}

function formatServiceStatus(view: ServiceStatusView): string {
  if (view.error !== null) {
    return `service: unavailable (${view.error})`;
  }
  if (!view.loaded) {
    return `service: not loaded (${view.label})`;
  }
  const parts = [`state=${view.state ?? "unknown"}`];
  if (view.pid !== null) parts.push(`pid=${view.pid}`);
  if (view.runs !== null) parts.push(`runs=${view.runs}`);
  if (view.lastExitCode !== null) parts.push(`last_exit=${view.lastExitCode}`);
  return `service: ${parts.join(" ")} (${view.label})`;
}

interface ServiceActionResult {
  readonly ok: boolean;
  readonly message: string;
}

function launchctlFailure(
  action: string,
  result: CommandResult,
): ServiceActionResult {
  const detail =
    result.spawnError ??
    (result.stderr.trim() !== ""
      ? result.stderr.trim()
      : `exit ${result.code}`);
  return { ok: false, message: `${action} failed: ${detail}` };
}

function runServiceAction(
  action: "start" | "stop" | "restart",
): ServiceActionResult {
  const uid = currentUid();
  const label = F402_TICKER_TELEGRAM_LABEL;
  const status = readServiceStatus();
  if (status.error !== null) {
    return {
      ok: false,
      message: `cannot query launchctl: ${status.error}`,
    };
  }
  if (action === "stop") {
    if (!status.loaded) return { ok: true, message: `not loaded: ${label}` };
    const result = runLaunchctl(["bootout", `gui/${uid}/${label}`]);
    if (result.code !== 0 || result.spawnError !== null) {
      return launchctlFailure("stop", result);
    }
    return { ok: true, message: `stopped: ${label}` };
  }
  if (action === "restart") {
    if (status.loaded) {
      const result = runLaunchctl(["kickstart", "-k", `gui/${uid}/${label}`]);
      if (result.code !== 0 || result.spawnError !== null) {
        return launchctlFailure("restart", result);
      }
      return { ok: true, message: `restarted: ${label}` };
    }
    if (!status.plistInstalled) {
      return {
        ok: false,
        message: `not installed: ${status.plistPath} (run telegram:ticker:ctl install)`,
      };
    }
    const result = runLaunchctl(["bootstrap", `gui/${uid}`, status.plistPath]);
    if (result.code !== 0 || result.spawnError !== null) {
      return launchctlFailure("start", result);
    }
    return { ok: true, message: `started: ${label} (was not loaded)` };
  }
  // start
  if (status.loaded) {
    if (status.state === "running") {
      return {
        ok: true,
        message: `already running: ${label}${status.pid === null ? "" : ` pid=${status.pid}`}`,
      };
    }
    const result = runLaunchctl(["kickstart", `gui/${uid}/${label}`]);
    if (result.code !== 0 || result.spawnError !== null) {
      return launchctlFailure("start", result);
    }
    return { ok: true, message: `started: ${label}` };
  }
  if (!status.plistInstalled) {
    return {
      ok: false,
      message: `not installed: ${status.plistPath} (run telegram:ticker:ctl install)`,
    };
  }
  const result = runLaunchctl(["bootstrap", `gui/${uid}`, status.plistPath]);
  if (result.code !== 0 || result.spawnError !== null) {
    return launchctlFailure("start", result);
  }
  return { ok: true, message: `started: ${label}` };
}

interface TickerStateCounts {
  readonly dir: string;
  readonly openCards: number;
  readonly confirmedCards: number;
  readonly pendingIntents: number;
}

async function readTickerStateCounts(
  env: ReadonlyMap<string, string>,
): Promise<TickerStateCounts> {
  const envObject: Record<string, string | undefined> = {};
  for (const [key, value] of env) envObject[key] = value;
  const openPath = resolveTickerStatePath(
    "f402-ticker-open-cards.json",
    envObject,
  );
  const confirmedPath = resolveTickerStatePath(
    "f402-ticker-confirmed-cards.json",
    envObject,
  );
  const intentsPath = resolveTickerStatePath(
    "f402-ticker-confirm-intents.json",
    envObject,
  );
  const read = async (path: string): Promise<string> => {
    if (!existsSync(path)) return "";
    return Bun.file(path).text();
  };
  const [openText, confirmedText, intentsText] = await Promise.all([
    read(openPath),
    read(confirmedPath),
    read(intentsPath),
  ]);
  return {
    dir: dirname(openPath),
    openCards: parseOpenTickerCards(openText).size,
    confirmedCards: parseConfirmedTickerCards(confirmedText).size,
    pendingIntents: parseConfirmIntents(intentsText).size,
  };
}

async function commandStatus(envFile: string, json: boolean): Promise<number> {
  const config = readConfigSummary(envFile);
  const service = readServiceStatus();
  const envText = config.exists ? readEnvFileText(envFile) : "";
  const state = await readTickerStateCounts(parseTickerEnvText(envText));
  if (json) {
    console.log(
      JSON.stringify(
        {
          service: {
            label: service.label,
            plistPath: service.plistPath,
            plistInstalled: service.plistInstalled,
            loaded: service.loaded,
            state: service.state,
            pid: service.pid,
            runs: service.runs,
            lastExitCode: service.lastExitCode,
            error: service.error,
          },
          config,
          state,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  console.log(formatServiceStatus(service));
  console.log(
    `plist: ${service.plistPath} (${service.plistInstalled ? "installed" : "missing"})`,
  );
  for (const line of formatTickerConfigLines(config)) console.log(line);
  console.log(
    `state: open=${state.openCards} confirmed=${state.confirmedCards} intents=${state.pendingIntents} (${state.dir})`,
  );
  return 0;
}

function commandConfigShow(envFile: string, json: boolean): number {
  const config = readConfigSummary(envFile);
  if (json) {
    console.log(JSON.stringify(config, null, 2));
    return 0;
  }
  for (const line of formatTickerConfigLines(config)) console.log(line);
  return 0;
}

function buildConfigSetUpdates(
  values: CliValues,
): Record<string, TickerEnvUpdate> {
  const updates: Record<string, TickerEnvUpdate> = {};
  const setFlag = (
    flag: string,
    envKey: string,
    normalize: (raw: string) => TickerEnvUpdate,
  ): void => {
    const raw = values[flag as keyof CliValues];
    if (typeof raw !== "string") return;
    try {
      updates[envKey] = normalize(raw);
    } catch (error) {
      throw new CliUsageError(
        `--${flag}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  setFlag("watch-logins", TELEGRAM_TICKER_WATCH_LOGINS_ENV, (raw) =>
    normalizeWatchLoginsFlag(raw),
  );
  setFlag("repeat-logins", TELEGRAM_TICKER_REPEAT_LOGINS_ENV, (raw) =>
    normalizeRepeatLoginsFlag(raw),
  );
  setFlag("repeat-interval-ms", TELEGRAM_TICKER_REPEAT_INTERVAL_MS_ENV, (raw) =>
    normalizeIntervalMsFlag(
      TELEGRAM_TICKER_REPEAT_INTERVAL_MS_ENV,
      raw,
      TELEGRAM_TICKER_MIN_REPEAT_INTERVAL_MS,
    ),
  );
  setFlag("interval-ms", TELEGRAM_TICKER_INTERVAL_MS_ENV, (raw) =>
    normalizeIntervalMsFlag(
      TELEGRAM_TICKER_INTERVAL_MS_ENV,
      raw,
      TELEGRAM_TICKER_MIN_INTERVAL_MS,
    ),
  );
  setFlag("nicknames", TELEGRAM_TICKER_NICKNAMES_ENV, (raw) =>
    normalizeNicknamesFlag(raw),
  );
  setFlag("rich-messages", TELEGRAM_TICKER_RICH_MESSAGES_ENV, (raw) =>
    normalizeRichMessagesFlag(raw),
  );
  setFlag("chat-id", TELEGRAM_TICKER_CHAT_ID_ENV, (raw) =>
    normalizeChatIdFlag(raw),
  );
  setFlag("base-url", "F402_BASE_URL", (raw) => normalizeBaseUrlFlag(raw));
  setFlag("agent-id", "F402_AGENT_ID", (raw) => {
    const trimmed = raw.trim();
    if (trimmed === "") throw new Error("must not be empty");
    if (/[\r\n\0]/u.test(trimmed)) {
      throw new Error("must be a single line without control characters");
    }
    return trimmed;
  });
  setFlag("state-dir", TELEGRAM_TICKER_STATE_DIR_ENV, (raw) => {
    const trimmed = raw.trim();
    if (trimmed === "") {
      throw new Error("must not be empty");
    }
    return resolve(expandHome(trimmed));
  });
  if (Object.keys(updates).length === 0) {
    throw new CliUsageError(
      "config set needs at least one of --watch-logins, --repeat-logins, --repeat-interval-ms, --interval-ms, --nicknames, --rich-messages, --chat-id, --agent-id, --base-url, --state-dir",
    );
  }
  return updates;
}

function applyConfigUpdates(options: {
  readonly envFile: string;
  readonly updates: Readonly<Record<string, TickerEnvUpdate>>;
  readonly json: boolean;
  readonly dryRun: boolean;
  readonly restart: boolean;
}): number {
  if (!existsSync(options.envFile)) {
    console.error(
      `f402-ticker-ctl: env file not found: ${options.envFile} (create it with 'bun run telegram:ticker:ctl install --create-env')`,
    );
    return 1;
  }
  const existingText = readEnvFileText(options.envFile);
  const nextText = updateTickerEnvText(existingText, options.updates);
  const changedKeys = Object.keys(options.updates);
  const nextSummary = summarizeTickerConfig({
    envFile: options.envFile,
    text: nextText,
  });
  if (nextSummary.errors.length > 0) {
    console.error("f402-ticker-ctl: refusing to write invalid config:");
    for (const error of nextSummary.errors) console.error(`  - ${error}`);
    return 1;
  }
  if (options.dryRun) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            dryRun: true,
            envFile: options.envFile,
            wouldUpdate: changedKeys,
            config: nextSummary,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `dry-run: would update ${options.envFile}: ${changedKeys.join(",")}`,
      );
      for (const line of formatTickerConfigLines(nextSummary))
        console.log(line);
    }
    return 0;
  }
  writeTickerEnvFileAtomic(options.envFile, nextText);
  const summary = readConfigSummary(options.envFile);
  let restartResult: ServiceActionResult | null = null;
  if (options.restart) restartResult = runServiceAction("restart");
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          updated: changedKeys,
          envFile: options.envFile,
          config: summary,
          restart: restartResult,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(`updated ${options.envFile}: ${changedKeys.join(",")}`);
    if (summary.warnings.length > 0) {
      for (const warning of summary.warnings)
        console.log(`warning: ${warning}`);
    }
    if (summary.missingRequired.length > 0) {
      console.log(
        `warning: missing required keys: ${summary.missingRequired.join(",")}`,
      );
    }
    if (restartResult !== null) {
      if (restartResult.ok) console.log(restartResult.message);
      else console.error(restartResult.message);
    } else {
      console.log("apply changes: bun run telegram:ticker:ctl restart");
    }
  }
  return restartResult !== null && !restartResult.ok ? 1 : 0;
}

function commandConfigUnset(
  envFile: string,
  rawKey: string,
  options: { readonly json: boolean; readonly restart: boolean },
): number {
  const envKey = resolveTickerConfigKeyAlias(rawKey);
  const allowed = new Set(
    [...TICKER_TELEGRAM_UNSETTABLE_CONFIG_KEYS].map(
      (alias) => TICKER_TELEGRAM_CONFIG_KEY_ALIASES[alias],
    ),
  );
  if (envKey === null || !allowed.has(envKey)) {
    throw new CliUsageError(
      `config unset cannot remove ${JSON.stringify(rawKey)}; unsettable keys: ${[...TICKER_TELEGRAM_UNSETTABLE_CONFIG_KEYS].join(", ")}`,
    );
  }
  return applyConfigUpdates({
    envFile,
    updates: { [envKey]: null },
    json: options.json,
    dryRun: false,
    restart: options.restart,
  });
}

async function commandLogs(options: {
  readonly follow: boolean;
  readonly stdout: boolean;
  readonly lines: number;
  readonly logDir: string;
}): Promise<number> {
  const fileName = options.stdout
    ? "f402-ticker-telegram.stdout.log"
    : "f402-ticker-telegram.stderr.log";
  const path = join(options.logDir, fileName);
  if (!existsSync(path)) {
    console.error(`f402-ticker-ctl: log file not found: ${path}`);
    return 1;
  }
  if (options.follow) {
    const proc = Bun.spawn(["tail", "-n", String(options.lines), "-f", path], {
      stdout: "inherit",
      stderr: "inherit",
    });
    return await proc.exited;
  }
  const text = await Bun.file(path).text();
  const tail = tailLogLines(text, options.lines);
  if (tail !== "") process.stdout.write(`${tail}\n`);
  return 0;
}

function buildDaemonChildEnv(): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(child)) {
    if (
      key.startsWith("TELEGRAM_TICKER_") ||
      key === "F402_AGENT_ID" ||
      key === "F402_BASE_URL" ||
      key === "F402_TICKER_STATE_DIR"
    ) {
      delete child[key];
    }
  }
  return child;
}

async function runDaemonWithEnvFile(
  envFile: string,
  args: readonly string[],
): Promise<number> {
  if (!existsSync(envFile)) {
    console.error(`f402-ticker-ctl: env file not found: ${envFile}`);
    return 1;
  }
  const proc = Bun.spawn(
    [
      process.execPath,
      "--no-orphans",
      `--env-file=${envFile}`,
      "run",
      DAEMON_PATH,
      ...args,
    ],
    {
      cwd: ROOT,
      env: buildDaemonChildEnv(),
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  return await proc.exited;
}

function commandInstall(
  envFile: string,
  values: CliValues,
): Promise<number> | number {
  const args = [
    "bash",
    INSTALLER_PATH,
    "install",
    "--repo-path",
    ROOT,
    "--env-file",
    envFile,
  ];
  if (values["create-env"]) args.push("--create-env");
  if (values["no-load"]) args.push("--no-load");
  if (values["dry-run"]) args.push("--dry-run");
  if (values.print) args.push("--print");
  return runShellInherited(args);
}

async function runShellInherited(args: readonly string[]): Promise<number> {
  const proc = Bun.spawn([...args], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  return await proc.exited;
}

function parseLinesFlag(raw: string | undefined): number {
  const value = (raw ?? "50").trim();
  const parsed = Number(value);
  if (value === "" || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new CliUsageError("--lines must be a positive integer");
  }
  return parsed;
}

/**
 * Node's parseArgs treats a value starting with '-' as another option. Negative
 * Telegram group/channel chat ids are valid, so rewrite that one pair into
 * `--chat-id=<id>` before parsing.
 */
function normalizeCliArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    if (arg === "--chat-id" && next !== undefined && /^-\d+$/u.test(next)) {
      out.push(`--chat-id=${next}`);
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

async function commandTopic(
  action: string,
  actionArgs: readonly string[],
  envFile: string,
  json: boolean,
): Promise<number> {
  const envText = readEnvFileText(envFile);
  const envMap = parseTickerEnvText(envText);
  const envObject = Object.fromEntries(envMap);
  const supergroupChatId = parseSupergroupChatId(envObject);
  const token = (envMap.get(TELEGRAM_TICKER_BOT_TOKEN_ENV) ?? "").trim();
  const ledger = new TickerLedger(
    resolveTickerStatePath("ticker-ledger.sqlite", envObject),
  );
  try {
    if (action === "list") {
      if (actionArgs.length > 0)
        throw new CliUsageError("topic list takes no arguments");
      if (supergroupChatId === null) {
        console.error(
          "topic list: TELEGRAM_TICKER_SUPERGROUP_CHAT_ID is not set in the env file",
        );
        return 1;
      }
      const topics = ledger.listTopics(supergroupChatId);
      if (json)
        console.log(
          JSON.stringify({ chatId: supergroupChatId, topics }, null, 2),
        );
      else if (topics.length === 0) console.log("(no topics in ledger)");
      else {
        const colorName = (iconColor: number | null): string =>
          iconColor === null
            ? "-"
            : ((
                {
                  7322096: "blue",
                  16766590: "yellow",
                  13338331: "violet",
                  9367192: "green",
                  16749490: "rose",
                  16478047: "red",
                } as Record<number, string>
              )[iconColor] ?? String(iconColor));
        console.log(
          formatTable(
            topics.map((t) => ({
              slug: t.slug,
              family: t.slug.split("/")[0] ?? t.slug,
              color: colorName(t.iconColor),
              thread: t.threadId,
              name: t.name ?? "-",
              state: t.isClosed ? "closed" : "open",
              source: t.source,
            })),
            ["slug", "family", "color", "thread", "name", "state", "source"],
          ),
        );
      }
      return 0;
    }
    if (action === "health") {
      if (actionArgs.length > 0)
        throw new CliUsageError("topic health takes no arguments");
      const counts = ledger.pendingCounts();
      let probe: Record<string, unknown> = {
        configured: supergroupChatId !== null,
      };
      if (supergroupChatId !== null && token !== "") {
        const call = async (method: string, body: Record<string, unknown>) => {
          const r = await fetch(
            `https://api.telegram.org/bot${token}/${method}`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(6000),
            },
          );
          return (await r.json().catch(() => ({}))) as Record<string, any>;
        };
        const me = await call("getMe", {});
        const botId = me.result?.id as number | undefined;
        const chat = await call("getChat", { chat_id: supergroupChatId });
        const member =
          botId !== undefined
            ? await call("getChatMember", {
                chat_id: supergroupChatId,
                user_id: botId,
              })
            : null;
        probe = {
          configured: true,
          isForum: chat.result?.is_forum === true,
          botStatus: member?.result?.status ?? null,
          canManageTopics: member?.result?.can_manage_topics === true,
          canDeleteMessages: member?.result?.can_delete_messages === true,
        };
      }
      const payload = {
        ...probe,
        pendingOps: counts.pending,
        uncertainOps: counts.uncertain,
      };
      if (json) console.log(JSON.stringify(payload, null, 2));
      else console.log(`topic health: ${JSON.stringify(payload)}`);
      return counts.uncertain > 0 ? 1 : 0;
    }
    const ensureOne = async (slug: string) => {
      const displayName = topicDisplayName(slug);
      const result = await ensureTopicFlow(ledger, {
        chatId: supergroupChatId!,
        slug,
        name: displayName,
        iconColor: topicIconColorFor(slug),
        timeoutMs: 20_000,
        createFn: (signal) =>
          createTickerForumTopic({
            botToken: token,
            chatId: supergroupChatId!,
            name: displayName,
            iconColor: topicIconColorFor(slug),
            signal,
          }),
      });
      console.log(
        `topic ensure ${slug}: ${result.status}${result.status === "confirmed" || result.status === "exists" ? ` thread=${result.topic.threadId}` : ""}${"opId" in result ? ` op=${result.opId}` : ""}`,
      );
      if (result.status === "uncertain") {
        console.error(
          "Outcome unknown — do NOT retry. Find the topic in Telegram, then: topic reconcile <opId> <threadId>",
        );
      }
      return result;
    };
    if (action === "ensure") {
      if (actionArgs.length !== 1)
        throw new CliUsageError("topic ensure <slug> takes exactly one slug");
      if (supergroupChatId === null || token === "") {
        console.error(
          "topic ensure needs TELEGRAM_TICKER_SUPERGROUP_CHAT_ID and the bot token in the env file",
        );
        return 1;
      }
      const result = await ensureOne(actionArgs[0]!);
      return result.status === "exists" || result.status === "confirmed"
        ? 0
        : 1;
    }
    if (action === "ensure-all") {
      if (actionArgs.length > 0)
        throw new CliUsageError("topic ensure-all takes no arguments");
      if (supergroupChatId === null || token === "") {
        console.error(
          "topic ensure-all needs TELEGRAM_TICKER_SUPERGROUP_CHAT_ID and the bot token in the env file",
        );
        return 1;
      }
      const slugs = [
        ...BUILTIN_ROUTE_KEYS.filter((k) => k !== "suppressed"),
        "ops",
      ];
      let ready = 0;
      for (const slug of slugs) {
        const result = await ensureOne(slug);
        if (result.status === "exists" || result.status === "confirmed") {
          ready += 1;
        }
      }
      console.log(`topic ensure-all: ${ready}/${slugs.length} topics ready`);
      return ready === slugs.length ? 0 : 1;
    }
    if (action === "close" || action === "reopen") {
      if (actionArgs.length !== 1)
        throw new CliUsageError(
          `topic ${action} <slug> takes exactly one slug`,
        );
      const slug = actionArgs[0]!;
      if (supergroupChatId === null || token === "") {
        console.error(
          `topic ${action} needs TELEGRAM_TICKER_SUPERGROUP_CHAT_ID and the bot token in the env file`,
        );
        return 1;
      }
      const topic = ledger.getTopicBySlug(supergroupChatId, slug);
      if (topic === null || topic.deletedAt !== null) {
        console.error(`topic ${action} ${slug}: no such ledger topic`);
        return 1;
      }
      const helpers = {
        botToken: token,
        chatId: supergroupChatId,
        threadId: topic.threadId,
      };
      const result =
        action === "close"
          ? await closeTickerForumTopic(helpers)
          : await reopenTickerForumTopic(helpers);
      if (!result.ok) {
        console.error(
          `topic ${action} ${slug} failed: ${result.description ?? `HTTP ${result.httpStatus ?? "?"}`}`,
        );
        return 1;
      }
      ledger.applyTopicClosed(
        supergroupChatId,
        topic.threadId,
        action === "close",
        Date.now(),
      );
      console.log(
        `topic ${action} ${slug}: thread=${topic.threadId} closed=${action === "close"}`,
      );
      return 0;
    }
    if (action === "reconcile") {
      if (actionArgs.length !== 2)
        throw new CliUsageError(
          "topic reconcile <opId> <threadId> takes exactly two arguments",
        );
      const threadId = Number(actionArgs[1]);
      if (!Number.isSafeInteger(threadId) || threadId <= 0) {
        throw new CliUsageError(
          "topic reconcile threadId must be a positive integer",
        );
      }
      const op = ledger.getOp(actionArgs[0]!);
      if (op === null) throw new CliUsageError(`unknown op ${actionArgs[0]}`);
      const topic = ledger.reconcile(
        op.opId,
        threadId,
        topicDisplayName(op.slug),
        topicIconColorFor(op.slug),
        Date.now(),
      );
      console.log(
        `topic reconciled: slug=${topic.slug} thread=${topic.threadId}`,
      );
      return 0;
    }
    throw new CliUsageError(
      "topic action must be list, health, ensure, or reconcile",
    );
  } finally {
    ledger.close();
  }
}

function openTickerLedger(envFile: string) {
  const envText = readEnvFileText(envFile);
  const envObject = Object.fromEntries(parseTickerEnvText(envText));
  return new TickerLedger(
    resolveTickerStatePath("ticker-ledger.sqlite", envObject),
  );
}

/**
 * Debug dump for one wager: the open-card row (if any) and ledger ticket
 * state via Bun.inspect (sorted, depth-capped, no custom hooks — the row
 * is wire data). Operator-invoked only; daemon logs stay counts-only.
 */
async function commandInspect(
  envFile: string,
  wagerNumber: string,
  json: boolean,
): Promise<number> {
  const envText = readEnvFileText(envFile);
  const envObject = Object.fromEntries(parseTickerEnvText(envText));
  const openPath = resolveTickerStatePath(
    "f402-ticker-open-cards.json",
    envObject,
  );
  const openText = existsSync(openPath) ? readFileSync(openPath, "utf8") : "";
  const card = parseOpenTickerCards(openText).get(wagerNumber) ?? null;
  const ledger = openTickerLedger(envFile);
  let tickets: ReturnType<TickerLedger["getTicketsByWager"]>;
  try {
    tickets = ledger.getTicketsByWager(wagerNumber);
  } finally {
    ledger.close();
  }
  if (card === null && tickets.length === 0) {
    console.error(
      `inspect ${wagerNumber}: no open card or ticket state recorded`,
    );
    return 1;
  }
  if (json) {
    console.log(JSON.stringify({ wagerNumber, card, tickets }, null, 2));
    return 0;
  }
  if (card !== null) {
    console.log(`open card row (message ${card.messageId}):`);
    // Bun.inspect has no maxStringLength — cap the wire ShortDesc ourselves.
    const rowForInspect =
      card.row.shortDesc.length > 500
        ? {
            ...card.row,
            shortDesc: `${card.row.shortDesc.slice(0, 500)}…(truncated)`,
          }
        : card.row;
    console.log(inspectPretty(rowForInspect));
  }
  for (const t of tickets) {
    console.log(`ticket ${t.wagerNumber} (${t.state}):`);
    console.log(inspectPretty(t));
  }
  return 0;
}

async function commandTicketShow(
  envFile: string,
  wagerNumber: string,
  json: boolean,
): Promise<number> {
  const ledger = openTickerLedger(envFile);
  try {
    const tickets = ledger.getTicketsByWager(wagerNumber);
    if (json) console.log(JSON.stringify({ wagerNumber, tickets }, null, 2));
    else if (tickets.length === 0)
      console.log(`ticket ${wagerNumber}: (no state recorded)`);
    else {
      for (const t of tickets) {
        console.log(
          `${t.wagerNumber} login=${t.login} state=${t.state} route=${t.routeKey ?? "-"} ` +
            `dest=${t.destChatId ?? "-"}:${t.destThreadId ?? "-"} msg=${t.messageId ?? "-"} ` +
            `family=${t.family ?? "-"} subtype=${t.subtype ?? "-"} sport=${t.sport ?? "-"} ` +
            `amountCents=${t.amountCents ?? "-"} reminders=${t.reminderCount} failures=${t.sendFailures}` +
            (t.decision
              ? ` decision=${t.decision}/${t.decisionSource ?? "?"}${t.decidedByUserId ? ` by=${t.decidedByUserId}` : ""}`
              : "") +
            ` firstSeen=${new Date(t.firstSeenAt).toISOString()} updated=${new Date(t.updatedAt).toISOString()}`,
        );
      }
    }
    return tickets.length > 0 ? 0 : 1;
  } finally {
    ledger.close();
  }
}

async function commandTicketList(
  envFile: string,
  state: string | undefined,
  json: boolean,
): Promise<number> {
  const ledger = openTickerLedger(envFile);
  try {
    const tickets = ledger.listTickets(state, 50);
    if (json) console.log(JSON.stringify({ tickets }, null, 2));
    else if (tickets.length === 0) console.log("(no tickets recorded)");
    else {
      console.log(
        formatTable(
          tickets.map((t) => ({
            wager: t.wagerNumber,
            login: t.login,
            sport: t.sport ?? "-",
            state: t.state,
            route: t.routeKey ?? "-",
            amountCents: t.amountCents ?? "-",
            updated: new Date(t.updatedAt).toISOString(),
          })),
          [
            "wager",
            "login",
            "sport",
            "state",
            "route",
            "amountCents",
            "updated",
          ],
        ),
      );
    }
    return 0;
  } finally {
    ledger.close();
  }
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeCliArgv(Bun.argv.slice(2)),
      options: CLI_OPTIONS,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    console.error(
      `f402-ticker-ctl: ${error instanceof Error ? error.message : String(error)}\nRun 'bun run telegram:ticker:ctl --help' for usage.`,
    );
    return 2;
  }
  const values = parsed.values as CliValues;
  const positionals = parsed.positionals;
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (positionals.length === 0) {
    console.error(HELP);
    return 2;
  }
  const command = positionals[0]!;
  const rest = positionals.slice(1);
  const envFile = resolveEnvFile(values["env-file"]);

  switch (command) {
    case "status": {
      if (rest.length > 0) throw new CliUsageError("status takes no arguments");
      return await commandStatus(envFile, values.json === true);
    }
    case "start":
    case "stop":
    case "restart": {
      if (rest.length > 0)
        throw new CliUsageError(`${command} takes no arguments`);
      const result = runServiceAction(command);
      if (result.ok) console.log(result.message);
      else console.error(result.message);
      return result.ok ? 0 : 1;
    }
    case "config": {
      const action = rest[0];
      const actionArgs = rest.slice(1);
      if (action === "show") {
        if (actionArgs.length > 0) {
          throw new CliUsageError("config show takes no arguments");
        }
        return commandConfigShow(envFile, values.json === true);
      }
      if (action === "set") {
        if (actionArgs.length > 0) {
          throw new CliUsageError("config set uses flags only");
        }
        const updates = buildConfigSetUpdates(values);
        return applyConfigUpdates({
          envFile,
          updates,
          json: values.json === true,
          dryRun: values["dry-run"] === true,
          restart: values.restart === true,
        });
      }
      if (action === "unset") {
        if (actionArgs.length !== 1) {
          throw new CliUsageError("config unset <key> takes exactly one key");
        }
        return commandConfigUnset(envFile, actionArgs[0]!, {
          json: values.json === true,
          restart: values.restart === true,
        });
      }
      throw new CliUsageError("config action must be show, set, or unset");
    }
    case "logs": {
      if (rest.length > 0) throw new CliUsageError("logs takes no arguments");
      const logDirRaw = values["log-dir"];
      const logDir =
        typeof logDirRaw === "string" && logDirRaw.trim() !== ""
          ? resolve(expandHome(logDirRaw))
          : DEFAULT_LOG_DIR;
      return await commandLogs({
        follow: values.follow === true,
        stdout: values.stdout === true,
        lines: parseLinesFlag(values.lines),
        logDir,
      });
    }
    case "test-send":
    case "discover-chat": {
      if (rest.length > 0) {
        throw new CliUsageError(`${command} takes no arguments`);
      }
      return await runDaemonWithEnvFile(envFile, [`--${command}`]);
    }
    case "dry-run": {
      if (rest.length > 0)
        throw new CliUsageError("dry-run takes no arguments");
      const args = ["--once", "--dry-run"];
      const fromBody = values["from-body"];
      if (typeof fromBody === "string" && fromBody.trim() !== "") {
        args.push("--from-body", resolve(expandHome(fromBody.trim())));
      }
      return await runDaemonWithEnvFile(envFile, args);
    }
    case "inspect": {
      if (rest.length !== 1)
        throw new CliUsageError(
          "inspect <wagerNumber> takes exactly one argument",
        );
      return await commandInspect(envFile, rest[0]!, values.json === true);
    }
    case "ticket": {
      if (rest.length !== 1)
        throw new CliUsageError(
          "ticket <wagerNumber> takes exactly one argument",
        );
      return await commandTicketShow(envFile, rest[0]!, values.json === true);
    }
    case "tickets": {
      if (rest.length > 1)
        throw new CliUsageError("tickets [state] takes at most one argument");
      return await commandTicketList(envFile, rest[0], values.json === true);
    }
    case "topic": {
      const topicAction = rest[0];
      const topicArgs = rest.slice(1);
      if (topicAction === undefined) {
        throw new CliUsageError(
          "topic action must be list, health, ensure, or reconcile",
        );
      }
      return await commandTopic(
        topicAction,
        topicArgs,
        envFile,
        values.json === true,
      );
    }
    case "install": {
      if (rest.length > 0) throw new CliUsageError("install uses flags only");
      return await commandInstall(envFile, values);
    }
    case "uninstall": {
      if (rest.length > 0)
        throw new CliUsageError("uninstall takes no arguments");
      return await runShellInherited([
        "bash",
        INSTALLER_PATH,
        "uninstall",
        "--repo-path",
        ROOT,
        "--env-file",
        envFile,
      ]);
    }
    default:
      throw new CliUsageError(`unknown command ${JSON.stringify(command)}`);
  }
}

try {
  process.exit(await main());
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`f402-ticker-ctl: ${message}`);
  if (error instanceof CliUsageError) {
    console.error("Run 'bun run telegram:ticker:ctl --help' for usage.");
    process.exit(2);
  }
  process.exit(1);
}
