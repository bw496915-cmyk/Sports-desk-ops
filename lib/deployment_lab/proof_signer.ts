/**
 * @file lib/deployment_lab/proof_signer.ts
 * @description Cross-runtime Ed25519 envelope builder for Bun and Cloudflare Workers.
 * Uses Web Crypto lazily; this module performs no I/O and imports no Node built-ins.
 */

import type {
  BuildAttestation,
  ProbeProofPayload,
  SignedProbeProof,
} from "./probe_proof.ts";
import { canonicalProbePayload } from "./proof_canonical.ts";

export type SignedBuildAttestation = BuildAttestation;

interface Ed25519Subtle {
  importKey(
    format: "pkcs8" | "jwk",
    keyData: ArrayBuffer | Record<string, unknown>,
    algorithm: { readonly name: "Ed25519" },
    extractable: boolean,
    keyUsages: readonly string[],
  ): Promise<CryptoKey>;
  sign(
    algorithm: { readonly name: "Ed25519" },
    key: CryptoKey,
    data: ArrayBuffer,
  ): Promise<ArrayBuffer>;
}

function subtle(): Ed25519Subtle {
  const candidate = (
    globalThis as unknown as {
      crypto?: { readonly subtle?: unknown };
    }
  ).crypto?.subtle;
  if (candidate === undefined) {
    throw new Error("ERR_PROOF_SIGNER_UNAVAILABLE: Web Crypto is unavailable");
  }
  return candidate as Ed25519Subtle;
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(
    normalized.length + ((4 - (normalized.length % 4)) % 4),
    "=",
  );
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function pemToBytes(pem: string): Uint8Array<ArrayBuffer> {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  return base64UrlToBytes(body);
}

function privateKeyMaterial(
  privateKeyPemOrJwk: string,
):
  | { readonly format: "pkcs8"; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly format: "jwk"; readonly jwk: Record<string, unknown> } {
  const trimmed = privateKeyPemOrJwk.trim();
  if (trimmed.startsWith("{")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error("ERR_PROOF_SIGNER_UNAVAILABLE: invalid JWK");
    }
    return { format: "jwk", jwk: parsed as Record<string, unknown> };
  }
  const bytes = trimmed.startsWith("-----BEGIN")
    ? pemToBytes(trimmed)
    : base64UrlToBytes(trimmed);
  return { format: "pkcs8", bytes };
}

export async function signProbeProofEnvelope(input: {
  readonly payload: ProbeProofPayload;
  readonly privateKeyPemOrJwk: string;
}): Promise<SignedProbeProof> {
  const webCrypto = subtle();
  const material = privateKeyMaterial(input.privateKeyPemOrJwk);
  const key =
    material.format === "jwk"
      ? await webCrypto.importKey(
          "jwk",
          material.jwk,
          { name: "Ed25519" },
          false,
          ["sign"],
        )
      : await webCrypto.importKey(
          "pkcs8",
          material.bytes.buffer,
          { name: "Ed25519" },
          false,
          ["sign"],
        );
  const canonical = canonicalProbePayload(input.payload);
  const signature = await webCrypto.sign(
    { name: "Ed25519" },
    key,
    canonical.buffer,
  );
  return {
    payload: input.payload,
    signatureB64Url: bytesToBase64Url(new Uint8Array(signature)),
  };
}
