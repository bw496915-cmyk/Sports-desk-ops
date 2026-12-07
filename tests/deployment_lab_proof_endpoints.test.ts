/**
 * @file tests/deployment_lab_proof_endpoints.test.ts
 * @description Shared /_proof handler round-trip and fault matrix.
 */

import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { DEPLOYMENT_LAB_THRESHOLDS } from "../lib/deployment_lab/thresholds.ts";
import {
  NonceReplayCache,
  createProbeNonceHex,
  keyringDocumentSchema,
  signBuildAttestation,
  verifyProbeProof,
  type BuildAttestation,
  type KeyringDocument,
} from "../lib/deployment_lab/probe_proof.ts";
import {
  handleProofRequest,
  type ProofEndpointDeps,
} from "../lib/deployment_lab/proof_endpoint.ts";
import {
  computeUnresolvedGapCentsTotal,
  handleDaemonProofRequest,
} from "../services/deployment_lab_proof_endpoint.ts";
import { livePendingArtifact, type PendingRow } from "../lib/live_bets.ts";

const NOW = 1_800_000_000_000;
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

interface Fixture {
  readonly deps: ProofEndpointDeps;
  readonly keyring: KeyringDocument;
  readonly attestation: BuildAttestation;
  readonly nonce: string;
}

async function fixture(): Promise<Fixture> {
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
      releaseId: "release-1",
      gitSha: "b".repeat(40),
      artifacts: { daemon: ARTIFACT, worker: ARTIFACT, pages: ARTIFACT },
      keyId: "release-1",
      issuedAtMs: NOW - 1_000,
      expiresAtMs: NOW + 30_000,
    },
    release.privateB64Url,
  );
  return {
    keyring,
    attestation,
    nonce: createProbeNonceHex(),
    deps: {
      surface: "daemon",
      keyId: "probe-1",
      privateKeyPemOrJwk: probe.privateB64Url,
      attestation,
      nowMs: () => NOW,
      readState: async () => ({
        activeSlate: true,
        watermarkMs: NOW - 1_000,
        rowCount: 42,
        conservationGap: 0,
        releaseId: "release-1",
        artifactSha256: ARTIFACT,
      }),
    },
  };
}

function challenge(nonce: string, scope = "live-bets"): Request {
  return new Request("https://daemon.example/_proof", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ nonce, expectedScope: scope }),
  });
}

describe("daemon adapter", () => {
  test("injected state reader lets the daemon adapter sign a verifiable envelope", async () => {
    const f = await fixture();
    const authToken = "proof-auth-token";
    const response = await handleDaemonProofRequest(
      new Request("https://daemon.example/_proof", {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nonce: f.nonce,
          expectedScope: "live-bets",
        }),
      }),
      { readLivePendingArtifact: async () => null },
      {
        DEPLOYMENT_LAB_PROOF_PRIVATE_KEY: f.deps.privateKeyPemOrJwk,
        DEPLOYMENT_LAB_PROOF_KEY_ID: f.deps.keyId,
        DEPLOYMENT_LAB_PROOF_ATTESTATION: JSON.stringify(f.attestation),
        DEPLOYMENT_LAB_PROOF_AUTH_TOKEN: authToken,
        DEPLOYMENT_LAB_PROOF_SURFACE: "daemon",
        DEPLOYMENT_LAB_PROOF_SCOPE: "live-bets",
      },
      async () => ({
        activeSlate: true,
        watermarkMs: NOW - 1_000,
        rowCount: 42,
        conservationGap: 0,
        releaseId: "release-1",
        artifactSha256: ARTIFACT,
      }),
      () => NOW,
    );
    expect(response.status).toBe(200);
    const envelope: unknown = await response.json();
    const verified = await verifyProbeProof({
      proof: envelope,
      expectedNonceHex: f.nonce,
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      nowMs: NOW,
    });
    expect(verified.value).toBe(1);
  });

  test("GET is 405 before auth/signer loading and missing signer is 503", async () => {
    const deskLive = {
      readLivePendingArtifact: async () => null,
    };
    const get = await handleDaemonProofRequest(
      new Request("https://daemon.example/_proof"),
      deskLive,
      {},
    );
    expect(get.status).toBe(405);
    expect(await get.json()).toMatchObject({
      code: "ERR_PROOF_METHOD_NOT_ALLOWED",
    });
    const post = await handleDaemonProofRequest(
      new Request("https://daemon.example/_proof", {
        method: "POST",
        body: JSON.stringify({
          nonce: createProbeNonceHex(),
          expectedScope: "live-bets",
        }),
      }),
      deskLive,
      {},
    );
    expect(post.status).toBe(503);
    expect(await post.json()).toMatchObject({
      code: "ERR_PROOF_SIGNER_UNAVAILABLE",
    });
  });

  test("computeUnresolvedGapCentsTotal sums deduped parent pending ticket gaps without touching live_bets artifact", () => {
    expect(computeUnresolvedGapCentsTotal([])).toBe(0n);

    const balancedRows: PendingRow[] = [
      {
        TicketNumber: 1001,
        WagerNumber: 1,
        WagerType: "S",
        AmountWagered: 10000,
        ToWinAmount: 9091,
        totalPicks: 1,
        GameNum: 500,
      } as PendingRow,
    ];
    expect(computeUnresolvedGapCentsTotal(balancedRows)).toBe(0n);

    const mismatchParlayRows: PendingRow[] = [
      {
        TicketNumber: "55002",
        WagerNumber: "1",
        WagerType: "P",
        AmountWagered: 50000,
        ToWinAmount: 130000,
        FinalMoney: 260,
        totalPicks: 2,
        GameNum: 501,
      } as PendingRow,
      {
        TicketNumber: "55002",
        WagerNumber: "1",
        WagerType: "P",
        AmountWagered: 45000,
        ToWinAmount: 130000,
        FinalMoney: 260,
        totalPicks: 2,
        GameNum: 502,
      } as PendingRow,
    ];
    expect(computeUnresolvedGapCentsTotal(mismatchParlayRows)).toBe(5000n);
  });

  test("default daemon readState computes conservationGap from live pending rows and fails closed when absent", async () => {
    const f = await fixture();
    const authToken = "proof-auth-token";
    const rows: PendingRow[] = [
      {
        TicketNumber: 3001,
        WagerNumber: 1,
        WagerType: "S",
        AmountWagered: 2500,
        ToWinAmount: 2273,
        totalPicks: 1,
        GameNum: 600,
      } as PendingRow,
    ];
    const artifact = livePendingArtifact(rows, {
      operation: "Report/Pending",
      capturedAt: new Date(NOW - 1_000).toISOString(),
    });
    const env = {
      DEPLOYMENT_LAB_PROOF_PRIVATE_KEY: f.deps.privateKeyPemOrJwk,
      DEPLOYMENT_LAB_PROOF_KEY_ID: f.deps.keyId,
      DEPLOYMENT_LAB_PROOF_ATTESTATION: JSON.stringify(f.attestation),
      DEPLOYMENT_LAB_PROOF_AUTH_TOKEN: authToken,
      DEPLOYMENT_LAB_PROOF_SURFACE: "daemon",
      DEPLOYMENT_LAB_PROOF_SCOPE: "live-bets",
    };

    const okResponse = await handleDaemonProofRequest(
      new Request("https://daemon.example/_proof", {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nonce: f.nonce,
          expectedScope: "live-bets",
        }),
      }),
      {
        readLivePendingArtifact: async () => artifact,
        readLivePendingRows: async () => rows,
      },
      env,
      undefined,
      () => NOW,
    );
    expect(okResponse.status).toBe(200);
    const envelope: unknown = await okResponse.json();
    const verified = await verifyProbeProof({
      proof: envelope,
      expectedNonceHex: f.nonce,
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      nowMs: NOW,
    });
    expect(verified.value).toBe(1);

    // Fails closed with 503 when row source is absent (no silent zero gap)
    const missingRows = await handleDaemonProofRequest(
      new Request("https://daemon.example/_proof", {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nonce: createProbeNonceHex(),
          expectedScope: "live-bets",
        }),
      }),
      {
        readLivePendingArtifact: async () => artifact,
        readLivePendingRows: async () => null,
      },
      env,
      undefined,
      () => NOW,
    );
    expect(missingRows.status).toBe(503);
  });
});

describe("proof endpoint handler", () => {
  test("POST signs an envelope that verifies TRUE", async () => {
    const f = await fixture();
    const response = await handleProofRequest(challenge(f.nonce), f.deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "no-store, no-cache, must-revalidate",
    );
    const envelope: unknown = await response.json();
    const verified = await verifyProbeProof({
      proof: envelope,
      expectedNonceHex: f.nonce,
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      nowMs: NOW,
    });
    expect(verified.value).toBe(1);
    expect(verified.verification.signatureResult).toBe("VALID");
  });

  test("GET is 405 and the response is never cacheable", async () => {
    const f = await fixture();
    const response = await handleProofRequest(
      new Request("https://daemon.example/_proof"),
      f.deps,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toMatchObject({
      code: "ERR_PROOF_METHOD_NOT_ALLOWED",
    });
  });

  test("unauthorized, bad challenges and oversized bodies fail closed", async () => {
    const f = await fixture();
    const unauthorized = await handleProofRequest(challenge(f.nonce), {
      ...f.deps,
      authorize: () => false,
    });
    expect(unauthorized.status).toBe(401);
    const badJson = await handleProofRequest(
      new Request("https://daemon.example/_proof", {
        method: "POST",
        body: "{",
      }),
      f.deps,
    );
    expect(badJson.status).toBe(400);
    const badNonce = await handleProofRequest(challenge("short"), f.deps);
    expect(badNonce.status).toBe(400);
    expect(await badNonce.json()).toMatchObject({
      code: "ERR_PROOF_BAD_CHALLENGE",
    });
    const oversized = await handleProofRequest(
      new Request("https://daemon.example/_proof", {
        method: "POST",
        body: "x".repeat(DEPLOYMENT_LAB_THRESHOLDS.probeProofMaxBodyBytes + 1),
      }),
      f.deps,
    );
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({
      code: "ERR_PROOF_BODY_TOO_LARGE",
    });
    const chunked = await handleProofRequest(
      new Request("https://daemon.example/_proof", {
        method: "POST",
        headers: { "transfer-encoding": "chunked" },
        body: "x".repeat(DEPLOYMENT_LAB_THRESHOLDS.probeProofMaxBodyBytes + 1),
      }),
      f.deps,
    );
    expect(chunked.status).toBe(413);
    expect(await chunked.json()).toMatchObject({
      code: "ERR_PROOF_BODY_TOO_LARGE",
    });
  });

  test("missing signer/state fails 503 without an unsigned fallback", async () => {
    const f = await fixture();
    const missingKey = await handleProofRequest(challenge(f.nonce), {
      ...f.deps,
      privateKeyPemOrJwk: "",
    });
    expect(missingKey.status).toBe(503);
    expect(await missingKey.json()).toMatchObject({
      code: "ERR_PROOF_SIGNER_UNAVAILABLE",
    });
    const missingAttestation = await handleProofRequest(challenge(f.nonce), {
      ...f.deps,
      attestation: { ...f.attestation, signatureB64Url: "" },
    });
    expect(missingAttestation.status).toBe(503);
    const unavailableState = await handleProofRequest(challenge(f.nonce), {
      ...f.deps,
      readState: async () => {
        throw new Error("state unavailable");
      },
    });
    expect(unavailableState.status).toBe(503);
    expect(await unavailableState.json()).toMatchObject({
      code: "ERR_PROOF_SIGNER_UNAVAILABLE",
    });
  });

  test("state read is bounded and a hanging reader returns 503", async () => {
    const f = await fixture();
    const response = await handleProofRequest(challenge(f.nonce), {
      ...f.deps,
      timeoutMs: 5,
      readState: () => new Promise(() => undefined),
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  test("returned envelope replay and wrong surface/key role are FALSE", async () => {
    const f = await fixture();
    const envelope: unknown = await (
      await handleProofRequest(challenge(f.nonce), f.deps)
    ).json();
    const cache = new NonceReplayCache();
    const first = await verifyProbeProof({
      proof: envelope,
      expectedNonceHex: f.nonce,
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: cache,
      nowMs: NOW,
    });
    expect(first.value).toBe(1);
    const replay = await verifyProbeProof({
      proof: envelope,
      expectedNonceHex: f.nonce,
      keyring: f.keyring,
      attestation: f.attestation,
      replayCache: cache,
      nowMs: NOW,
    });
    expect(replay.value).toBe(-1);
    expect(replay.reason).toBe("nonce_replayed");
    const wrongSurface = keyringDocumentSchema.parse({
      ...f.keyring,
      keys: f.keyring.keys.map((key) =>
        key.keyId === "probe-1" ? { ...key, surface: "worker" } : key,
      ),
    });
    const mismatch = await verifyProbeProof({
      proof: envelope,
      expectedNonceHex: f.nonce,
      keyring: wrongSurface,
      attestation: f.attestation,
      replayCache: new NonceReplayCache(),
      nowMs: NOW,
    });
    expect(mismatch.value).toBe(-1);
    expect(mismatch.verification.signatureResult).toBe("WRONG_SCOPE");
  });
});
