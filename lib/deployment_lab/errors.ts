/**
 * @file lib/deployment_lab/errors.ts
 * @description Fail-closed fault codes for DeployLease issuance, gate checks, override
 * audit writes and deployment-manifest production. Messages never include a signing key.
 */

export const DEPLOYMENT_LAB_FAULT_CODES = [
  "ERR_DEPLOY_LEASE_SECRET_MISSING",
  "ERR_DEPLOY_LEASE_DECISION_NOT_YES",
  "ERR_DEPLOY_LEASE_REQUIRED",
  "ERR_DEPLOY_LEASE_EXPIRED",
  "ERR_DEPLOY_LEASE_HMAC_INVALID",
  "ERR_DEPLOY_LEASE_TARGET_MISMATCH",
  "ERR_DEPLOY_LEASE_INVALID",
  "ERR_DEPLOY_LEASE_R2_READ",
  "ERR_DEPLOY_LEASE_R2_WRITE",
  "ERR_DEPLOY_DIRTY_TREE",
  "ERR_DEPLOY_OVERRIDE_REASON_REQUIRED",
  "ERR_DEPLOY_OVERRIDE_AUDIT_FAILED",
  "ERR_DEPLOY_SURFACE_PROVENANCE_INVALID",
  "ERR_DEPLOY_MANIFEST_WRITE_FAILED",
  "ERR_PROOF_METHOD_NOT_ALLOWED",
  "ERR_PROOF_UNAUTHORIZED",
  "ERR_PROOF_BAD_CHALLENGE",
  "ERR_PROOF_BODY_TOO_LARGE",
  "ERR_PROOF_SIGNER_UNAVAILABLE",
] as const;

export type DeploymentLabFaultCode =
  (typeof DEPLOYMENT_LAB_FAULT_CODES)[number];

const EXIT_BY_CODE: Readonly<Record<DeploymentLabFaultCode, number>> = {
  ERR_DEPLOY_LEASE_SECRET_MISSING: 65,
  ERR_DEPLOY_LEASE_DECISION_NOT_YES: 65,
  ERR_DEPLOY_LEASE_REQUIRED: 3,
  ERR_DEPLOY_LEASE_EXPIRED: 3,
  ERR_DEPLOY_LEASE_HMAC_INVALID: 3,
  ERR_DEPLOY_LEASE_TARGET_MISMATCH: 3,
  ERR_DEPLOY_LEASE_INVALID: 65,
  ERR_DEPLOY_LEASE_R2_READ: 74,
  ERR_DEPLOY_LEASE_R2_WRITE: 74,
  ERR_DEPLOY_DIRTY_TREE: 3,
  ERR_DEPLOY_OVERRIDE_REASON_REQUIRED: 2,
  ERR_DEPLOY_OVERRIDE_AUDIT_FAILED: 74,
  ERR_DEPLOY_SURFACE_PROVENANCE_INVALID: 65,
  ERR_DEPLOY_MANIFEST_WRITE_FAILED: 74,
  ERR_PROOF_METHOD_NOT_ALLOWED: 2,
  ERR_PROOF_UNAUTHORIZED: 3,
  ERR_PROOF_BAD_CHALLENGE: 2,
  ERR_PROOF_BODY_TOO_LARGE: 2,
  ERR_PROOF_SIGNER_UNAVAILABLE: 65,
};

export class DeploymentLabFault extends Error {
  readonly code: DeploymentLabFaultCode;
  readonly exitCode: number;

  constructor(code: DeploymentLabFaultCode, message: string, cause?: unknown) {
    super(`${code}: ${message}`, cause === undefined ? undefined : { cause });
    this.name = "DeploymentLabFault";
    this.code = code;
    this.exitCode = EXIT_BY_CODE[code];
  }
}

export function isDeploymentLabFault(
  value: unknown,
): value is DeploymentLabFault {
  return value instanceof DeploymentLabFault;
}
