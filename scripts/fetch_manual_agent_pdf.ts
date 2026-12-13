#!/usr/bin/env bun
/**
 * Verified F402 manual-agent PDF fetch + R2 publication.
 *
 * @file Scripts/fetch_manual_agent_pdf.ts
 */

import { createF402ReplayTransport } from "../lib/f402_replay_transport";
import { R2S3Client, R2PreconditionFailedError } from "../lib/r2_s3_client";
import { isRecord, sha256Hex } from "../lib/shared_primitives.ts";

export const MANUAL_URL = "https://fantasy402.com/doc/manual-agent.pdf";
export const ALLOWED_ORIGIN = "https://fantasy402.com";
export const MANIFEST_KEY = "manifests/f402-manual-agent/latest";
export const MANIFEST_GENERATIONS_PREFIX = "generations/f402-manual-agent/";

export function manifestGenerationKey(
  sha256: string,
  signingKeyId?: string,
): string {
  const suffix =
    signingKeyId === undefined ? "" : "." + encodeURIComponent(signingKeyId);
  return MANIFEST_GENERATIONS_PREFIX + sha256 + suffix + ".json";
}
export const DEFAULT_MAX_PDF_BYTES = 10 * 1024 * 1024;
export const PINNED_MANUAL_SHA256 =
  "ea5b759243704250271803219d420f3c8a06409e60ea01112027f8bb0c019ed6";

const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 10_000;
const TRANSIENT_BACKOFF_MS = [250, 750] as const;

export type ManualPdfErrorCode =
  | "INVALID_URL"
  | "ORIGIN_VIOLATION"
  | "REDIRECT_MISSING_LOCATION"
  | "REDIRECT_LIMIT_EXCEEDED"
  | "HTTP_ERROR"
  | "INVALID_CONTENT_LENGTH"
  | "MAX_BYTES_EXCEEDED"
  | "INVALID_CONTENT_TYPE"
  | "INVALID_PDF_HEADER"
  | "MISSING_PDF_EOF"
  | "MISSING_PDF_STARTXREF"
  | "INVALID_PDF_STARTXREF"
  | "SHA256_MISMATCH"
  | "FETCH_EXHAUSTED"
  | "INVALID_ETAG"
  | "CHUNK_READBACK_MISSING"
  | "CHUNK_READBACK_MISMATCH"
  | "MANIFEST_CAS_CONFLICT"
  | "MANIFEST_READBACK_MISSING"
  | "MANIFEST_READBACK_INVALID"
  | "PUBLIC_ACCESS_DISABLED"
  | "R2_WRITE_FAILED"
  | "CLI_USAGE_ERROR";

export class ManualPdfError extends Error {
  readonly code: ManualPdfErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ManualPdfErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ManualPdfError";
    this.code = code;
    this.details = details;
  }
}

export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type FetchLike = (
  url: string,
  init?: RequestInit,
) => Promise<FetchLikeResponse>;

export interface ReplayTransportLike {
  fetch: FetchLike;
  close?: () => Promise<void> | void;
}

export interface ManualR2HeadResult {
  etag: string;
}

export interface ManualR2GetResult {
  body: Uint8Array;
  etag?: string;
}

export interface ManualR2PutInput {
  key: string;
  body: Uint8Array | string;
  contentType: string;
  ifMatch?: string;
  ifNoneMatch?: string;
  metadata?: Record<string, string>;
}

export interface ManualR2PutResult {
  etag: string;
}

export interface ManualArtifactR2Client {
  headObject(key: string): Promise<ManualR2HeadResult | null>;
  getObject(key: string): Promise<ManualR2GetResult | null>;
  putObject(input: ManualR2PutInput): Promise<ManualR2PutResult>;
}

export interface R2S3FileLike {
  bytes(): Promise<Uint8Array>;
  readonly type: string | undefined;
}

export interface R2S3ClientLike {
  readonly bucket?: string;
  readonly publicBase?: string;
  headEtag(key: string): Promise<string | null>;
  writeWithMetadata(
    key: string,
    body: Uint8Array | string,
    options: {
      type?: string;
      ifMatch?: string;
      ifNoneMatch?: string;
      metadata?: Record<string, string>;
    },
  ): Promise<unknown>;
  file(key: string): R2S3FileLike;
  stat?(key: string): Promise<{ etag?: string; size?: number } | null>;
}

export interface VerifiedPdfArtifact {
  url: string;
  authMode: "unauthenticated" | "replay-session";
  status: number;
  contentType: string;
  pdfVersion: string;
  byteLength: number;
  sha256: string;
  r2ChunkKey: string;
  upstreamETag: string | null;
  upstreamCacheControl: string | null;
  bytes: Uint8Array;
}

export type ManifestSigningKeyId = string;
export type ManifestWriteId = string;

export interface ManifestSignature {
  algorithm: "hmac-sha256";
  keyId: ManifestSigningKeyId;
  value: string;
}

export interface ManifestSigner {
  keyId: ManifestSigningKeyId;
  sign(payload: Uint8Array): Promise<string> | string;
  verify(payload: Uint8Array, signature: string): Promise<boolean> | boolean;
}

export interface ManualAgentManifestV1 {
  schemaVersion: 1;
  kind: "f402-manual-agent";
  generatedAt: string;
  sourceUrl: string;
  authMode: "unauthenticated" | "replay-session";
  pdfVersion: string;
  sha256: string;
  byteLength: number;
  chunkKey: string;
  generationKey: string;
  previousGenerationKey: string | null;
  previousSha256: string | null;
  upstreamETag: string | null;
  upstreamCacheControl: string | null;
  bunVersion: string;
  bunRevision: string;
  writeId: ManifestWriteId;
  signature?: ManifestSignature;
}

export interface GenerationResult {
  generationKey: string;
  generationWriteStatus: "created" | "already-present";
}

export type PublicAccessState =
  | "ok"
  | "public_access_disabled"
  | "object_missing"
  | "http_error"
  | "network_error"
  | "lineage_mismatch";

export interface PublicVerifyResult {
  publicBase: string;
  chunkStatus: number | null;
  manifestStatus: number | null;
  generationStatus: number | null;
  access: PublicAccessState;
  chunkMatches: boolean;
  manifestMatches: boolean;
  generationMatches: boolean;
  lineageMatches: boolean;
  ok: boolean;
}

export type ManifestWriteStatus = "created" | "updated" | "unchanged";

export interface PublishResult {
  chunkKey: string;
  chunkWriteStatus: "created" | "already-present";
  manifestKey: string;
  manifestWriteStatus: ManifestWriteStatus;
  manifestETag: string;
  writeId: ManifestWriteId;
  generationKey: string;
  generationWriteStatus: GenerationResult["generationWriteStatus"];
  manifest: ManualAgentManifestV1;
}

export interface FetchManualOptions {
  url?: string;
  maxBytes?: number;
  expectedSha256?: string | null;
  directFetch?: FetchLike;
  createReplayTransport?: () => Promise<ReplayTransportLike>;
  sleep?: (ms: number) => Promise<void>;
}

export interface PublishManualOptions {
  manifestKey?: string;
  now?: () => Date;
  writeId?: ManifestWriteId;
  sleep?: (ms: number) => Promise<void>;
  signer?: ManifestSigner;
}

export interface DnsCacheStats {
  cacheHitsCompleted: number;
  cacheHitsInflight: number;
  cacheMisses: number;
  size: number;
  errors: number;
  totalCount: number;
}

export interface CliRunDeps {
  fetchOptions?: FetchManualOptions;
  publishOptions?: PublishManualOptions;
  createR2Client?: () => R2S3ClientLike | Promise<R2S3ClientLike>;
  env?: Record<string, string | undefined>;
  publicBase?: string;
  fetchPublic?: typeof fetch;
  publicHeaders?: Record<string, string>;
  dnsStats?: () => DnsCacheStats;
  writeStdout?: (text: string) => void;
}

export interface PublicVerifyOptions {
  publicBase: string;
  fetchPublic?: typeof fetch;
  headers?: Record<string, string>;
  signer?: ManifestSigner;
}

export type CliMode = "dry-run" | "sync-r2" | "preflight" | "verify" | "help";

export const CLI_HELP = [
  "Usage: bun run scripts/fetch_manual_agent_pdf.ts [mode] [flags]",
  "",
  "Modes:",
  "  --dry-run       Fetch and validate the PDF; print its fingerprint (default)",
  "  --preflight     Resolve R2 credentials and reported bucket; read manifest ETag; report DNS cache stats; no PDF fetch, no writes",
  "  --verify        Fetch the PDF, then compare the remote chunk, generation, and manifest; no writes",
  "  --sync-r2       Fetch, verify, and publish chunk + generation + manifest via CAS",
  "  --help, -h      Print this help",
  "",
  "Flags:",
  "  --expected-sha256 <hex>  Override the pinned SHA-256",
  "  --no-sha-pin             Disable the SHA-256 pin",
  "  --max-bytes <n>          PDF byte ceiling (default 10 MiB)",
  "  --public                 With --verify: read via R2_PUBLIC_URL custom domain; r2.dev is intentionally disabled (SEC-2a)",
  "",
  "Credentials resolve from R2_* env vars first, then Bun.secrets Keychain.",
].join("\n");

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomWriteId(): string {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function extractErrorCode(err: unknown): ManualPdfErrorCode | "UNKNOWN_ERROR" {
  return err instanceof ManualPdfError ? err.code : "UNKNOWN_ERROR";
}

function assertSignerVerifiable(signer: ManifestSigner, message: string): void {
  if (typeof signer.verify !== "function") {
    throw new ManualPdfError("CLI_USAGE_ERROR", message, {
      keyId: signer.keyId,
    });
  }
}

export function adaptR2S3Client(
  client: R2S3ClientLike,
): ManualArtifactR2Client {
  return {
    async headObject(key: string): Promise<ManualR2HeadResult | null> {
      const etag = await client.headEtag(key);
      return etag === null ? null : { etag };
    },

    async getObject(key: string): Promise<ManualR2GetResult | null> {
      const etag = await client.headEtag(key);
      if (etag === null) return null;
      const body = await client.file(key).bytes();
      return { body, etag };
    },

    async putObject(input: ManualR2PutInput): Promise<ManualR2PutResult> {
      const options: {
        type: string;
        ifMatch?: string;
        ifNoneMatch?: string;
        metadata?: Record<string, string>;
      } = { type: input.contentType };
      if (input.ifMatch !== undefined) options.ifMatch = input.ifMatch;
      if (input.ifNoneMatch !== undefined)
        options.ifNoneMatch = input.ifNoneMatch;
      if (input.metadata !== undefined) options.metadata = input.metadata;
      const writeResult = await client.writeWithMetadata(
        input.key,
        input.body,
        options,
      );
      if (
        isRecord(writeResult) &&
        typeof writeResult.etag === "string" &&
        writeResult.etag.length > 0
      ) {
        return { etag: writeResult.etag };
      }
      const postHeadEtag = await client.headEtag(input.key);
      if (postHeadEtag === null || postHeadEtag.trim().length === 0) {
        throw new ManualPdfError(
          "R2_WRITE_FAILED",
          "PUT succeeded for " + input.key + " but ETag could not be resolved",
        );
      }
      return { etag: postHeadEtag };
    },
  };
}

export function assertAllowedOrigin(
  rawUrl: string,
  allowedOrigin = ALLOWED_ORIGIN,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ManualPdfError("INVALID_URL", "Invalid URL: " + rawUrl, {
      rawUrl,
    });
  }
  if (parsed.origin !== allowedOrigin) {
    throw new ManualPdfError(
      "ORIGIN_VIOLATION",
      "Origin violation: expected " +
        allowedOrigin +
        ", received " +
        parsed.origin,
      {
        expectedOrigin: allowedOrigin,
        actualOrigin: parsed.origin,
        href: parsed.href,
      },
    );
  }
  return parsed;
}

function assertStrongETag(etag: string, key: string): string {
  const trimmed = etag.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("W/") ||
    trimmed.startsWith("w/")
  ) {
    throw new ManualPdfError(
      "INVALID_ETAG",
      "Refusing weak or empty ETag for " + key,
      {
        key,
        etag,
      },
    );
  }
  return trimmed;
}

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

async function readBoundedBytes(
  res: FetchLikeResponse,
  maxBytes: number,
): Promise<Uint8Array> {
  const header = res.headers.get("content-length");
  if (header !== null) {
    const declared = Number(header);
    if (!Number.isFinite(declared) || declared < 0) {
      throw new ManualPdfError(
        "INVALID_CONTENT_LENGTH",
        "Invalid Content-Length: " + header,
      );
    }
    if (declared > maxBytes) {
      throw new ManualPdfError(
        "MAX_BYTES_EXCEEDED",
        "Response Content-Length " + declared + " exceeds ceiling " + maxBytes,
        { declared, maxBytes },
      );
    }
  }

  if (res.body === null) {
    const fallback = new Uint8Array(await res.arrayBuffer());
    if (fallback.byteLength > maxBytes) {
      throw new ManualPdfError(
        "MAX_BYTES_EXCEEDED",
        "Response body " + fallback.byteLength + " exceeds ceiling " + maxBytes,
        { byteLength: fallback.byteLength, maxBytes },
      );
    }
    return fallback;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("Response exceeded maxBytes ceiling");
        throw new ManualPdfError(
          "MAX_BYTES_EXCEEDED",
          "Response stream exceeded ceiling " + maxBytes + " bytes",
          { observedBytes: total, maxBytes },
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function validatePdfStructure(bytes: Uint8Array): {
  pdfVersion: string;
} {
  if (bytes.byteLength < 16) {
    throw new ManualPdfError("INVALID_PDF_HEADER", "PDF payload too small", {
      byteLength: bytes.byteLength,
    });
  }
  for (let i = 0; i < PDF_MAGIC.byteLength; i++) {
    if (bytes[i] !== PDF_MAGIC[i]) {
      throw new ManualPdfError(
        "INVALID_PDF_HEADER",
        "Missing %PDF- header signature",
      );
    }
  }
  const header = new TextDecoder("latin1").decode(bytes.subarray(0, 16));
  const version = header.match(/^%PDF-(\d+\.\d+)/);
  if (!version || !version[1]) {
    throw new ManualPdfError(
      "INVALID_PDF_HEADER",
      "Invalid PDF version header",
    );
  }

  const tail = new TextDecoder("latin1").decode(
    bytes.subarray(Math.max(0, bytes.byteLength - 4096)),
  );
  if (!tail.includes("%%EOF")) {
    throw new ManualPdfError("MISSING_PDF_EOF", "Truncated PDF: missing %%EOF");
  }
  const startxref = tail.match(/startxref\s+(\d+)\s+%%EOF/);
  if (!startxref || !startxref[1]) {
    throw new ManualPdfError(
      "MISSING_PDF_STARTXREF",
      "Missing startxref before %%EOF",
    );
  }
  const offset = Number(startxref[1]);
  if (!Number.isInteger(offset) || offset <= 0 || offset >= bytes.byteLength) {
    throw new ManualPdfError(
      "INVALID_PDF_STARTXREF",
      "startxref offset out of range: " + offset,
    );
  }
  const window = new TextDecoder("latin1").decode(
    bytes.subarray(offset, Math.min(bytes.byteLength, offset + 512)),
  );
  const classic = window.startsWith("xref");
  const xrefStream =
    /^\d+\s+\d+\s+obj\b/.test(window) && /\/Type\s*\/XRef\b/.test(window);
  if (!classic && !xrefStream) {
    throw new ManualPdfError(
      "INVALID_PDF_STARTXREF",
      "startxref offset does not point to xref table or /Type /XRef object",
      { offset },
    );
  }
  return { pdfVersion: version[1] };
}

async function fetchSameOriginWithRetry(
  doFetch: FetchLike,
  initialUrl: string,
  sleep: (ms: number) => Promise<void>,
): Promise<FetchLikeResponse> {
  assertAllowedOrigin(initialUrl);
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= TRANSIENT_BACKOFF_MS.length; attempt++) {
    let currentUrl = initialUrl;
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        assertAllowedOrigin(currentUrl);
        const res = await doFetch(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (res.url) assertAllowedOrigin(res.url);
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get("location");
          if (!location) {
            throw new ManualPdfError(
              "REDIRECT_MISSING_LOCATION",
              "HTTP " + res.status + " redirect missing Location",
            );
          }
          if (hop === MAX_REDIRECTS) {
            throw new ManualPdfError(
              "REDIRECT_LIMIT_EXCEEDED",
              "Too many redirects",
            );
          }
          const next = new URL(location, currentUrl);
          assertAllowedOrigin(next.href);
          currentUrl = next.href;
          continue;
        }
        if (
          isTransientStatus(res.status) &&
          attempt < TRANSIENT_BACKOFF_MS.length
        ) {
          lastError = new ManualPdfError(
            "HTTP_ERROR",
            "Transient HTTP " + res.status,
            { status: res.status },
          );
          break;
        }
        return res;
      }
    } catch (err) {
      lastError = err;
      if (
        err instanceof ManualPdfError &&
        (err.code === "ORIGIN_VIOLATION" ||
          err.code === "INVALID_URL" ||
          err.code === "REDIRECT_MISSING_LOCATION" ||
          err.code === "REDIRECT_LIMIT_EXCEEDED")
      ) {
        throw err;
      }
      if (attempt >= TRANSIENT_BACKOFF_MS.length) throw err;
    }
    await sleep(TRANSIENT_BACKOFF_MS[attempt] ?? 250);
  }
  throw lastError instanceof Error
    ? lastError
    : new ManualPdfError("FETCH_EXHAUSTED", formatError(lastError));
}

function parseVerifiedArtifact(
  res: FetchLikeResponse,
  bytes: Uint8Array,
  url: string,
  authMode: "unauthenticated" | "replay-session",
  expectedSha256: string | null,
): VerifiedPdfArtifact {
  if (!res.ok) {
    throw new ManualPdfError(
      "HTTP_ERROR",
      "HTTP " + res.status + " fetching " + url,
    );
  }
  const contentType = res.headers.get("content-type")?.trim() ?? "";
  if (!contentType.toLowerCase().includes("application/pdf")) {
    throw new ManualPdfError(
      "INVALID_CONTENT_TYPE",
      "Expected application/pdf, received " + (contentType || "missing"),
    );
  }
  const { pdfVersion } = validatePdfStructure(bytes);
  const digest = sha256Hex(bytes);
  if (expectedSha256 !== null && digest !== expectedSha256.toLowerCase()) {
    throw new ManualPdfError(
      "SHA256_MISMATCH",
      "SHA-256 mismatch: expected " +
        expectedSha256.toLowerCase() +
        ", received " +
        digest,
      { expectedSha256, actualSha256: digest },
    );
  }
  return {
    url,
    authMode,
    status: res.status,
    contentType,
    pdfVersion,
    byteLength: bytes.byteLength,
    sha256: digest,
    r2ChunkKey: "chunks/" + digest + ".bin",
    upstreamETag: res.headers.get("etag"),
    upstreamCacheControl: res.headers.get("cache-control"),
    bytes,
  };
}

export async function fetchVerifiedManualPdf(
  options: FetchManualOptions = {},
): Promise<VerifiedPdfArtifact> {
  const targetUrl = assertAllowedOrigin(options.url ?? MANUAL_URL).href;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PDF_BYTES;
  const expectedSha256 =
    options.expectedSha256 === undefined
      ? PINNED_MANUAL_SHA256
      : options.expectedSha256;
  const defaultDirectFetch: FetchLike = async (url, init) => {
    const res = await fetch(url, init ?? {});
    return {
      ok: res.ok,
      status: res.status,
      url: res.url,
      headers: res.headers,
      body: res.body as ReadableStream<Uint8Array> | null,
      arrayBuffer: () => res.arrayBuffer(),
    };
  };
  const directFetch = options.directFetch ?? defaultDirectFetch;
  const createTransport =
    options.createReplayTransport ?? (() => createF402ReplayTransport());
  const sleep = options.sleep ?? defaultSleep;

  let directError: unknown = null;
  try {
    const directRes = await fetchSameOriginWithRetry(
      directFetch,
      targetUrl,
      sleep,
    );
    const directBytes = await readBoundedBytes(directRes, maxBytes);
    return parseVerifiedArtifact(
      directRes,
      directBytes,
      targetUrl,
      "unauthenticated",
      expectedSha256,
    );
  } catch (err) {
    directError = err;
    if (
      err instanceof ManualPdfError &&
      (err.code === "ORIGIN_VIOLATION" || err.code === "INVALID_URL")
    ) {
      throw err;
    }
  }

  const transport = await createTransport();
  try {
    const replayFetch: FetchLike = (url, init) => {
      assertAllowedOrigin(url);
      return transport.fetch(url, init ?? {});
    };
    const replayRes = await fetchSameOriginWithRetry(
      replayFetch,
      targetUrl,
      sleep,
    );
    const replayBytes = await readBoundedBytes(replayRes, maxBytes);
    return parseVerifiedArtifact(
      replayRes,
      replayBytes,
      targetUrl,
      "replay-session",
      expectedSha256,
    );
  } catch (err) {
    const directCode = extractErrorCode(directError);
    const replayCode = extractErrorCode(err);
    throw new ManualPdfError(
      "FETCH_EXHAUSTED",
      "Manual PDF fetch failed (direct [" +
        directCode +
        "]: " +
        formatError(directError) +
        "; replay [" +
        replayCode +
        "]: " +
        formatError(err) +
        ")",
      {
        directCode,
        directMessage: formatError(directError),
        replayCode,
        replayMessage: formatError(err),
      },
    );
  } finally {
    await transport.close?.();
  }
}

async function withR2Retry<T>(
  opName: string,
  fn: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= TRANSIENT_BACKOFF_MS.length; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (
        err instanceof R2PreconditionFailedError ||
        err instanceof ManualPdfError
      )
        throw err;
      lastError = err;
      if (attempt >= TRANSIENT_BACKOFF_MS.length) break;
      await sleep(TRANSIENT_BACKOFF_MS[attempt] ?? 250);
    }
  }
  throw new ManualPdfError(
    "R2_WRITE_FAILED",
    opName + " failed after retries: " + formatError(lastError),
  );
}

function manifestIdentityMatches(
  value: unknown,
  artifact: VerifiedPdfArtifact,
  generationKey: string,
): value is ManualAgentManifestV1 {
  if (!isRecord(value)) return false;
  return (
    value.schemaVersion === 1 &&
    value.kind === "f402-manual-agent" &&
    value.sourceUrl === artifact.url &&
    value.authMode === artifact.authMode &&
    value.pdfVersion === artifact.pdfVersion &&
    value.sha256 === artifact.sha256 &&
    value.byteLength === artifact.byteLength &&
    value.chunkKey === artifact.r2ChunkKey &&
    value.generationKey === generationKey &&
    typeof value.writeId === "string" &&
    value.writeId.length > 0
  );
}

function manifestPayloadWithoutSignature(
  manifest: ManualAgentManifestV1,
): Uint8Array {
  const { signature: _signature, ...unsigned } = manifest;
  return new TextEncoder().encode(JSON.stringify(unsigned));
}

async function signManifest(
  manifest: ManualAgentManifestV1,
  signer: ManifestSigner | undefined,
): Promise<ManualAgentManifestV1> {
  if (signer === undefined) return manifest;
  const value = await signer.sign(manifestPayloadWithoutSignature(manifest));
  return {
    ...manifest,
    signature: { algorithm: "hmac-sha256", keyId: signer.keyId, value },
  };
}

async function manifestSignatureValid(
  manifest: ManualAgentManifestV1,
  signer: ManifestSigner | undefined,
): Promise<boolean> {
  if (signer === undefined) return manifest.signature === undefined;
  assertSignerVerifiable(
    signer,
    "ManifestSigner.verify is required for signature verification",
  );
  if (manifest.signature === undefined) return false;
  if (
    manifest.signature.algorithm !== "hmac-sha256" ||
    manifest.signature.keyId !== signer.keyId
  ) {
    return false;
  }
  return await signer.verify(
    manifestPayloadWithoutSignature(manifest),
    manifest.signature.value,
  );
}

function isManualAgentManifest(value: unknown): value is ManualAgentManifestV1 {
  if (!isRecord(value)) return false;
  if (
    value.schemaVersion !== 1 ||
    value.kind !== "f402-manual-agent" ||
    typeof value.generatedAt !== "string" ||
    typeof value.sourceUrl !== "string" ||
    (value.authMode !== "unauthenticated" &&
      value.authMode !== "replay-session") ||
    typeof value.pdfVersion !== "string" ||
    typeof value.sha256 !== "string" ||
    typeof value.byteLength !== "number" ||
    typeof value.chunkKey !== "string" ||
    typeof value.generationKey !== "string" ||
    typeof value.writeId !== "string"
  ) {
    return false;
  }
  if (value.signature !== undefined) {
    if (
      !isRecord(value.signature) ||
      value.signature.algorithm !== "hmac-sha256" ||
      typeof value.signature.keyId !== "string" ||
      typeof value.signature.value !== "string"
    ) {
      return false;
    }
  }
  return true;
}

function lineageShapeValid(
  value: unknown,
  allowLegacyMissing: boolean,
): boolean {
  if (!isRecord(value)) return false;
  const hasKey = "previousGenerationKey" in value;
  const hasSha = "previousSha256" in value;
  if (!hasKey && !hasSha && allowLegacyMissing) return true;
  return (
    (value.previousGenerationKey === null ||
      typeof value.previousGenerationKey === "string") &&
    (value.previousSha256 === null || typeof value.previousSha256 === "string")
  );
}

function lineageFieldsMatch(
  value: unknown,
  expected: Pick<
    ManualAgentManifestV1,
    "previousGenerationKey" | "previousSha256"
  >,
  allowLegacyMissing: boolean,
): boolean {
  if (!isRecord(value)) return false;
  const hasKey = "previousGenerationKey" in value;
  const hasSha = "previousSha256" in value;
  if (!hasKey && !hasSha && allowLegacyMissing) return true;
  return (
    value.previousGenerationKey === expected.previousGenerationKey &&
    value.previousSha256 === expected.previousSha256
  );
}

/**
 * A generation object is the same manifest payload that latest holds, so its
 * predecessor must equal latest's predecessor exactly. Legacy generation
 * objects may omit lineage entirely, but only when latest records no
 * predecessor; otherwise the chain's first link would be unverifiable.
 */
function generationLineageMatches(
  generation: unknown,
  latest: ManualAgentManifestV1,
): boolean {
  return lineageFieldsMatch(
    generation,
    latest,
    latest.previousGenerationKey === null,
  );
}

async function readLineageManifest(
  r2: ManualArtifactR2Client,
  key: string,
  sleep: (ms: number) => Promise<void>,
): Promise<ManualAgentManifestV1 | null> {
  const object = await withR2Retry(
    "R2 lineage read " + key,
    () => r2.getObject(key),
    sleep,
  );
  if (object === null) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(object.body));
    return isManualAgentManifest(parsed) ? parsed : null;
  } catch {
    // ignore: malformed generation manifest JSON returns null so lineage fails closed
    return null;
  }
}

async function verifyLineageChain(
  r2: ManualArtifactR2Client,
  manifest: ManualAgentManifestV1,
  signer: ManifestSigner | undefined,
  sleep: (ms: number) => Promise<void>,
  visited: Set<string> = new Set(),
): Promise<boolean> {
  const key = manifest.previousGenerationKey;
  const sha = manifest.previousSha256;
  if (key === null || sha === null) return key === null && sha === null;
  if (key.length === 0 || visited.has(key) || visited.size >= 64) return false;
  visited.add(key);

  const previous = await readLineageManifest(r2, key, sleep);
  if (previous === null) return false;
  if (previous.generationKey !== key || previous.sha256 !== sha) return false;

  // A rotated key cannot verify generations signed by the prior key. Verify the
  // signature only when this verifier owns the same key ID; otherwise the
  // content/key linkage above is still checked.
  if (
    previous.signature !== undefined &&
    previous.signature.keyId === signer?.keyId &&
    !(await manifestSignatureValid(previous, signer))
  ) {
    return false;
  }

  return verifyLineageChain(r2, previous, signer, sleep, visited);
}

async function ensureGenerationObject(
  r2: ManualArtifactR2Client,
  artifact: VerifiedPdfArtifact,
  manifest: ManualAgentManifestV1,
  generationKey: string,
  signer: ManifestSigner | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<GenerationResult["generationWriteStatus"]> {
  let status: GenerationResult["generationWriteStatus"] = "created";
  try {
    await withR2Retry(
      "R2 generation PUT " + generationKey,
      () =>
        r2.putObject({
          key: generationKey,
          body: JSON.stringify(manifest, null, 2),
          contentType: "application/json",
          ifNoneMatch: "*",
          metadata: { sha256: artifact.sha256, "write-id": manifest.writeId },
        }),
      sleep,
    );
  } catch (err) {
    if (err instanceof R2PreconditionFailedError) status = "already-present";
    else throw err;
  }

  const readback = await withR2Retry(
    "R2 generation readback " + generationKey,
    () => r2.getObject(generationKey),
    sleep,
  );
  if (readback === null) {
    throw new ManualPdfError(
      "MANIFEST_READBACK_MISSING",
      "Generation readback returned null for " + generationKey,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(readback.body));
  } catch {
    throw new ManualPdfError(
      "MANIFEST_READBACK_INVALID",
      "Generation readback invalid JSON at " + generationKey,
    );
  }
  const generationLineageOk =
    status === "created"
      ? lineageFieldsMatch(parsed, manifest, false)
      : lineageShapeValid(parsed, true);
  if (
    !manifestIdentityMatches(parsed, artifact, generationKey) ||
    !generationLineageOk
  ) {
    throw new ManualPdfError(
      "MANIFEST_READBACK_INVALID",
      "Generation readback verification failed at " + generationKey,
    );
  }
  if (!(await manifestSignatureValid(parsed, signer))) {
    throw new ManualPdfError(
      "MANIFEST_READBACK_INVALID",
      "Generation signature verification failed at " + generationKey,
    );
  }
  return status;
}

export async function publishManualArtifactToR2(
  r2: ManualArtifactR2Client,
  artifact: VerifiedPdfArtifact,
  options: PublishManualOptions = {},
): Promise<PublishResult> {
  const manifestKey = options.manifestKey ?? MANIFEST_KEY;
  const now = options.now ?? (() => new Date());
  const writeId = options.writeId ?? randomWriteId();
  const sleep = options.sleep ?? defaultSleep;
  const signer = options.signer;
  if (signer !== undefined) {
    assertSignerVerifiable(
      signer,
      "ManifestSigner.verify is required before any R2 write",
    );
  }
  const generationKey = manifestGenerationKey(artifact.sha256, signer?.keyId);
  let chunkWriteStatus: "created" | "already-present" = "created";

  // Read latest before any write. An unsigned publisher must fail closed
  // rather than replace a latest manifest the previous publisher signed, and
  // the guard has to run before the chunk/generation/latest writes it would
  // otherwise leave behind.
  const currentHead = await withR2Retry(
    "R2 manifest HEAD " + manifestKey,
    () => r2.headObject(manifestKey),
    sleep,
  );

  let strongCurrentETag: string | null = null;
  let parsedExisting: unknown = null;
  if (currentHead !== null) {
    strongCurrentETag = assertStrongETag(currentHead.etag, manifestKey);
    const existingObject = await withR2Retry(
      "R2 manifest read " + manifestKey,
      () => r2.getObject(manifestKey),
      sleep,
    );
    if (existingObject !== null) {
      try {
        parsedExisting = JSON.parse(
          new TextDecoder().decode(existingObject.body),
        );
      } catch {
        parsedExisting = null;
      }
    }
  }

  if (currentHead !== null && !isRecord(parsedExisting)) {
    throw new ManualPdfError(
      "MANIFEST_READBACK_INVALID",
      "Existing latest manifest at " +
        manifestKey +
        " is not a JSON object; refusing to replace it (repair or remove it explicitly)",
      { manifestKey },
    );
  }

  if (
    signer === undefined &&
    isRecord(parsedExisting) &&
    parsedExisting.signature !== undefined
  ) {
    const existingSignature = parsedExisting.signature;
    const keyId =
      isRecord(existingSignature) && typeof existingSignature.keyId === "string"
        ? existingSignature.keyId
        : null;
    throw new ManualPdfError(
      "CLI_USAGE_ERROR",
      "Refusing unsigned publish: existing " +
        manifestKey +
        " manifest is signed" +
        (keyId === null ? "" : " (keyId " + keyId + ")") +
        "; configure a manifest signer before publishing",
      { manifestKey, keyId },
    );
  }

  try {
    await withR2Retry(
      "R2 chunk PUT " + artifact.r2ChunkKey,
      () =>
        r2.putObject({
          key: artifact.r2ChunkKey,
          body: artifact.bytes,
          contentType: "application/pdf",
          ifNoneMatch: "*",
          metadata: { sha256: artifact.sha256, "write-id": writeId },
        }),
      sleep,
    );
  } catch (err) {
    if (err instanceof R2PreconditionFailedError)
      chunkWriteStatus = "already-present";
    else throw err;
  }

  const readback = await withR2Retry(
    "R2 chunk readback " + artifact.r2ChunkKey,
    () => r2.getObject(artifact.r2ChunkKey),
    sleep,
  );
  if (readback === null) {
    throw new ManualPdfError(
      "CHUNK_READBACK_MISSING",
      "Chunk readback returned null for " + artifact.r2ChunkKey,
    );
  }
  const readbackDigest = sha256Hex(readback.body);
  if (
    readback.body.byteLength !== artifact.byteLength ||
    readbackDigest !== artifact.sha256
  ) {
    throw new ManualPdfError(
      "CHUNK_READBACK_MISMATCH",
      "Chunk readback integrity mismatch for " + artifact.r2ChunkKey,
      { expectedSha256: artifact.sha256, actualSha256: readbackDigest },
    );
  }

  const previousGenerationKey =
    isRecord(parsedExisting) &&
    typeof parsedExisting.generationKey === "string" &&
    parsedExisting.generationKey !== generationKey
      ? parsedExisting.generationKey
      : null;
  const previousSha256 =
    isRecord(parsedExisting) &&
    typeof parsedExisting.sha256 === "string" &&
    previousGenerationKey !== null
      ? parsedExisting.sha256
      : null;

  const unsignedManifest: ManualAgentManifestV1 = {
    schemaVersion: 1,
    kind: "f402-manual-agent",
    generatedAt: now().toISOString(),
    sourceUrl: artifact.url,
    authMode: artifact.authMode,
    pdfVersion: artifact.pdfVersion,
    sha256: artifact.sha256,
    byteLength: artifact.byteLength,
    chunkKey: artifact.r2ChunkKey,
    generationKey,
    previousGenerationKey,
    previousSha256,
    upstreamETag: artifact.upstreamETag,
    upstreamCacheControl: artifact.upstreamCacheControl,
    bunVersion: Bun.version,
    bunRevision: Bun.revision,
    writeId,
  };
  const manifest = await signManifest(unsignedManifest, signer);
  const generationWriteStatus = await ensureGenerationObject(
    r2,
    artifact,
    manifest,
    generationKey,
    signer,
    sleep,
  );

  const manifestWriteStatus: ManifestWriteStatus =
    currentHead === null ? "created" : "updated";

  if (
    isRecord(parsedExisting) &&
    manifestIdentityMatches(parsedExisting, artifact, generationKey) &&
    "previousGenerationKey" in parsedExisting &&
    "previousSha256" in parsedExisting &&
    (parsedExisting.previousGenerationKey === null ||
      typeof parsedExisting.previousGenerationKey === "string") &&
    (parsedExisting.previousSha256 === null ||
      typeof parsedExisting.previousSha256 === "string") &&
    (await manifestSignatureValid(parsedExisting, signer))
  ) {
    return {
      chunkKey: artifact.r2ChunkKey,
      chunkWriteStatus,
      manifestKey,
      manifestWriteStatus: "unchanged",
      manifestETag: strongCurrentETag ?? "",
      writeId: parsedExisting.writeId,
      generationKey,
      generationWriteStatus,
      manifest: parsedExisting,
    };
  }

  const manifestJson = JSON.stringify(manifest, null, 2);
  let putResult: ManualR2PutResult;
  try {
    putResult = await withR2Retry(
      "R2 manifest CAS PUT " + manifestKey,
      () => {
        if (strongCurrentETag !== null) {
          return r2.putObject({
            key: manifestKey,
            body: manifestJson,
            contentType: "application/json",
            ifMatch: strongCurrentETag,
            metadata: { sha256: artifact.sha256, "write-id": writeId },
          });
        }
        return r2.putObject({
          key: manifestKey,
          body: manifestJson,
          contentType: "application/json",
          ifNoneMatch: "*",
          metadata: { sha256: artifact.sha256, "write-id": writeId },
        });
      },
      sleep,
    );
  } catch (err) {
    if (err instanceof R2PreconditionFailedError) {
      throw new ManualPdfError(
        "MANIFEST_CAS_CONFLICT",
        "CAS conflict promoting " + manifestKey + "; aborting with 0 rebases",
        { manifestKey },
      );
    }
    throw err;
  }

  const manifestReadback = await withR2Retry(
    "R2 manifest readback " + manifestKey,
    () => r2.getObject(manifestKey),
    sleep,
  );
  if (manifestReadback === null) {
    throw new ManualPdfError(
      "MANIFEST_READBACK_MISSING",
      "Manifest readback missing",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(manifestReadback.body));
  } catch {
    throw new ManualPdfError(
      "MANIFEST_READBACK_INVALID",
      "Manifest readback invalid JSON",
    );
  }
  if (
    !manifestIdentityMatches(parsed, artifact, generationKey) ||
    !lineageFieldsMatch(parsed, manifest, false)
  ) {
    throw new ManualPdfError(
      "MANIFEST_READBACK_INVALID",
      "Manifest readback verification failed",
    );
  }
  if (!(await manifestSignatureValid(parsed, signer))) {
    throw new ManualPdfError(
      "MANIFEST_READBACK_INVALID",
      "Manifest signature verification failed",
    );
  }

  return {
    chunkKey: artifact.r2ChunkKey,
    chunkWriteStatus,
    manifestKey,
    manifestWriteStatus,
    manifestETag: putResult.etag,
    writeId,
    generationKey,
    generationWriteStatus,
    manifest: parsed,
  };
}

async function verifyPublicLineage(
  manifest: ManualAgentManifestV1,
  readKey: (
    key: string,
  ) => Promise<{ bytes: Uint8Array | null; status: number | null }>,
  signer: ManifestSigner | undefined,
  visited: Set<string> = new Set(),
): Promise<boolean> {
  const key = manifest.previousGenerationKey;
  const sha = manifest.previousSha256;
  if (key === null || sha === null) return key === null && sha === null;
  if (key.length === 0 || visited.has(key) || visited.size >= 64) return false;
  visited.add(key);
  const previousRead = await readKey(key);
  if (previousRead.bytes === null) return false;
  let previous: ManualAgentManifestV1;
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder().decode(previousRead.bytes),
    );
    if (!isManualAgentManifest(parsed)) return false;
    previous = parsed;
  } catch {
    // ignore: malformed public generation manifest JSON fails lineage verification
    return false;
  }
  if (previous.generationKey !== key || previous.sha256 !== sha) return false;
  if (
    previous.signature !== undefined &&
    previous.signature.keyId === signer?.keyId &&
    !(await manifestSignatureValid(previous, signer))
  ) {
    return false;
  }
  return verifyPublicLineage(previous, readKey, signer, visited);
}

export async function verifyPublicArtifacts(
  artifact: VerifiedPdfArtifact,
  options: PublicVerifyOptions,
): Promise<PublicVerifyResult> {
  const publicBase = options.publicBase.replace(/\/+$/, "");
  const fetchPublic = options.fetchPublic ?? fetch;
  const signer = options.signer;
  if (signer !== undefined) {
    assertSignerVerifiable(
      signer,
      "ManifestSigner.verify is required for public verification",
    );
  }
  const readKey = async (
    key: string,
  ): Promise<{ bytes: Uint8Array | null; status: number | null }> => {
    try {
      const res = await fetchPublic(publicBase + "/" + key, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        ...(options.headers === undefined ? {} : { headers: options.headers }),
      });
      if (!res.ok) return { bytes: null, status: res.status };
      const bytes = new Uint8Array(await res.arrayBuffer());
      return {
        bytes: bytes.byteLength <= DEFAULT_MAX_PDF_BYTES ? bytes : null,
        status: res.status,
      };
    } catch {
      // ignore: network/timeout failure surfaces as null bytes + null status to caller
      return { bytes: null, status: null };
    }
  };

  const chunkRead = await readKey(artifact.r2ChunkKey);
  const chunkBytes = chunkRead.bytes;
  const chunkMatches =
    chunkBytes !== null &&
    chunkBytes.byteLength === artifact.byteLength &&
    sha256Hex(chunkBytes) === artifact.sha256;

  const manifestRead = await readKey(MANIFEST_KEY);
  const manifestBytes = manifestRead.bytes;
  let generationKey = manifestGenerationKey(artifact.sha256);
  let manifestMatches = false;
  let manifest: ManualAgentManifestV1 | null = null;
  if (manifestBytes !== null) {
    try {
      const parsed: unknown = JSON.parse(
        new TextDecoder().decode(manifestBytes),
      );
      if (isRecord(parsed) && typeof parsed.generationKey === "string") {
        generationKey = parsed.generationKey;
      }
      if (
        manifestIdentityMatches(parsed, artifact, generationKey) &&
        "previousGenerationKey" in parsed &&
        "previousSha256" in parsed &&
        (parsed.previousGenerationKey === null ||
          typeof parsed.previousGenerationKey === "string") &&
        (parsed.previousSha256 === null ||
          typeof parsed.previousSha256 === "string") &&
        (await manifestSignatureValid(parsed, signer))
      ) {
        manifestMatches = true;
        manifest = parsed;
      }
    } catch {
      manifestMatches = false;
    }
  }

  const generationRead = await readKey(generationKey);
  const generationBytes = generationRead.bytes;
  let generationMatches = false;
  if (generationBytes !== null) {
    try {
      const parsed: unknown = JSON.parse(
        new TextDecoder().decode(generationBytes),
      );
      generationMatches =
        manifestIdentityMatches(parsed, artifact, generationKey) &&
        (manifest === null || generationLineageMatches(parsed, manifest)) &&
        (await manifestSignatureValid(parsed, signer));
    } catch {
      generationMatches = false;
    }
  }

  const lineageMatches =
    manifest !== null
      ? await verifyPublicLineage(manifest, readKey, signer)
      : false;

  const statuses = [
    chunkRead.status,
    manifestRead.status,
    generationRead.status,
  ];
  const ok =
    chunkMatches && manifestMatches && generationMatches && lineageMatches;
  // All three objects were readable, so a failed comparison is a content or
  // lineage mismatch rather than an HTTP/access failure.
  const access: PublicAccessState = ok
    ? "ok"
    : statuses.every((status) => status === 401)
      ? "public_access_disabled"
      : statuses.some((status) => status === 404)
        ? "object_missing"
        : statuses.every((status) => status === null)
          ? "network_error"
          : statuses.every((status) => status === 200)
            ? "lineage_mismatch"
            : "http_error";

  return {
    publicBase,
    chunkStatus: chunkRead.status,
    manifestStatus: manifestRead.status,
    generationStatus: generationRead.status,
    access,
    chunkMatches,
    manifestMatches,
    generationMatches,
    lineageMatches,
    ok,
  };
}

export function createHmacManifestSigner(
  secret: string,
  keyId = "env-hmac",
): ManifestSigner {
  if (secret.length < 16) {
    throw new ManualPdfError(
      "CLI_USAGE_ERROR",
      "Manifest signing key must be at least 16 characters",
    );
  }
  const compute = (payload: Uint8Array): string =>
    new Bun.CryptoHasher("sha256", secret).update(payload).digest("base64");
  return {
    keyId,
    sign: (payload) => compute(payload),
    verify: (payload, signature) => {
      const expected = compute(payload);
      if (expected.length !== signature.length) return false;
      let diff = 0;
      for (let i = 0; i < expected.length; i++) {
        diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
      }
      return diff === 0;
    },
  };
}

export function manifestSignerFromEnv(
  env: Record<string, string | undefined> = Bun.env,
): ManifestSigner | undefined {
  const secret = env.F402_MANUAL_MANIFEST_HMAC_KEY?.trim();
  if (secret === undefined || secret.length === 0) return undefined;
  const keyId = env.F402_MANUAL_MANIFEST_KEY_ID?.trim() || "env-hmac";
  return createHmacManifestSigner(secret, keyId);
}

export function publicAccessHeadersFromEnv(
  env: Record<string, string | undefined> = Bun.env,
): Record<string, string> | undefined {
  const id =
    env.F402_PUBLIC_ACCESS_CLIENT_ID?.trim() ?? env.CF_ACCESS_CLIENT_ID?.trim();
  const secret =
    env.F402_PUBLIC_ACCESS_CLIENT_SECRET?.trim() ??
    env.CF_ACCESS_CLIENT_SECRET?.trim();
  if (!id || !secret) return undefined;
  return {
    "CF-Access-Client-Id": id,
    "CF-Access-Client-Secret": secret,
  };
}

export function parseCliArgs(argv: readonly string[]): {
  mode: CliMode;
  expectedSha256: string | null | undefined;
  maxBytes: number | undefined;
  publicVerify: boolean;
} {
  let explicitMode: Exclude<CliMode, "dry-run"> | null = null;
  let expectedSha256: string | null | undefined;
  let maxBytes: number | undefined;
  let publicVerify = false;
  const selectMode = (next: Exclude<CliMode, "dry-run">): void => {
    if (explicitMode !== null && explicitMode !== next) {
      throw new ManualPdfError(
        "CLI_USAGE_ERROR",
        "Modes are mutually exclusive (already selected --" +
          explicitMode +
          ")",
      );
    }
    explicitMode = next;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--sync-r2") {
      selectMode("sync-r2");
    } else if (arg === "--preflight") {
      selectMode("preflight");
    } else if (arg === "--verify") {
      selectMode("verify");
    } else if (arg === "--help" || arg === "-h") {
      selectMode("help");
    } else if (arg === "--dry-run") {
      // default; accepted explicitly for agent-friendly symmetry
    } else if (arg === "--no-sha-pin") {
      expectedSha256 = null;
    } else if (arg === "--expected-sha256") {
      const next = argv[++i];
      if (!next || !/^[a-f0-9]{64}$/i.test(next)) {
        throw new ManualPdfError(
          "CLI_USAGE_ERROR",
          "--expected-sha256 requires 64 hex chars",
        );
      }
      expectedSha256 = next.toLowerCase();
    } else if (arg === "--public") {
      publicVerify = true;
    } else if (arg === "--max-bytes") {
      const next = Number(argv[++i]);
      if (!Number.isInteger(next) || next <= 0) {
        throw new ManualPdfError(
          "CLI_USAGE_ERROR",
          "--max-bytes requires a positive integer",
        );
      }
      maxBytes = next;
    } else {
      throw new ManualPdfError("CLI_USAGE_ERROR", "Unknown flag: " + arg);
    }
  }
  const resolvedMode: CliMode =
    (explicitMode as Exclude<CliMode, "dry-run"> | null) ?? "dry-run";
  if (publicVerify && resolvedMode !== "verify") {
    throw new ManualPdfError("CLI_USAGE_ERROR", "--public requires --verify");
  }
  return { mode: resolvedMode, expectedSha256, maxBytes, publicVerify };
}

async function resolveR2Client(
  deps: CliRunDeps,
): Promise<R2S3ClientLike | null> {
  if (deps.createR2Client !== undefined) return await deps.createR2Client();
  return await R2S3Client.fromEnvOrSecrets();
}

export async function runManualPdfCli(
  argv: readonly string[],
  deps: CliRunDeps = {},
): Promise<void> {
  const cli = parseCliArgs(argv);
  const writeStdout = deps.writeStdout ?? ((text: string) => console.log(text));
  const env = deps.env ?? Bun.env;
  const signer = deps.publishOptions?.signer ?? manifestSignerFromEnv(env);

  if (cli.mode === "help") {
    writeStdout(CLI_HELP);
    return;
  }

  if (cli.mode === "preflight") {
    const client = await resolveR2Client(deps);
    if (client === null) {
      throw new ManualPdfError(
        "R2_WRITE_FAILED",
        "R2 credentials unavailable (R2_* env vars and Bun.secrets both empty)",
      );
    }
    const manifestETag = await client.headEtag(MANIFEST_KEY);
    const dnsStats = deps.dnsStats ?? (() => Bun.dns.getCacheStats());
    writeStdout(
      JSON.stringify(
        {
          mode: "preflight",
          ok: true,
          bucket: client.bucket ?? null,
          manifestKey: MANIFEST_KEY,
          manifestETag,
          dns: dnsStats(),
          writes: 0,
        },
        null,
        2,
      ),
    );
    return;
  }

  const artifact = await fetchVerifiedManualPdf({
    ...deps.fetchOptions,
    ...(cli.expectedSha256 === undefined
      ? {}
      : { expectedSha256: cli.expectedSha256 }),
    ...(cli.maxBytes === undefined ? {} : { maxBytes: cli.maxBytes }),
  });

  const { bytes: _omitRawBytes, ...summary } = artifact;
  if (cli.mode === "dry-run") {
    writeStdout(
      JSON.stringify({ mode: "dry-run", artifact: summary }, null, 2),
    );
    return;
  }

  const rawR2Client = await resolveR2Client(deps);
  if (rawR2Client === null) {
    throw new ManualPdfError(
      "R2_WRITE_FAILED",
      "R2 credentials unavailable (R2_* env vars and Bun.secrets both empty)",
    );
  }

  const r2 = adaptR2S3Client(rawR2Client);

  if (cli.mode === "verify") {
    if (signer !== undefined) {
      assertSignerVerifiable(
        signer,
        "ManifestSigner.verify is required for --verify",
      );
    }
    let generationKey = manifestGenerationKey(artifact.sha256, signer?.keyId);
    const chunk = await r2.getObject(artifact.r2ChunkKey);
    const manifestObject = await r2.getObject(MANIFEST_KEY);
    const chunkMatches =
      chunk !== null &&
      chunk.body.byteLength === artifact.byteLength &&
      sha256Hex(chunk.body) === artifact.sha256;
    let manifest: ManualAgentManifestV1 | null = null;
    let manifestMatches = false;
    if (manifestObject !== null) {
      try {
        const parsed: unknown = JSON.parse(
          new TextDecoder().decode(manifestObject.body),
        );
        if (
          isRecord(parsed) &&
          typeof parsed.generationKey === "string" &&
          parsed.generationKey.startsWith(MANIFEST_GENERATIONS_PREFIX)
        ) {
          generationKey = parsed.generationKey;
        }
        if (
          manifestIdentityMatches(parsed, artifact, generationKey) &&
          "previousGenerationKey" in parsed &&
          "previousSha256" in parsed &&
          (parsed.previousGenerationKey === null ||
            typeof parsed.previousGenerationKey === "string") &&
          (parsed.previousSha256 === null ||
            typeof parsed.previousSha256 === "string")
        ) {
          manifest = parsed;
          manifestMatches = await manifestSignatureValid(parsed, signer);
        }
      } catch {
        manifest = null;
      }
    }
    const generationObject = await r2.getObject(generationKey);
    let generationMatches = false;
    if (generationObject !== null) {
      try {
        const parsed: unknown = JSON.parse(
          new TextDecoder().decode(generationObject.body),
        );
        generationMatches =
          manifestIdentityMatches(parsed, artifact, generationKey) &&
          (manifest === null || generationLineageMatches(parsed, manifest)) &&
          (await manifestSignatureValid(parsed, signer));
      } catch {
        generationMatches = false;
      }
    }

    const lineageMatches =
      manifest !== null
        ? await verifyLineageChain(
            r2,
            manifest,
            signer,
            deps.publishOptions?.sleep ?? defaultSleep,
          )
        : false;

    let publicResult: PublicVerifyResult | null = null;
    if (cli.publicVerify) {
      const publicBase = deps.publicBase ?? rawR2Client.publicBase;
      if (publicBase === undefined || publicBase.length === 0) {
        throw new ManualPdfError(
          "CLI_USAGE_ERROR",
          "--public requires R2_PUBLIC_URL or a client publicBase",
        );
      }
      const publicHeaders =
        deps.publicHeaders ?? publicAccessHeadersFromEnv(env);
      publicResult = await verifyPublicArtifacts(artifact, {
        publicBase,
        ...(deps.fetchPublic === undefined
          ? {}
          : { fetchPublic: deps.fetchPublic }),
        ...(publicHeaders === undefined ? {} : { headers: publicHeaders }),
        ...(signer === undefined ? {} : { signer }),
      });
    }

    const ok =
      chunkMatches &&
      manifestMatches &&
      generationMatches &&
      lineageMatches &&
      (publicResult === null || publicResult.ok);
    writeStdout(
      JSON.stringify(
        {
          mode: "verify",
          ok,
          bucket: rawR2Client.bucket ?? null,
          artifact: summary,
          remote: {
            chunkKey: artifact.r2ChunkKey,
            chunkMatches,
            manifestKey: MANIFEST_KEY,
            manifestMatches,
            manifestSha256: manifest !== null ? manifest.sha256 : null,
            generationKey,
            generationMatches,
            lineageMatches,
          },
          ...(publicResult === null ? {} : { public: publicResult }),
          writes: 0,
        },
        null,
        2,
      ),
    );
    if (!ok) {
      if (publicResult?.access === "public_access_disabled") {
        throw new ManualPdfError(
          "PUBLIC_ACCESS_DISABLED",
          "Public R2 access is disabled: all keys returned 401. This is expected for the private sportsdesk-ops-reports bucket (SEC-2a); r2.dev is intentionally off. Use authenticated S3 verification, or set R2_PUBLIC_URL to a public custom domain behind WAF/Access.",
          { publicBase: publicResult.publicBase, public: publicResult },
        );
      }
      throw new ManualPdfError(
        chunkMatches ? "MANIFEST_READBACK_INVALID" : "CHUNK_READBACK_MISMATCH",
        lineageMatches
          ? "Remote R2 state does not match the fetched artifact"
          : "R2 publication lineage chain is missing or inconsistent",
      );
    }
    return;
  }

  const publish = await publishManualArtifactToR2(r2, artifact, {
    ...deps.publishOptions,
    ...(signer === undefined ? {} : { signer }),
  });
  writeStdout(
    JSON.stringify({ mode: "published", artifact: summary, publish }, null, 2),
  );
}

if (import.meta.main) {
  await runManualPdfCli(Bun.argv.slice(2));
}
