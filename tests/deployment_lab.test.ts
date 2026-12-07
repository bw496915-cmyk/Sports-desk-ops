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
  httpEvidence,
  loadEvidenceJsonl,
  makeEvidence,
  sha256Hex,
  stableStringify,
  verifyEvidence,
} from "../lib/deployment_lab/evidence.ts";
import {
  evaluate,
  type PreviousTierState,
} from "../lib/deployment_lab/evaluate.ts";
import {
  auditRow,
  formatEvaluation,
  formatProofTrace,
  replayEvidenceFile,
  stateFromEvaluation,
} from "../lib/deployment_lab/replay.ts";
import {
  AUDIT_MANIFEST_KEY,
  DEPLOYMENT_MANIFEST_KEY,
  writeCasManifest,
  writeContentAddressedChunk,
  EVIDENCE_MANIFEST_KEY,
  STATE_MANIFEST_KEY,
  DeploymentLabR2Store,
} from "../lib/deployment_lab/r2_store.ts";
import { FakeDeploymentLabR2Client } from "./support/deployment_lab_r2_fake.ts";
import { R2PreconditionFailedError, R2S3Client } from "../lib/r2_s3_client.ts";
import { DEPLOYMENT_LAB_THRESHOLDS } from "../lib/deployment_lab/thresholds.ts";
import {
  FIXTURE_NOW,
  FRESH_AT,
  access302LoopEvidence,
  baselineEvidence,
  clockSkewEvidence,
  degradedEvidence,
  edgeCacheHitEvidence,
  frozenWatermarkEvidence,
  redTeamAccessEvidence,
  redTeamAccessOnlyEvidence,
  reconciliationGapEvidence,
  silentTruncationEvidence,
  staleDaemonEvidence,
  staleEvidence,
  versionSkewEvidence,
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
  const row = (tier: TierId): PreviousTierState => ({
    state: evaluation.tiers[tier].state,
    okStreak: evaluation.tiers[tier].okStreak,
    lastSampleAt: evaluation.tiers[tier].lastSampleAt,
    lastSampleHash: evaluation.tiers[tier].lastSampleHash,
    transitions: evaluation.tiers[tier].transitions,
  });
  return {
    control: row("control"),
    delivery: row("delivery"),
    runtime: row("runtime"),
    data: row("data"),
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
      "red-team-frozen-watermark.evidence.jsonl",
      "red-team-edge-cache-hit.evidence.jsonl",
      "red-team-silent-truncation.evidence.jsonl",
      "red-team-reconciliation-gap.evidence.jsonl",
      "red-team-clock-skew.evidence.jsonl",
      "red-team-version-skew.evidence.jsonl",
      "red-team-access-302-loop.evidence.jsonl",
      "stale.evidence.jsonl",
      "stale-daemon.evidence.jsonl",
      "unknown.evidence.jsonl",
    ]) {
      const rows = await fixture(name);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(() => verifyEvidence(row)).not.toThrow();
    }
  });

  test("HTTP evidence redacts headers and signed query params before hashing", () => {
    const row = httpEvidence("http-redaction", "scalar-docs", {
      url: "https://fixture.invalid/scalar?token=super-secret&sig=signature-value&X-Amz-Signature=sigv4-signature&X-Amz-Credential=sigv4-credential&X-Amz-Security-Token=sigv4-session&ok=1",
      status: 200,
      headers: {
        Authorization: "Bearer secret",
        Cookie: "session=secret",
        CF_Authorization: "jwt-secret",
        "CF-Access-Client-Secret": "client-secret",
        "content-type": "application/json",
      },
      body: '{"ok":true}',
      observedAt: FRESH_AT,
      collectedAt: FRESH_AT,
    });
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain("super-secret");
    expect(serialized).not.toContain("Bearer secret");
    expect(serialized).not.toContain("session=secret");
    expect(serialized).not.toContain("jwt-secret");
    expect(serialized).not.toContain("client-secret");
    expect(serialized).not.toContain("sigv4-signature");
    expect(serialized).not.toContain("sigv4-credential");
    expect(serialized).not.toContain("sigv4-session");
    expect(serialized).toContain("REDACTED");
    expect(row.provenance.headers?.["content-type"]).toBe("application/json");
    verifyEvidence(row);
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

  test("red team: frozen watermark is STALE, not fresh HTTP 200", () => {
    const evaluation = evaluateFixture(frozenWatermarkEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "production_health")).toBe("DEGRADED");
    expect(answer(evaluation, "evidence_fresh")).toBe("NO");
    expect(
      evaluation.signals.find((row) => row.id === "data.liveBets")?.state,
    ).toBe("STALE");
    expectNoFalseGreen(evaluation);
  });

  test("red team: edge-cached health is STALE", () => {
    const evaluation = evaluateFixture(edgeCacheHitEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "evidence_fresh")).toBe("NO");
    expect(
      evaluation.signals.find((row) => row.id === "delivery.scalar")?.state,
    ).toBe("STALE");
    expectNoFalseGreen(evaluation);
  });

  test("red team: silent truncation is DEGRADED", () => {
    const evaluation = evaluateFixture(silentTruncationEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "production_health")).toBe("DEGRADED");
    expect(
      evaluation.signals.find((row) => row.id === "data.liveBets")?.state,
    ).toBe("DEGRADED");
    expectNoFalseGreen(evaluation);
  });

  test("red team: reconciliation gap alone trips without zero rows", () => {
    const evaluation = evaluateFixture(reconciliationGapEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "production_health")).toBe("DEGRADED");
    const live = evaluation.signals.find((row) => row.id === "data.liveBets");
    expect(live?.state).toBe("DEGRADED");
    expect(live?.summary).toContain("unresolved reconciliation gap");
    expectNoFalseGreen(evaluation);
  });

  test("red team: clock skew is UNKNOWN freshness and blocks deploy", () => {
    const evaluation = evaluateFixture(clockSkewEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "evidence_fresh")).toBe("UNKNOWN");
    expect(
      evaluation.signals.find((row) => row.id === "runtime.daemon")?.state,
    ).toBe("UNKNOWN");
    expectNoFalseGreen(evaluation);
  });

  test("red team: version skew is a build mismatch", () => {
    const evaluation = evaluateFixture(versionSkewEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "build_matches")).toBe("NO");
    expect(
      evaluation.signals.find((row) => row.id === "runtime.build")?.state,
    ).toBe("DEGRADED");
    expectNoFalseGreen(evaluation);
  });

  test("red team: 302 Access loop is DEGRADED", () => {
    const evaluation = evaluateFixture(access302LoopEvidence());
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "production_health")).toBe("DEGRADED");
    expect(evaluation.failureDomains).toContain("delivery.scalar");
    expect(evaluation.failureDomains).toContain("delivery.docs");
    expectNoFalseGreen(evaluation);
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
      "red-team-frozen-watermark.evidence.jsonl",
      "red-team-edge-cache-hit.evidence.jsonl",
      "red-team-silent-truncation.evidence.jsonl",
      "red-team-reconciliation-gap.evidence.jsonl",
      "red-team-clock-skew.evidence.jsonl",
      "red-team-version-skew.evidence.jsonl",
      "red-team-access-302-loop.evidence.jsonl",
      "stale.evidence.jsonl",
      "stale-daemon.evidence.jsonl",
      "unknown.evidence.jsonl",
    ]) {
      expectNoFalseGreen(evaluateFixture(await fixture(name), undefined));
    }
  });
});

describe("state machine", () => {
  test("degradation is immediate; recovery needs two spaced clean samples", () => {
    const healthy = evaluateFixture(baselineEvidence());
    const degraded = evaluateFixture(degradedEvidence(), previousOf(healthy));
    expect(degraded.tiers.runtime.state).toBe("DEGRADED");

    const t1 = new Date(NOW.getTime() + 31_000);
    const recovery1 = evaluate(baselineEvidence(t1.toISOString(), "sample-1"), {
      now: t1,
      previous: previousOf(degraded),
    });
    expect(recovery1.tiers.runtime.state).toBe("DEGRADED");
    expect(recovery1.tiers.runtime.okStreak).toBe(1);

    const t2 = new Date(t1.getTime() + 31_000);
    const recovery2 = evaluate(baselineEvidence(t2.toISOString(), "sample-2"), {
      now: t2,
      previous: previousOf(recovery1),
    });
    expect(recovery2.tiers.runtime.state).toBe("OK");
    expect(recovery2.tiers.runtime.okStreak).toBe(2);
  });

  test("recovery is blocked when samples are too close", () => {
    const degraded = evaluateFixture(degradedEvidence());
    const t1 = new Date(NOW.getTime() + 5_000);
    const tooSoon = evaluate(baselineEvidence(t1.toISOString()), {
      now: t1,
      previous: previousOf(degraded),
    });
    expect(tooSoon.tiers.runtime.state).toBe("DEGRADED");
    expect(tooSoon.tiers.runtime.reason).toContain("at least 30000ms apart");
  });

  test("spaced and distinct clean samples recover", () => {
    const degraded = evaluateFixture(degradedEvidence());
    const t1 = new Date(NOW.getTime() + 31_000);
    const first = evaluate(baselineEvidence(t1.toISOString(), "sample-1"), {
      now: t1,
      previous: previousOf(degraded),
    });
    expect(first.tiers.runtime.state).toBe("DEGRADED");
    expect(first.tiers.runtime.okStreak).toBe(1);
    const t2 = new Date(t1.getTime() + 31_000);
    const second = evaluate(baselineEvidence(t2.toISOString(), "sample-2"), {
      now: t2,
      previous: previousOf(first),
    });
    expect(second.tiers.runtime.state).toBe("OK");
  });

  test("a repeated clean sample cannot count twice", () => {
    const clean = evaluateFixture(baselineEvidence());
    const previous: Record<TierId, PreviousTierState> = {
      control: { state: "DEGRADED", okStreak: 0 },
      delivery: { state: "DEGRADED", okStreak: 0 },
      runtime: {
        state: "DEGRADED",
        okStreak: 0,
        lastSampleAt: new Date(NOW.getTime() - 31_000).toISOString(),
        lastSampleHash: clean.tiers.runtime.lastSampleHash,
        transitions: [],
      },
      data: { state: "DEGRADED", okStreak: 0 },
    };
    const repeated = evaluate(baselineEvidence(), { now: NOW, previous });
    expect(repeated.tiers.runtime.state).toBe("DEGRADED");
    expect(repeated.tiers.runtime.reason).toContain(
      "no advancing evidence sample",
    );
  });

  test("four fast OK/non-OK flips quarantine the tier", () => {
    const now = new Date(NOW.getTime());
    const transitions = [
      {
        at: new Date(now.getTime() - 4 * 60_000).toISOString(),
        state: "OK" as const,
      },
      {
        at: new Date(now.getTime() - 3 * 60_000).toISOString(),
        state: "DEGRADED" as const,
      },
      {
        at: new Date(now.getTime() - 2 * 60_000).toISOString(),
        state: "OK" as const,
      },
      {
        at: new Date(now.getTime() - 1 * 60_000).toISOString(),
        state: "DEGRADED" as const,
      },
      {
        at: new Date(now.getTime() - 30_000).toISOString(),
        state: "OK" as const,
      },
    ];
    const previous: Record<TierId, PreviousTierState> = {
      control: { state: "OK", okStreak: 1 },
      delivery: { state: "OK", okStreak: 1 },
      runtime: {
        state: "DEGRADED",
        okStreak: 0,
        lastSampleAt: new Date(now.getTime() - 31_000).toISOString(),
        lastSampleHash: "previous",
        transitions,
      },
      data: { state: "OK", okStreak: 1 },
    };
    const evaluation = evaluate(baselineEvidence(), { now, previous });
    expect(evaluation.tiers.runtime.state).toBe("QUARANTINED_FLAPPING");
    expect(answer(evaluation, "deploy_now")).toBe("NO");
    expect(answer(evaluation, "active_failure_domains")).toBe("DEGRADED");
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

  test("Proof Trace names the failing predicate and exact evidence hash", () => {
    const evaluation = evaluateFixture(redTeamAccessOnlyEvidence());
    const trace = formatProofTrace(evaluation);
    expect(trace).toContain("VERDICT: deploy_now=NO");
    expect(trace).toContain("delivery.scalar.degraded");
    expect(trace).toContain(
      "sha256:adab062a01cf12b5ec18633b8c6d1769dae925b11cb86dc00c1577f92bbd98b1",
    );
    expect(trace).not.toContain("production_health=DEGRADED");
    expect(formatProofTrace(evaluation)).toBe(trace);
  });

  test("R2 refuses unredacted secret headers before upload", async () => {
    const client = new FakeDeploymentLabR2Client();
    const store = new DeploymentLabR2Store(client);
    const row = makeEvidence({
      id: "http-secret",
      source: "http",
      subject: "scalar-docs",
      observedAt: FRESH_AT,
      collectedAt: FRESH_AT,
      provenance: { adapter: "fixture" },
      payload: {
        url: "https://fixture.invalid/health",
        status: 200,
        headers: { Authorization: "Bearer raw-secret" },
        body: "ok",
      },
      rawText: "ok",
    });
    const failure = await store
      .recordEvidence([row])
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    if (failure instanceof Error) {
      expect(failure.message).toContain(
        "ERR_DEPLOYMENT_LAB_SECRET_IN_EVIDENCE",
      );
      expect(failure.message).not.toContain("raw-secret");
      expect(failure.cause).toBeUndefined();
    }
    expect(client.objects.size).toBe(0);
  });

  test("R2 stores content-addressed evidence and chunked audit generations", async () => {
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
    if (!isRecord(manifest) || !Array.isArray(manifest["generations"])) {
      throw new Error("audit manifest malformed");
    }
    expect(manifest["rows"]).toBeUndefined();
    expect(typeof manifest["latestChunkKey"]).toBe("string");
    expect(manifestRaw.metadata?.["write-id"]).toBeTruthy();
    expect(manifestRaw.metadata?.["sha256"]).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest["generations"]).toHaveLength(1);
    const chunkRaw = client.objects.get(String(manifest["latestChunkKey"]));
    if (chunkRaw === undefined) throw new Error("audit chunk missing");
    const chunk: unknown = JSON.parse(new TextDecoder().decode(chunkRaw.body));
    if (!isRecord(chunk) || !Array.isArray(chunk["rows"])) {
      throw new Error("audit chunk malformed");
    }
    const row = chunk["rows"][0];
    if (!isRecord(row)) throw new Error("audit row malformed");
    expect(row["evaluationHash"]).toBe(evaluation.evaluationHash);
    const generation = manifest["generations"][0];
    if (!isRecord(generation)) throw new Error("generation pointer missing");
    expect(client.objects.has(String(generation["generationKey"]))).toBe(true);
  });

  test("audit latest ring is bounded by the compiled token", async () => {
    const client = new FakeDeploymentLabR2Client();
    const store = new DeploymentLabR2Store(client);
    const evaluation = evaluateFixture(baselineEvidence());
    for (
      let index = 0;
      index < DEPLOYMENT_LAB_THRESHOLDS.auditManifestMaxGenerations + 2;
      index += 1
    ) {
      await store.appendAudit(auditRow(evaluation), evaluation.evaluationHash);
    }
    const raw = client.objects.get(AUDIT_MANIFEST_KEY);
    if (raw === undefined) throw new Error("audit manifest missing");
    const manifest: unknown = JSON.parse(new TextDecoder().decode(raw.body));
    if (!isRecord(manifest) || !Array.isArray(manifest["generations"])) {
      throw new Error("audit manifest malformed");
    }
    expect(manifest["generations"]).toHaveLength(
      DEPLOYMENT_LAB_THRESHOLDS.auditManifestMaxGenerations,
    );
    expect(manifest["latestChunkKey"]).toBe(
      (manifest["generations"].at(-1) as { chunkKey?: string }).chunkKey,
    );
  });

  test("duplicate content-addressed chunk upload is idempotent and verified", async () => {
    const body = stableStringify({ schemaVersion: 1, chunk: "same" });
    const hash = sha256Hex(body);
    const client = new FakeDeploymentLabR2Client();
    const first = await writeContentAddressedChunk(client, hash, body);
    const second = await writeContentAddressedChunk(client, hash, body);
    expect(second.key).toBe(first.key);
    expect(client.objects.get(`chunks/${hash}.bin`)).toBeTruthy();

    class RacingChunkClient extends FakeDeploymentLabR2Client {
      constructor() {
        super();
        this.putRaw(`chunks/${hash}.bin`, body);
      }
      override async headEtag(): Promise<string | null> {
        return null;
      }
      override async writeWithMetadata(): Promise<number> {
        throw new R2PreconditionFailedError(`chunks/${hash}.bin`);
      }
    }
    await expect(
      writeContentAddressedChunk(new RacingChunkClient(), hash, body),
    ).resolves.toEqual({ key: `chunks/${hash}.bin`, sha256: hash });

    const corrupt = new FakeDeploymentLabR2Client();
    corrupt.putRaw(`chunks/${hash}.bin`, "not-the-same-bytes");
    await expect(
      writeContentAddressedChunk(corrupt, hash, body),
    ).rejects.toThrow("ERR_DEPLOYMENT_LAB_CHUNK_HASH");
  });

  test("R2 metadata reader lowercases x-amz-meta headers", async () => {
    const client = R2S3Client.fromOptions({
      bucket: "test-bucket",
      endpoint: "https://account.r2.cloudflarestorage.com",
      publicBase: "https://public.example",
      accessKeyId: "access",
      secretAccessKey: "secret",
    });
    const fetchImpl = Object.assign(
      async () =>
        new Response(null, {
          status: 200,
          headers: new Headers({
            "X-Amz-Meta-Write-Id": "write-123",
            "X-Amz-Meta-Sha256": "a".repeat(64),
          }),
        }),
      { preconnect: fetch.preconnect },
    );
    const metadata = await client.getMetadata("manifests/x/latest", {
      fetchImpl,
    });
    expect(metadata?.["write-id"]).toBe("write-123");
    expect(metadata?.["sha256"]).toBe("a".repeat(64));
  });

  test("412 reconciliation succeeds only for the matching write id and digest", async () => {
    const client = new FakeDeploymentLabR2Client();
    const key = "manifests/deployment-lab-test/latest";
    const body = stableStringify({ schemaVersion: 1, value: "same" });
    const first = await writeCasManifest(client, key, body, null);
    expect(first.idempotent).toBe(false);
    const writeId = client.objects.get(key)?.metadata?.["write-id"];
    expect(writeId).toBeTruthy();
    const retry = await writeCasManifest(client, key, body, null);
    expect(retry.idempotent).toBe(true);
    expect(client.objects.get(key)?.metadata?.["write-id"]).toBe(writeId);
    const attempts = client.puts.length;
    const mismatch = await writeCasManifest(
      client,
      key,
      stableStringify({ schemaVersion: 1, value: "different" }),
      null,
    ).catch((error: unknown) => error);
    expect(mismatch).toBeInstanceOf(Error);
    if (mismatch instanceof Error) {
      expect(mismatch.message).toContain("ERR_R2_MANIFEST_CAS_REJECTED");
    }
    expect(client.puts.length - attempts).toBe(1);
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

  test("evaluate --explain emits a proof trace", () => {
    const result = run([
      "evaluate",
      "--fixture",
      join(FIXTURES, "red-team-access-only.evidence.jsonl"),
      "--at",
      FIXTURE_NOW,
      "--explain",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("FAILING PREDICATES:");
    expect(result.stdout).toContain("delivery.scalar.degraded");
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
