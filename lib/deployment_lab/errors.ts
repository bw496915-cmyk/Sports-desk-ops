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
  "ERR_DEPLOY_HOLD_AND_RESOLVE",
  "ERR_DEPLOY_INVESTIGATE_VISIBILITY",
  "ERR_PROOF_NONCE_LEDGER_UNAVAILABLE",
] as const;

export type DeploymentLabFaultCode =
  (typeof DEPLOYMENT_LAB_FAULT_CODES)[number];

interface FaultMetadata {
  readonly exitCode: number;
  readonly httpStatus: number;
  readonly retryable: boolean;
}

const FAULT_METADATA: Readonly<Record<DeploymentLabFaultCode, FaultMetadata>> =
  {
    ERR_DEPLOY_LEASE_SECRET_MISSING: {
      exitCode: 65,
      httpStatus: 500,
      retryable: false,
    },
    ERR_DEPLOY_LEASE_DECISION_NOT_YES: {
      exitCode: 65,
      httpStatus: 409,
      retryable: false,
    },
    ERR_DEPLOY_LEASE_REQUIRED: {
      exitCode: 3,
      httpStatus: 428,
      retryable: false,
    },
    ERR_DEPLOY_LEASE_EXPIRED: { exitCode: 3, httpStatus: 410, retryable: true },
    ERR_DEPLOY_LEASE_HMAC_INVALID: {
      exitCode: 3,
      httpStatus: 403,
      retryable: false,
    },
    ERR_DEPLOY_LEASE_TARGET_MISMATCH: {
      exitCode: 3,
      httpStatus: 409,
      retryable: false,
    },
    ERR_DEPLOY_LEASE_INVALID: {
      exitCode: 65,
      httpStatus: 400,
      retryable: false,
    },
    ERR_DEPLOY_LEASE_R2_READ: {
      exitCode: 74,
      httpStatus: 503,
      retryable: true,
    },
    ERR_DEPLOY_LEASE_R2_WRITE: {
      exitCode: 74,
      httpStatus: 503,
      retryable: true,
    },
    ERR_DEPLOY_DIRTY_TREE: { exitCode: 3, httpStatus: 409, retryable: true },
    ERR_DEPLOY_OVERRIDE_REASON_REQUIRED: {
      exitCode: 2,
      httpStatus: 400,
      retryable: false,
    },
    ERR_DEPLOY_OVERRIDE_AUDIT_FAILED: {
      exitCode: 74,
      httpStatus: 503,
      retryable: true,
    },
    ERR_DEPLOY_SURFACE_PROVENANCE_INVALID: {
      exitCode: 65,
      httpStatus: 502,
      retryable: false,
    },
    ERR_DEPLOY_MANIFEST_WRITE_FAILED: {
      exitCode: 74,
      httpStatus: 503,
      retryable: true,
    },
    ERR_PROOF_METHOD_NOT_ALLOWED: {
      exitCode: 2,
      httpStatus: 405,
      retryable: false,
    },
    ERR_PROOF_UNAUTHORIZED: { exitCode: 3, httpStatus: 401, retryable: false },
    ERR_PROOF_BAD_CHALLENGE: { exitCode: 2, httpStatus: 400, retryable: false },
    ERR_PROOF_BODY_TOO_LARGE: {
      exitCode: 2,
      httpStatus: 413,
      retryable: false,
    },
    ERR_PROOF_SIGNER_UNAVAILABLE: {
      exitCode: 65,
      httpStatus: 503,
      retryable: true,
    },
    ERR_DEPLOY_HOLD_AND_RESOLVE: {
      exitCode: 40,
      httpStatus: 409,
      retryable: false,
    },
    ERR_DEPLOY_INVESTIGATE_VISIBILITY: {
      exitCode: 41,
      httpStatus: 503,
      retryable: true,
    },
    ERR_PROOF_NONCE_LEDGER_UNAVAILABLE: {
      exitCode: 41,
      httpStatus: 503,
      retryable: true,
    },
  } as const;

const EXIT_BY_CODE: Readonly<Record<DeploymentLabFaultCode, number>> =
  Object.fromEntries(
    Object.entries(FAULT_METADATA).map(([code, metadata]) => [
      code,
      metadata.exitCode,
    ]),
  ) as Record<DeploymentLabFaultCode, number>;

export class DeploymentLabFault extends Error {
  readonly code: DeploymentLabFaultCode;
  readonly exitCode: number;
  readonly httpStatus: number;
  readonly retryable: boolean;

  constructor(code: DeploymentLabFaultCode, message: string, cause?: unknown) {
    super(`${code}: ${message}`, cause === undefined ? undefined : { cause });
    this.name = "DeploymentLabFault";
    this.code = code;
    const metadata = FAULT_METADATA[code];
    this.exitCode = metadata.exitCode;
    this.httpStatus = metadata.httpStatus;
    this.retryable = metadata.retryable;
  }
}

export function operatorActionFault(
  action:
    | "PROCEED"
    | "HOLD_AND_RESOLVE"
    | "INVESTIGATE_VISIBILITY"
    | "QUARANTINED_FLAPPING",
): DeploymentLabFault | null {
  if (action === "PROCEED") return null;
  if (action === "INVESTIGATE_VISIBILITY") {
    return new DeploymentLabFault(
      "ERR_DEPLOY_INVESTIGATE_VISIBILITY",
      "visibility is unknown; collect evidence before deploying",
    );
  }
  return new DeploymentLabFault(
    "ERR_DEPLOY_HOLD_AND_RESOLVE",
    action === "QUARANTINED_FLAPPING"
      ? "flapping state is quarantined; resolve before deploying"
      : "a known fault must be resolved before deploying",
  );
}

export function isDeploymentLabFault(
  value: unknown,
): value is DeploymentLabFault {
  return value instanceof DeploymentLabFault;
}
