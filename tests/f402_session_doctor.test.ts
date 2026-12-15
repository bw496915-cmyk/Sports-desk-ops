/**
 * @file tests/f402_session_doctor.test.ts
 * @description Verdict table for `assessSessionDoctor` and the CLI contract. The incident this
 * pins: the agent was installed and ticking but ran a pre-renewal tree whose session had expired,
 * and the journal only said `exit-nonzero`; the doctor must surface exactly those three facts and
 * one next action.
 */
import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  assessDaemonLogTail,
  assessSessionDoctor,
  parseEnvBaseUrl,
  type SessionDoctorFacts,
} from "../lib/f402_session_doctor.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import { fingerprintTree, snapshotTree } from "../lib/tree_snapshot.ts";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "f402_session_doctor.ts");
const LABEL = "com.bookdeskops.sportsdesk.session-refresh";
const NOW = Date.parse("2026-11-28T21:00:00Z");

function facts(
  overrides: Partial<SessionDoctorFacts> = {},
): SessionDoctorFacts {
  return {
    agent: {
      plistPath: join(tmpdir(), "agent.plist"),
      installed: true,
      workingDirectory: "/tree",
      startIntervalSeconds: 300,
      runAtLoad: true,
    },
    tree: {
      path: "/tree",
      refresherPresent: true,
      renewalPresent: true,
      branch: "main",
      dirty: false,
    },
    session: {
      path: join(tmpdir(), "session.json"),
      present: true,
      expiresAtIso: new Date(NOW + 600_000).toISOString(),
      hasBearer: true,
      expired: false,
      msUntilExpiry: 600_000,
      renewalEligible: true,
      agentIdAvailable: true,
    },
    journal: {
      path: "/tree/scratch/f402-session-refresh.jsonl",
      present: true,
      ageMinutes: 1,
      last: {
        observedAtIso: new Date(NOW - 60_000).toISOString(),
        reason: "fresh",
        ok: true,
        method: "renew-token",
        mintFailure: null,
        renewError: null,
        error: null,
      },
      consecutiveFailures: 0,
    },
    chrome: { probed: false, available: null, failure: null },
    ...overrides,
  };
}

function codes(report: ReturnType<typeof assessSessionDoctor>): string[] {
  return report.issues.map((issue) => issue.code);
}

describe("assessSessionDoctor", () => {
  test("a coherent chain is healthy with no next action", () => {
    const report = assessSessionDoctor(facts());
    expect(report.verdict).toBe("healthy");
    expect(report.issues).toEqual([]);
    expect(report.nextAction).toBe("none");
  });

  test("an uninstalled agent is broken and points at the installer", () => {
    const report = assessSessionDoctor(
      facts({
        agent: {
          plistPath: join(tmpdir(), "missing.plist"),
          installed: false,
          workingDirectory: null,
          startIntervalSeconds: null,
          runAtLoad: null,
        },
      }),
    );
    expect(report.verdict).toBe("broken");
    expect(codes(report)).toContain("agent-not-installed");
    expect(report.nextAction).toContain("install_session_refresh_agent.sh");
  });

  test("a pre-renewal tree is attention with a reinstall action", () => {
    const report = assessSessionDoctor(
      facts({
        tree: {
          path: "/tree",
          refresherPresent: true,
          renewalPresent: false,
          branch: "main",
          dirty: false,
        },
      }),
    );
    expect(report.verdict).toBe("attention");
    expect(codes(report)).toContain("tree-pre-renewal");
    expect(report.nextAction).toContain("install --repo-path");
  });

  test("an expired session is broken and needs a login", () => {
    const report = assessSessionDoctor(
      facts({
        session: {
          path: join(tmpdir(), "session.json"),
          present: true,
          expiresAtIso: new Date(NOW - 60_000).toISOString(),
          hasBearer: true,
          expired: true,
          msUntilExpiry: -60_000,
          renewalEligible: false,
          agentIdAvailable: true,
        },
      }),
    );
    expect(report.verdict).toBe("broken");
    expect(codes(report)).toContain("session-expired");
    expect(codes(report)).toContain("session-needs-login");
    expect(report.nextAction).toContain("bun run session:login");
  });

  test("a silent journal is broken and names the kickstart", () => {
    const report = assessSessionDoctor(
      facts({
        journal: {
          path: "/tree/scratch/f402-session-refresh.jsonl",
          present: true,
          ageMinutes: 30,
          last: null,
          consecutiveFailures: 0,
        },
      }),
    );
    expect(report.verdict).toBe("broken");
    expect(codes(report)).toContain("agent-silent");
    expect(report.nextAction).toContain("launchctl kickstart");
  });

  test("a failed last tick is attention and reports the classifier", () => {
    const report = assessSessionDoctor(
      facts({
        journal: {
          path: "/tree/scratch/f402-session-refresh.jsonl",
          present: true,
          ageMinutes: 1,
          last: {
            observedAtIso: new Date(NOW - 60_000).toISOString(),
            reason: "expiring-soon",
            ok: false,
            method: "login",
            mintFailure: "chrome-unavailable",
            renewError: null,
            error: "exit-nonzero",
          },
          consecutiveFailures: 1,
        },
      }),
    );
    expect(report.verdict).toBe("attention");
    const issue = report.issues.find((i) => i.code === "last-tick-failed");
    expect(issue?.detail).toContain("mintFailure=chrome-unavailable");
    expect(report.nextAction).toContain("tail -3");
  });

  test("a failed Chrome probe is attention", () => {
    const report = assessSessionDoctor(
      facts({
        chrome: { probed: true, available: false, failure: "sandbox-denied" },
      }),
    );
    expect(report.verdict).toBe("attention");
    expect(codes(report)).toContain("chrome-unavailable");
  });

  test("installed-but-not-loaded agents are broken (refresher and ticker daemon)", () => {
    const notLoaded = {
      loaded: false,
      state: null,
      runs: null,
      lastExitCode: null,
    };
    const refresher = assessSessionDoctor(facts({ agentLoaded: notLoaded }));
    expect(refresher.verdict).toBe("broken");
    expect(codes(refresher)).toContain("agent-not-loaded");
    const daemon = assessSessionDoctor(facts({ tickerDaemon: notLoaded }));
    expect(daemon.verdict).toBe("broken");
    expect(codes(daemon)).toContain("ticker-daemon-not-loaded");
  });

  test("base-url mismatch between daemon and refresher env is broken", () => {
    const report = assessSessionDoctor(
      facts({
        envAlignment: {
          daemonBaseUrl: "https://www.fantasy402.com",
          refresherBaseUrl: "https://www.fantasy402.net",
          aligned: false,
        },
      }),
    );
    expect(report.verdict).toBe("broken");
    expect(codes(report)).toContain("base-url-mismatch");
    expect(report.nextAction).toContain("align F402_BASE_URL");
  });

  test("daemon log unauthorized after last good poll is broken; recovered tail is not", () => {
    const bad = assessSessionDoctor(
      facts({
        daemonLog: {
          present: true,
          unauthorizedTail: 3,
          unauthorizedAfterGood: true,
        },
      }),
    );
    expect(bad.verdict).toBe("broken");
    expect(codes(bad)).toContain("daemon-unauthorized");
    const recovered = assessSessionDoctor(
      facts({
        daemonLog: {
          present: true,
          unauthorizedTail: 9,
          unauthorizedAfterGood: false,
        },
      }),
    );
    expect(recovered.verdict).toBe("healthy");
  });

  test("fingerprint drift vs recorded baseline is attention with re-record action", () => {
    const report = assessSessionDoctor(
      facts({
        tree: {
          path: "/tree",
          refresherPresent: true,
          renewalPresent: true,
          branch: "main",
          dirty: false,
          exists: true,
          fingerprint: "a".repeat(64),
          baselineFingerprint: "b".repeat(64),
          fingerprintDrifted: true,
        },
      }),
    );
    expect(report.verdict).toBe("attention");
    expect(codes(report)).toEqual(["tree-drift"]);
    expect(report.nextAction).toContain("--record-baseline");
    // Matching baseline stays healthy.
    const same = assessSessionDoctor(
      facts({
        tree: {
          path: "/tree",
          refresherPresent: true,
          renewalPresent: true,
          branch: "main",
          dirty: false,
          exists: true,
          fingerprint: "a".repeat(64),
          baselineFingerprint: "a".repeat(64),
          fingerprintDrifted: false,
        },
      }),
    );
    expect(same.verdict).toBe("healthy");
  });

  test("aligned + loaded + clean daemon tail stays healthy", () => {
    const report = assessSessionDoctor(
      facts({
        agentLoaded: {
          loaded: true,
          state: "running",
          runs: 3,
          lastExitCode: 0,
        },
        tickerDaemon: {
          loaded: true,
          state: "running",
          runs: 1,
          lastExitCode: 0,
        },
        envAlignment: {
          daemonBaseUrl: "https://www.fantasy402.com",
          refresherBaseUrl: "https://www.fantasy402.com",
          aligned: true,
        },
        daemonLog: {
          present: true,
          unauthorizedTail: 0,
          unauthorizedAfterGood: false,
        },
      }),
    );
    expect(report.verdict).toBe("healthy");
  });
});

describe("env/log tail parsing helpers", () => {
  test("parseEnvBaseUrl: last wins, export/spaces tolerated, origin normalized", () => {
    expect(parseEnvBaseUrl("F402_BASE_URL=https://www.fantasy402.net")).toBe(
      "https://www.fantasy402.net",
    );
    expect(
      parseEnvBaseUrl(
        "F402_BASE_URL=https://www.fantasy402.net/\nexport F402_BASE_URL = https://www.fantasy402.com",
      ),
    ).toBe("https://www.fantasy402.com");
    expect(parseEnvBaseUrl("OTHER=1")).toBeNull();
    expect(parseEnvBaseUrl("F402_BASE_URL=not a url")).toBeNull();
  });

  test("assessDaemonLogTail: unauthorized after last good line counts as broken signal", () => {
    const good =
      "[f402-ticker-telegram] session: session cookies=[__cf_bm] watching=6";
    const unauth =
      "[f402-ticker-telegram] error: unauthorized: session refresh failed";
    expect(assessDaemonLogTail([good, unauth]).unauthorizedAfterGood).toBe(
      true,
    );
    expect(assessDaemonLogTail([unauth, good]).unauthorizedAfterGood).toBe(
      false,
    );
    expect(assessDaemonLogTail([unauth, good]).unauthorizedTail).toBe(1);
    expect(assessDaemonLogTail([]).unauthorizedAfterGood).toBe(false);
  });
});

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly maxBufferExceeded: boolean;
  readonly signal: string | number | null;
}

function run(args: readonly string[], home: string): RunResult {
  // Bounded spawn (SIGKILL on timeout via spawnSyncBounded), explicit env
  // (Bun's spawn default env is the launch-time snapshot, not live
  // process.env), --no-env-file so repo .env cannot contaminate the child.
  const proc = spawnSyncBounded({
    // Hermetic: never probe the developer machine's launchd/env/log state.
    cmd: [
      process.execPath,
      "--no-env-file",
      SCRIPT,
      "--skip-launchd",
      "--daemon-log",
      join(home, "no-daemon.log"),
      "--daemon-env",
      join(home, "no-daemon.env"),
      "--refresher-env",
      join(home, "no-refresher.env"),
      ...args,
    ],
    cwd: ROOT,
    // Explicit env (Bun's spawn default is the launch-time snapshot, not
    // live process.env); state-path vars are unset, not inherited.
    env: {
      ...process.env,
      HOME: home,
      F402_AGENT_ID: "BILLY666",
      F402_BASE_URL: undefined,
      F402_SESSION_FILE: undefined,
      F402_TICKER_STATE_DIR: undefined,
      XDG_CACHE_HOME: undefined,
      XDG_STATE_HOME: undefined,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  return {
    code: proc.exitCode ?? -1,
    signal: proc.signalCode ?? null,
    timedOut: proc.exitedDueToTimeout === true,
    maxBufferExceeded: proc.exitedDueToMaxBuffer === true,
    stdout: proc.stdout ? new TextDecoder().decode(proc.stdout) : "",
    stderr: proc.stderr ? new TextDecoder().decode(proc.stderr) : "",
  };
}

function writePlist(home: string, tree: string): string {
  const path = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>WorkingDirectory</key><string>${tree}</string>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
</dict></plist>
`,
  );
  return path;
}

function writeFixtureRepo(): {
  readonly dir: string;
  readonly tree: string;
  readonly plist: string;
  readonly journal: string;
  readonly session: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "f402-doctor-"));
  const tree = join(dir, "tree");
  mkdirSync(join(tree, "scripts"), { recursive: true });
  writeFileSync(
    join(tree, "scripts", "f402_session_refresh.ts"),
    "// renewF402Session\nexport {};\n",
  );
  const journal = join(tree, "scratch", "f402-session-refresh.jsonl");
  mkdirSync(dirname(journal), { recursive: true });
  writeFileSync(
    journal,
    `${JSON.stringify({
      kind: "f402-session-refresh",
      observedAtMs: Date.now(),
      reason: "fresh",
      ok: true,
      method: "renew-token",
      mintDurationMs: 0,
    })}\n`,
  );
  const session = join(dir, "session.json");
  const expires = new Date(Date.now() + 600_000).toISOString();
  writeFileSync(
    session,
    JSON.stringify({
      cookieHeader: "session=test",
      cookieNames: ["session"],
      authorizationHeader: "Bearer test-token",
      obtainedAtIso: new Date().toISOString(),
      expiresAtIso: expires,
    }),
    { mode: 0o600 },
  );
  const plist = writePlist(join(dir, "home"), tree);
  return { dir, tree, plist, journal, session };
}

describe("f402 session doctor CLI", () => {
  test("--help lists the probe flag", () => {
    const result = run(["--help"], tmpdir());
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("--probe-chrome");
  });

  test("--json reports a healthy chain with exit 0", () => {
    const fixture = writeFixtureRepo();
    try {
      const result = run(
        [
          "--json",
          "--plist",
          fixture.plist,
          "--tree",
          fixture.tree,
          "--journal",
          fixture.journal,
          "--session",
          fixture.session,
        ],
        join(fixture.dir, "home"),
      );
      const report = parseReport(result, 0);
      expect(report.verdict).toBe("healthy");
      expect(report.nextAction).toBe("none");
      expect(report.facts.agent.installed).toBe(true);
      // Default-location plist (planted by writeFixtureRepo under the fake
      // HOME) is the one honored when no override points elsewhere.
      expect(report.facts.agent.plistPath).toBe(fixture.plist);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("--json reports a missing agent as broken with exit 2", () => {
    const fixture = writeFixtureRepo();
    try {
      const missing = join(fixture.dir, "nope.plist");
      expect(existsSync(missing)).toBe(false);

      const args = [
        "--json",
        "--plist",
        missing,
        "--tree",
        fixture.tree,
        "--journal",
        fixture.journal,
        "--session",
        fixture.session,
      ];
      // Scope: the agent tree (doctor's input surface). The whole fixture
      // dir would also catch the Bun child's transpile cache under the
      // fake HOME (Library/Caches/bun/@t@/*.pile) — runtime artefact, not
      // doctor mutation.
      const snapshotBefore = fingerprintTree(snapshotTree(fixture.tree));
      const result = run(args, join(fixture.dir, "home"));

      // Exit code + JSON channel discipline (parseReport asserts both).
      const report = parseReport(result, 2);
      expect(result.stderr).toBe("");
      expect(report.verdict).toBe("broken");

      // The override is echoed in facts — proves the missing path (not the
      // healthy default planted under the fake HOME) is what was checked.
      expect(report.facts.agent.plistPath).toBe(missing);

      // Exact issue set: a cascade regression cannot hide behind toContain.
      // toStrictEqual (not toEqual): non-strict equality would ignore an
      // undefined-valued property — the exact mutation this pins against.
      expect(report.issues).toStrictEqual([
        {
          severity: "broken",
          code: "agent-not-installed",
          detail: expect.any(String),
        },
      ]);

      // Every issue is fully formed (severity + human detail), not code-only.
      for (const issue of report.issues) {
        expect(["attention", "broken"]).toContain(issue.severity);
        expect(typeof issue.detail).toBe("string");
        expect(issue.detail.length).toBeGreaterThan(0);
      }

      // Read-only contract: the doctor must not have created the plist.
      expect(existsSync(missing)).toBe(false);

      // Deterministic: identical verdict + issues on a second run
      // (issues carry no timestamps; volatile facts like journal age are
      // deliberately excluded from this comparison).
      const again = parseReport(run(args, join(fixture.dir, "home")), 2);
      expect(again.verdict).toBe(report.verdict);
      // Strict equality: non-strict toEqual would ignore undefined-valued
      // properties (e.g. a regressed-to-undefined detail field).
      expect(Bun.deepEquals(again.issues, report.issues, true)).toBe(true);

      // Read-only across both runs: fixture tree byte-identical.
      expect(fingerprintTree(snapshotTree(fixture.tree))).toBe(snapshotBefore);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30_000);

  // Table-driven verdict matrix: each row isolates ONE failure mode so the
  // exact issue set (not just "contains") is pinned per case.
  test("verdict matrix: each broken setup yields exactly its issue code", () => {
    const fixture = writeFixtureRepo();
    try {
      const home = join(fixture.dir, "home");
      const baseArgs = [
        "--json",
        "--tree",
        fixture.tree,
        "--journal",
        fixture.journal,
        "--session",
        fixture.session,
      ];
      const malformed = join(fixture.dir, "malformed.plist");
      writeFileSync(malformed, "not a plist <<<\n");
      const wrongLabel = join(fixture.dir, "wrong-label.plist");
      writePlistVariant(
        wrongLabel,
        "com.example.not-the-refresher",
        fixture.tree,
      );
      const staleState = join(fixture.dir, "stale-state.plist");
      writePlistVariant(staleState, LABEL, join(fixture.dir, "gone-tree"));

      const CASES = [
        {
          name: "healthy default",
          args: ["--plist", fixture.plist, ...baseArgs],
          verdict: "healthy",
          codes: [] as string[],
          exit: 0,
          stderrClean: true,
        },
        {
          name: "plist missing",
          args: ["--plist", join(fixture.dir, "nope.plist"), ...baseArgs],
          verdict: "broken",
          codes: ["agent-not-installed"],
          exit: 2,
          stderrClean: true,
        },
        {
          name: "plist malformed",
          args: ["--plist", malformed, ...baseArgs],
          verdict: "broken",
          codes: ["agent-plist-unparseable"],
          exit: 2,
          // The plist parser's catch path intentionally logs one
          // diagnostic line to stderr — the only non-clean case.
          stderrClean: false,
        },
        {
          name: "plist wrong label",
          args: ["--plist", wrongLabel, ...baseArgs],
          verdict: "broken",
          codes: ["agent-plist-label-mismatch"],
          exit: 2,
          stderrClean: true,
        },
        {
          name: "plist stale state env",
          args: ["--plist", staleState, ...baseArgs],
          verdict: "broken",
          codes: ["agent-state-path-stale"],
          exit: 2,
          stderrClean: true,
        },
        {
          name: "tree missing",
          args: [
            "--plist",
            fixture.plist,
            "--tree",
            join(fixture.dir, "no-tree"),
            "--journal",
            fixture.journal,
            "--session",
            fixture.session,
            "--json",
          ],
          verdict: "broken",
          codes: ["tree-not-found"],
          exit: 2,
          stderrClean: true,
        },
      ] as const;

      const snapshotBeforeFirst = fingerprintTree(snapshotTree(fixture.tree));
      for (const c of CASES) {
        const result = run(c.args, home);
        const report = parseReport(result, c.exit);
        if (c.stderrClean) {
          expect(result.stderr, c.name).toBe("");
        } else {
          expect(result.stderr.length, c.name).toBeGreaterThan(0);
        }
        expect(report.verdict, c.name).toBe(c.verdict);
        expect(
          report.issues.map((i) => i.code),
          c.name,
        ).toEqual(c.codes);
        for (const issue of report.issues) {
          expect(issue.detail.length, c.name).toBeGreaterThan(0);
        }
      }
      // Read-only across the whole matrix: fixture tree byte-identical.
      expect(fingerprintTree(snapshotTree(fixture.tree))).toBe(
        snapshotBeforeFirst,
      );
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("--record-baseline: drift is attention, re-record clears it", () => {
    const fixture = writeFixtureRepo();
    try {
      const home = join(fixture.dir, "home");
      const base = [
        "--json",
        "--plist",
        fixture.plist,
        "--tree",
        fixture.tree,
        "--journal",
        fixture.journal,
        "--session",
        fixture.session,
      ];
      const baselinePath = join(
        home,
        ".local",
        "state",
        "sportsdesk",
        "doctor-tree-baseline.json",
      );
      const recorded = run([...base, "--record-baseline"], home);
      parseReport(recorded, 0);
      expect(existsSync(baselinePath)).toBe(true);

      appendFileSync(
        join(fixture.tree, "scripts", "f402_session_refresh.ts"),
        "\n// drift\n",
      );
      const drifted = parseReport(run(base, home), 1);
      expect(drifted.verdict).toBe("attention");
      expect(drifted.issues.map((i) => i.code)).toEqual(["tree-drift"]);

      parseReport(run([...base, "--record-baseline"], home), 1);
      const cleared = parseReport(run(base, home), 0);
      expect(cleared.verdict).toBe("healthy");
      expect(cleared.issues).toEqual([]);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30_000);
});

/** Plist writer with caller-chosen Label/WorkingDirectory (matrix fixtures). */
function writePlistVariant(
  path: string,
  label: string,
  workingDirectory: string,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>WorkingDirectory</key><string>${workingDirectory}</string>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
</dict></plist>
`,
  );
}

interface DoctorReportJson {
  readonly verdict: string;
  readonly issues: readonly {
    readonly severity: string;
    readonly code: string;
    readonly detail: string;
  }[];
  readonly nextAction: string;
  readonly facts: {
    readonly agent: { readonly plistPath: string; readonly installed: boolean };
  };
}

/** Assert exit code + clean single-JSON stdout, then parse. Shared by CLI tests. */
function parseReport(
  result: RunResult,
  expectedCode: number,
): DoctorReportJson {
  expect(result.timedOut).toBe(false);
  expect(result.maxBufferExceeded).toBe(false);
  expect(result.signal).toBeNull();
  expect(result.code).toBe(expectedCode);
  const out = result.stdout.trim();
  expect(out.startsWith("{") && out.endsWith("}")).toBe(true);
  return JSON.parse(out) as DoctorReportJson;
}
