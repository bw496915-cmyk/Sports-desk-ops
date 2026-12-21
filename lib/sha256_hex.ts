/**
 * @file lib/sha256_hex.ts
 * @description One implementation of the byte → SHA-256 hex digest used by image artifacts,
 * screenshot manifests, EOD archives and their callers.
 */

/** Hex-encoded SHA-256 of exactly the bytes in `bytes`, including subarray views. */
export function sha256HexBytes(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}
