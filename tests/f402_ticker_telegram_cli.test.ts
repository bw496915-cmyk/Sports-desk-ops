/**
 * @file tests/f402_ticker_telegram_cli.test.ts
 * @description Contract for the F402 ticker management CLI (`telegram:ticker:ctl`):
 * env-file parsing/redaction/validation, launchctl status parsing, log tailing, config
 * edits, service lifecycle, and daemon passthrough. Hermetic: temp dirs + fake launchctl,
 * no network, no live service mutation, synthetic credentials only.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  F402_TICKER_TELEGRAM_LABEL,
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
} from "../lib/f402_ticker_telegram_ctl.ts";
import {
  TELEGRAM_TICKER_INTERVAL_MS_ENV,
  TELEGRAM_TICKER_REPEAT_LOGINS_ENV,
  TELEGRAM_TICKER_RICH_MESSAGES_ENV,
} from "../lib/f402_ticker_telegram.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import { TickerLedger } from "../lib/ticker_ledger.ts";
import { describeOn } from "./fixtures.ts";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "f402_ticker_telegram_cli.ts");
const SYNTHETIC_TOKEN = "TEST-ONLY-TOKEN-NOT-REAL";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeEnvFile(path: string, body: string): void {
  writeFileSync(path, body, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
}

function baseEnvText(extra = ""): string {
  return [
    "# ticker runtime env",
    `TELEGRAM_TICKER_BOT_TOKEN=${SYNTHETIC_TOKEN}`,
    "TELEGRAM_TICKER_CHAT_ID=555000111",
    "TELEGRAM_TICKER_WATCH_LOGINS=watch1, CCC88412",
    "F402_AGENT_ID=AGENT01",
    "F402_BASE_URL=https://www.fantasy402.net",
    "UNKNOWN_KEY=keep-me",
    extra,
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): CliResult {
  const proc = spawnSyncBounded({
    cmd: [process.execPath, "--no-env-file", SCRIPT, ...args],
    cwd: ROOT,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", ...env },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  expect(proc.exitedDueToTimeout ?? false).toBe(false);
  expect(proc.exitedDueToMaxBuffer ?? false).toBe(false);
  return {
    code: proc.exitCode ?? -1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

describe("ticker ctl pure helpers", () => {
  test("env parsing handles quotes, export, comments, and blank lines", () => {
    const env = parseTickerEnvText(
      [
        "# comment",
        "",
        "A=plain",
        'B="quoted value"',
        "C='single'",
        "export D=exported",
        "NOT A LINE",
      ].join("\n"),
    );
    expect(env.get("A")).toBe("plain");
    expect(env.get("B")).toBe("quoted value");
    expect(env.get("C")).toBe("single");
    expect(env.get("D")).toBe("exported");
    expect(env.size).toBe(4);
  });

  test("env update preserves comments/unmanaged keys and collapses duplicates", () => {
    const text = [
      "# keep me",
      "KEEP=one",
      "TARGET=old",
      "",
      "TARGET=old2",
      "TAIL=two",
      "",
    ].join("\n");
    const next = updateTickerEnvText(text, {
      TARGET: "new",
      ADDED: "added",
      REMOVED: null,
    });
    expect(next).toBe(
      [
        "# keep me",
        "KEEP=one",
        "TARGET=new",
        "",
        "TAIL=two",
        "ADDED=added",
        "",
      ].join("\n"),
    );
  });

  test("env update rejects multiline values", () => {
    expect(() => updateTickerEnvText("A=1\n", { A: "x\ny" })).toThrow(
      "single line",
    );
  });

  test("atomic env write uses 0600 and replaces existing content", () => {
    const dir = makeTempDir("f402-ticker-ctl-atomic-");
    const path = join(dir, "ticker.env");
    writeTickerEnvFileAtomic(path, "A=1\n");
    writeTickerEnvFileAtomic(path, "A=2\n");
    expect(readFileSync(path, "utf8")).toBe("A=2\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("config summary redacts token, reports presence, and validates fields", () => {
    const text = [
      `TELEGRAM_TICKER_BOT_TOKEN=${SYNTHETIC_TOKEN}`,
      "TELEGRAM_TICKER_CHAT_ID=555000111",
      "TELEGRAM_TICKER_WATCH_LOGINS=WATCH1,CCC88412",
      "TELEGRAM_TICKER_REPEAT_LOGINS=OTHER9",
      "F402_AGENT_ID=AGENT01",
      "F402_BASE_URL=https://www.fantasy402.net",
      "TELEGRAM_TICKER_NICKNAMES=WATCH1",
      "TELEGRAM_TICKER_INTERVAL_MS=oops",
    ].join("\n");
    const summary = summarizeTickerConfig({
      envFile: "/tmp/ticker.env",
      text,
      file: { mode: "0644", permissionsOk: false },
    });
    expect(summary.exists).toBe(true);
    expect(summary.botToken).toBe("set");
    expect(summary.permissionsOk).toBe(false);
    expect(summary.errors).toContain(
      "repeat login OTHER9 is not in TELEGRAM_TICKER_WATCH_LOGINS",
    );
    expect(
      summary.errors.some((error) => error.includes("LOGIN=NICKNAME")),
    ).toBe(true);
    expect(summary.errors).toContain(
      "TELEGRAM_TICKER_INTERVAL_MS must be an integer",
    );
    expect(JSON.stringify(summary)).not.toContain(SYNTHETIC_TOKEN);
    expect(formatTickerConfigLines(summary).join("\n")).not.toContain(
      SYNTHETIC_TOKEN,
    );
  });

  test("config summary defaults intervals and clamps below-floor values", () => {
    const summary = summarizeTickerConfig({
      envFile: "/tmp/ticker.env",
      text: "TELEGRAM_TICKER_WATCH_LOGINS=WATCH1\nTELEGRAM_TICKER_INTERVAL_MS=500\n",
    });
    expect(summary.intervalMs).toBe(2_000);
    expect(summary.intervalDefaulted).toBe(false);
    expect(summary.repeatIntervalMs).toBe(60_000);
    expect(summary.repeatIntervalDefaulted).toBe(true);
    expect(summary.warnings.some((line) => line.includes("500"))).toBe(true);
  });

  test("launchctl print parser extracts service facts", () => {
    const parsed = parseLaunchctlPrint(
      [
        "gui/501/com.bookdeskops.sportsdesk.f402-ticker-telegram = {",
        "\tstate = running",
        "\tpid = 4242",
        "\truns = 3",
        "\tlast exit code = 0",
        "}",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      loaded: true,
      state: "running",
      pid: 4242,
      runs: 3,
      lastExitCode: 0,
    });
  });

  test("log tail keeps the last lines and strips the trailing newline", () => {
    expect(tailLogLines("a\nb\nc\n", 2)).toBe("b\nc");
    expect(tailLogLines("a\r\nb\r\n", 1)).toBe("b");
    expect(tailLogLines("", 5)).toBe("");
    expect(tailLogLines("a\nb\n", 0)).toBe("");
  });

  test("config value normalizers validate and canonicalize flags", () => {
    expect(normalizeWatchLoginsFlag("watch1, ccc88412, watch1")).toBe(
      "WATCH1,CCC88412",
    );
    expect(normalizeRepeatLoginsFlag("")).toBeNull();
    expect(normalizeRepeatLoginsFlag("ccc88412")).toBe("CCC88412");
    expect(
      normalizeIntervalMsFlag(TELEGRAM_TICKER_INTERVAL_MS_ENV, "3000", 2_000),
    ).toBe("3000");
    expect(() =>
      normalizeIntervalMsFlag(TELEGRAM_TICKER_INTERVAL_MS_ENV, "1000", 2_000),
    ).toThrow("at least 2000");
    expect(normalizeRichMessagesFlag("off")).toBe("0");
    expect(normalizeRichMessagesFlag("on")).toBe("1");
    expect(() => normalizeRichMessagesFlag("maybe")).toThrow("on or off");
    expect(normalizeChatIdFlag("-100123")).toBe("-100123");
    expect(() => normalizeChatIdFlag("@channel")).toThrow("numeric");
    expect(normalizeBaseUrlFlag("https://example.test/")).toBe(
      "https://example.test",
    );
    expect(() => normalizeBaseUrlFlag("https://example.test/path")).toThrow(
      "bare http(s) origin",
    );
    expect(normalizeNicknamesFlag("")).toBeNull();
    expect(normalizeNicknamesFlag("ccc88412=great danes")).toBe(
      "ccc88412=great danes",
    );
    expect(() => normalizeNicknamesFlag("CCC88412")).toThrow("LOGIN=NICKNAME");
    expect(resolveTickerConfigKeyAlias(TELEGRAM_TICKER_REPEAT_LOGINS_ENV)).toBe(
      "TELEGRAM_TICKER_REPEAT_LOGINS",
    );
    expect(resolveTickerConfigKeyAlias("rich-messages")).toBe(
      TELEGRAM_TICKER_RICH_MESSAGES_ENV,
    );
    expect(resolveTickerConfigKeyAlias("bogus")).toBeNull();
  });
});

describe("ticker ctl CLI", () => {
  test("--help exits 0 with usage/options/examples and no side effects", () => {
    const result = runCli(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("F402 live-bet Telegram ticker manager");
    expect(result.stdout).toContain("Options:");
    expect(result.stdout).toContain("Examples:");
    expect(result.stdout).not.toContain(SYNTHETIC_TOKEN);
    expect(result.stderr.trim()).toBe("");
  });

  test("unknown command is a usage error (exit 2)", () => {
    const result = runCli(["bogus"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('unknown command "bogus"');
  });

  test("config show never leaks the bot token and reports effective config", () => {
    const dir = makeTempDir("f402-ticker-ctl-show-");
    const envPath = join(dir, "ticker.env");
    writeEnvFile(
      envPath,
      baseEnvText("TELEGRAM_TICKER_REPEAT_LOGINS=CCC88412"),
    );

    const text = runCli(["config", "show", "--env-file", envPath]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("bot_token: set");
    expect(text.stdout).toContain("watch_logins: WATCH1,CCC88412");
    expect(text.stdout).toContain("repeat_logins: CCC88412");
    expect(text.stdout).toContain("nicknames: CCC88412=GREAT_DANES");
    expect(text.stdout).not.toContain(SYNTHETIC_TOKEN);
    expect(text.stderr).toBe("");

    const json = runCli(["config", "show", "--json", "--env-file", envPath]);
    expect(json.code).toBe(0);
    expect(json.stdout).not.toContain(SYNTHETIC_TOKEN);
    const parsed = JSON.parse(json.stdout) as {
      botToken: string;
      watchLogins: string[];
      mode: string;
      permissionsOk: boolean;
    };
    expect(parsed.botToken).toBe("set");
    expect(parsed.watchLogins).toEqual(["WATCH1", "CCC88412"]);
    expect(parsed.mode).toBe("0600");
    expect(parsed.permissionsOk).toBe(true);
  });

  test("config set normalizes values, preserves other lines, and never prints token", () => {
    const dir = makeTempDir("f402-ticker-ctl-set-");
    const envPath = join(dir, "ticker.env");
    const stateDir = join(dir, "state");
    writeEnvFile(envPath, baseEnvText());

    const result = runCli([
      "config",
      "set",
      "--env-file",
      envPath,
      "--watch-logins",
      "cc109, ccc88412, g440",
      "--repeat-logins",
      "ccc88412",
      "--repeat-interval-ms",
      "90000",
      "--interval-ms",
      "3000",
      "--nicknames",
      "CCC88412=GREAT_DANES,G440=SHARP_ONE",
      "--rich-messages",
      "off",
      "--chat-id",
      "-1001234567890",
      "--agent-id",
      "AGENT02",
      "--base-url",
      "https://example.test/",
      "--state-dir",
      stateDir,
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("updated ");
    expect(result.stdout).not.toContain(SYNTHETIC_TOKEN);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);

    const saved = readFileSync(envPath, "utf8");
    expect(saved).toContain("# ticker runtime env");
    expect(saved).toContain("UNKNOWN_KEY=keep-me");
    expect(saved).toContain(`TELEGRAM_TICKER_BOT_TOKEN=${SYNTHETIC_TOKEN}`);
    expect(saved).toContain("TELEGRAM_TICKER_WATCH_LOGINS=CC109,CCC88412,G440");
    expect(saved).toContain("TELEGRAM_TICKER_REPEAT_LOGINS=CCC88412");
    expect(saved).toContain("TELEGRAM_TICKER_REPEAT_INTERVAL_MS=90000");
    expect(saved).toContain("TELEGRAM_TICKER_INTERVAL_MS=3000");
    expect(saved).toContain(
      "TELEGRAM_TICKER_NICKNAMES=CCC88412=GREAT_DANES,G440=SHARP_ONE",
    );
    expect(saved).toContain("TELEGRAM_TICKER_RICH_MESSAGES=0");
    expect(saved).toContain("TELEGRAM_TICKER_CHAT_ID=-1001234567890");
    expect(saved).toContain("F402_AGENT_ID=AGENT02");
    expect(saved).toContain("F402_BASE_URL=https://example.test");
    expect(saved).toContain(`F402_TICKER_STATE_DIR=${stateDir}`);
  });

  test("config set refuses invalid cross-field config and below-floor intervals", () => {
    const dir = makeTempDir("f402-ticker-ctl-invalid-");
    const envPath = join(dir, "ticker.env");
    writeEnvFile(envPath, baseEnvText());
    const before = readFileSync(envPath, "utf8");

    const badRepeat = runCli([
      "config",
      "set",
      "--env-file",
      envPath,
      "--repeat-logins",
      "NOTWATCHED",
    ]);
    expect(badRepeat.code).toBe(1);
    expect(badRepeat.stderr).toContain(
      "repeat login NOTWATCHED is not in TELEGRAM_TICKER_WATCH_LOGINS",
    );
    expect(readFileSync(envPath, "utf8")).toBe(before);

    const badInterval = runCli([
      "config",
      "set",
      "--env-file",
      envPath,
      "--interval-ms",
      "1000",
    ]);
    expect(badInterval.code).toBe(2);
    expect(badInterval.stderr).toContain("at least 2000");
    expect(readFileSync(envPath, "utf8")).toBe(before);
  });

  test("config set --dry-run plans without writing", () => {
    const dir = makeTempDir("f402-ticker-ctl-dry-");
    const envPath = join(dir, "ticker.env");
    writeEnvFile(envPath, baseEnvText());
    const before = readFileSync(envPath, "utf8");
    const result = runCli([
      "config",
      "set",
      "--env-file",
      envPath,
      "--rich-messages",
      "off",
      "--dry-run",
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("dry-run: would update");
    expect(result.stdout).toContain("rich_messages: off");
    expect(readFileSync(envPath, "utf8")).toBe(before);
  });

  test("config unset removes optional keys and rejects required ones", () => {
    const dir = makeTempDir("f402-ticker-ctl-unset-");
    const envPath = join(dir, "ticker.env");
    writeEnvFile(
      envPath,
      baseEnvText(
        [
          "TELEGRAM_TICKER_REPEAT_LOGINS=CCC88412",
          "TELEGRAM_TICKER_RICH_MESSAGES=0",
        ].join("\n"),
      ),
    );

    const removed = runCli([
      "config",
      "unset",
      "repeat-logins",
      "--env-file",
      envPath,
    ]);
    expect(removed.code).toBe(0);
    expect(readFileSync(envPath, "utf8")).not.toContain(
      "TELEGRAM_TICKER_REPEAT_LOGINS=",
    );

    const removedByEnvName = runCli([
      "config",
      "unset",
      TELEGRAM_TICKER_RICH_MESSAGES_ENV,
      "--env-file",
      envPath,
    ]);
    expect(removedByEnvName.code).toBe(0);
    expect(readFileSync(envPath, "utf8")).not.toContain(
      "TELEGRAM_TICKER_RICH_MESSAGES=",
    );

    const rejected = runCli([
      "config",
      "unset",
      "watch-logins",
      "--env-file",
      envPath,
    ]);
    expect(rejected.code).toBe(2);
    expect(rejected.stderr).toContain("cannot remove");
  });

  test("logs prints the requested tail and selects stdout/stderr", () => {
    const dir = makeTempDir("f402-ticker-ctl-logs-");
    writeFileSync(
      join(dir, "f402-ticker-telegram.stderr.log"),
      "err1\nerr2\nerr3\n",
    );
    writeFileSync(join(dir, "f402-ticker-telegram.stdout.log"), "out1\nout2\n");

    const stderr = runCli(["logs", "--log-dir", dir, "--lines", "2"]);
    expect(stderr.code).toBe(0);
    expect(stderr.stdout).toBe("err2\nerr3\n");

    const stdout = runCli([
      "logs",
      "--log-dir",
      dir,
      "--stdout",
      "--lines",
      "1",
    ]);
    expect(stdout.code).toBe(0);
    expect(stdout.stdout).toBe("out2\n");

    const missing = runCli([
      "logs",
      "--log-dir",
      join(dir, "empty"),
      "--lines",
      "2",
    ]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("log file not found");

    const badLines = runCli(["logs", "--log-dir", dir, "--lines", "0"]);
    expect(badLines.code).toBe(2);
    expect(badLines.stderr).toContain("positive integer");
  });

  test("dry-run passes the env file to the daemon and overrides ambient logins", () => {
    const dir = makeTempDir("f402-ticker-ctl-dryrun-");
    const envPath = join(dir, "ticker.env");
    const fixturePath = join(dir, "ticker.json");
    writeEnvFile(envPath, "TELEGRAM_TICKER_WATCH_LOGINS=WATCH1\n");
    writeFileSync(
      fixturePath,
      JSON.stringify({
        LIST: [
          {
            Login: "WATCH1",
            CustomerID: "WATCH1",
            AgentID: "AGENT01",
            AgentLogin: "AGENT01",
            TicketWriter: "Internet",
            WagerNumber: "9101",
            WagerType: "S",
            ShortDesc:
              "S:Basketball #540 Lakers -5.5 / Game / Spread / Lakers -5.5",
            InsertDateTime: "2026-12-09 14:32:11",
            VIP: "",
            AmountWagered: 3500,
            ToWinAmount: 2188,
            VolumeAmount: 3500,
          },
        ],
      }),
    );
    const result = runCli(
      ["dry-run", "--env-file", envPath, "--from-body", fixturePath],
      { TELEGRAM_TICKER_WATCH_LOGINS: "OTHER9" },
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("would send (wager 9101)");
    expect(result.stderr).toContain("watching=1");
  });
});

function makeFakeLaunchctl(dir: string): {
  readonly binDir: string;
  readonly logPath: string;
  readonly loadedMarker: string;
} {
  const binDir = join(dir, "bin");
  const logPath = join(dir, "launchctl.log");
  const loadedMarker = join(dir, "loaded");
  mkdirSync(binDir, { recursive: true });
  const script = [
    "#!/bin/sh",
    'printf "%s\\n" "$*" >> "$FAKE_LAUNCHCTL_LOG"',
    'if [ "$1" = "print" ]; then',
    '  if [ -f "$FAKE_LAUNCHCTL_LOADED" ]; then',
    "    printf 'state = running\\npid = 4242\\nruns = 3\\nlast exit code = 0\\n'",
    "    exit 0",
    "  fi",
    '  echo "Could not find service in domain" >&2',
    "  exit 113",
    "fi",
    "exit 0",
    "",
  ].join("\n");
  const scriptPath = join(binDir, "launchctl");
  writeFileSync(scriptPath, script, { encoding: "utf8", mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return { binDir, logPath, loadedMarker };
}

function serviceEnv(
  fake: ReturnType<typeof makeFakeLaunchctl>,
  home: string,
): Record<string, string> {
  return {
    HOME: home,
    PATH: `${fake.binDir}:${process.env.PATH ?? ""}`,
    FAKE_LAUNCHCTL_LOG: fake.logPath,
    FAKE_LAUNCHCTL_LOADED: fake.loadedMarker,
  };
}

describeOn("darwin", "linux")("ticker ctl service management", () => {
  test("status and lifecycle commands call launchctl with the expected args", () => {
    const dir = makeTempDir("f402-ticker-ctl-service-");
    const home = join(dir, "home");
    const launchAgents = join(home, "Library", "LaunchAgents");
    mkdirSync(launchAgents, { recursive: true });
    const plistPath = join(launchAgents, `${F402_TICKER_TELEGRAM_LABEL}.plist`);
    writeFileSync(plistPath, "<plist/>");
    const fake = makeFakeLaunchctl(dir);
    const env = serviceEnv(fake, home);
    const envPath = join(dir, "ticker.env");
    writeEnvFile(envPath, baseEnvText());

    // Not loaded: status reports not loaded; start bootstraps the plist.
    const notLoaded = runCli(["status", "--env-file", envPath, "--json"], env);
    expect(notLoaded.code).toBe(0);
    const notLoadedJson = JSON.parse(notLoaded.stdout) as {
      service: { loaded: boolean; plistInstalled: boolean };
    };
    expect(notLoadedJson.service.loaded).toBe(false);
    expect(notLoadedJson.service.plistInstalled).toBe(true);

    const started = runCli(["start"], env);
    expect(started.code).toBe(0);
    expect(started.stdout).toContain("started:");
    expect(readFileSync(fake.logPath, "utf8")).toContain(
      `bootstrap gui/${process.getuid?.() ?? 0} ${plistPath}`,
    );

    // Loaded: status parses state/pid; start is idempotent; stop boots out.
    writeFileSync(fake.loadedMarker, "1");
    writeFileSync(fake.logPath, "");
    const status = runCli(["status", "--env-file", envPath], env);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("service: state=running pid=4242");
    expect(status.stdout).not.toContain(SYNTHETIC_TOKEN);
    expect(readFileSync(fake.logPath, "utf8")).toContain(
      `print gui/${process.getuid?.() ?? 0}/${F402_TICKER_TELEGRAM_LABEL}`,
    );

    writeFileSync(fake.logPath, "");
    const already = runCli(["start"], env);
    expect(already.code).toBe(0);
    expect(already.stdout).toContain("already running:");
    expect(readFileSync(fake.logPath, "utf8")).not.toContain("kickstart");
    expect(readFileSync(fake.logPath, "utf8")).not.toContain("bootstrap");

    writeFileSync(fake.logPath, "");
    const stopped = runCli(["stop"], env);
    expect(stopped.code).toBe(0);
    expect(stopped.stdout).toContain("stopped:");
    expect(readFileSync(fake.logPath, "utf8")).toContain(
      `bootout gui/${process.getuid?.() ?? 0}/${F402_TICKER_TELEGRAM_LABEL}`,
    );

    writeFileSync(fake.logPath, "");
    const restarted = runCli(["restart"], env);
    expect(restarted.code).toBe(0);
    expect(restarted.stdout).toContain("restarted:");
    expect(readFileSync(fake.logPath, "utf8")).toContain(
      `kickstart -k gui/${process.getuid?.() ?? 0}/${F402_TICKER_TELEGRAM_LABEL}`,
    );
  });

  test("restart bootstraps when plist exists and refuses when missing", () => {
    const dir = makeTempDir("f402-ticker-ctl-restart-");
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const fake = makeFakeLaunchctl(dir);
    const env = serviceEnv(fake, home);

    const missing = runCli(["restart"], env);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("not installed");

    const launchAgents = join(home, "Library", "LaunchAgents");
    mkdirSync(launchAgents, { recursive: true });
    const plistPath = join(launchAgents, `${F402_TICKER_TELEGRAM_LABEL}.plist`);
    writeFileSync(plistPath, "<plist/>");
    writeFileSync(fake.logPath, "");
    const started = runCli(["restart"], env);
    expect(started.code).toBe(0);
    expect(started.stdout).toContain("was not loaded");
    expect(readFileSync(fake.logPath, "utf8")).toContain(
      `bootstrap gui/${process.getuid?.() ?? 0} ${plistPath}`,
    );
  });

  test("config set --restart updates the file and restarts the loaded agent", () => {
    const dir = makeTempDir("f402-ticker-ctl-restart-cfg-");
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const fake = makeFakeLaunchctl(dir);
    writeFileSync(fake.loadedMarker, "1");
    const env = serviceEnv(fake, home);
    const envPath = join(dir, "ticker.env");
    writeEnvFile(envPath, baseEnvText());
    writeFileSync(fake.logPath, "");

    const result = runCli(
      [
        "config",
        "set",
        "--env-file",
        envPath,
        "--rich-messages",
        "off",
        "--restart",
      ],
      env,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("updated ");
    expect(result.stdout).toContain("restarted:");
    expect(readFileSync(envPath, "utf8")).toContain(
      "TELEGRAM_TICKER_RICH_MESSAGES=0",
    );
    expect(readFileSync(fake.logPath, "utf8")).toContain(
      `kickstart -k gui/${process.getuid?.() ?? 0}/${F402_TICKER_TELEGRAM_LABEL}`,
    );
  });

  test("install --print renders the plist without loading anything", () => {
    const dir = makeTempDir("f402-ticker-ctl-install-");
    const envPath = join(dir, "ticker.env");
    const result = runCli(["install", "--print", "--env-file", envPath], {
      HOME: dir,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(F402_TICKER_TELEGRAM_LABEL);
    expect(result.stdout).toContain(`--env-file=${envPath}`);
    expect(existsSync(join(dir, "Library"))).toBe(false);
  });

  test("inspect dumps the open-card row and ticket state; unknown wager exits 1", () => {
    const dir = makeTempDir("f402-ticker-ctl-inspect-");
    const home = join(dir, "home");
    const stateDir = join(dir, "state");
    mkdirSync(home, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const envPath = join(dir, "ticker.env");
    writeEnvFile(envPath, baseEnvText(`F402_TICKER_STATE_DIR=${stateDir}`));

    const row = {
      login: "G440",
      customerId: "CUST1",
      agentId: "A1",
      agentLogin: "G4T",
      ticketWriter: "Internet",
      wagerNumber: "774000002",
      ticketNumber: "",
      wagerType: "M",
      shortDesc:
        "M.G17162701Football - Pittsburgh Steelers vs Jacksonville Jaguars / Game / total player touchdowns / Trevor Lawrence Over 0.5 +500",
      insertedAt: "2026-12-15 16:00:00",
      vip: "0",
      amountWagered: 45445,
      toWinAmount: 22722,
      volumeAmount: 45445,
    };
    writeFileSync(
      join(stateDir, "f402-ticker-open-cards.json"),
      JSON.stringify({ "774000002": { messageId: 39, row } }),
    );
    const ledger = new TickerLedger(join(stateDir, "ticker-ledger.sqlite"));
    ledger.noteTicketAlerted({
      rowKey: "774000002-774000002|Internet",
      wagerNumber: "774000002",
      login: "G440",
      routeKey: "dm",
      destChatId: "555000111",
      destThreadId: null,
      messageId: 39,
      family: "single",
      subtype: "prop",
      sport: "Football",
      leagues: "NFL",
      amountCents: 45445,
      nowMs: Date.now(),
    });
    ledger.close();

    const env = { HOME: home, PATH: process.env.PATH ?? "" };
    const found = runCli(["inspect", "774000002", "--env-file", envPath], env);
    expect(found.code).toBe(0);
    expect(found.stdout).toContain("774000002");
    expect(found.stdout).toContain("G440");
    expect(found.stdout).toContain("Trevor Lawrence");
    expect(found.stdout).toContain("alerted");

    const listed = runCli(["tickets", "--env-file", envPath], env);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("sport");
    expect(listed.stdout).toContain("Football");

    const missing = runCli(
      ["inspect", "999999999", "--env-file", envPath],
      env,
    );
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("no open card or ticket state");
  });
});
