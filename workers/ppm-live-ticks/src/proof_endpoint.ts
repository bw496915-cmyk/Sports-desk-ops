/**
 * @file workers/ppm-live-ticks/src/proof_endpoint.ts
 * @description Worker adapter for the shared POST /_proof handler. Reads the
 * collector Durable Object's flush watermark/row counts and signs with the
 * Worker surface key.
 */

import { timingSafeBearerMatch } from "./clocks.ts";
import type { CollectorStatus } from "./collector_do.ts";
import type { BuildAttestation } from "../../../lib/deployment_lab/probe_proof.ts";
import { WallClock } from "../../../lib/deployment_lab/wall_clock.ts";
import {
  handleProofRequest,
  type ProofEndpointDeps,
  type ProofStateSnapshot,
} from "../../../lib/deployment_lab/proof_endpoint.ts";

interface WorkerStub {
  getStatus(): Promise<CollectorStatus>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function attestationFromEnv(env: Env): BuildAttestation | null {
  const raw = env.DEPLOYMENT_LAB_PROOF_ATTESTATION?.trim();
  if (raw === undefined || raw === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const artifacts = parsed["artifacts"];
  if (
    parsed["schemaVersion"] !== 1 ||
    typeof parsed["releaseId"] !== "string" ||
    typeof parsed["gitSha"] !== "string" ||
    typeof parsed["keyId"] !== "string" ||
    typeof parsed["issuedAtMs"] !== "number" ||
    typeof parsed["expiresAtMs"] !== "number" ||
    typeof parsed["signatureB64Url"] !== "string" ||
    !isRecord(artifacts)
  ) {
    return null;
  }
  const cleanArtifacts: Record<string, string> = {};
  for (const [key, value] of Object.entries(artifacts)) {
    if (typeof value !== "string") return null;
    cleanArtifacts[key] = value;
  }
  return {
    schemaVersion: 1,
    releaseId: parsed["releaseId"],
    gitSha: parsed["gitSha"],
    artifacts: cleanArtifacts,
    keyId: parsed["keyId"],
    issuedAtMs: parsed["issuedAtMs"],
    expiresAtMs: parsed["expiresAtMs"],
    signatureB64Url: parsed["signatureB64Url"],
  };
}

export function createWorkerProofDeps(
  env: Env,
  stub: WorkerStub,
): ProofEndpointDeps | null {
  const privateKeyPemOrJwk = env.DEPLOYMENT_LAB_PROOF_PRIVATE_KEY?.trim();
  const keyId = env.DEPLOYMENT_LAB_PROOF_KEY_ID?.trim();
  const attestation = attestationFromEnv(env);
  if (
    privateKeyPemOrJwk === undefined ||
    privateKeyPemOrJwk === "" ||
    keyId === undefined ||
    keyId === "" ||
    attestation === null
  ) {
    return null;
  }
  return {
    surface: "worker",
    keyId,
    privateKeyPemOrJwk,
    attestation,
    nowMs: () => WallClock.nowMs(),
    authorize: (request) =>
      timingSafeBearerMatch(
        request.headers.get("authorization"),
        env.TICKS_API_TOKEN,
      ),
    readState: async (scope): Promise<ProofStateSnapshot> => {
      if (scope !== "events") {
        throw new Error("ERR_PROOF_SIGNER_UNAVAILABLE: scope mismatch");
      }
      const status = await stub.getStatus();
      if (status.lastTickTsMs === null) {
        throw new Error("ERR_PROOF_SIGNER_UNAVAILABLE: watermark absent");
      }
      return {
        activeSlate: status.running && status.connected,
        watermarkMs: status.lastTickTsMs,
        rowCount: status.ticksStoredTotal,
        conservationGap: 0,
        releaseId: attestation.releaseId,
        artifactSha256: attestation.artifacts["worker"] ?? "",
      };
    },
  };
}

export async function handleWorkerProofRequest(
  request: Request,
  env: Env,
  stub: WorkerStub,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(
      JSON.stringify({
        ok: false,
        code: "ERR_PROOF_METHOD_NOT_ALLOWED",
        error: "ERR_PROOF_METHOD_NOT_ALLOWED",
      }),
      {
        status: 405,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store, no-cache, must-revalidate",
        },
      },
    );
  }
  const deps = createWorkerProofDeps(env, stub);
  if (deps === null) {
    return new Response(
      JSON.stringify({
        ok: false,
        code: "ERR_PROOF_SIGNER_UNAVAILABLE",
        error: "ERR_PROOF_SIGNER_UNAVAILABLE",
      }),
      {
        status: 503,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store, no-cache, must-revalidate",
        },
      },
    );
  }
  return handleProofRequest(request, deps);
}
