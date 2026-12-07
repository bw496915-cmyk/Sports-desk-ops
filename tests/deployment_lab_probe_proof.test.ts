/**
 * @file tests/deployment_lab_probe_proof.test.ts
 * @description Ed25519 nonce proof, keyring/attestation classification and nonce cache tests.
 */

import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import {
  NonceReplayCache,
  canonicalAttestationPayload,
  canonicalProbePayload,
  createProbeNonceHex,
  keyringDocumentSchema,
  signBuildAttestation,
  signProbeProofPayload,
  verifyBuildAttestation,
  verifyProbeProof,
  type BuildAttestation,
  type KeyringDocument,
  type ProbeProofPayload,
} from "../lib/deployment_lab/probe_proof.ts";
import type {
  NonceLedgerConsumer,
  NonceLedgerDecision,
} from "../lib/deployment_lab/proof_nonce_ledger.ts";
import { DEPLOYMENT_LAB_THRESHOLDS } from "../design/domain-branded-types.ts";

const NOW = 1_800_000_000_000;
const ARTIFACT = "a".repeat(64);
const RELEASE_ID = "release-1";
const TRUST_ROOT = "root-1";

async function keyMaterial(): Promise<{
  readonly publicB64Url: string;
  readonly privateB64Url: string;
}> {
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

interface KeySet {
  readonly probe: Awaited<ReturnType<typeof keyMaterial>>;
  readonly release: Awaited<ReturnType<typeof keyMaterial>>;
  readonly keyring: KeyringDocument;
  readonly attestation: BuildAttestation;
}

async function keys(): Promise<KeySet> {
  const probe = await keyMaterial();
  const release = await keyMaterial();
  const keyring = keyringDocumentSchema.parse({
    schemaVersion: 1,
    trustRootId: TRUST_ROOT,
    keys: [
      {
        keyId: "probe-1",
        keyRole: "probe",
        surface: "worker",
        publicKeyB64Url: probe.publicB64Url,
        status: "ACTIVE",
        notBeforeMs: NOW - 60_000,
        notAfterMs: NOW + 60_000,
      },
      {
        keyId: "release-1",
        keyRole: "release-attestation",
        publicKeyB64Url: release.publicB64Url,
        status: "ACTIVE",
        notBeforeMs: NOW - 60_000,
        notAfterMs: NOW + 60_000,
      },
    ],
  });
  const attestation = await signBuildAttestation(
    {
      schemaVersion: 1,
      releaseId: RELEASE_ID,
      gitSha: "b".repeat(40),
      artifacts: {
        worker: ARTIFACT,
        daemon: "c".repeat(64),
        pages: "d".repeat(64),
      },
      keyId: "release-1",
      issuedAtMs: NOW - 1_000,
      expiresAtMs: NOW + 30_000,
    },
    release.privateB64Url,
  );
  return { probe, release, keyring, attestation };
}

function payload(
  overrides: Partial<ProbeProofPayload> = {},
): ProbeProofPayload {
  const nonce = overrides.nonceHex ?? createProbeNonceHex();
  return {
    schemaVersion: 1,
    surface: "worker",
    releaseId: RELEASE_ID,
    keyId: "probe-1",
    nonceHex: nonce,
    issuedAtMs: NOW - 1_000,
    nonceExpiresAtMs: NOW + 10_000,
    artifactSha256: ARTIFACT,
    dataWatermarkMs: NOW - 1_000,
    activeRowCount: 42,
    activeSlate: true,
    rowScope: "live-bets",
    unresolvedGapCents: "0",
    surfaceClockMs: NOW,
    ...overrides,
  };
}

async function verify(
  set: KeySet,
  overrides: Partial<ProbeProofPayload> = {},
  options: {
    readonly attestation?: BuildAttestation | null;
    readonly cache?: NonceReplayCache;
    readonly keyring?: KeyringDocument;
    readonly expectedActiveSlate?: boolean;
    readonly ledger?: NonceLedgerConsumer;
  } = {},
) {
  const body = payload(overrides);
  const proof = await signProbeProofPayload(body, set.probe.privateB64Url);
  return verifyProbeProof({
    proof,
    expectedNonceHex: body.nonceHex,
    keyring: options.keyring ?? set.keyring,
    attestation:
      options.attestation === undefined ? set.attestation : options.attestation,
    replayCache: options.cache ?? new NonceReplayCache(),
    ...(options.expectedActiveSlate === undefined
      ? {}
      : { expectedActiveSlate: options.expectedActiveSlate }),
    ...(options.ledger === undefined ? {} : { nonceLedger: options.ledger }),
    nowMs: NOW,
  });
}

describe("ProbeProof canonical and key material", () => {
  test("nonce is 128-bit hex and canonical payload is deterministic", () => {
    const nonce = createProbeNonceHex();
    expect(nonce).toMatch(/^[a-f0-9]{32}$/);
    const a = payload({ nonceHex: nonce });
    const b = payload({ nonceHex: nonce });
    expect(new TextDecoder().decode(canonicalProbePayload(a))).toBe(
      new TextDecoder().decode(canonicalProbePayload(b)),
    );
  });
});

describe("ProbeProof verification matrix", () => {
  test("valid proof is TRUE", async () => {
    const set = await keys();
    const result = await verify(set);
    expect(result.value).toBe(1);
    expect(result.verification.signatureResult).toBe("VALID");
  });

  test("malformed and invalid signatures are FALSE", async () => {
    const set = await keys();
    const malformed = await verifyProbeProof({
      proof: { payload: {}, signatureB64Url: "x" },
      expectedNonceHex: createProbeNonceHex(),
      keyring: set.keyring,
      attestation: set.attestation,
      replayCache: new NonceReplayCache(),
      nowMs: NOW,
    });
    expect(malformed.value).toBe(-1);
    const body = payload();
    const proof = await signProbeProofPayload(body, set.probe.privateB64Url);
    proof.signatureB64Url = "AAAA";
    const invalid = await verifyProbeProof({
      proof,
      expectedNonceHex: body.nonceHex,
      keyring: set.keyring,
      attestation: set.attestation,
      replayCache: new NonceReplayCache(),
      nowMs: NOW,
    });
    expect(invalid.value).toBe(-1);
    expect(invalid.verification.signatureResult).toBe("INVALID");
  });

  test("unknown, revoked, expired and wrong-scope keys classify correctly", async () => {
    const set = await keys();
    const unknown = await verifyProbeProof({
      proof: await signProbeProofPayload(
        payload({ keyId: "missing" }),
        set.probe.privateB64Url,
      ),
      expectedNonceHex: createProbeNonceHex(),
      keyring: set.keyring,
      attestation: set.attestation,
      replayCache: new NonceReplayCache(),
      nowMs: NOW,
    });
    expect(unknown.value).toBe(0);
    expect(unknown.verification.signatureResult).toBe("UNKNOWN_KEY");
    const revokedKeyring = keyringDocumentSchema.parse({
      ...set.keyring,
      keys: set.keyring.keys.map((key) =>
        key.keyId === "probe-1" ? { ...key, status: "REVOKED" } : key,
      ),
    });
    const revoked = await verify(set, {}, { keyring: revokedKeyring });
    expect(revoked.value).toBe(-1);
    expect(revoked.verification.signatureResult).toBe("REVOKED");
    const wrongRole = keyringDocumentSchema.parse({
      ...set.keyring,
      keys: set.keyring.keys.map((key) =>
        key.keyId === "probe-1"
          ? { ...key, keyRole: "release-attestation" }
          : key,
      ),
    });
    const wrong = await verify(set, {}, { keyring: wrongRole });
    expect(wrong.value).toBe(-1);
    expect(wrong.verification.signatureResult).toBe("WRONG_SCOPE");
    const expiredKeyring = keyringDocumentSchema.parse({
      ...set.keyring,
      keys: set.keyring.keys.map((key) =>
        key.keyId === "probe-1" ? { ...key, notAfterMs: NOW - 1 } : key,
      ),
    });
    const expired = await verify(set, {}, { keyring: expiredKeyring });
    expect(expired.value).toBe(-1);
    expect(expired.verification.signatureResult).toBe("EXPIRED_KEY");
  });

  test("nonce mismatch, replay and expiry are FALSE", async () => {
    const set = await keys();
    const body = payload();
    const proof = await signProbeProofPayload(body, set.probe.privateB64Url);
    const cache = new NonceReplayCache();
    const first = await verifyProbeProof({
      proof,
      expectedNonceHex: body.nonceHex,
      keyring: set.keyring,
      attestation: set.attestation,
      replayCache: cache,
      nowMs: NOW,
    });
    expect(first.value).toBe(1);
    const replay = await verifyProbeProof({
      proof,
      expectedNonceHex: body.nonceHex,
      keyring: set.keyring,
      attestation: set.attestation,
      replayCache: cache,
      nowMs: NOW,
    });
    expect(replay.value).toBe(-1);
    expect(replay.reason).toBe("nonce_replayed");
    const expectedNonce = createProbeNonceHex();
    const mismatch = await verifyProbeProof({
      proof,
      expectedNonceHex: expectedNonce,
      keyring: set.keyring,
      attestation: set.attestation,
      replayCache: new NonceReplayCache(),
      nowMs: NOW,
    });
    expect(mismatch.value).toBe(-1);
    expect(mismatch.reason).toBe("nonce_mismatch");
    const expired = await verify(set, {
      issuedAtMs: NOW - 100_000,
      nonceExpiresAtMs: NOW - 1,
    });
    expect(expired.value).toBe(-1);
  });

  test("verifier-side activeSlate mismatch is FALSE and match is TRUE", async () => {
    const set = await keys();
    const mismatch = await verify(
      set,
      { activeSlate: true },
      {
        expectedActiveSlate: false,
      },
    );
    expect(mismatch.value).toBe(-1);
    expect(mismatch.reason).toBe("ACTIVE_SLATE_MISMATCH");
    const match = await verify(
      set,
      { activeSlate: true },
      {
        expectedActiveSlate: true,
      },
    );
    expect(match.value).toBe(1);
  });

  test("invalid signature, revoked key and expired nonce never touch the ledger", async () => {
    const set = await keys();
    let calls = 0;
    const ledger: NonceLedgerConsumer = {
      consume: async () => {
        calls += 1;
        return "OK";
      },
    };
    const valid = await verify(set, {}, { ledger });
    expect(valid.value).toBe(1);
    expect(calls).toBe(1);

    const body = payload();
    const proof = await signProbeProofPayload(body, set.probe.privateB64Url);
    proof.signatureB64Url = "AAAA";
    const invalid = await verifyProbeProof({
      proof,
      expectedNonceHex: body.nonceHex,
      keyring: set.keyring,
      attestation: set.attestation,
      replayCache: new NonceReplayCache(),
      nonceLedger: ledger,
      nowMs: NOW,
    });
    expect(invalid.value).toBe(-1);
    expect(calls).toBe(1);

    const revoked = keyringDocumentSchema.parse({
      ...set.keyring,
      keys: set.keyring.keys.map((key) =>
        key.keyId === "probe-1" ? { ...key, status: "REVOKED" } : key,
      ),
    });
    const revokedResult = await verify(set, {}, { ledger, keyring: revoked });
    expect(revokedResult.value).toBe(-1);
    expect(calls).toBe(1);

    const expired = await verify(
      set,
      {
        issuedAtMs: NOW - 100_000,
        nonceExpiresAtMs: NOW - 1,
      },
      { ledger },
    );
    expect(expired.value).toBe(-1);
    expect(calls).toBe(1);
  });

  test("atomic ledger OK/REPLAY/UNAVAILABLE map to TRUE/FALSE/UNKNOWN", async () => {
    const set = await keys();
    for (const [decision, value, reason] of [
      ["OK", 1, "probe_valid"],
      ["REPLAY", -1, "nonce_replayed"],
      ["UNAVAILABLE", 0, "NONCE_LEDGER_UNAVAILABLE"],
    ] as const satisfies readonly (readonly [
      NonceLedgerDecision,
      number,
      string,
    ])[]) {
      const ledger: NonceLedgerConsumer = {
        consume: async () => decision,
      };
      const result = await verify(set, {}, { ledger });
      expect(result.value).toBe(value);
      expect(result.reason).toBe(reason);
    }
  });

  test("clock skew and missing attestation are UNKNOWN", async () => {
    const set = await keys();
    const skewed = await verify(set, {
      surfaceClockMs: NOW + DEPLOYMENT_LAB_THRESHOLDS.probeMaxClockSkewMs + 1,
    });
    expect(skewed.value).toBe(0);
    expect(skewed.reason).toBe("clock_skew");
    const missing = await verify(set, {}, { attestation: null });
    expect(missing.value).toBe(0);
    expect(missing.reason).toBe("missing_attestation");
  });

  test("attestation mismatch and data faults are FALSE", async () => {
    const set = await keys();
    const gap = await verify(set, { unresolvedGapCents: "7" });
    expect(gap.value).toBe(-1);
    expect(gap.reason).toBe("unresolved_gap");
    const zeroRows = await verify(set, {
      activeRowCount: 0,
      activeSlate: true,
    });
    expect(zeroRows.value).toBe(-1);
    expect(zeroRows.reason).toBe("active_slate_zero_rows");
    const idleRows = await verify(set, {
      activeRowCount: 0,
      activeSlate: false,
    });
    expect(idleRows.value).toBe(1);
    const stale = await verify(set, {
      dataWatermarkMs:
        NOW - DEPLOYMENT_LAB_THRESHOLDS.probeWatermarkMaxAgeMs - 1,
    });
    expect(stale.value).toBe(-1);
    expect(stale.reason).toBe("stale_watermark");
    const mismatchAttestation = await signBuildAttestation(
      {
        ...set.attestation,
        artifacts: { ...set.attestation.artifacts, worker: "e".repeat(64) },
      },
      set.release.privateB64Url,
    );
    const mismatch = await verify(
      set,
      {},
      { attestation: mismatchAttestation },
    );
    expect(mismatch.value).toBe(-1);
    expect(mismatch.reason).toBe("attestation_mismatch");
  });

  test("revoked/expired attestation and wrong attestation role are FALSE", async () => {
    const set = await keys();
    const expired = await signBuildAttestation(
      { ...set.attestation, expiresAtMs: NOW - 1 },
      set.release.privateB64Url,
    );
    const expiredResult = await verify(set, {}, { attestation: expired });
    expect(expiredResult.value).toBe(-1);
    const wrongRole = keyringDocumentSchema.parse({
      ...set.keyring,
      keys: set.keyring.keys.map((key) =>
        key.keyId === "release-1" ? { ...key, keyRole: "probe" } : key,
      ),
    });
    const wrong = await verify(set, {}, { keyring: wrongRole });
    expect(wrong.value).toBe(-1);
  });

  test("attestation verifier returns UNKNOWN for a missing attestation", async () => {
    const set = await keys();
    const result = await verifyBuildAttestation({
      attestation: null,
      keyring: set.keyring,
      nowMs: NOW,
    });
    expect(result.value).toBe(0);
    expect(result.reason).toBe("missing_attestation");
  });

  test("verifier maps an evicted unexpired nonce to UNKNOWN", async () => {
    const set = await keys();
    const cache = new NonceReplayCache(
      DEPLOYMENT_LAB_THRESHOLDS.probeNonceTtlMs,
      1,
    );
    const firstBody = payload({
      nonceHex: "1".repeat(32),
      issuedAtMs: NOW - 2_000,
      nonceExpiresAtMs: NOW + 10_000,
    });
    const firstProof = await signProbeProofPayload(
      firstBody,
      set.probe.privateB64Url,
    );
    const first = await verifyProbeProof({
      proof: firstProof,
      expectedNonceHex: firstBody.nonceHex,
      keyring: set.keyring,
      attestation: set.attestation,
      replayCache: cache,
      nowMs: NOW,
    });
    expect(first.value).toBe(1);
    const secondBody = payload({
      nonceHex: "2".repeat(32),
      issuedAtMs: NOW - 1_000,
      nonceExpiresAtMs: NOW + 10_000,
    });
    const secondProof = await signProbeProofPayload(
      secondBody,
      set.probe.privateB64Url,
    );
    const second = await verifyProbeProof({
      proof: secondProof,
      expectedNonceHex: secondBody.nonceHex,
      keyring: set.keyring,
      attestation: set.attestation,
      replayCache: cache,
      nowMs: NOW,
    });
    expect(second.value).toBe(1);
    const evicted = await verifyProbeProof({
      proof: firstProof,
      expectedNonceHex: firstBody.nonceHex,
      keyring: set.keyring,
      attestation: set.attestation,
      replayCache: cache,
      nowMs: NOW,
    });
    expect(evicted.value).toBe(0);
    expect(evicted.reason).toBe("NONCE_CACHE_SATURATED");
  });

  test("nonce cache expiry and eviction floor fail closed", () => {
    const cache = new NonceReplayCache(10, 2);
    expect(cache.checkAndRecord("a".repeat(32), 0, 0)).toBe("OK");
    expect(cache.checkAndRecord("a".repeat(32), 0, 1)).toBe("REPLAY");
    expect(cache.checkAndRecord("b".repeat(32), 2, 2)).toBe("OK");
    expect(cache.checkAndRecord("c".repeat(32), 3, 3)).toBe("OK");
    expect(cache.checkAndRecord("a".repeat(32), 0, 20)).toBe("SATURATED");
    const expires = new NonceReplayCache(10, 1);
    expect(expires.checkAndRecord("d".repeat(32), 0, 0)).toBe("OK");
    expect(expires.checkAndRecord("e".repeat(32), 11, 11)).toBe("OK");
    expect(expires.checkAndRecord("d".repeat(32), 0, 12)).toBe("OK");
  });
});
