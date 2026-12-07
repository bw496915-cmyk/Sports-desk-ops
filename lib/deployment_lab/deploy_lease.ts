/**
 * @file lib/deployment_lab/deploy_lease.ts
 * @description Short-lived HMAC-signed DeployLease issuance and constant-time verification.
 * The signing secret is never placed in a lease, error message, cause, or serialized output.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { DEPLOYMENT_LAB_THRESHOLDS } from "../../design/domain-branded-types.ts";
import {
  deployLeaseSchema,
  type DeployLease,
  type Evaluation,
} from "./contracts.ts";
import { DeploymentLabFault } from "./errors.ts";
import { stableStringify } from "./evidence.ts";
import type { DeploymentLabLeaseId } from "./ids.ts";
import { WallClock } from "./wall_clock.ts";

export type DeployLeasePayload = Omit<DeployLease, "hmacSha256">;

export interface IssueDeployLeaseOptions {
  readonly evaluation: Evaluation;
  readonly targetGitSha: string;
  readonly evidenceManifestHash: string;
  readonly secret: string;
  readonly nowMs?: number;
  readonly leaseId?: DeploymentLabLeaseId;
}

export interface VerifyDeployLeaseOptions {
  readonly lease: DeployLease;
  readonly secret: string;
  readonly currentHeadSha: string;
  readonly nowMs?: number;
}

function canonicalLeasePayload(payload: DeployLeasePayload): string {
  return stableStringify(payload);
}

export function signLeasePayload(
  payload: DeployLeasePayload,
  secret: string,
): string {
  if (secret.trim() === "") {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_SECRET_MISSING",
      "SPORTSDESK_DEPLOY_LEASE_SECRET is unset or empty",
    );
  }
  return createHmac("sha256", secret)
    .update(canonicalLeasePayload(payload))
    .digest("hex");
}

function hasDecision(
  evaluation: Evaluation,
  id: string,
  answer: string,
): boolean {
  return evaluation.decisions.find((row) => row.id === id)?.answer === answer;
}

function assertIssuable(evaluation: Evaluation): void {
  const tiersOk = Object.values(evaluation.tiers).every(
    (tier) => tier.state === "OK",
  );
  if (
    !tiersOk ||
    !hasDecision(evaluation, "deploy_now", "YES") ||
    !hasDecision(evaluation, "build_matches", "YES") ||
    !hasDecision(evaluation, "evidence_fresh", "YES") ||
    !hasDecision(evaluation, "active_failure_domains", "HEALTHY") ||
    !hasDecision(evaluation, "next_action", "PROCEED")
  ) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_DECISION_NOT_YES",
      "lease requires deploy_now=YES with all tiers, build, freshness and failure domains green",
    );
  }
}

export function issueDeployLease(
  options: IssueDeployLeaseOptions,
): DeployLease {
  assertIssuable(options.evaluation);
  if (!/^[0-9a-f]{40}$/.test(options.targetGitSha)) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_INVALID",
      "targetGitSha must be a full 40-character SHA",
    );
  }
  if (!/^[a-f0-9]{64}$/.test(options.evidenceManifestHash)) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_INVALID",
      "evidenceManifestHash must be a SHA-256 hex digest",
    );
  }
  const nowMs = options.nowMs ?? WallClock.nowMs();
  const payload: DeployLeasePayload = {
    schemaVersion: 1,
    leaseId: options.leaseId ?? crypto.randomUUID(),
    targetGitSha: options.targetGitSha,
    evidenceManifestHash: options.evidenceManifestHash,
    decision: "YES",
    issuedAtEpochMs: nowMs,
    expiresAtEpochMs: nowMs + DEPLOYMENT_LAB_THRESHOLDS.leaseTtlMs,
  };
  return {
    ...payload,
    hmacSha256: signLeasePayload(payload, options.secret),
  };
}

function safeEqualHex(expected: string, actual: string): boolean {
  try {
    const left = Buffer.from(expected, "hex");
    const right = Buffer.from(actual, "hex");
    return left.length === right.length && timingSafeEqual(left, right);
  } catch {
    // ignore: malformed hex fails closed as unequal
    return false;
  }
}

export function verifyDeployLease(
  options: VerifyDeployLeaseOptions,
): DeployLease {
  const parsed = deployLeaseSchema.safeParse(options.lease);
  if (!parsed.success) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_INVALID",
      "lease does not match the DeployLease contract",
    );
  }
  const lease = parsed.data;
  const { hmacSha256, ...payload } = lease;
  const expected = signLeasePayload(payload, options.secret);
  if (!safeEqualHex(expected, hmacSha256)) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_HMAC_INVALID",
      "lease HMAC verification failed",
    );
  }
  if (lease.targetGitSha !== options.currentHeadSha) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_TARGET_MISMATCH",
      "lease targetGitSha does not match current HEAD",
    );
  }
  const nowMs = options.nowMs ?? WallClock.nowMs();
  if (nowMs >= lease.expiresAtEpochMs) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_EXPIRED",
      "lease has expired",
    );
  }
  if (lease.issuedAtEpochMs > nowMs) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_INVALID",
      "lease was issued in the future",
    );
  }
  return lease;
}

export function leasePayload(lease: DeployLease): DeployLeasePayload {
  const { hmacSha256: _hmac, ...payload } = lease;
  return payload;
}
