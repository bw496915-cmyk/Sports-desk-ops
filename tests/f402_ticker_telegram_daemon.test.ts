/**
 * @file tests/f402_ticker_telegram_daemon.test.ts
 * @description CLI contract for `scripts/f402_ticker_telegram_daemon.ts`, the entry point
 * under test as a process. The library behavior (filtering, batching, backoff) is covered
 * by `lib/f402_ticker_telegram.test.ts`; this suite pins the daemon's own surface:
 * help, env-only configuration (no login-bearing argv flags), the refusal paths that
 * must exit 2 before any network call, and a fixture dry-run that prints the filtered
 * card. Hermetic: no F402 session, no Telegram credentials, no network.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import { describeOn } from "./fixtures.ts";

const ROOT = join(import.meta.dir, "..");
const DAEMON = join(ROOT, "scripts", "f402_ticker_telegram_daemon.ts");

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runDaemon(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): CliResult {
  const proc = spawnSyncBounded({
    cmd: [process.execPath, "--no-env-file", DAEMON, ...args],
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
    env: {
      ...process.env,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      // Hermetic baseline: no credentials or session unless a case opts in.
      TELEGRAM_TICKER_BOT_TOKEN: "",
      TELEGRAM_TICKER_CHAT_ID: "",
      TELEGRAM_TICKER_WATCH_LOGINS: "",
      F402_AGENT_ID: "",
      F402_BASE_URL: "",
      BUN_CONFIG_VERBOSE_FETCH: "",
      ...env,
    },
  });
  expect(proc.exitedDueToTimeout ?? false).toBe(false);
  expect(proc.exitedDueToMaxBuffer ?? false).toBe(false);
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

let fixtureDir = "";
let fixturePath = "";

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "f402-ticker-daemon-test-"));
  fixturePath = join(fixtureDir, "ticker.json");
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
          WagerType: "P",
          ShortDesc:
            "S:Basketball #540 Lakers -5.5 / Game / Spread / Lakers -5.5",
          InsertDateTime: "2026-12-09 14:32:11",
          VIP: "",
          AmountWagered: 350000,
          ToWinAmount: 218800,
          VolumeAmount: 350000,
        },
        {
          Login: "OTHER9",
          CustomerID: "OTHER9",
          AgentID: "AGENT01",
          AgentLogin: "AGENT01",
          TicketWriter: "Internet",
          WagerNumber: "9102",
          WagerType: "S",
          ShortDesc: "S:Hockey #12 Bruins ML / Game / Moneyline / Bruins",
          InsertDateTime: "2026-12-09 14:32:20",
          VIP: "",
          AmountWagered: 50000,
          ToWinAmount: 45000,
          VolumeAmount: 50000,
        },
      ],
    }),
  );
});

afterAll(() => {
  if (fixtureDir !== "") rmSync(fixtureDir, { recursive: true, force: true });
});

// The daemon targets launchd/macOS hosts; gate the whole contract suite on
// the platforms it can actually run on (shared helper from tests/fixtures.ts).
describeOn("darwin", "linux")("f402_ticker_telegram_daemon CLI", () => {
  test("--help exits 0 and documents env-only configuration", () => {
    const result = runDaemon(["--help"], {});
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Usage: bun run telegram:ticker");
    expect(result.stdout).toContain("TELEGRAM_TICKER_WATCH_LOGINS");
    expect(result.stdout).toContain("TELEGRAM_TICKER_REPEAT_LOGINS");
    expect(result.stdout).toContain("TELEGRAM_TICKER_REPEAT_INTERVAL_MS");
    expect(result.stdout).toContain("TELEGRAM_TICKER_RICH_MESSAGES");
    expect(result.stdout).toContain("TELEGRAM_TICKER_NICKNAMES");
  });

  test.each([{ flag: "--logins" }, { flag: "--agent" }])(
    "removed flag $flag is rejected (env-only by design)",
    ({ flag }) => {
      const result = runDaemon([flag, "WHATEVER"], {});
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(`Unknown option '${flag}'`);
    },
  );

  test("missing watch logins is a usage error naming the env var", () => {
    const result = runDaemon(["--once"], {});
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      "no watched logins: set TELEGRAM_TICKER_WATCH_LOGINS",
    );
  });

  test("a repeat login outside the watch list is a usage error", () => {
    const result = runDaemon(["--once"], {
      TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
      TELEGRAM_TICKER_REPEAT_LOGINS: "CCC88412",
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      "repeat login CCC88412 is not in TELEGRAM_TICKER_WATCH_LOGINS",
    );
  });

  test("invalid TELEGRAM_TICKER_NICKNAMES entry fails at startup", () => {
    const result = runDaemon(["--once"], {
      TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
      TELEGRAM_TICKER_NICKNAMES: "WATCH1",
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("expected LOGIN=NICKNAME");
  });

  test("missing F402_BASE_URL is a usage error naming the env var", () => {
    const result = runDaemon(["--once"], {
      TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
      F402_AGENT_ID: "AGENT01",
      TELEGRAM_TICKER_BOT_TOKEN: "dummy",
      TELEGRAM_TICKER_CHAT_ID: "123",
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("no portal: set F402_BASE_URL");
  });

  test("malformed F402_BASE_URL is refused before any network call", () => {
    for (const base of [
      "not-a-url",
      "ftp://www.fantasy402.net",
      "https://www.fantasy402.net/foo",
      "https://www.fantasy402.net/?agent=1",
    ]) {
      const result = runDaemon(["--once"], {
        TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
        F402_AGENT_ID: "AGENT01",
        TELEGRAM_TICKER_BOT_TOKEN: "dummy",
        TELEGRAM_TICKER_CHAT_ID: "123",
        F402_BASE_URL: base,
      });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("F402_BASE_URL must be");
    }
  });

  test("fixture replay without --dry-run refuses before sending", () => {
    // Standalone refusal case: with credentials configured, --from-body must
    // still refuse. The allowed --dry-run path is covered by its own test below.
    const refused = runDaemon(["--once", "--from-body", fixturePath], {
      TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
      TELEGRAM_TICKER_BOT_TOKEN: "dummy",
      TELEGRAM_TICKER_CHAT_ID: "123",
    });
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("--from-body requires --dry-run");
  });

  test("daemon refresh opts into live login and wires it into the transport", async () => {
    // Regression pin (2026-12-13 unauthorized loop): the daemon's refresh
    // called refreshF402Session() bare, so it always threw at the
    // F402_LIVE_LOGIN gate — recovery could never mint a session. The daemon
    // is trusted automation (like cron's allowLiveLogin), so its refresh must
    // opt in explicitly, and the transport must remint through the same path.
    const source = await Bun.file(DAEMON).text();
    expect(source).toContain('F402_LIVE_LOGIN: "1"');
    expect(source).toContain("refreshSession:");
  });

  test("a healthy poll clears the sticky failure exit code", async () => {
    // Regression: an early transient drain/send fault set exitCode=1 for the
    // life of the process, so a later graceful SIGTERM/kickstart reported
    // failure to launchd even after many successful polls.
    const source = await Bun.file(DAEMON).text();
    expect(source).toContain(
      'case "sent":\n          flushErrorLog();\n          exitCode = 0;',
    );
    expect(source).toContain(
      'case "baseline":\n          flushErrorLog();\n          exitCode = 0;',
    );
    expect(source).toContain(
      'case "noop":\n          flushErrorLog();\n          exitCode = 0;',
    );
  });

  test("fixture dry-run prints only the watched login's card", () => {
    const result = runDaemon(["--dry-run", "--from-body", fixturePath], {
      TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
      // A trailing slash is normalized to the bare origin, not rejected.
      F402_BASE_URL: "https://www.fantasy402.net/",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("would send (wager 9101)");
    expect(result.stdout).toContain("<b>League:</b> NBA");
    expect(result.stdout).toContain("<b>Type:</b> Parlay");
    expect(result.stdout).toContain("Basketball · #540 · Home · Game · Spread");
    expect(result.stdout).toContain("<b>ROT #540</b> · <code>#WATCH1</code>");
    expect(result.stdout).toContain("<b>Selection:</b> Lakers");
    expect(result.stdout).toContain("<b>Line:</b> -5.5");
    // Wire amounts are cents (measured, lib/wire_money.ts): 350000¢ = $3,500.
    expect(result.stdout).toContain(
      "<b>Risk:</b> $3,500 · <b>To win:</b> $2,188",
    );
    expect(result.stdout).toContain("2026-12-09 14:32:11");
    expect(result.stdout).toContain("<tg-time unix=");
    expect(result.stdout).toContain("Channel: Internet · Agent: AGENT01");
    expect(result.stdout).toContain("WATCH1 · #9101");
    expect(result.stdout).not.toContain("<blockquote");
    expect(result.stdout).not.toContain("OTHER9");
    expect(result.stderr).toContain("baseline watched=1 rows=2");
  });

  test.each([
    {
      label: "non-numeric chat id",
      args: ["--test-send"],
      env: {
        TELEGRAM_TICKER_BOT_TOKEN: "dummy",
        TELEGRAM_TICKER_CHAT_ID: "@somechannel",
      },
      expected: "invalid TELEGRAM_TICKER_CHAT_ID",
    },
    {
      label: "verbose-fetch with secrets",
      args: ["--discover-chat"],
      env: {
        TELEGRAM_TICKER_BOT_TOKEN: "dummy",
        BUN_CONFIG_VERBOSE_FETCH: "1",
      },
      expected: "BUN_CONFIG_VERBOSE_FETCH is set",
    },
  ])("refused pre-network: $label", ({ args, env, expected }) => {
    const result = runDaemon(args, env);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(expected);
  });
});
