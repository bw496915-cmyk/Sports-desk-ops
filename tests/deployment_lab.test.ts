/**
 * @file tests/deployment_lab.test.ts
 * @description Contract and fault-injection tests for the deployment decision system.
 * Every fixture is raw evidence; decisions are recomputed, not asserted from prose.
 */

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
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
  auditRow,
  formatEvaluation,
  replayEvidenceFile,
  stateFromEvaluation,
} from "../lib/deployment_lab/replay.ts";
import {
  AUDIT_MANIFEST_KEY,
  DEPLOYMENT_MANIFEST_KEY,
  EVIDENCE_MANIFEST_KEY,
  STATE_MANIFEST_KEY,
  DeploymentLabR2Store,
} from "../lib/deployment_lab/r2_store.ts";
import { FakeDeploymentLabR2Client } from "./support/deployment_lab_r2_fake.ts";
import {
  FIXTURE_NOW,
  baselineEvidence,
  degradedEvidence,
  redTeamAccessEvidence,
  redTeamAccessOnlyEvidence,
  staleDaemonEvidence,
  staleEvidence,
  unknownEvidence,
} from "./support/deployment_lab_fixtures.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "deployment-lab");
const NOW = new Date(FIXTURE_NOW);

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
      "stale-daemon.evidence.jsonl",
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

  test("next_action is an action enum, not a health state", () => {
    expect(answer(evaluateFixture(baselineEvidence()), "next_action")).toBe(
      "PROCEED",
    );
    expect(
      answer(evaluateFixture(redTeamAccessOnlyEvidence()), "next_action"),
    ).toBe("HOLD_AND_RESOLVE");
    expect(answer(evaluateFixture(staleDaemonEvidence()), "next_action")).toBe(
      "HOLD_AND_RESOLVE",
    );
    expect(answer(evaluateFixture(unknownEvidence()), "next_action")).toBe(
      "COLLECT_EVIDENCE",
    );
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

  test("stale daemon only: daemon is STALE and deploy is NO", () => {
    const evaluation = evaluateFixture(staleDaemonEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "production_health")).toBe("UNKNOWN");
    expect(answer(evaluation, "evidence_fresh")).toBe("NO");
    const daemon = evaluation.signals.find(
      (row) => row.id === "runtime.daemon",
    );
    expect(daemon?.state).toBe("STALE");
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
      "stale-daemon.evidence.jsonl",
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

  test("R2 state round-trips the streak and a stale ETag fails with 412", async () => {
    const client = new FakeDeploymentLabR2Client();
    const store = new DeploymentLabR2Store(client);
    const degraded = evaluateFixture(degradedEvidence());
    const first = await store.persistState(stateFromEvaluation(degraded), null);
    expect(
      client.puts.some((headers) => headers.get("if-none-match") === "*"),
    ).toBe(true);
    const loaded = await store.loadState();
    expect(loaded?.state.tiers.runtime.state).toBe("DEGRADED");
    const recovery = evaluate(baselineEvidence(), {
      now: NOW,
      previous: previousOf(degraded),
    });
    await store.persistState(stateFromEvaluation(recovery), first.etag);
    expect(
      client.puts.some((headers) => headers.get("if-match") === first.etag),
    ).toBe(true);
    await expect(
      store.persistState(stateFromEvaluation(recovery), first.etag),
    ).rejects.toThrow("ERR_R2_MANIFEST_CAS_REJECTED");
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

  test("R2 stores content-addressed evidence and an audit manifest", async () => {
    const client = new FakeDeploymentLabR2Client();
    const store = new DeploymentLabR2Store(client);
    const recorded = await store.recordEvidence(baselineEvidence());
    expect(recorded.rows).toBeGreaterThan(0);
    const loaded = await store.loadEvidence();
    expect(loaded.rows.length).toBe(recorded.rows);
    expect(loaded.etag.length).toBeGreaterThan(0);

    const evaluation = evaluateFixture(baselineEvidence());
    await store.appendAudit(auditRow(evaluation), evaluation.evaluationHash);
    const manifestRaw = client.objects.get(AUDIT_MANIFEST_KEY);
    if (manifestRaw === undefined) throw new Error("audit manifest missing");
    const manifest: unknown = JSON.parse(
      new TextDecoder().decode(manifestRaw.body),
    );
    if (!isRecord(manifest) || !Array.isArray(manifest["rows"])) {
      throw new Error("audit manifest malformed");
    }
    const row = manifest["rows"][0];
    if (!isRecord(row)) throw new Error("audit row malformed");
    expect(row["evaluationHash"]).toBe(evaluation.evaluationHash);
  });

  test("all CAS pointer keys use the canonical manifests/<sink>/latest prefix", () => {
    expect(DEPLOYMENT_MANIFEST_KEY).toBe("manifests/deployment-lab/latest");
    expect(EVIDENCE_MANIFEST_KEY).toBe(
      "manifests/deployment-lab-evidence/latest",
    );
    expect(STATE_MANIFEST_KEY).toBe("manifests/deployment-lab-state/latest");
    expect(AUDIT_MANIFEST_KEY).toBe("manifests/deployment-lab-audit/latest");
  });

  test("the deployment manifest contract is read from R2 only", async () => {
    const client = new FakeDeploymentLabR2Client();
    const store = new DeploymentLabR2Store(client);
    const manifest = {
      schemaVersion: 1,
      gitSha: "abc1234",
      artifactHash: "sha256:fixture-artifact",
      source: "vps-systemd",
      deployedAt: "2026-12-06T21:59:55.000Z",
      r2GenerationKey: "generations/deployment-lab-deployment/gen-1-abcdef",
      previousEtag: null,
    } as const;
    client.putRaw(DEPLOYMENT_MANIFEST_KEY, JSON.stringify(manifest));
    expect(await store.readDeploymentManifest()).toEqual(manifest);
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
      "--fixture",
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
      "--fixture",
      join(FIXTURES, "baseline.evidence.jsonl"),
      "--at",
      FIXTURE_NOW,
      "--fail-on-blocked",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("deploy_now: YES");
  });
});
