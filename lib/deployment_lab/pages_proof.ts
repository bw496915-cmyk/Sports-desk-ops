/**
 * @file lib/deployment_lab/pages_proof.ts
 * @description Pages bundle manifest and the Cloudflare Pages Function proof adapter.
 * The Function never signs an attestation; it only embeds the release pipeline's
 * signed BuildAttestation and signs the nonce-challenged ProbeProof.
 */

import { z } from "zod";

import { isRecord } from "../shared_primitives.ts";
import type { BuildAttestation } from "./probe_proof.ts";
import {
  handleProofRequest,
  type ProofEndpointDeps,
} from "./proof_endpoint.ts";
import { WallClock } from "./wall_clock.ts";

export const pagesBundleManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    releaseId: z.string().min(1),
    builtAtMs: z.number().int().nonnegative(),
    assetCount: z.number().int().nonnegative(),
    artifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type PagesBundleManifest = z.infer<typeof pagesBundleManifestSchema>;

export interface PagesAssetEntry {
  readonly path: string;
  readonly sha256: string;
}

function parseAttestation(raw: string): BuildAttestation | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // ignore: malformed attestation JSON fails closed by returning null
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

export interface PagesProofEnv {
  readonly PAGES_PROOF_AUTH_TOKEN?: string;
  readonly PAGES_PROOF_SIGNING_KEY?: string;
  readonly PAGES_PROOF_KEY_ID?: string;
  readonly PAGES_PROOF_ATTESTATION?: string;
  readonly PAGES_PROOF_MANIFEST?: string;
  readonly CF_PAGES_COMMIT_SHA?: string;
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

function bearerMatches(header: string | null, expected: string): boolean {
  if (header === null || expected.trim() === "") return false;
  const prefix = "Bearer ";
  if (!header.startsWith(prefix)) return false;
  return constantTimeEqual(header.slice(prefix.length), expected);
}

export function createPagesProofDeps(
  env: PagesProofEnv,
  nowMs: () => number = () => WallClock.nowMs(),
): ProofEndpointDeps | null {
  const signingKey = env.PAGES_PROOF_SIGNING_KEY?.trim();
  const keyId = env.PAGES_PROOF_KEY_ID?.trim();
  const authToken = env.PAGES_PROOF_AUTH_TOKEN?.trim();
  const attestationRaw = env.PAGES_PROOF_ATTESTATION?.trim();
  const manifestRaw = env.PAGES_PROOF_MANIFEST?.trim();
  if (
    signingKey === undefined ||
    signingKey === "" ||
    keyId === undefined ||
    keyId === "" ||
    authToken === undefined ||
    authToken === "" ||
    attestationRaw === undefined ||
    manifestRaw === undefined
  ) {
    return null;
  }
  let attestation: BuildAttestation;
  let manifest: PagesBundleManifest;
  try {
    const parsedAttestation = parseAttestation(attestationRaw);
    if (parsedAttestation === null) return null;
    attestation = parsedAttestation;
    manifest = pagesBundleManifestSchema.parse(JSON.parse(manifestRaw));
  } catch {
    // ignore: malformed pages bundle manifest fails closed by returning null
    return null;
  }
  if (attestation.artifacts["pages"] !== manifest.artifactSha256) {
    return null;
  }
  if (attestation.releaseId !== manifest.releaseId) {
    return null;
  }
  const runtimeCommit = env.CF_PAGES_COMMIT_SHA?.trim();
  if (
    runtimeCommit !== undefined &&
    runtimeCommit !== "" &&
    runtimeCommit !== attestation.releaseId
  ) {
    return null;
  }
  return {
    surface: "pages",
    keyId,
    privateKeyPemOrJwk: signingKey,
    attestation,
    nowMs,
    authorize: (request) =>
      bearerMatches(request.headers.get("authorization"), authToken),
    readState: async (scope) => {
      if (scope !== "pages-bundle") {
        throw new Error("ERR_PROOF_SIGNER_UNAVAILABLE: scope mismatch");
      }
      return {
        activeSlate: true,
        watermarkMs: manifest.builtAtMs,
        rowCount: manifest.assetCount,
        conservationGap: 0,
        releaseId: manifest.releaseId,
        artifactSha256: manifest.artifactSha256,
      };
    },
  };
}

export async function handlePagesProofRequest(
  request: Request,
  env: PagesProofEnv,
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
  const deps = createPagesProofDeps(env);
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
  const response = await handleProofRequest(request, deps);
  if (response.status !== 200) return response;
  let envelope: Record<string, unknown>;
  try {
    const parsed: unknown = await response.json();
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return response;
    }
    envelope = parsed as Record<string, unknown>;
  } catch {
    // ignore: non-JSON response passes through unchanged
    return response;
  }
  return new Response(
    JSON.stringify({ ...envelope, attestation: deps.attestation }),
    { status: 200, headers: response.headers },
  );
}
