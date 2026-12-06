/**
 * @file tests/deployment_lab.test.ts
 * @description Contract and fault-injection tests for the deployment decision system.
 * Every fixture is raw evidence; decisions are recomputed, not asserted from prose.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DECISION_IDS,
  TIER_IDS,
  type DecisionAnswer,
  type Evaluation,
  type RawEvidence,
  type TierId,
} from "../lib/deployment_lab/contracts.ts";
import {
  EvidenceIntegrityError,
  loadEvidenceJsonl,
  verifyEvidence,
} from "../lib/deployment_lab/evidence.ts";
import {
  evaluate,
  type PreviousTierState,
} from "../lib/deployment_lab/evaluate.ts";
import {
  appendAudit,
  formatEvaluation,
  loadEvaluationState,
  persistEvaluationState,
  replayEvidenceFile,
} from "../lib/deployment_lab/replay.ts";
import {
  FIXTURE_NOW,
  baselineEvidence,
  degradedEvidence,
  redTeamAccessEvidence,
  redTeamAccessOnlyEvidence,
  staleEvidence,
  unknownEvidence,
} from "./support/deployment_lab_fixtures.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "deployment-lab");
const NOW = new Date(FIXTURE_NOW);
const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function answer(
  evaluation: Evaluation,
  id: (typeof DECISION_IDS)[number],
): DecisionAnswer {
  const decision = evaluation.decisions.find((row) => row.id === id);
  if (decision === undefined) throw new Error(`missing decision ${id}`);
  return decision.answer;
}

function previousOf(evaluation: Evaluation): Record<TierId, PreviousTierState> {
  return {
    control: {
      state: evaluation.tiers.control.state,
      okStreak: evaluation.tiers.control.okStreak,
    },
    delivery: {
      state: evaluation.tiers.delivery.state,
      okStreak: evaluation.tiers.delivery.okStreak,
    },
    runtime: {
      state: evaluation.tiers.runtime.state,
      okStreak: evaluation.tiers.runtime.okStreak,
    },
    data: {
      state: evaluation.tiers.data.state,
      okStreak: evaluation.tiers.data.okStreak,
    },
  };
}

async function fixture(name: string): Promise<RawEvidence[]> {
  return loadEvidenceJsonl(await readFile(join(FIXTURES, name), "utf8"));
}

function evaluateFixture(
  rows: readonly RawEvidence[],
  previous?: Partial<Record<TierId, PreviousTierState>>,
): Evaluation {
  return evaluate(rows, {
    now: NOW,
    ...(previous === undefined ? {} : { previous }),
  });
}

function expectNoFalseGreen(evaluation: Evaluation): void {
  if (
    evaluation.decisions.find((row) => row.id === "deploy_now")?.answer ===
    "YES"
  ) {
    for (const tier of TIER_IDS) {
      expect(evaluation.tiers[tier].state).toBe("OK");
    }
    expect(answer(evaluation, "evidence_fresh")).toBe("YES");
    expect(answer(evaluation, "build_matches")).toBe("YES");
  }
  for (const signal of evaluation.signals) {
    if (signal.state === "UNKNOWN" || signal.state === "STALE") {
      expect(signal.summary.length).toBeGreaterThan(0);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("raw evidence integrity", () => {
  test("fixtures are valid JSONL with matching content hashes", async () => {
    for (const name of [
      "baseline.evidence.jsonl",
      "degraded.evidence.jsonl",
      "red-team-access-200.evidence.jsonl",
      "red-team-access-only.evidence.jsonl",
      "stale.evidence.jsonl",
      "unknown.evidence.jsonl",
    ]) {
      const rows = await fixture(name);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(() => verifyEvidence(row)).not.toThrow();
    }
  });

  test("a tampered hash fails closed before evaluation", async () => {
    const rows = await fixture("baseline.evidence.jsonl");
    const first = rows[0];
    if (first === undefined) throw new Error("fixture is empty");
    const tampered: RawEvidence = { ...first, contentHash: "0".repeat(64) };
    expect(() => verifyEvidence(tampered)).toThrow(EvidenceIntegrityError);
    expect(() => evaluate([tampered], { now: NOW })).toThrow(
      EvidenceIntegrityError,
    );
  });

  test("malformed JSONL is rejected", () => {
    expect(() => loadEvidenceJsonl("{not json}\n")).toThrow(
      EvidenceIntegrityError,
    );
  });
});

describe("decision scenarios", () => {
  test("baseline: every tier OK and deploy is YES", () => {
    const evaluation = evaluateFixture(baselineEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("YES");
    expect(answer(evaluation, "production_health")).toBe("HEALTHY");
    expect(answer(evaluation, "active_failure_domains")).toBe("HEALTHY");
    expect(answer(evaluation, "build_matches")).toBe("YES");
    expect(answer(evaluation, "evidence_fresh")).toBe("YES");
    expect(evaluation.failureDomains).toEqual([]);
    expectNoFalseGreen(evaluation);
  });

  test("degraded: deploy is NO and the failure domains are named", () => {
    const evaluation = evaluateFixture(degradedEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "production_health")).toBe("DEGRADED");
    expect(answer(evaluation, "build_matches")).toBe("NO");
    expect(evaluation.failureDomains).toContain("delivery.pagesToken");
    expect(evaluation.failureDomains).toContain("delivery.r2");
    expect(evaluation.failureDomains).toContain("runtime.daemon");
    expect(evaluation.failureDomains).toContain("runtime.vps");
    expectNoFalseGreen(evaluation);
  });

  test("red team: HTTP 200 Access login and degraded daemon are not healthy", () => {
    const evaluation = evaluateFixture(redTeamAccessEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "production_health")).toBe("DEGRADED");
    expect(answer(evaluation, "active_failure_domains")).toBe("DEGRADED");
    expect(evaluation.failureDomains).toContain("delivery.scalar");
    expect(evaluation.failureDomains).toContain("delivery.docs");
    expect(evaluation.failureDomains).toContain("runtime.daemon");
    expectNoFalseGreen(evaluation);
  });

  test("red team: an isolated HTTP 200 Access login makes production DEGRADED", () => {
    const evaluation = evaluateFixture(redTeamAccessOnlyEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "production_health")).toBe("DEGRADED");
    expect(evaluation.failureDomains).toContain("delivery.scalar");
    expect(evaluation.failureDomains).toContain("delivery.docs");
    expect(evaluation.failureDomains).not.toContain("runtime.daemon");
    expectNoFalseGreen(evaluation);
  });

  test("a known failure wins over an unknown build artifact", () => {
    const rows = degradedEvidence().filter(
      (row) => row.id !== "deployment-manifest",
    );
    const evaluation = evaluateFixture(rows);
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "build_matches")).toBe("UNKNOWN");
    expect(answer(evaluation, "active_failure_domains")).toBe("DEGRADED");
  });

  test("a daemon SHA without an independent artifact is UNKNOWN, not a match", () => {
    const rows = baselineEvidence().filter(
      (row) => row.id !== "deployment-manifest",
    );
    const evaluation = evaluateFixture(rows);
    expect(answer(evaluation, "build_matches")).toBe("UNKNOWN");
    expect(answer(evaluation, "deploy_now")).not.toBe("YES");
    const build = evaluation.signals.find((row) => row.id === "runtime.build");
    expect(build?.state).toBe("UNKNOWN");
    expect(build?.summary).toContain("self-reported");
    expectNoFalseGreen(evaluation);
  });

  test("stale: freshness is NO and deploy is NO", () => {
    const evaluation = evaluateFixture(staleEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "evidence_fresh")).toBe("NO");
    expect(evaluation.signals.every((row) => row.state === "STALE")).toBe(true);
    expect(answer(evaluation, "build_matches")).toBe("UNKNOWN");
    expectNoFalseGreen(evaluation);
  });

  test("missing evidence: deploy is UNKNOWN, never OK", () => {
    const evaluation = evaluateFixture(unknownEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("UNKNOWN");
    expect(answer(evaluation, "production_health")).toBe("UNKNOWN");
    expect(evaluation.tiers.delivery.state).toBe("UNKNOWN");
    expect(evaluation.tiers.runtime.state).toBe("UNKNOWN");
    expect(evaluation.tiers.data.state).toBe("UNKNOWN");
    expectNoFalseGreen(evaluation);
  });

  test("every scenario obeys the no-false-green invariant", async () => {
    for (const name of [
      "baseline.evidence.jsonl",
      "degraded.evidence.jsonl",
      "red-team-access-200.evidence.jsonl",
      "red-team-access-only.evidence.jsonl",
      "stale.evidence.jsonl",
      "unknown.evidence.jsonl",
    ]) {
      expectNoFalseGreen(evaluateFixture(await fixture(name), undefined));
    }
  });
});

describe("state machine", () => {
  test("degradation is immediate; recovery needs two clean samples", () => {
    const healthy = evaluateFixture(baselineEvidence());
    const degraded = evaluateFixture(degradedEvidence(), previousOf(healthy));
    expect(degraded.tiers.runtime.state).toBe("DEGRADED");

    const recovery1 = evaluateFixture(baselineEvidence(), previousOf(degraded));
    expect(recovery1.tiers.runtime.state).toBe("DEGRADED");
    expect(recovery1.tiers.runtime.okStreak).toBe(1);

    const recovery2 = evaluateFixture(
      baselineEvidence(),
      previousOf(recovery1),
    );
    expect(recovery2.tiers.runtime.state).toBe("OK");
    expect(recovery2.tiers.runtime.okStreak).toBe(2);
  });

  test("the state file round-trips the streak for the next evaluation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deployment-lab-state-"));
    tempDirs.push(dir);
    const path = join(dir, "state.json");
    const degraded = evaluateFixture(degradedEvidence());
    await persistEvaluationState(path, degraded);
    const loaded = await loadEvaluationState(path);
    expect(loaded?.tiers.runtime.state).toBe("DEGRADED");
    const recovery = evaluate(baselineEvidence(), {
      now: NOW,
      previous: previousOf(degraded),
    });
    expect(recovery.tiers.runtime.state).toBe("DEGRADED");
  });
});

describe("replay and audit", () => {
  test("the same raw evidence and timestamp produce the same evaluation hash", async () => {
    const path = join(FIXTURES, "baseline.evidence.jsonl");
    const first = await replayEvidenceFile(path, { now: NOW });
    const second = await replayEvidenceFile(path, { now: NOW });
    expect(second.evaluationHash).toBe(first.evaluationHash);
    expect(formatEvaluation(first)).toContain("deploy_now: YES");
  });

  test("the audit row carries evidence hashes and the evaluation hash", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deployment-lab-audit-"));
    tempDirs.push(dir);
    const path = join(dir, "audit.jsonl");
    const evaluation = evaluateFixture(baselineEvidence());
    await appendAudit(path, evaluation);
    const line = (await readFile(path, "utf8")).trim();
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed)) throw new Error("audit row is not an object");
    expect(parsed["evaluationHash"]).toBe(evaluation.evaluationHash);
    expect(Array.isArray(parsed["evidence"])).toBe(true);
    expect(Array.isArray(parsed["decisions"])).toBe(true);
  });
});

describe("CLI", () => {
  const CLI = join(import.meta.dir, "..", "scripts", "deployment_lab.ts");

  function run(args: readonly string[]): {
    exitCode: number | null;
    stdout: string;
    stderr: string;
  } {
    const result = Bun.spawnSync([process.execPath, CLI, ...args], {
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  }

  test("matrix --json exposes the decision and signal inventory", () => {
    const result = run(["matrix", "--json"]);
    expect(result.exitCode).toBe(0);
    const payload: unknown = JSON.parse(result.stdout);
    if (!isRecord(payload)) throw new Error("matrix is not an object");
    expect(Array.isArray(payload["decisions"])).toBe(true);
    expect(Array.isArray(payload["signals"])).toBe(true);
    expect(result.stdout).toContain("deploy_now");
  });

  test("evaluate --fail-on-blocked exits 1 for degraded evidence", () => {
    const result = run([
      "evaluate",
      "--evidence",
      join(FIXTURES, "degraded.evidence.jsonl"),
      "--at",
      FIXTURE_NOW,
      "--fail-on-blocked",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("deploy_now: NO");
  });

  test("evaluate of the baseline exits 0", () => {
    const result = run([
      "evaluate",
      "--evidence",
      join(FIXTURES, "baseline.evidence.jsonl"),
      "--at",
      FIXTURE_NOW,
      "--fail-on-blocked",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("deploy_now: YES");
  });
});
