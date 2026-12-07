/**
 * @file lib/deployment_lab/proof_canonical.ts
 * @description Canonical byte encoding shared by the Bun verifier and the
 * Workers/Bun proof signer. This module must stay free of Node and module-scope I/O.
 */

import type { BuildAttestation, ProbeProofPayload } from "./probe_proof.ts";
import { stableStringify } from "./canonical_json.ts";

export type AttestationPayload = Omit<BuildAttestation, "signatureB64Url">;

function toBytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(value.byteLength);
  out.set(value);
  return out;
}

export function canonicalProbePayload(
  payload: ProbeProofPayload,
): Uint8Array<ArrayBuffer> {
  return toBytes(new TextEncoder().encode(stableStringify(payload)));
}

export function canonicalAttestationPayload(
  attestation: AttestationPayload,
): Uint8Array<ArrayBuffer> {
  return toBytes(new TextEncoder().encode(stableStringify(attestation)));
}
