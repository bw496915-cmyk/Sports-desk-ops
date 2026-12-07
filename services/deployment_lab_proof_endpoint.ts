/**
 * @file services/deployment_lab_proof_endpoint.ts
 * @description Daemon adapter for the shared /_proof handler. It reads the live
 * Pending artifact for row count/watermark and fails closed when the signer or a
 * conservation-gap source is absent.
 */

import { timingSafeEqual } from "node:crypto";

import { DEPLOYMENT_LAB_THRESHOLDS } from "../design/domain-branded-types.ts";
import type { DeskLiveReads } from "../lib/desk_live_reads.ts";
import { buildAttestationSchema } from "../lib/deployment_lab/probe_proof.ts";
import { WallClock } from "../lib/deployment_lab/wall_clock.ts";
import {
  handleProofRequest,
  type ProofEndpointDeps,
  type ProofStateSnapshot,
} from "../lib/deployment_lab/proof_endpoint.ts";
import type {
  ProbeSurface,
  RowScope,
} from "../lib/deployment_lab/probe_proof.ts";

type EnvLike = Readonly<Record<string, string | undefined>>;

function bearerMatches(header: string | null, expected: string): boolean {
  if (header === null || expected.trim() === "") return false;
  const prefix = "Bearer ";
  if (!header.startsWith(prefix)) return false;
  const provided = Buffer.from(header.slice(prefix.length), "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return provided.length === wanted.length && timingSafeEqual(provided, wanted);
}

function parseSurface(raw: string | undefined): ProbeSurface {
  const value = raw?.trim() ?? "daemon";
  if (value === "worker" || value === "durable-object" || value === "daemon") {
    return value;
  }
  throw new Error("ERR_PROOF_SIGNER_UNAVAILABLE: invalid proof surface");
}

function parseScope(raw: string | undefined): RowScope {
  const value = raw?.trim() ?? "live-bets";
  if (value === "live-bets" || value === "open-wagers" || value === "events") {
    return value;
  }
  throw new Error("ERR_PROOF_SIGNER_UNAVAILABLE: invalid proof scope");
}

export function createDaemonProofDeps(
  deskLive: Pick<DeskLiveReads, "readLivePendingArtifact">,
  env: EnvLike = Bun.env,
  readStateOverride?: ProofEndpointDeps["readState"],
  nowMsOverride?: () => number,
): ProofEndpointDeps | null {
  const privateKeyPemOrJwk = env.DEPLOYMENT_LAB_PROOF_PRIVATE_KEY?.trim();
  const keyId = env.DEPLOYMENT_LAB_PROOF_KEY_ID?.trim();
  const attestationRaw = env.DEPLOYMENT_LAB_PROOF_ATTESTATION?.trim();
  const authToken = env.DEPLOYMENT_LAB_PROOF_AUTH_TOKEN?.trim();
  if (
    privateKeyPemOrJwk === undefined ||
    privateKeyPemOrJwk === "" ||
    keyId === undefined ||
    keyId === "" ||
    attestationRaw === undefined ||
    attestationRaw === "" ||
    authToken === undefined ||
    authToken === ""
  ) {
    return null;
  }
  let attestation: ProofEndpointDeps["attestation"];
  try {
    attestation = buildAttestationSchema.parse(JSON.parse(attestationRaw));
  } catch {
    return null;
  }
  let surface: ProbeSurface;
  try {
    surface = parseSurface(env.DEPLOYMENT_LAB_PROOF_SURFACE);
  } catch {
    return null;
  }
  const expectedScope = parseScope(env.DEPLOYMENT_LAB_PROOF_SCOPE);

  return {
    surface,
    keyId,
    privateKeyPemOrJwk,
    attestation,
    nowMs: nowMsOverride ?? (() => WallClock.nowMs()),
    authorize: (request) =>
      bearerMatches(request.headers.get("authorization"), authToken),
    readState:
      readStateOverride ??
      (async (scope): Promise<ProofStateSnapshot> => {
        if (scope !== expectedScope) {
          throw new Error("ERR_PROOF_SIGNER_UNAVAILABLE: scope mismatch");
        }
        const artifact = await deskLive.readLivePendingArtifact();
        if (artifact === null) {
          throw new Error(
            "ERR_PROOF_SIGNER_UNAVAILABLE: pending artifact absent",
          );
        }
        const watermarkMs =
          artifact.capturedAt === null
            ? Number.NaN
            : Date.parse(artifact.capturedAt);
        if (!Number.isFinite(watermarkMs)) {
          throw new Error("ERR_PROOF_SIGNER_UNAVAILABLE: watermark absent");
        }
        // The Pending artifact carries no monetary conservation gap. Refuse to
        // sign a zero gap until the evaluator's reconciliation source is wired.
        throw new Error(
          "ERR_PROOF_SIGNER_UNAVAILABLE: conservation gap source unavailable",
        );
      }),
  };
}

export async function handleDaemonProofRequest(
  request: Request,
  deskLive: Pick<DeskLiveReads, "readLivePendingArtifact">,
  env: EnvLike = Bun.env,
  readStateOverride?: ProofEndpointDeps["readState"],
  nowMsOverride?: () => number,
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
  const deps = createDaemonProofDeps(
    deskLive,
    env,
    readStateOverride,
    nowMsOverride,
  );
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
