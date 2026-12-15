/**
 * @file lib/f402_session_doctor.ts
 * @description Read-only assessment of the F402 session-refresh chain: installed LaunchAgent →
 * the tree it runs → session file → refresh journal → renewal eligibility. The CLI
 * (`scripts/f402_session_doctor.ts`) gathers the facts; this module only judges them, so every
 * verdict path is unit-testable without touching launchd, the keychain, or the network.
 *
 * Verdicts:
 * - `broken`: reads are failing now, or will fail on the next tick (no agent, no session that can
 *   be renewed, silent journal).
 * - `attention`: the chain can work but a known trap is armed (pre-renewal tree, off-main or
 *   dirty tree, failed last tick, Chrome unavailable).
 * - `healthy`: agent, tree, session, and journal agree.
 *
 * The 2026-11-28 incident is the reason this exists: every piece was individually inspectable,
 * but nobody could see in one place that the agent ran a pre-renewal tree while the session had
 * expired and the journal was failing on the login leg.
 */

export const SESSION_REFRESH_LABEL =
  "com.bookdeskops.sportsdesk.session-refresh" as const;

/** Journal age beyond which the agent is treated as silent (matches the watch default). */
export const DEFAULT_JOURNAL_STALE_MINUTES = 12;

export interface DoctorAgentFacts {
  readonly plistPath: string;
  readonly installed: boolean;
  readonly workingDirectory: string | null;
  readonly startIntervalSeconds: number | null;
  readonly runAtLoad: boolean | null;
  /** Plist file exists but could not be parsed as a property list. */
  readonly unparseable?: boolean | undefined;
  /** Label key from the plist; null when absent/unparseable. */
  readonly label?: string | null | undefined;
  /** Whether WorkingDirectory exists on disk; undefined when not gathered. */
  readonly workingDirectoryExists?: boolean | undefined;
}

export interface DoctorTreeFacts {
  readonly path: string | null;
  readonly refresherPresent: boolean;
  readonly renewalPresent: boolean;
  readonly branch: string | null;
  readonly dirty: boolean;
  /** Whether the tree directory exists; undefined when not gathered. */
  readonly exists?: boolean | undefined;
  /** Content fingerprint of the tree (lib/tree_snapshot.ts); observability
   * only — no verdict impact until a recorded baseline exists to compare. */
  readonly fingerprint?: string | null | undefined;
  /** Fingerprint from a previously recorded baseline for this same tree. */
  readonly baselineFingerprint?: string | null | undefined;
  /** True when a baseline exists for this tree and the fingerprint differs. */
  readonly fingerprintDrifted?: boolean | undefined;
}

export interface DoctorSessionFacts {
  readonly path: string;
  readonly present: boolean;
  readonly expiresAtIso: string | null;
  readonly hasBearer: boolean;
  readonly expired: boolean;
  readonly msUntilExpiry: number | null;
  /** `canRenewSession()` on the live session; false when missing/expired/bearerless. */
  readonly renewalEligible: boolean;
  readonly agentIdAvailable: boolean;
}

export interface DoctorTickFacts {
  readonly observedAtIso: string | null;
  readonly reason: string | null;
  readonly ok: boolean | null;
  readonly method: string | null;
  readonly mintFailure: string | null;
  readonly renewError: string | null;
  readonly error: string | null;
}

export interface DoctorJournalFacts {
  readonly path: string;
  readonly present: boolean;
  readonly ageMinutes: number | null;
  readonly last: DoctorTickFacts | null;
  /** Failed ticks at the end of the journal, counting backwards until a non-failing tick. */
  readonly consecutiveFailures: number;
}

export interface DoctorChromeFacts {
  readonly probed: boolean;
  readonly available: boolean | null;
  readonly failure: string | null;
}

export interface DoctorLaunchdFacts {
  readonly loaded: boolean;
  readonly state: string | null;
  readonly runs: number | null;
  readonly lastExitCode: number | null;
}

export interface DoctorEnvAlignmentFacts {
  readonly daemonBaseUrl: string | null;
  readonly refresherBaseUrl: string | null;
  /** null when either side is missing/unparseable (cannot judge). */
  readonly aligned: boolean | null;
}

export interface DoctorDaemonLogFacts {
  readonly present: boolean;
  readonly unauthorizedTail: number;
  readonly unauthorizedAfterGood: boolean;
}

export interface SessionDoctorFacts {
  readonly agent: DoctorAgentFacts;
  readonly tree: DoctorTreeFacts;
  readonly session: DoctorSessionFacts;
  readonly journal: DoctorJournalFacts;
  readonly chrome: DoctorChromeFacts;
  /** Optional launchd-loaded facts (refresher agent / ticker daemon). */
  readonly agentLoaded?: DoctorLaunchdFacts | undefined;
  readonly tickerDaemon?: DoctorLaunchdFacts | undefined;
  /** Optional F402_BASE_URL alignment across daemon + refresher env files. */
  readonly envAlignment?: DoctorEnvAlignmentFacts | undefined;
  /** Optional ticker-daemon log tail assessment. */
  readonly daemonLog?: DoctorDaemonLogFacts | undefined;
}

/** Last `F402_BASE_URL` assignment wins; normalized to URL origin. Null when absent/invalid. */
export function parseEnvBaseUrl(text: string): string | null {
  let found: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?F402_BASE_URL\s*=\s*(\S+)\s*$/.exec(line);
    if (m !== null) found = m[1]!;
  }
  if (found === null) return null;
  try {
    return new URL(found).origin;
  } catch {
    return null;
  }
}

/**
 * Scan a daemon log tail: a good line (session established / sent / baseline /
 * confirmed) after the last unauthorized line means polling recovered.
 */
export function assessDaemonLogTail(
  lines: readonly string[],
): DoctorDaemonLogFacts {
  const tail = lines.slice(-100);
  let unauthorizedTail = 0;
  let lastUnauthorized = -1;
  let lastGood = -1;
  for (let i = 0; i < tail.length; i++) {
    const line = tail[i]!;
    if (line.includes("unauthorized")) {
      unauthorizedTail += 1;
      lastUnauthorized = i;
    }
    if (
      line.includes("session: session cookies=") ||
      line.includes("sent=") ||
      line.includes("baseline watched=") ||
      line.includes("confirmed=1")
    ) {
      lastGood = i;
    }
  }
  return {
    present: true,
    unauthorizedTail,
    unauthorizedAfterGood:
      lastUnauthorized > lastGood && lastUnauthorized !== -1,
  };
}

export type SessionDoctorVerdict = "healthy" | "attention" | "broken";

export type SessionDoctorIssueSeverity = "attention" | "broken";

export interface SessionDoctorIssue {
  readonly severity: SessionDoctorIssueSeverity;
  readonly code: string;
  readonly detail: string;
}

export interface SessionDoctorReport {
  readonly verdict: SessionDoctorVerdict;
  readonly issues: readonly SessionDoctorIssue[];
  /** One copy-pasteable next step, or `"none"` when healthy. */
  readonly nextAction: string;
  readonly facts: SessionDoctorFacts;
}

function describeTick(tick: DoctorTickFacts): string {
  const parts = [
    tick.reason === null ? null : `reason=${tick.reason}`,
    tick.error === null ? null : `error=${tick.error}`,
    tick.method === null ? null : `method=${tick.method}`,
    tick.renewError === null ? null : `renewError=${tick.renewError}`,
    tick.mintFailure === null ? null : `mintFailure=${tick.mintFailure}`,
  ].filter((part): part is string => part !== null);
  return `last tick failed (${parts.join(", ")})`;
}

function nextActionFor(
  facts: SessionDoctorFacts,
  issues: readonly SessionDoctorIssue[],
): string {
  const has = (code: string): boolean =>
    issues.some((issue) => issue.code === code);

  if (has("agent-not-installed") || has("agent-working-directory-missing")) {
    return `scripts/install_session_refresh_agent.sh install --repo-path ${facts.tree.path ?? "<checkout>"}`;
  }
  if (has("agent-not-loaded")) {
    return `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${SESSION_REFRESH_LABEL}.plist`;
  }
  if (has("ticker-daemon-not-loaded")) {
    return "launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.bookdeskops.sportsdesk.f402-ticker-telegram.plist";
  }
  if (has("base-url-mismatch")) {
    return `align F402_BASE_URL in both env files (daemon=${facts.envAlignment?.daemonBaseUrl ?? "?"} refresher=${facts.envAlignment?.refresherBaseUrl ?? "?"}) — sessions must be minted for the origin the daemon polls`;
  }
  if (has("daemon-unauthorized")) {
    return "tail the ticker daemon log and fix session minting (bun run session:login), then re-run this doctor";
  }
  if (has("tree-drift")) {
    return "agent tree content differs from the recorded fingerprint baseline; if expected, re-record with: bun run session:refresh:doctor --record-baseline";
  }
  if (
    has("agent-plist-unparseable") ||
    has("agent-plist-label-mismatch") ||
    has("agent-state-path-stale") ||
    has("tree-refresher-missing") ||
    has("tree-pre-renewal") ||
    has("tree-not-main") ||
    has("tree-dirty") ||
    has("tree-not-found")
  ) {
    return "scripts/install_session_refresh_agent.sh install --repo-path <clean checkout of main>";
  }
  if (
    has("session-needs-login") ||
    has("session-missing") ||
    has("session-expired")
  ) {
    return "bun run session:login   # in a normal terminal, then re-run this doctor";
  }
  if (has("agent-silent") || has("journal-missing")) {
    return `launchctl kickstart -k gui/$(id -u)/${SESSION_REFRESH_LABEL}`;
  }
  if (has("last-tick-failed") || has("repeated-failures")) {
    return `tail -3 ${facts.journal.path}`;
  }
  if (has("chrome-unavailable")) {
    return "run the login in a normal terminal (Chrome cannot start in this environment)";
  }
  if (has("agent-id-missing")) {
    return "export F402_AGENT_ID=<agent id>, or seed the f402-agent-id keychain entry";
  }
  return "none";
}

export function assessSessionDoctor(
  facts: SessionDoctorFacts,
): SessionDoctorReport {
  const issues: SessionDoctorIssue[] = [];
  const add = (
    severity: SessionDoctorIssueSeverity,
    code: string,
    detail: string,
  ): void => {
    issues.push({ severity, code, detail });
  };

  if (!facts.agent.installed) {
    add(
      "broken",
      "agent-not-installed",
      `no LaunchAgent plist at ${facts.agent.plistPath}`,
    );
  } else if (facts.agent.unparseable === true) {
    add(
      "broken",
      "agent-plist-unparseable",
      `plist ${facts.agent.plistPath} is not a parseable property list; reinstall the agent`,
    );
  } else {
    if (
      facts.agent.label !== undefined &&
      facts.agent.label !== SESSION_REFRESH_LABEL
    ) {
      add(
        "broken",
        "agent-plist-label-mismatch",
        `plist Label is ${JSON.stringify(facts.agent.label ?? null)}, expected ${SESSION_REFRESH_LABEL}; launchd will not load it as the refresher`,
      );
    } else if (facts.agent.workingDirectory === null) {
      add(
        "broken",
        "agent-working-directory-missing",
        `plist ${facts.agent.plistPath} has no WorkingDirectory`,
      );
    }
    if (
      facts.agent.workingDirectory !== null &&
      facts.agent.workingDirectoryExists === false
    ) {
      add(
        "broken",
        "agent-state-path-stale",
        `plist WorkingDirectory ${facts.agent.workingDirectory} does not exist (stale checkout path); reinstall the agent from a current tree`,
      );
    }
  }

  const treePath = facts.tree.path;
  if (treePath !== null && facts.tree.exists === false) {
    add(
      "broken",
      "tree-not-found",
      `agent tree ${treePath} does not exist (moved or deleted checkout); reinstall the agent from a current tree`,
    );
  } else if (treePath !== null) {
    if (!facts.tree.refresherPresent) {
      add(
        "broken",
        "tree-refresher-missing",
        `${treePath}/scripts/f402_session_refresh.ts is missing`,
      );
    } else if (!facts.tree.renewalPresent) {
      add(
        "attention",
        "tree-pre-renewal",
        `${treePath} predates browser-free renewal (no renewF402Session in the refresher)`,
      );
    }
    if (facts.tree.branch !== null && facts.tree.branch !== "main") {
      add(
        "attention",
        "tree-not-main",
        `agent tree is on branch '${facts.tree.branch}', not main`,
      );
    }
    if (facts.tree.dirty) {
      add("attention", "tree-dirty", "agent tree has uncommitted changes");
    }
    if (facts.tree.fingerprintDrifted === true) {
      add(
        "attention",
        "tree-drift",
        `agent tree fingerprint ${(facts.tree.fingerprint ?? "?").slice(0, 12)} differs from recorded baseline ${(facts.tree.baselineFingerprint ?? "?").slice(0, 12)} (content changed outside git's view, or baseline is stale)`,
      );
    }
  }

  if (!facts.session.present) {
    add(
      "broken",
      "session-missing",
      `no session file at ${facts.session.path}`,
    );
  } else if (facts.session.expired) {
    add(
      "broken",
      "session-expired",
      `session expired at ${facts.session.expiresAtIso ?? "unknown"}`,
    );
  }
  if (!facts.session.renewalEligible) {
    if (!facts.session.present || facts.session.expired) {
      add(
        "broken",
        "session-needs-login",
        "renewToken cannot revive a missing or expired session; a GUI login is required",
      );
    } else if (!facts.session.agentIdAvailable) {
      add(
        "attention",
        "agent-id-missing",
        "renewToken needs an agent id (F402_AGENT_ID or the f402-agent-id keychain entry)",
      );
    }
  }

  if (!facts.journal.present) {
    add(
      "broken",
      "journal-missing",
      `no refresh journal at ${facts.journal.path}`,
    );
  } else {
    if (
      facts.journal.ageMinutes !== null &&
      facts.journal.ageMinutes > DEFAULT_JOURNAL_STALE_MINUTES
    ) {
      add(
        "broken",
        "agent-silent",
        `journal is ${facts.journal.ageMinutes.toFixed(1)} min old (threshold ${DEFAULT_JOURNAL_STALE_MINUTES})`,
      );
    }
    if (facts.journal.last !== null && facts.journal.last.ok === false) {
      add("attention", "last-tick-failed", describeTick(facts.journal.last));
    }
    if (facts.journal.consecutiveFailures >= 2) {
      add(
        "attention",
        "repeated-failures",
        `${facts.journal.consecutiveFailures} consecutive ticks failed`,
      );
    }
  }

  // Live-state checks (added after the .net/.com split-brain incident):
  // plist presence alone never proved the agent was loaded, env origins
  // could silently diverge, and daemon-side mint failures were invisible.
  if (
    facts.agent.installed &&
    facts.agentLoaded !== undefined &&
    !facts.agentLoaded.loaded
  ) {
    add(
      "broken",
      "agent-not-loaded",
      "refresher plist is installed but launchctl has no loaded service; it will never tick",
    );
  }
  if (facts.tickerDaemon !== undefined && !facts.tickerDaemon.loaded) {
    add(
      "broken",
      "ticker-daemon-not-loaded",
      "ticker daemon LaunchAgent is not loaded; no wagers are being polled",
    );
  }
  if (facts.envAlignment?.aligned === false) {
    add(
      "broken",
      "base-url-mismatch",
      `F402_BASE_URL differs: daemon=${facts.envAlignment.daemonBaseUrl ?? "?"} refresher=${facts.envAlignment.refresherBaseUrl ?? "?"} (sessions minted for one origin 403 against the other)`,
    );
  }
  // A missing daemon log is NOT an issue by itself: the log path varies by
  // install tree, and absence usually means "not assessable here" rather
  // than a broken daemon (whose launchd fact above covers not-loaded).
  if (facts.daemonLog?.unauthorizedAfterGood) {
    add(
      "broken",
      "daemon-unauthorized",
      `ticker daemon log tail has ${facts.daemonLog.unauthorizedTail} unauthorized line(s) after the last good poll — session minting against the daemon origin is failing`,
    );
  }

  if (facts.chrome.probed && facts.chrome.available === false) {
    add(
      "attention",
      "chrome-unavailable",
      `Chrome probe failed: ${facts.chrome.failure ?? "unknown"}`,
    );
  }

  const verdict: SessionDoctorVerdict = issues.some(
    (issue) => issue.severity === "broken",
  )
    ? "broken"
    : issues.length > 0
      ? "attention"
      : "healthy";

  return {
    verdict,
    issues,
    nextAction: nextActionFor(facts, issues),
    facts,
  };
}
