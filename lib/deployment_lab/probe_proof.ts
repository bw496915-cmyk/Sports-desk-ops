/**
 * @file lib/deployment_lab/probe_proof.ts
 * @description Nonce-challenged Ed25519 health proofs and the Phase 1 verifier.
 * Unknown keys, missing attestations and visibility failures are UNKNOWN; invalid
 * signatures, nonce reuse, artifact mismatch and data-integrity faults are FALSE.
 */

import {
  createPrivateKey,
  createPublicKey,
  sign as nodeSign,
  verify as nodeVerify,
} from "node:crypto";
import { z } from "zod";

import { DEPLOYMENT_LAB_THRESHOLDS } from "../../design/domain-branded-types.ts";
import type { TriVal, LeafVerification } from "./witness.ts";
import {
  canonicalAttestationPayload,
  canonicalProbePayload,
  type AttestationPayload,
} from "./proof_canonical.ts";
import { stableStringify } from "./canonical_json.ts";
import { sha256Hex } from "./evidence.ts";
import type { NonceLedgerConsumer } from "./proof_nonce_ledger.ts";
import { WallClock } from "./wall_clock.ts";

export const PROBE_SURFACES = [
  "worker",
  "durable-object",
  "daemon",
  "pages",
] as const;
export type ProbeSurface = (typeof PROBE_SURFACES)[number];

export const ROW_SCOPES = [
  "live-bets",
  "open-wagers",
  "events",
  "pages-bundle",
] as const;
export type RowScope = (typeof ROW_SCOPES)[number];

export const KEY_ROLES = ["probe", "release-attestation"] as const;
export type KeyRole = (typeof KEY_ROLES)[number];

export const probeProofPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    surface: z.enum(PROBE_SURFACES),
    releaseId: z.string().min(1),
    keyId: z.string().min(1),
    nonceHex: z.string().regex(/^[a-f0-9]{32}$/),
    issuedAtMs: z.number().int().positive(),
    nonceExpiresAtMs: z.number().int().positive(),
    artifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
    dataWatermarkMs: z.number().int().nonnegative(),
    activeRowCount: z.number().int().nonnegative(),
    activeSlate: z.boolean(),
    rowScope: z.enum(ROW_SCOPES),
    unresolvedGapCents: z.string().regex(/^-?\d+$/),
    surfaceClockMs: z.number().int().nonnegative(),
  })
  .strict();

export type ProbeProofPayload = z.infer<typeof probeProofPayloadSchema>;

export const signedProbeProofSchema = z
  .object({
    payload: probeProofPayloadSchema,
    signatureB64Url: z.string().min(1),
    // Pages embeds the release-signed BuildAttestation; Bun/Worker proofs omit it.
    attestation: z.unknown().optional(),
  })
  .strict();

export type SignedProbeProof = z.infer<typeof signedProbeProofSchema>;

export const keyringEntrySchema = z
  .object({
    keyId: z.string().min(1),
    keyRole: z.enum(KEY_ROLES),
    surface: z.enum(PROBE_SURFACES).optional(),
    publicKeyB64Url: z.string().min(1),
    status: z.enum(["ACTIVE", "REVOKED"]),
    notBeforeMs: z.number().int().nonnegative(),
    notAfterMs: z.number().int().positive(),
  })
  .strict();

export type KeyringEntry = z.infer<typeof keyringEntrySchema>;

export const keyringDocumentSchema = z
  .object({
    schemaVersion: z.literal(1),
    trustRootId: z.string().min(1),
    keys: z.array(keyringEntrySchema),
  })
  .strict();

export type KeyringDocument = z.infer<typeof keyringDocumentSchema>;

export const buildAttestationSchema = z
  .object({
    schemaVersion: z.literal(1),
    releaseId: z.string().min(1),
    gitSha: z.string().regex(/^[0-9a-f]{40}$/),
    artifacts: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
    keyId: z.string().min(1),
    issuedAtMs: z.number().int().positive(),
    expiresAtMs: z.number().int().positive(),
    signatureB64Url: z.string().min(1),
  })
  .strict();

export type BuildAttestation = z.infer<typeof buildAttestationSchema>;

export {
  canonicalAttestationPayload,
  canonicalProbePayload,
} from "./proof_canonical.ts";

function toBytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(value.byteLength);
  out.set(value);
  return out;
}

function bytesToB64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function b64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  return toBytes(new Uint8Array(Buffer.from(value, "base64url")));
}

function verifyEd25519(
  publicKeyB64Url: string,
  signatureB64Url: string,
  message: Uint8Array,
): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKeyB64Url, "base64url"),
      format: "der",
      type: "spki",
    });
    return nodeVerify(
      null,
      Buffer.from(message),
      key,
      Buffer.from(signatureB64Url, "base64url"),
    );
  } catch {
    return false;
  }
}

export function signProbeProofPayload(
  payload: ProbeProofPayload,
  privateKeyPkcs8B64Url: string,
): SignedProbeProof {
  const key = createPrivateKey({
    key: Buffer.from(privateKeyPkcs8B64Url, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  const signature = nodeSign(
    null,
    Buffer.from(canonicalProbePayload(payload)),
    key,
  );
  return {
    payload,
    signatureB64Url: Buffer.from(signature).toString("base64url"),
  };
}

export function signBuildAttestation(
  attestation: AttestationPayload,
  privateKeyPkcs8B64Url: string,
): BuildAttestation {
  const payload: AttestationPayload = {
    schemaVersion: attestation.schemaVersion,
    releaseId: attestation.releaseId,
    gitSha: attestation.gitSha,
    artifacts: attestation.artifacts,
    keyId: attestation.keyId,
    issuedAtMs: attestation.issuedAtMs,
    expiresAtMs: attestation.expiresAtMs,
  };
  const key = createPrivateKey({
    key: Buffer.from(privateKeyPkcs8B64Url, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  const signature = nodeSign(
    null,
    Buffer.from(canonicalAttestationPayload(payload)),
    key,
  );
  return {
    ...payload,
    signatureB64Url: Buffer.from(signature).toString("base64url"),
  };
}

export function createProbeNonceHex(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function attestationRef(attestation: BuildAttestation): string {
  return sha256Hex(stableStringify(attestation));
}

export type NonceCacheDecision = "OK" | "REPLAY" | "SATURATED";

export class NonceReplayCache {
  private readonly seen = new Map<string, number>(); // nonce -> expiresAtMs
  private evictionFloorMs = -1;

  constructor(
    private readonly ttlMs: number = DEPLOYMENT_LAB_THRESHOLDS.probeNonceTtlMs,
    private readonly maxEntries: number = DEPLOYMENT_LAB_THRESHOLDS.probeNonceCacheMaxEntries,
  ) {}

  checkAndRecord(
    nonceHex: string,
    issuedAtMs: number,
    nowMs: number,
  ): NonceCacheDecision {
    for (const [nonce, expiresAtMs] of this.seen) {
      if (expiresAtMs <= nowMs) this.seen.delete(nonce);
    }
    if (this.seen.has(nonceHex)) return "REPLAY";
    if (issuedAtMs <= this.evictionFloorMs) return "SATURATED";

    if (this.seen.size >= this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey !== undefined) {
        const oldestExpiresAtMs = this.seen.get(oldestKey);
        this.seen.delete(oldestKey);
        if (oldestExpiresAtMs !== undefined && oldestExpiresAtMs > nowMs) {
          // The evicted nonce was still live. Any proof issued at or before its
          // issuedAt could be an undetectable replay, so fail closed as UNKNOWN.
          this.evictionFloorMs = Math.max(
            this.evictionFloorMs,
            oldestExpiresAtMs - this.ttlMs,
          );
        }
      }
    }
    this.seen.set(nonceHex, issuedAtMs + this.ttlMs);
    return "OK";
  }
}

function findKey(
  keyring: KeyringDocument,
  keyId: string,
): KeyringEntry | undefined {
  return keyring.keys.find((key) => key.keyId === keyId);
}

function keyFailure(
  key: KeyringEntry | undefined,
  keyRole: KeyRole,
  surface: ProbeSurface | null,
  nowMs: number,
): {
  readonly value: TriVal;
  readonly reason: string;
  readonly signatureResult: LeafVerification["signatureResult"];
} | null {
  if (key === undefined) {
    return { value: 0, reason: "unknown_key", signatureResult: "UNKNOWN_KEY" };
  }
  if (key.keyRole !== keyRole) {
    return {
      value: -1,
      reason: "wrong_key_role",
      signatureResult: "WRONG_SCOPE",
    };
  }
  if (surface !== null && key.surface !== surface) {
    return {
      value: -1,
      reason: "wrong_key_surface",
      signatureResult: "WRONG_SCOPE",
    };
  }
  if (key.status === "REVOKED") {
    return { value: -1, reason: "revoked_key", signatureResult: "REVOKED" };
  }
  if (nowMs < key.notBeforeMs || nowMs > key.notAfterMs) {
    return { value: -1, reason: "expired_key", signatureResult: "EXPIRED_KEY" };
  }
  return null;
}

export interface AttestationVerification {
  readonly value: TriVal;
  readonly reason: string;
  readonly keyId?: string;
  readonly attestationRef?: string;
  readonly signatureResult: LeafVerification["signatureResult"];
}

export async function verifyBuildAttestation(input: {
  readonly attestation: BuildAttestation | null;
  readonly keyring: KeyringDocument;
  readonly nowMs?: number;
}): Promise<AttestationVerification> {
  if (input.attestation === null) {
    return {
      value: 0,
      reason: "missing_attestation",
      signatureResult: "VALID",
    };
  }
  const parsed = buildAttestationSchema.safeParse(input.attestation);
  if (!parsed.success) {
    return {
      value: -1,
      reason: "malformed_attestation",
      signatureResult: "INVALID",
    };
  }
  const attestation = parsed.data;
  const nowMs = input.nowMs ?? WallClock.nowMs();
  const key = findKey(input.keyring, attestation.keyId);
  const failure = keyFailure(key, "release-attestation", null, nowMs);
  if (failure !== null) {
    return { ...failure, keyId: attestation.keyId };
  }
  if (attestation.expiresAtMs <= nowMs) {
    return {
      value: -1,
      reason: "expired_attestation",
      keyId: attestation.keyId,
      signatureResult: "EXPIRED_KEY",
    };
  }
  if (key === undefined) {
    return {
      value: 0,
      reason: "unknown_key",
      keyId: attestation.keyId,
      signatureResult: "UNKNOWN_KEY",
    };
  }
  const { signatureB64Url, ...payload } = attestation;
  if (
    !verifyEd25519(
      key.publicKeyB64Url,
      signatureB64Url,
      canonicalAttestationPayload(payload),
    )
  ) {
    return {
      value: -1,
      reason: "invalid_attestation_signature",
      keyId: attestation.keyId,
      signatureResult: "INVALID",
    };
  }
  return {
    value: 1,
    reason: "attestation_valid",
    keyId: attestation.keyId,
    attestationRef: attestationRef(attestation),
    signatureResult: "VALID",
  };
}

export interface ProbeProofVerification {
  readonly value: TriVal;
  readonly reason: string;
  readonly verification: LeafVerification;
}

function probeVerification(
  payload: ProbeProofPayload | null,
  signatureResult: LeafVerification["signatureResult"],
  attestationRefValue?: string,
): LeafVerification {
  return {
    surface: payload?.surface ?? "worker",
    ...(payload === null
      ? {}
      : { nonceHex: payload.nonceHex, keyId: payload.keyId }),
    signatureResult,
    ...(payload === null
      ? {}
      : {
          releaseId: payload.releaseId,
          artifactSha256: payload.artifactSha256,
        }),
    ...(attestationRefValue === undefined
      ? {}
      : { attestationRef: attestationRefValue }),
  };
}

export interface VerifyProbeProofInput {
  readonly proof: unknown;
  readonly expectedNonceHex: string;
  readonly keyring: KeyringDocument;
  readonly attestation: BuildAttestation | null;
  readonly replayCache: NonceReplayCache;
  readonly nonceLedger?: NonceLedgerConsumer;
  readonly expectedActiveSlate?: boolean;
  readonly nowMs?: number;
}

export async function verifyProbeProof(
  input: VerifyProbeProofInput,
): Promise<ProbeProofVerification> {
  const parsed = signedProbeProofSchema.safeParse(input.proof);
  if (!parsed.success) {
    return {
      value: -1,
      reason: "malformed_probe_proof",
      verification: probeVerification(null, "INVALID"),
    };
  }
  const { payload, signatureB64Url } = parsed.data;
  const nowMs = input.nowMs ?? WallClock.nowMs();
  const key = findKey(input.keyring, payload.keyId);
  const failure = keyFailure(key, "probe", payload.surface, nowMs);
  if (failure !== null) {
    return {
      value: failure.value,
      reason: failure.reason,
      verification: probeVerification(payload, failure.signatureResult),
    };
  }
  if (key === undefined) {
    return {
      value: 0,
      reason: "unknown_key",
      verification: probeVerification(payload, "UNKNOWN_KEY"),
    };
  }
  if (
    !verifyEd25519(
      key.publicKeyB64Url,
      signatureB64Url,
      canonicalProbePayload(payload),
    )
  ) {
    return {
      value: -1,
      reason: "invalid_signature",
      verification: probeVerification(payload, "INVALID"),
    };
  }

  if (
    input.expectedActiveSlate !== undefined &&
    payload.activeSlate !== input.expectedActiveSlate
  ) {
    return {
      value: -1,
      reason: "ACTIVE_SLATE_MISMATCH",
      verification: probeVerification(payload, "VALID"),
    };
  }

  if (payload.nonceHex !== input.expectedNonceHex) {
    return {
      value: -1,
      reason: "nonce_mismatch",
      verification: probeVerification(payload, "INVALID"),
    };
  }
  if (
    nowMs > payload.nonceExpiresAtMs ||
    payload.issuedAtMs > nowMs ||
    payload.nonceExpiresAtMs - payload.issuedAtMs >
      DEPLOYMENT_LAB_THRESHOLDS.probeNonceTtlMs
  ) {
    return {
      value: -1,
      reason: "nonce_expired_future_or_overlong",
      verification: probeVerification(payload, "INVALID"),
    };
  }
  if (input.nonceLedger !== undefined) {
    const ledgerDecision = await input.nonceLedger.consume({
      nonce: payload.nonceHex,
      surface: payload.surface,
      issuedAtMs: payload.issuedAtMs,
      expiresAtMs: payload.nonceExpiresAtMs,
    });
    if (ledgerDecision === "REPLAY") {
      return {
        value: -1,
        reason: "nonce_replayed",
        verification: probeVerification(payload, "INVALID"),
      };
    }
    if (ledgerDecision === "UNAVAILABLE") {
      return {
        value: 0,
        reason: "NONCE_LEDGER_UNAVAILABLE",
        verification: probeVerification(payload, "VALID"),
      };
    }
  } else {
    const nonceDecision = input.replayCache.checkAndRecord(
      payload.nonceHex,
      payload.issuedAtMs,
      nowMs,
    );
    if (nonceDecision === "REPLAY") {
      return {
        value: -1,
        reason: "nonce_replayed",
        verification: probeVerification(payload, "INVALID"),
      };
    }
    if (nonceDecision === "SATURATED") {
      return {
        value: 0,
        reason: "NONCE_CACHE_SATURATED",
        verification: probeVerification(payload, "VALID"),
      };
    }
  }

  let gap: bigint;
  try {
    gap = BigInt(payload.unresolvedGapCents);
  } catch {
    return {
      value: -1,
      reason: "invalid_gap",
      verification: probeVerification(payload, "INVALID"),
    };
  }
  if (gap !== 0n) {
    return {
      value: -1,
      reason: "unresolved_gap",
      verification: probeVerification(payload, "VALID"),
    };
  }
  if (payload.activeSlate && payload.activeRowCount === 0) {
    return {
      value: -1,
      reason: "active_slate_zero_rows",
      verification: probeVerification(payload, "VALID"),
    };
  }
  const watermarkMaxAgeMs =
    payload.surface === "pages"
      ? DEPLOYMENT_LAB_THRESHOLDS.probePagesMaxAgeMs
      : DEPLOYMENT_LAB_THRESHOLDS.probeWatermarkMaxAgeMs;
  if (nowMs - payload.dataWatermarkMs > watermarkMaxAgeMs) {
    return {
      value: -1,
      reason: "stale_watermark",
      verification: probeVerification(payload, "VALID"),
    };
  }
  if (
    Math.abs(payload.surfaceClockMs - nowMs) >
    DEPLOYMENT_LAB_THRESHOLDS.probeMaxClockSkewMs
  ) {
    return {
      value: 0,
      reason: "clock_skew",
      verification: probeVerification(payload, "VALID"),
    };
  }

  const attestation = await verifyBuildAttestation({
    attestation: input.attestation,
    keyring: input.keyring,
    nowMs,
  });
  if (attestation.value !== 1) {
    return {
      value: attestation.value,
      reason: attestation.reason,
      verification: probeVerification(
        payload,
        attestation.signatureResult,
        attestation.attestationRef,
      ),
    };
  }
  if (
    input.attestation === null ||
    attestation.value !== 1 ||
    input.attestation.releaseId !== payload.releaseId ||
    input.attestation.artifacts[payload.surface] !== payload.artifactSha256
  ) {
    return {
      value: -1,
      reason: "attestation_mismatch",
      verification: probeVerification(
        payload,
        "VALID",
        attestation.attestationRef,
      ),
    };
  }
  return {
    value: 1,
    reason: "probe_valid",
    verification: probeVerification(
      payload,
      "VALID",
      attestation.attestationRef,
    ),
  };
}
