/**
 * @file lib/deployment_lab/proof_endpoint.ts
 * @description Shared POST /_proof handler for the Bun daemon and Cloudflare Worker.
 * Method, auth, body-size, challenge and signer failures are fail-closed.
 */

import { DEPLOYMENT_LAB_THRESHOLDS } from "../../design/domain-branded-types.ts";
import { DeploymentLabFault, type DeploymentLabFaultCode } from "./errors.ts";
import type { ProofKeyId, ProofReleaseId } from "./ids.ts";
import type {
  ProbeSurface,
  RowScope,
  SignedProbeProof,
} from "./probe_proof.ts";
import {
  signProbeProofEnvelope,
  type SignedBuildAttestation,
} from "./proof_signer.ts";

export interface ProofChallengeBody {
  readonly nonce: string;
  readonly expectedScope: string;
}

export interface ProofStateSnapshot {
  readonly activeSlate: boolean;
  readonly watermarkMs: number;
  readonly rowCount: number;
  readonly conservationGap: number;
  readonly releaseId: ProofReleaseId;
  readonly artifactSha256: string;
}

export interface ProofEndpointDeps {
  readonly surface: ProbeSurface;
  readonly keyId: ProofKeyId;
  readonly privateKeyPemOrJwk: string;
  readonly attestation: SignedBuildAttestation;
  readonly nowMs: () => number;
  readonly readState: (
    scope: RowScope,
    signal: AbortSignal,
  ) => Promise<ProofStateSnapshot>;
  readonly authorize?: (request: Request) => boolean | Promise<boolean>;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

const NONCE_HEX_RE = /^[a-f0-9]{32}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function proofHeaders(): Record<string, string> {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store, no-cache, must-revalidate",
    pragma: "no-cache",
    expires: "0",
    "x-content-type-options": "nosniff",
  };
}

function proofFault(
  code: DeploymentLabFaultCode,
  status: number,
  message: string,
): Response {
  return new Response(
    JSON.stringify({ ok: false, code, error: code, message }),
    { status, headers: proofHeaders() },
  );
}

function isRowScope(value: string): value is RowScope {
  return (
    value === "live-bets" ||
    value === "open-wagers" ||
    value === "events" ||
    value === "pages-bundle"
  );
}

function validState(state: ProofStateSnapshot): boolean {
  return (
    typeof state.activeSlate === "boolean" &&
    Number.isSafeInteger(state.watermarkMs) &&
    state.watermarkMs >= 0 &&
    Number.isSafeInteger(state.rowCount) &&
    state.rowCount >= 0 &&
    Number.isSafeInteger(state.conservationGap) &&
    state.releaseId.length > 0 &&
    SHA256_HEX_RE.test(state.artifactSha256)
  );
}

function gapCents(state: ProofStateSnapshot): string {
  return BigInt(state.conservationGap).toString();
}

export async function handleProofRequest(
  request: Request,
  deps: ProofEndpointDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return proofFault(
      "ERR_PROOF_METHOD_NOT_ALLOWED",
      405,
      "only POST is allowed",
    );
  }
  if (deps.authorize !== undefined) {
    let authorized = false;
    try {
      authorized = await deps.authorize(request);
    } catch {
      authorized = false;
    }
    if (!authorized) {
      return proofFault("ERR_PROOF_UNAUTHORIZED", 401, "unauthorized");
    }
  }

  if (
    deps.privateKeyPemOrJwk.trim() === "" ||
    deps.keyId.trim() === "" ||
    deps.attestation.signatureB64Url.trim() === ""
  ) {
    return proofFault(
      "ERR_PROOF_SIGNER_UNAVAILABLE",
      503,
      "proof signer is not configured",
    );
  }

  const maxBodyBytes =
    deps.maxBodyBytes ?? DEPLOYMENT_LAB_THRESHOLDS.probeProofMaxBodyBytes;
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
    return proofFault(
      "ERR_PROOF_BODY_TOO_LARGE",
      413,
      "request body is too large",
    );
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    // ignore: unreadable body maps to fail-closed 400 ERR_PROOF_BAD_CHALLENGE
    return proofFault("ERR_PROOF_BAD_CHALLENGE", 400, "unreadable body");
  }
  if (new TextEncoder().encode(text).byteLength > maxBodyBytes) {
    return proofFault(
      "ERR_PROOF_BODY_TOO_LARGE",
      413,
      "request body is too large",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // ignore: invalid JSON maps to fail-closed 400 ERR_PROOF_BAD_CHALLENGE
    return proofFault("ERR_PROOF_BAD_CHALLENGE", 400, "invalid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return proofFault("ERR_PROOF_BAD_CHALLENGE", 400, "body must be an object");
  }
  const body = parsed as Record<string, unknown>;
  const nonce = body["nonce"];
  const scope = body["expectedScope"];
  if (
    typeof nonce !== "string" ||
    !NONCE_HEX_RE.test(nonce) ||
    typeof scope !== "string" ||
    !isRowScope(scope)
  ) {
    return proofFault(
      "ERR_PROOF_BAD_CHALLENGE",
      400,
      "nonce must be 128-bit hex and expectedScope must be a known scope",
    );
  }
  const challenge: ProofChallengeBody = {
    nonce,
    expectedScope: scope,
  };

  const timeoutMs =
    deps.timeoutMs ?? DEPLOYMENT_LAB_THRESHOLDS.probeProofTimeoutMs;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("proof state timeout"));
    }, timeoutMs);
  });
  let state: ProofStateSnapshot;
  try {
    state = await Promise.race([
      deps.readState(scope, controller.signal),
      deadline,
    ]);
  } catch {
    // ignore: state read failure or timeout maps to fail-closed 503 ERR_PROOF_SIGNER_UNAVAILABLE
    return proofFault(
      "ERR_PROOF_SIGNER_UNAVAILABLE",
      503,
      "proof state is unavailable",
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (controller.signal.aborted) {
    return proofFault(
      "ERR_PROOF_SIGNER_UNAVAILABLE",
      503,
      "proof state read timed out",
    );
  }
  if (!validState(state)) {
    return proofFault(
      "ERR_PROOF_SIGNER_UNAVAILABLE",
      503,
      "proof state is incomplete",
    );
  }

  const issuedAtMs = deps.nowMs();
  const surfaceClockMs = issuedAtMs;
  if (
    !Number.isSafeInteger(issuedAtMs) ||
    issuedAtMs < 0 ||
    !Number.isSafeInteger(surfaceClockMs) ||
    surfaceClockMs < 0
  ) {
    return proofFault(
      "ERR_PROOF_SIGNER_UNAVAILABLE",
      503,
      "proof clock is unavailable",
    );
  }
  const payload = {
    schemaVersion: 1 as const,
    surface: deps.surface,
    releaseId: state.releaseId,
    keyId: deps.keyId,
    nonceHex: challenge.nonce,
    issuedAtMs,
    nonceExpiresAtMs: issuedAtMs + DEPLOYMENT_LAB_THRESHOLDS.probeNonceTtlMs,
    artifactSha256: state.artifactSha256,
    dataWatermarkMs: state.watermarkMs,
    activeRowCount: state.rowCount,
    activeSlate: state.activeSlate,
    rowScope: scope,
    unresolvedGapCents: gapCents(state),
    surfaceClockMs,
  };
  let envelope: SignedProbeProof;
  try {
    envelope = await signProbeProofEnvelope({
      payload,
      privateKeyPemOrJwk: deps.privateKeyPemOrJwk,
    });
  } catch {
    // ignore: signer failure maps to fail-closed 503 ERR_PROOF_SIGNER_UNAVAILABLE
    return proofFault(
      "ERR_PROOF_SIGNER_UNAVAILABLE",
      503,
      "proof signer is unavailable",
    );
  }
  return new Response(JSON.stringify(envelope), {
    status: 200,
    headers: proofHeaders(),
  });
}

export function proofFaultFromError(
  error: unknown,
  fallbackCode: DeploymentLabFaultCode = "ERR_PROOF_SIGNER_UNAVAILABLE",
): Response {
  if (error instanceof DeploymentLabFault) {
    return proofFault(error.code, 503, error.message.split(":")[0] ?? "fault");
  }
  return proofFault(fallbackCode, 503, "proof endpoint failed");
}
