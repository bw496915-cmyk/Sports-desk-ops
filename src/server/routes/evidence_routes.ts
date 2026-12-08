import type { BunRequest } from "bun";
import {
  buildEvidenceTarGzBundle,
  serializeRedactedJsonEntry,
  sha256Hex,
  type EvidenceArchiveInputEntry,
  type EvidenceCustomerId,
  type EvidenceRecordId,
} from "../evidence/evidence_archive";
import {
  sniffEvidenceMime,
  type AllowedEvidenceMime,
} from "../evidence/magic_bytes";

export const ERR_OPS_UPLOAD_TOO_LARGE = "ERR_OPS_UPLOAD_TOO_LARGE";
export const ERR_OPS_UPLOAD_TOO_MANY_PARTS = "ERR_OPS_UPLOAD_TOO_MANY_PARTS";
export const ERR_OPS_UPLOAD_BAD_MULTIPART = "ERR_OPS_UPLOAD_BAD_MULTIPART";
export const ERR_OPS_CUSTOMER_ID_INVALID = "ERR_OPS_CUSTOMER_ID_INVALID";
export const ERR_OPS_DEADLINE_EXCEEDED = "ERR_OPS_DEADLINE_EXCEEDED";

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;
const HTTP_GATEWAY_TIMEOUT = 504;

const MAX_REQUEST_BYTES = 16 * 1024 * 1024; // 16 MiB total upload ceiling
const MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB per file part
const MAX_TEXT_FIELD_BYTES = 32 * 1024; // 32 KiB per text field
const MAX_FORM_PARTS = 24;
const REQUEST_DEADLINE_MS = 10_000;

const CUSTOMER_ID_RE = /^[A-Z0-9_-]{2,24}$/;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,128}$/;

export type ValidatedUploadedFile = {
  readonly fieldName: string;
  readonly originalFilename: string;
  readonly mimeType: AllowedEvidenceMime;
  readonly byteLength: number;
  readonly sha256: string;
  readonly bytes: Uint8Array;
};

export type ValidatedEvidenceUpload = {
  readonly customerId: EvidenceCustomerId;
  readonly idempotencyKey?: string;
  readonly notes: Readonly<Record<string, string>>;
  readonly files: readonly ValidatedUploadedFile[];
};

export type EvidenceRouteDeps = {
  /** Persist validated chunks (e.g. R2 immutable chunks/<sha256>.bin via If-None-Match: *). */
  readonly persistUpload: (
    upload: ValidatedEvidenceUpload,
    signal: AbortSignal,
  ) => Promise<{
    readonly recordId: EvidenceRecordId;
    readonly immutableKeys: readonly string[];
  }>;
  /** Fetch customer snapshot + attachment entries for .tar.gz evidence export. */
  readonly loadCustomerEvidence: (
    customerId: string,
    signal: AbortSignal,
  ) => Promise<{
    readonly customerSummary: Record<string, unknown>;
    readonly wagersSnapshot: readonly Record<string, unknown>[];
    readonly attachments: readonly EvidenceArchiveInputEntry[];
  }>;
};

function jsonError(
  status: number,
  code: string,
  detail: string,
  traceId: string,
): Response {
  return Response.json(
    { ok: false, error: { code, detail }, traceId },
    { status, headers: { "x-trace-id": traceId, "cache-control": "no-store" } },
  );
}

function logRouteEvent(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      Object.assign(new Error(`Deadline exceeded (${timeoutMs}ms)`), {
        code: ERR_OPS_DEADLINE_EXCEEDED,
      }),
    );
  }, timeoutMs);

  return work(controller.signal).finally(() => clearTimeout(timer));
}

export function createEvidenceRoutes(deps: EvidenceRouteDeps) {
  return {
    "/api/customers/:customerId/evidence": {
      async POST(
        req: BunRequest<"/api/customers/:customerId/evidence">,
      ): Promise<Response> {
        const startNs = Bun.nanoseconds();
        const traceId = crypto.randomUUID();
        const customerId = req.params.customerId.trim().toUpperCase();

        if (!CUSTOMER_ID_RE.test(customerId)) {
          return jsonError(
            HTTP_BAD_REQUEST,
            ERR_OPS_CUSTOMER_ID_INVALID,
            "Invalid customerId parameter",
            traceId,
          );
        }

        const contentType = req.headers.get("content-type") ?? "";
        if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
          return jsonError(
            HTTP_UNSUPPORTED_MEDIA_TYPE,
            ERR_OPS_UPLOAD_BAD_MULTIPART,
            "Expected multipart/form-data request",
            traceId,
          );
        }

        const rawContentLength = req.headers.get("content-length");
        if (rawContentLength !== null) {
          const declaredLen = Number(rawContentLength);
          if (Number.isFinite(declaredLen) && declaredLen > MAX_REQUEST_BYTES) {
            return jsonError(
              HTTP_PAYLOAD_TOO_LARGE,
              ERR_OPS_UPLOAD_TOO_LARGE,
              `Declared Content-Length ${declaredLen} exceeds ${MAX_REQUEST_BYTES} bytes`,
              traceId,
            );
          }
        }

        let form: Awaited<ReturnType<typeof req.formData>>;
        try {
          form = await req.formData();
        } catch {
          return jsonError(
            HTTP_BAD_REQUEST,
            ERR_OPS_UPLOAD_BAD_MULTIPART,
            "Malformed multipart/form-data payload",
            traceId,
          );
        }

        const notes: Record<string, string> = {};
        const files: ValidatedUploadedFile[] = [];
        let partCount = 0;
        let totalFileBytes = 0;

        for (const [fieldName, entry] of form.entries()) {
          partCount += 1;
          if (partCount > MAX_FORM_PARTS) {
            return jsonError(
              HTTP_PAYLOAD_TOO_LARGE,
              ERR_OPS_UPLOAD_TOO_MANY_PARTS,
              `Exceeded maximum form parts (${MAX_FORM_PARTS})`,
              traceId,
            );
          }

          if (typeof entry === "string") {
            if (Buffer.byteLength(entry, "utf8") > MAX_TEXT_FIELD_BYTES) {
              return jsonError(
                HTTP_PAYLOAD_TOO_LARGE,
                ERR_OPS_UPLOAD_TOO_LARGE,
                `Text field "${fieldName}" exceeds ${MAX_TEXT_FIELD_BYTES} bytes`,
                traceId,
              );
            }
            notes[fieldName] = entry;
            continue;
          }

          // Narrowed FormDataEntryValue File branch
          if (entry instanceof File) {
            if (entry.size > MAX_SINGLE_FILE_BYTES) {
              return jsonError(
                HTTP_PAYLOAD_TOO_LARGE,
                ERR_OPS_UPLOAD_TOO_LARGE,
                `File "${entry.name}" (${entry.size} bytes) exceeds ${MAX_SINGLE_FILE_BYTES} bytes`,
                traceId,
              );
            }

            totalFileBytes += entry.size;
            if (totalFileBytes > MAX_REQUEST_BYTES) {
              return jsonError(
                HTTP_PAYLOAD_TOO_LARGE,
                ERR_OPS_UPLOAD_TOO_LARGE,
                `Cumulative upload bytes (${totalFileBytes}) exceed ${MAX_REQUEST_BYTES} bytes`,
                traceId,
              );
            }

            const bytes = await entry.bytes();
            const sniffed = sniffEvidenceMime(bytes, entry.name, entry.type);
            if (!sniffed.ok) {
              return jsonError(
                HTTP_UNSUPPORTED_MEDIA_TYPE,
                sniffed.code,
                sniffed.detail,
                traceId,
              );
            }

            files.push({
              fieldName,
              originalFilename: entry.name,
              mimeType: sniffed.mime,
              byteLength: bytes.byteLength,
              sha256: sha256Hex(bytes),
              bytes,
            });
          }
        }

        const rawIdempotencyKey = req.headers.get("idempotency-key")?.trim();
        let idempotencyKey: string | undefined;
        if (rawIdempotencyKey !== undefined && rawIdempotencyKey.length > 0) {
          if (!IDEMPOTENCY_KEY_RE.test(rawIdempotencyKey)) {
            return jsonError(
              HTTP_BAD_REQUEST,
              ERR_OPS_UPLOAD_BAD_MULTIPART,
              "Invalid Idempotency-Key header",
              traceId,
            );
          }
          idempotencyKey = rawIdempotencyKey;
        }

        try {
          const persisted = await withDeadline(
            (signal) =>
              deps.persistUpload(
                {
                  customerId,
                  ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
                  notes,
                  files,
                },
                signal,
              ),
            REQUEST_DEADLINE_MS,
          );

          logRouteEvent({
            event: "evidence_upload_ok",
            traceId,
            customerId,
            fileCount: files.length,
            totalFileBytes,
            wallTimeMs: Date.now(),
            durationNs: Bun.nanoseconds() - startNs,
          });

          return Response.json(
            {
              ok: true,
              traceId,
              recordId: persisted.recordId,
              immutableKeys: persisted.immutableKeys,
              files: files.map((f) => ({
                fieldName: f.fieldName,
                filename: f.originalFilename,
                mimeType: f.mimeType,
                byteLength: f.byteLength,
                sha256: f.sha256,
              })),
            },
            {
              status: HTTP_CREATED,
              headers: {
                "x-trace-id": traceId,
                "cache-control": "no-store",
              },
            },
          );
        } catch (err) {
          const code =
            err instanceof Error &&
            "code" in err &&
            typeof err.code === "string"
              ? err.code
              : ERR_OPS_DEADLINE_EXCEEDED;
          const isCasConflict = code === "ERR_R2_MANIFEST_CAS_REJECTED";
          logRouteEvent({
            event: "evidence_upload_error",
            traceId,
            customerId,
            code,
            wallTimeMs: Date.now(),
            durationNs: Bun.nanoseconds() - startNs,
          });
          if (isCasConflict) {
            return jsonError(
              HTTP_CONFLICT,
              code,
              "Manifest CAS precondition failed (412)",
              traceId,
            );
          }
          return jsonError(
            HTTP_GATEWAY_TIMEOUT,
            code,
            "Evidence persistence failed or timed out",
            traceId,
          );
        }
      },
    },

    "/api/customers/:customerId/evidence/bundle.tar.gz": {
      async GET(
        req: BunRequest<"/api/customers/:customerId/evidence/bundle.tar.gz">,
      ): Promise<Response> {
        const startNs = Bun.nanoseconds();
        const traceId = crypto.randomUUID();
        const customerId = req.params.customerId.trim().toUpperCase();

        if (!CUSTOMER_ID_RE.test(customerId)) {
          return jsonError(
            HTTP_BAD_REQUEST,
            ERR_OPS_CUSTOMER_ID_INVALID,
            "Invalid customerId parameter",
            traceId,
          );
        }

        try {
          const loaded = await withDeadline(
            (signal) => deps.loadCustomerEvidence(customerId, signal),
            REQUEST_DEADLINE_MS,
          );

          const entries: EvidenceArchiveInputEntry[] = [
            serializeRedactedJsonEntry(
              "customer/summary.json",
              loaded.customerSummary,
            ),
            serializeRedactedJsonEntry(
              "customer/wagers.json",
              loaded.wagersSnapshot,
            ),
            ...loaded.attachments,
          ];

          const built = await buildEvidenceTarGzBundle({
            customerId,
            entries,
          });

          logRouteEvent({
            event: "evidence_bundle_export_ok",
            traceId,
            customerId,
            entryCount: built.manifest.entryCount,
            archiveBytes: built.archiveBytes.byteLength,
            archiveSha256: built.archiveSha256,
            wallTimeMs: Date.now(),
            durationNs: Bun.nanoseconds() - startNs,
          });

          const downloadName = `evidence_${customerId}_${built.manifest.bundleId.slice(0, 8)}.tar.gz`;
          return new Response(built.archiveBytes, {
            status: HTTP_OK,
            headers: {
              "content-type": "application/gzip",
              "content-disposition": `attachment; filename="${downloadName}"`,
              "x-evidence-sha256": built.archiveSha256,
              "x-evidence-wire-version": String(built.manifest.wireVersion),
              "x-trace-id": traceId,
              "cache-control": "no-store",
            },
          });
        } catch (err) {
          const code =
            err instanceof Error &&
            "code" in err &&
            typeof err.code === "string"
              ? err.code
              : ERR_OPS_DEADLINE_EXCEEDED;
          logRouteEvent({
            event: "evidence_bundle_export_error",
            traceId,
            customerId,
            code,
            wallTimeMs: Date.now(),
            durationNs: Bun.nanoseconds() - startNs,
          });
          return jsonError(
            HTTP_GATEWAY_TIMEOUT,
            code,
            "Evidence bundle generation failed",
            traceId,
          );
        }
      },
    },
  };
}
