/**
 * @file tests/f402_ticker_telegram_daemon.test.ts
 * @description CLI contract for `scripts/f402_ticker_telegram_daemon.ts`, the entry point
 * under test as a process. The library behavior (filtering, batching, backoff) is covered
 * by `lib/f402_ticker_telegram.test.ts`; this suite pins the daemon's own surface:
 * help, env-only configuration (no login-bearing argv flags), the refusal paths that
 * must exit 2 before any network call, and a fixture dry-run that prints the filtered
 * card. Hermetic: no F402 session, no Telegram credentials, no network, and a
 * per-run state directory instead of the operator's ~/.local/state/sportsdesk.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describeOn } from "./fixtures.ts";

const ROOT = join(import.meta.dir, "..");
const DAEMON = join(ROOT, "scripts", "f402_ticker_telegram_daemon.ts");

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface RunOptions {
  /** Reuse one directory across invocations (a poll, then --status). */
  readonly stateDir?: string;
  /** Seed files into the invocation's state dir before the daemon starts. */
  readonly seedState?: (dir: string) => void;
}

function runDaemon(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  options: RunOptions = {},
): CliResult {
  // One state dir per invocation: a shared one makes the file unsafe under
  // `--concurrent`, where a lock seeded by one test would stop another's daemon.
  const stateDir = options.stateDir ?? mkdtempSync(join(stateRoot, "state-"));
  const ownsStateDir = options.stateDir === undefined;
  options.seedState?.(stateDir);
  const proc = Bun.spawnSync([process.execPath, DAEMON, ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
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
      // The daemon reads and adopts state at startup; without this the suite
      // would touch the operator's ~/.local/state/sportsdesk (and copy the
      // checkout's scratch/ files into it). Cases that need their own dir pass one.
      F402_TICKER_STATE_DIR: stateDir,
      ...env,
    },
  });
  const result = {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
  if (ownsStateDir) rmSync(stateDir, { recursive: true, force: true });
  return result;
}

let fixtureDir = "";
let fixturePath = "";
/** Per-invocation state dirs live here; `afterAll` removes the whole directory. */
let stateRoot = "";

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "f402-ticker-daemon-test-"));
  stateRoot = join(fixtureDir, "state");
  mkdirSync(stateRoot, { recursive: true });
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
          AmountWagered: 3500,
          ToWinAmount: 2188,
          VolumeAmount: 3500,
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
          AmountWagered: 500,
          ToWinAmount: 450,
          VolumeAmount: 500,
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
  });

  test("a held lock stops a second daemon before it polls", () => {
    const result = runDaemon(
      ["--once", "--dry-run", "--from-body", fixturePath],
      {
        TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
        F402_BASE_URL: "https://www.fantasy402.net/",
      },
      {
        // Seeded into this invocation's own state dir, so the lock cannot leak
        // into another test even when the file runs with --concurrent.
        seedState: (dir) => {
          writeFileSync(
            join(dir, "f402-ticker-daemon.lock"),
            JSON.stringify({
              pid: process.pid,
              acquiredAt: new Date().toISOString(),
              argv: [],
            }),
          );
        },
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("another daemon holds the lock");
    expect(result.stderr).toContain(`pid ${process.pid}`);
    expect(result.stdout).not.toContain("would send");
  });
  test("a poll leaves a heartbeat the status report can read", () => {
    const dir = mkdtempSync(join(stateRoot, "state-"));
    try {
      const poll = runDaemon(
        ["--once", "--dry-run", "--from-body", fixturePath],
        {
          TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
          F402_BASE_URL: "https://www.fantasy402.net/",
        },
        { stateDir: dir },
      );
      expect(poll.exitCode).toBe(0);
      const status = runDaemon(["--status"], {}, { stateDir: dir });
      expect(status.stdout).toContain("last poll:");
      expect(status.stdout).toContain("status=baseline");
      expect(status.stdout).toContain("daemon lock: free");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--status prints local state and needs no credentials or network", () => {
    // No explicit state dir: this pins the harness default (a fresh directory
    // per invocation), so the suite can never read the operator's real one.
    const result = runDaemon(["--status"], {});
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("open cards: 0");
    expect(result.stdout).toContain("confirmed cards: 0");
    expect(result.stdout).toContain("confirm intents: 0");
  });

  test("--status --json is one object and exit 1 when the heartbeat is stale", () => {
    const dir = mkdtempSync(join(stateRoot, "state-"));
    try {
      writeFileSync(
        join(dir, "f402-ticker-heartbeat.json"),
        JSON.stringify({
          pid: 1,
          at: new Date(Date.now() - 10 * 60_000).toISOString(),
          status: "sent",
          watermark: 9,
          rows: 2,
          intervalMs: 5_000,
        }),
      );
      writeFileSync(
        join(dir, "f402-ticker-daemon.lock"),
        JSON.stringify({
          pid: 2_147_483_000,
          acquiredAt: new Date().toISOString(),
          argv: [],
        }),
      );
      const result = runDaemon(["--status", "--json"], {}, { stateDir: dir });
      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.stdout) as {
        schemaVersion: number;
        maps: { openCards: number };
        lock: { held: boolean; alive: boolean };
        heartbeat: { ageMs: number } | null;
        health: { ok: boolean; reasons: string[] };
      };
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.lock).toMatchObject({ held: true, alive: false });
      expect(parsed.heartbeat?.ageMs).toBeGreaterThan(9 * 60_000);
      expect(parsed.health.ok).toBe(false);
      expect(parsed.health.reasons.join(" ")).toContain("heartbeat-stale");
      expect(parsed.health.reasons.join(" ")).toContain(
        "lock-held-by-dead-pid",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--status --json on an empty state is healthy and parseable", () => {
    const result = runDaemon(["--status", "--json"], {});
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as { health: { ok: boolean } };
    expect(parsed.health.ok).toBe(true);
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
    // The renderer folds the grouping fields into one coordinate line and labels
    // with a colon (base branch, 87a9bdc3); this test still expected the
    // pre-fold "<b>Sport</b> Basketball" shape.
    expect(result.stdout).toContain("<b>WATCH1 · #9101</b>");
    expect(result.stdout).toContain("<b>Type:</b> Parlay");
    expect(result.stdout).toContain("Basketball · #540 · Home · Game · Spread");
    expect(result.stdout).toContain("<b>Selection:</b> Lakers");
    expect(result.stdout).toContain("<b>Line:</b> -5.5");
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
