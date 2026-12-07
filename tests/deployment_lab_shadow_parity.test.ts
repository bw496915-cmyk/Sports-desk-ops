/**
 * @file tests/deployment_lab_shadow_parity.test.ts
 * @description Step 4 shadow parity matrix and operator-action exit-code contracts.
 */

import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { evaluate } from "../lib/deployment_lab/evaluate.ts";
import { loadEvidenceJsonl } from "../lib/deployment_lab/evidence.ts";
import { replayEvidenceFile } from "../lib/deployment_lab/replay.ts";
import {
  NonceReplayCache,
  createProbeNonceHex,
  keyringDocumentSchema,
  signBuildAttestation,
  signProbeProofPayload,
  type BuildAttestation,
  type KeyringDocument,
  type ProbeProofPayload,
} from "../lib/deployment_lab/probe_proof.ts";
import {
  buildShadowParityDiff,
  classifyParity,
  legacySeverityFromEvaluation,
  legacyVerdictFromEvaluation,
  expectedActiveSlateFromEvidence,
  probeShadowWitness,
  resolveExpectedActiveSlate,
  runShadowParity,
} from "../lib/deployment_lab/evaluator.ts";
import {
  operatorActionFault,
  DeploymentLabFault,
} from "../lib/deployment_lab/errors.ts";
import {
  deployAllowedWitness,
  k3And,
  type Witness,
} from "../lib/deployment_lab/witness.ts";

const FIXTURE_AT = new Date("2026-12-06T22:00:00Z");
const ARTIFACT = "a".repeat(64);

function keyPair(): {
  readonly publicB64Url: string;
  readonly privateB64Url: string;
} {
  const pair = generateKeyPairSync("ed25519");
  return {
    publicB64Url: Buffer.from(
      pair.publicKey.export({ format: "der", type: "spki" }),
    ).toString("base64url"),
    privateB64Url: Buffer.from(
      pair.privateKey.export({ format: "der", type: "pkcs8" }),
    ).toString("base64url"),
  };
}

interface CryptoFixture {
  readonly probe: ReturnType<typeof keyPair>;
  readonly keyring: KeyringDocument;
  readonly attestation: BuildAttestation;
  readonly nowMs: number;
}

async function cryptoFixture(): Promise<CryptoFixture> {
  const nowMs = Date.now();
  const probe = keyPair();
  const release = keyPair();
  const keyring = keyringDocumentSchema.parse({
    schemaVersion: 1,
    trustRootId: "root-1",
    keys: [
      {
        keyId: "probe-1",
        keyRole: "probe",
        surface: "daemon",
        publicKeyB64Url: probe.publicB64Url,
        status: "ACTIVE",
        notBeforeMs: nowMs - 60_000,
        notAfterMs: nowMs + 60_000,
      },
      {
        keyId: "release-1",
        keyRole: "release-attestation",
        publicKeyB64Url: release.publicB64Url,
        status: "ACTIVE",
        notBeforeMs: nowMs - 60_000,
        notAfterMs: nowMs + 60_000,
      },
    ],
  });
  const attestation = await signBuildAttestation(
    {
      schemaVersion: 1,
      releaseId: "release-1",
      gitSha: "b".repeat(40),
      artifacts: { daemon: ARTIFACT, worker: ARTIFACT, pages: ARTIFACT },
      keyId: "release-1",
      issuedAtMs: nowMs - 1_000,
      expiresAtMs: nowMs + 30_000,
    },
    release.privateB64Url,
  );
  return { probe, keyring, attestation, nowMs };
}

function payloadFor(
  f: CryptoFixture,
  nonce: string,
  overrides: Partial<ProbeProofPayload> = {},
): ProbeProofPayload {
  const now = Date.now();
  return {
    schemaVersion: 1,
    surface: "daemon",
    releaseId: "release-1",
    keyId: "probe-1",
    nonceHex: nonce,
    issuedAtMs: now - 1_000,
    nonceExpiresAtMs: now + 10_000,
    artifactSha256: ARTIFACT,
    dataWatermarkMs: now - 1_000,
    activeRowCount: 42,
    activeSlate: true,
    rowScope: "live-bets",
    unresolvedGapCents: "0",
    surfaceClockMs: now,
    ...overrides,
  };
}

function proofFetch(
  f: CryptoFixture,
  overrides: Partial<ProbeProofPayload> = {},
  beforeRespond?: (nonce: string) => void,
): typeof fetch {
  return Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        nonce?: unknown;
      };
      const nonce =
        typeof body.nonce === "string" ? body.nonce : createProbeNonceHex();
      beforeRespond?.(nonce);
      const proof = await signProbeProofPayload(
        payloadFor(f, nonce, overrides),
        f.probe.privateB64Url,
      );
      return Response.json(proof);
    },
    { preconnect: fetch.preconnect },
  );
}

function baselineEvidence(): Promise<
  Awaited<ReturnType<typeof replayEvidenceFile>>
> {
  return replayEvidenceFile(
    new URL(
      "./fixtures/deployment-lab/baseline.evidence.jsonl",
      import.meta.url,
    ).pathname,
    { now: FIXTURE_AT },
  );
}

function unknownWitness(): Witness {
  return deployAllowedWitness([
    { id: "surface.daemon.proof", value: 0, reason: "endpoint_503" },
  ]);
}

describe("operator action exit split", () => {
  test("maps FALSE to HOLD and UNKNOWN to INVESTIGATE with distinct codes", () => {
    const hold = operatorActionFault("HOLD_AND_RESOLVE");
    const unknown = operatorActionFault("INVESTIGATE_VISIBILITY");
    expect(hold).toBeInstanceOf(DeploymentLabFault);
    expect(unknown).toBeInstanceOf(DeploymentLabFault);
    if (hold === null || unknown === null) throw new Error("expected faults");
    expect(hold.code).toBe("ERR_DEPLOY_HOLD_AND_RESOLVE");
    expect(hold.exitCode).toBe(40);
    expect(hold.httpStatus).toBe(409);
    expect(hold.retryable).toBe(false);
    expect(unknown.code).toBe("ERR_DEPLOY_INVESTIGATE_VISIBILITY");
    expect(unknown.exitCode).toBe(41);
    expect(unknown.httpStatus).toBe(503);
    expect(unknown.retryable).toBe(true);
    expect(operatorActionFault("PROCEED")).toBeNull();
  });
});

describe("expectedActiveSlate", () => {
  test("reads the verifier-side evidence manifest, not a surface self-report", async () => {
    const path = new URL(
      "./fixtures/deployment-lab/red-team-frozen-watermark.evidence.jsonl",
      import.meta.url,
    ).pathname;
    const evidence = loadEvidenceJsonl(await Bun.file(path).text());
    expect(expectedActiveSlateFromEvidence(evidence)?.activeSlate).toBe(true);
  });
  test("uses only a fresh verifier-side snapshot", async () => {
    expect(
      await resolveExpectedActiveSlate(
        async () => ({ activeSlate: true, observedAtMs: 1_000 }),
        2_000,
        5_000,
      ),
    ).toBe(true);
    expect(
      await resolveExpectedActiveSlate(async () => null, 2_000, 5_000),
    ).toBeUndefined();
    expect(
      await resolveExpectedActiveSlate(
        async () => ({ activeSlate: true, observedAtMs: 1_000 }),
        10_000,
        5_000,
      ),
    ).toBeUndefined();
  });
});

describe("ShadowParityDiff", () => {
  test("classifies every mismatch class", () => {
    expect(classifyParity("PROCEED", "PROCEED", "PROCEED")).toBe("AGREE");
    expect(classifyParity("PROCEED", "PROCEED", "HOLD_AND_RESOLVE")).toBe(
      "SHADOW_STRICTER_FALSE",
    );
    expect(classifyParity("PROCEED", "PROCEED", "INVESTIGATE_VISIBILITY")).toBe(
      "SHADOW_STRICTER_UNKNOWN",
    );
    expect(classifyParity("HOLD", "FALSE", "PROCEED")).toBe("SHADOW_LOOSER");
    expect(classifyParity("HOLD", "FALSE", "INVESTIGATE_VISIBILITY")).toBe(
      "SEVERITY_SPLIT",
    );
    expect(classifyParity("HOLD", "FALSE", "HOLD_AND_RESOLVE")).toBe("AGREE");
  });

  test("legacy severity comes from next_action and full witness is never pruned", async () => {
    const evaluation = await baselineEvidence();
    expect(legacyVerdictFromEvaluation(evaluation)).toBe("PROCEED");
    expect(legacySeverityFromEvaluation(evaluation)).toBe("PROCEED");
    const root = k3And("deploy_allowed", [
      { id: "surface.daemon.proof", value: -1, reason: "invalid_signature" },
    ]);
    const diff = buildShadowParityDiff({
      traceId: "trace-1",
      surface: "daemon",
      evaluation,
      witness: root,
      probeLatencyMs: 12.9,
    });
    expect(diff.mismatchClass).toBe("SHADOW_STRICTER_FALSE");
    expect(diff.failingLeaves[0]).toContain("surface.daemon.proof");
    expect(diff.k3Root).toBe(-1);
    expect(diff.probeLatencyMs).toBe(12);
  });
});

describe("red-team shadow parity matrix", () => {
  test("spoofed activeSlate false and stale watermark are FALSE; 503 is UNKNOWN", async () => {
    const f = await cryptoFixture();
    const evaluation = await baselineEvidence();
    const spoofed = await probeShadowWitness({
      endpoint: "https://daemon.example/_proof",
      surface: "daemon",
      scope: "live-bets",
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      expectedActiveSlate: true,
      fetchImpl: proofFetch(f, { activeSlate: false }),
    });
    const spoofedDiff = buildShadowParityDiff({
      traceId: "spoofed-active-slate",
      surface: "daemon",
      evaluation,
      witness: spoofed.witness,
      probeLatencyMs: spoofed.latencyMs,
    });
    expect(spoofedDiff.mismatchClass).toBe("SHADOW_STRICTER_FALSE");
    expect(spoofedDiff.witnessAction).toBe("HOLD_AND_RESOLVE");

    const daemon503 = await probeShadowWitness({
      endpoint: "https://daemon.example/_proof",
      surface: "daemon",
      scope: "live-bets",
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      fetchImpl: Object.assign(
        async () => new Response("busy", { status: 503 }),
        {
          preconnect: fetch.preconnect,
        },
      ),
    });
    const daemonDiff = buildShadowParityDiff({
      traceId: "daemon-503",
      surface: "daemon",
      evaluation,
      witness: daemon503.witness,
      probeLatencyMs: daemon503.latencyMs,
    });
    expect(daemonDiff.mismatchClass).toBe("SHADOW_STRICTER_UNKNOWN");
    expect(daemonDiff.witnessAction).toBe("INVESTIGATE_VISIBILITY");

    const stale = await probeShadowWitness({
      endpoint: "https://daemon.example/_proof",
      surface: "daemon",
      scope: "live-bets",
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      expectedActiveSlate: true,
      fetchImpl: proofFetch(f, {
        dataWatermarkMs: Date.now() - 2_000_000,
      }),
    });
    const staleDiff = buildShadowParityDiff({
      traceId: "stale-watermark",
      surface: "daemon",
      evaluation,
      witness: stale.witness,
      probeLatencyMs: stale.latencyMs,
    });
    expect(staleDiff.mismatchClass).toBe("SHADOW_STRICTER_FALSE");
    expect(staleDiff.witnessAction).toBe("HOLD_AND_RESOLVE");
  });

  test("revoked key and nonce replay are FALSE; clock skew is UNKNOWN", async () => {
    const f = await cryptoFixture();
    const evaluation = await baselineEvidence();
    const revoked = keyringDocumentSchema.parse({
      ...f.keyring,
      keys: f.keyring.keys.map((key) =>
        key.keyId === "probe-1" ? { ...key, status: "REVOKED" } : key,
      ),
    });
    const revokedResult = await probeShadowWitness({
      endpoint: "https://daemon.example/_proof",
      surface: "daemon",
      scope: "live-bets",
      keyring: revoked,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      fetchImpl: proofFetch(f),
    });
    expect(revokedResult.witness.value).toBe(-1);
    expect(
      buildShadowParityDiff({
        traceId: "revoked",
        surface: "daemon",
        evaluation,
        witness: revokedResult.witness,
        probeLatencyMs: revokedResult.latencyMs,
      }).mismatchClass,
    ).toBe("SHADOW_STRICTER_FALSE");

    const cache = new NonceReplayCache();
    const replayed = await probeShadowWitness({
      endpoint: "https://daemon.example/_proof",
      surface: "daemon",
      scope: "live-bets",
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: cache,
      fetchImpl: proofFetch(f, {}, (nonce) => {
        cache.checkAndRecord(nonce, Date.now() - 1_000, Date.now());
      }),
    });
    expect(replayed.witness.value).toBe(-1);
    expect(
      buildShadowParityDiff({
        traceId: "nonce-replay",
        surface: "daemon",
        evaluation,
        witness: replayed.witness,
        probeLatencyMs: replayed.latencyMs,
      }).failingLeaves.join(" "),
    ).toContain("nonce_replayed");

    const skewed = await probeShadowWitness({
      endpoint: "https://daemon.example/_proof",
      surface: "daemon",
      scope: "live-bets",
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      fetchImpl: proofFetch(f, { surfaceClockMs: Date.now() + 60_000 }),
    });
    expect(skewed.witness.value).toBe(0);
    expect(
      buildShadowParityDiff({
        traceId: "clock-skew",
        surface: "daemon",
        evaluation,
        witness: skewed.witness,
        probeLatencyMs: skewed.latencyMs,
      }).mismatchClass,
    ).toBe("SHADOW_STRICTER_UNKNOWN");
  });

  test("cache saturation is UNKNOWN and runShadowParity emits the diff", async () => {
    const f = await cryptoFixture();
    const evaluation = await baselineEvidence();
    const cache = new NonceReplayCache(30_000, 1);
    const nowMs = Date.now();
    cache.checkAndRecord("a".repeat(32), nowMs, nowMs);
    cache.checkAndRecord("b".repeat(32), nowMs - 1_000, nowMs);
    const diff = await runShadowParity({
      traceId: "saturation",
      evaluation,
      probe: {
        endpoint: "https://daemon.example/_proof",
        surface: "daemon",
        scope: "live-bets",
        keyring: f.keyring,
        attestation: f.attestation,
        replayCache: cache,
        fetchImpl: proofFetch(f),
      },
    });
    expect(diff.mismatchClass).toBe("SHADOW_STRICTER_UNKNOWN");
    expect(diff.witnessAction).toBe("INVESTIGATE_VISIBILITY");
    expect(unknownWitness().value).toBe(0);
  });
});
