import {
  R2ManifestCasError,
  normalizeStrongETag,
} from "../../../lib/r2_manifest_cas";
import {
  R2PreconditionFailedError,
  type R2GetObjectResult,
} from "../../../lib/r2_s3_client";
import {
  EVIDENCE_BUNDLE_WIRE_VERSION,
  assertSupportedManifestWireVersion,
  normalizeAsciiArchivePath,
  sha256Hex,
  type EvidenceArchiveInputEntry,
  type EvidenceCustomerId,
  type EvidenceRecordId,
} from "./evidence_archive";
import type {
  EvidenceRouteDeps,
  ValidatedEvidenceUpload,
} from "../routes/evidence_routes";

export const ERR_R2_EVIDENCE_CHUNK_DIGEST_MISMATCH =
  "ERR_R2_EVIDENCE_CHUNK_DIGEST_MISMATCH";
export const ERR_R2_EVIDENCE_MANIFEST_CORRUPT =
  "ERR_R2_EVIDENCE_MANIFEST_CORRUPT";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_ENCODER = new TextEncoder();

export type EvidenceChunkRef = {
  readonly chunkKey: string;
  readonly sha256: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly originalFilename: string;
  readonly idempotentHit: boolean;
};

export type CustomerEvidenceRecord = {
  readonly recordId: EvidenceRecordId;
  readonly customerId: EvidenceCustomerId;
  readonly idempotencyKey?: string;
  readonly uploadedAtUtc: string;
  readonly notes: Readonly<Record<string, string>>;
  readonly files: readonly Omit<EvidenceChunkRef, "idempotentHit">[];
};

export type CustomerEvidenceCasManifest = {
  readonly wireVersion: typeof EVIDENCE_BUNDLE_WIRE_VERSION;
  readonly customerId: EvidenceCustomerId;
  readonly generation: number;
  readonly updatedAtUtc: string;
  readonly merkleRootSha256: string;
  readonly records: readonly CustomerEvidenceRecord[];
};

/**
 * Minimal SigV4 R2 client surface satisfied by `R2S3Client` (`lib/r2_s3_client.ts`).
 */
export type SigV4EvidenceR2Client = {
  writeWithMetadata(
    key: string,
    data: Uint8Array | string,
    options?: {
      readonly type?: string;
      readonly cacheControl?: string;
      readonly metadata?: Readonly<Record<string, string>>;
      readonly ifMatch?: string;
      readonly ifNoneMatch?: string;
      readonly retry?: number;
      readonly retryDelayMs?: number;
      readonly fetchImpl?: typeof fetch;
    },
  ): Promise<number>;
  getObject(
    key: string,
    options?: { readonly fetchImpl?: typeof fetch },
  ): Promise<R2GetObjectResult>;
  headEtag(
    key: string,
    options?: { readonly fetchImpl?: typeof fetch },
  ): Promise<string | null>;
};

export type R2EvidenceStoreOptions = {
  readonly client: SigV4EvidenceR2Client;
  readonly fetchImpl?: typeof fetch;
  readonly manifestPrefix?: string;
  readonly nowMs?: () => number;
};

function createSignalAwareFetch(
  signal: AbortSignal,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  return ((
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    if (signal.aborted) {
      return Promise.reject(signal.reason);
    }
    return baseFetch(input, { ...init, signal });
  }) as typeof fetch;
}

function sanitizeMetadataHeaderValue(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7e]/g, "_")
    .trim()
    .slice(0, 180);
}

function isPrecondition412Error(err: unknown): boolean {
  if (err instanceof R2PreconditionFailedError) return true;
  if (typeof err === "object" && err !== null && "status" in err) {
    if ((err as { readonly status?: unknown }).status === 412) return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b412\b|precondition/i.test(msg);
}

function parseCustomerManifest(
  manifestKey: string,
  bytes: Uint8Array,
): CustomerEvidenceCasManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(UTF8_DECODER.decode(bytes));
  } catch (cause) {
    throw new R2ManifestCasError(
      "ERR_R2_SINK_BACKPRESSURE",
      `${ERR_R2_EVIDENCE_MANIFEST_CORRUPT}: invalid JSON at ${manifestKey}`,
      74,
      cause,
    );
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new R2ManifestCasError(
      "ERR_R2_SINK_BACKPRESSURE",
      `${ERR_R2_EVIDENCE_MANIFEST_CORRUPT}: non-object manifest at ${manifestKey}`,
      74,
    );
  }

  const obj = parsed as Partial<CustomerEvidenceCasManifest>;
  if (
    typeof obj.wireVersion !== "number" ||
    typeof obj.generation !== "number" ||
    !Number.isInteger(obj.generation) ||
    obj.generation < 1 ||
    !Array.isArray(obj.records)
  ) {
    throw new R2ManifestCasError(
      "ERR_R2_SINK_BACKPRESSURE",
      `${ERR_R2_EVIDENCE_MANIFEST_CORRUPT}: invalid schema at ${manifestKey}`,
      74,
    );
  }

  assertSupportedManifestWireVersion(obj.wireVersion);
  return obj as CustomerEvidenceCasManifest;
}

/**
 * Put an immutable content-addressed chunk `chunks/<sha256>.bin` with `If-None-Match: *`.
 * HTTP 412 indicates the exact SHA-256 object already exists and is treated as an idempotent hit.
 */
export async function putImmutableEvidenceChunk(params: {
  readonly client: SigV4EvidenceR2Client;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly mimeType: string;
  readonly customerId: EvidenceCustomerId;
  readonly originalFilename: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<{ readonly chunkKey: string; readonly idempotentHit: boolean }> {
  const actualSha256 = sha256Hex(params.bytes);
  if (actualSha256 !== params.sha256.toLowerCase()) {
    throw Object.assign(
      new Error(
        `${ERR_R2_EVIDENCE_CHUNK_DIGEST_MISMATCH}: expected ${params.sha256}, got ${actualSha256}`,
      ),
      { code: ERR_R2_EVIDENCE_CHUNK_DIGEST_MISMATCH },
    );
  }

  const chunkKey = `chunks/${actualSha256}.bin`;
  try {
    await params.client.writeWithMetadata(chunkKey, params.bytes, {
      type: params.mimeType,
      cacheControl: "public, max-age=31536000, immutable",
      ifNoneMatch: "*",
      retry: 0,
      metadata: {
        sha256: actualSha256,
        "customer-id": sanitizeMetadataHeaderValue(params.customerId),
        "original-filename": sanitizeMetadataHeaderValue(
          params.originalFilename,
        ),
      },
      ...(params.fetchImpl === undefined
        ? {}
        : { fetchImpl: params.fetchImpl }),
    });
    return { chunkKey, idempotentHit: false };
  } catch (err) {
    if (isPrecondition412Error(err)) {
      return { chunkKey, idempotentHit: true };
    }
    throw err;
  }
}

export type PersistEvidenceR2Result = {
  readonly recordId: EvidenceRecordId;
  readonly immutableKeys: readonly string[];
  readonly chunkRefs: readonly EvidenceChunkRef[];
  readonly manifestKey: string;
  readonly generationKey: string;
  readonly generation: number;
  readonly newETag: string | null;
};

/**
 * Creates a SigV4 R2 `EvidenceRouteDeps` adapter using:
 * 1. Immutable `chunks/<sha256>.bin` uploads with `If-None-Match: *` and 412 idempotent-hit handling.
 * 2. `If-Match` / `If-None-Match: *` CAS manifest promotion on `manifests/evidence/<customerId>/latest` (zero rebases on 412).
 */
export function createR2EvidenceStore(
  options: R2EvidenceStoreOptions,
): EvidenceRouteDeps & {
  persistUploadDetailed(
    upload: ValidatedEvidenceUpload,
    signal: AbortSignal,
  ): Promise<PersistEvidenceR2Result>;
} {
  const prefix = (options.manifestPrefix ?? "manifests/evidence").replace(
    /\/+$/,
    "",
  );
  const getNowMs = options.nowMs ?? Date.now;

  async function persistUploadDetailed(
    upload: ValidatedEvidenceUpload,
    signal: AbortSignal,
  ): Promise<PersistEvidenceR2Result> {
    if (signal.aborted) throw signal.reason;
    const signalFetch = createSignalAwareFetch(signal, options.fetchImpl);

    const chunkRefs: EvidenceChunkRef[] = [];
    const immutableKeys: string[] = [];

    for (const file of upload.files) {
      if (signal.aborted) throw signal.reason;
      const putRes = await putImmutableEvidenceChunk({
        client: options.client,
        bytes: file.bytes,
        sha256: file.sha256,
        mimeType: file.mimeType,
        customerId: upload.customerId,
        originalFilename: file.originalFilename,
        fetchImpl: signalFetch,
      });
      immutableKeys.push(putRes.chunkKey);
      chunkRefs.push({
        chunkKey: putRes.chunkKey,
        sha256: file.sha256,
        mimeType: file.mimeType,
        byteLength: file.byteLength,
        originalFilename: file.originalFilename,
        idempotentHit: putRes.idempotentHit,
      });
    }

    const manifestKey = `${prefix}/${upload.customerId}/latest`;
    const current = await options.client.getObject(manifestKey, {
      fetchImpl: signalFetch,
    });

    let prevETag: string | null = null;
    let prevRecords: readonly CustomerEvidenceRecord[] = [];
    let nextGeneration = 1;

    if (current.status === 200) {
      prevETag = normalizeStrongETag(current.etag);
      if (prevETag === null) {
        throw new R2ManifestCasError(
          "ERR_R2_MANIFEST_CAS_REJECTED",
          `ERR_R2_MANIFEST_CAS_REJECTED: missing strong ETag on existing ${manifestKey}`,
          74,
        );
      }
      const existing = parseCustomerManifest(manifestKey, current.body);
      if (upload.idempotencyKey !== undefined) {
        const prior = existing.records.find(
          (r) => r.idempotencyKey === upload.idempotencyKey,
        );
        if (prior !== undefined) {
          return {
            recordId: prior.recordId,
            immutableKeys: prior.files.map((f) => f.chunkKey),
            chunkRefs: prior.files.map((f) => ({
              ...f,
              idempotentHit: true,
            })),
            manifestKey,
            generationKey: `generations/evidence/${upload.customerId}/gen-${existing.generation}-${existing.merkleRootSha256.slice(0, 16)}.json`,
            generation: existing.generation,
            newETag: prevETag,
          };
        }
      }
      prevRecords = existing.records;
      nextGeneration = existing.generation + 1;
    }

    const uploadedAtUtc = new Date(getNowMs()).toISOString();
    const recordId = crypto.randomUUID();
    const newRecord: CustomerEvidenceRecord = {
      recordId,
      customerId: upload.customerId,
      ...(upload.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: upload.idempotencyKey }),
      uploadedAtUtc,
      notes: upload.notes,
      files: chunkRefs.map(({ idempotentHit: _hit, ...rest }) => rest),
    };

    const records = [...prevRecords, newRecord];
    const merkleRootSha256 = sha256Hex(
      UTF8_ENCODER.encode(JSON.stringify(records)),
    );

    const nextManifest: CustomerEvidenceCasManifest = {
      wireVersion: EVIDENCE_BUNDLE_WIRE_VERSION,
      customerId: upload.customerId,
      generation: nextGeneration,
      updatedAtUtc: uploadedAtUtc,
      merkleRootSha256,
      records,
    };

    const serialized = JSON.stringify(nextManifest);
    const generationKey = `generations/evidence/${upload.customerId}/gen-${nextGeneration}-${merkleRootSha256.slice(0, 16)}.json`;

    // Immutable generation archive object (412 is idempotent if exact gen+merkle already exists)
    try {
      await options.client.writeWithMetadata(generationKey, serialized, {
        type: "application/json",
        ifNoneMatch: "*",
        retry: 0,
        fetchImpl: signalFetch,
      });
    } catch (err) {
      if (!isPrecondition412Error(err)) {
        throw err;
      }
    }

    const casHeader =
      prevETag === null ? { ifNoneMatch: "*" } : { ifMatch: prevETag };

    try {
      await options.client.writeWithMetadata(manifestKey, serialized, {
        type: "application/json",
        retry: 0,
        ...casHeader,
        metadata: {
          "customer-id": upload.customerId,
          generation: String(nextGeneration),
          "merkle-root-sha256": merkleRootSha256,
        },
        fetchImpl: signalFetch,
      });
    } catch (err) {
      if (isPrecondition412Error(err)) {
        throw new R2ManifestCasError(
          "ERR_R2_MANIFEST_CAS_REJECTED",
          `ERR_R2_MANIFEST_CAS_REJECTED: HTTP 412 promoting ${manifestKey} (zero rebases)`,
          74,
          err,
        );
      }
      throw new R2ManifestCasError(
        "ERR_R2_SINK_BACKPRESSURE",
        `ERR_R2_SINK_BACKPRESSURE: PUT ${manifestKey} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
        65,
        err,
      );
    }

    const rawNewETag = await options.client.headEtag(manifestKey, {
      fetchImpl: signalFetch,
    });

    return {
      recordId,
      immutableKeys,
      chunkRefs,
      manifestKey,
      generationKey,
      generation: nextGeneration,
      newETag: normalizeStrongETag(rawNewETag),
    };
  }

  return {
    persistUploadDetailed,

    async persistUpload(
      upload: ValidatedEvidenceUpload,
      signal: AbortSignal,
    ): Promise<{
      readonly recordId: EvidenceRecordId;
      readonly immutableKeys: readonly string[];
    }> {
      const res = await persistUploadDetailed(upload, signal);
      return { recordId: res.recordId, immutableKeys: res.immutableKeys };
    },

    async loadCustomerEvidence(
      customerId: string,
      signal: AbortSignal,
    ): Promise<{
      readonly customerSummary: Record<string, unknown>;
      readonly wagersSnapshot: readonly Record<string, unknown>[];
      readonly attachments: readonly EvidenceArchiveInputEntry[];
    }> {
      if (signal.aborted) throw signal.reason;
      const signalFetch = createSignalAwareFetch(signal, options.fetchImpl);
      const manifestKey = `${prefix}/${customerId}/latest`;
      const manifestObj = await options.client.getObject(manifestKey, {
        fetchImpl: signalFetch,
      });

      if (manifestObj.status === 404) {
        return {
          customerSummary: {
            customerId,
            generation: 0,
            recordCount: 0,
          },
          wagersSnapshot: [],
          attachments: [],
        };
      }

      const manifest = parseCustomerManifest(manifestKey, manifestObj.body);
      const attachments: EvidenceArchiveInputEntry[] = [];
      const seenAttachmentPaths = new Set<string>();

      for (const record of manifest.records) {
        for (const file of record.files) {
          if (signal.aborted) throw signal.reason;
          const chunkObj = await options.client.getObject(file.chunkKey, {
            fetchImpl: signalFetch,
          });
          if (chunkObj.status === 404) {
            throw new R2ManifestCasError(
              "ERR_R2_SINK_BACKPRESSURE",
              `Missing evidence chunk ${file.chunkKey} referenced by ${manifestKey}`,
              74,
            );
          }
          const actualSha = sha256Hex(chunkObj.body);
          if (actualSha !== file.sha256) {
            throw Object.assign(
              new Error(
                `${ERR_R2_EVIDENCE_CHUNK_DIGEST_MISMATCH}: ${file.chunkKey} expected ${file.sha256}, got ${actualSha}`,
              ),
              { code: ERR_R2_EVIDENCE_CHUNK_DIGEST_MISMATCH },
            );
          }

          let rawPath = `attachments/${record.recordId.slice(0, 8)}/${file.originalFilename}`;
          let normalizedPath = normalizeAsciiArchivePath(rawPath);
          if (seenAttachmentPaths.has(normalizedPath)) {
            rawPath = `attachments/${record.recordId.slice(0, 8)}/${file.sha256.slice(0, 8)}_${file.originalFilename}`;
            normalizedPath = normalizeAsciiArchivePath(rawPath);
          }
          seenAttachmentPaths.add(normalizedPath);

          attachments.push({
            rawPath: normalizedPath,
            mimeType: file.mimeType,
            bytes: chunkObj.body,
          });
        }
      }

      return {
        customerSummary: {
          customerId: manifest.customerId,
          generation: manifest.generation,
          updatedAtUtc: manifest.updatedAtUtc,
          merkleRootSha256: manifest.merkleRootSha256,
          recordCount: manifest.records.length,
        },
        wagersSnapshot: [],
        attachments,
      };
    },
  };
}
