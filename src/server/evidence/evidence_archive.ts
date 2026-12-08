import { sha256Hex } from "../../../lib/shared_primitives";

export { sha256Hex };

export const ERR_ARCHIVE_INVALID_PATH = "ERR_ARCHIVE_INVALID_PATH";
export const ERR_ARCHIVE_DUPLICATE_PATH = "ERR_ARCHIVE_DUPLICATE_PATH";
export const ERR_DOD_WIRE_VERSION = "ERR_DOD_WIRE_VERSION";

export const EVIDENCE_BUNDLE_WIRE_VERSION = 1;
export const SUPPORTED_WIRE_VERSIONS = new Set<number>([
  EVIDENCE_BUNDLE_WIRE_VERSION,
]);

const GZIP_DEFAULT_LEVEL = 6;
const MAX_ARCHIVE_PATH_LEN = 180;
const MAX_REDACT_DEPTH = 12;
const JSON_INDENT_SPACES = 2;
const MANIFEST_ENTRY_PATH = "manifest.json";

const SENSITIVE_KEY_RE =
  /(?:pass(?:word|wd)?|secret|token|cookie|auth(?:orization)?|api[_-]?key|session(?:id)?|private[_-]?key|ssn)/i;

const NON_ASCII_PATH_CHAR_RE = /[^a-zA-Z0-9._/-]/g;
const COLLAPSE_UNDERSCORE_RE = /_+/g;
const TRAVERSAL_SEGMENT_RE = /(?:^|\/)\.\.(?:\/|$)/;

const UTF8_ENCODER = new TextEncoder();

const ET_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  timeZoneName: "short",
});

export function formatDeskDateTimeEt(wallTimeMs: number): string {
  const parts = ET_DATE_FORMATTER.formatToParts(new Date(wallTimeMs));
  const byType: Record<string, string> = {};
  for (const part of parts) {
    byType[part.type] = part.value;
  }
  return `${byType.year ?? "0000"}-${byType.month ?? "00"}-${byType.day ?? "00"} ${byType.hour ?? "00"}:${byType.minute ?? "00"}:${byType.second ?? "00"} ${byType.timeZoneName ?? "ET"}`;
}

export type SafeArchivePath = string & { readonly __brand: "SafeArchivePath" };
export type EvidenceCustomerId = string;
export type EvidenceBundleId = string;
export type EvidenceRecordId = string;

export type EvidenceArchiveInputEntry = {
  readonly rawPath: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
};

export type EvidenceManifestEntry = {
  readonly path: SafeArchivePath;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly sha256: string;
};

export type EvidenceBundleManifest = {
  readonly wireVersion: typeof EVIDENCE_BUNDLE_WIRE_VERSION;
  readonly bundleId: EvidenceBundleId;
  readonly customerId: EvidenceCustomerId;
  readonly generatedAtUtc: string;
  readonly generatedAtEt: string;
  readonly entryCount: number;
  readonly totalUncompressedBytes: number;
  readonly entries: readonly EvidenceManifestEntry[];
};

export type BuiltEvidenceBundle = {
  readonly archiveBytes: Uint8Array;
  readonly archiveSha256: string;
  readonly manifest: EvidenceBundleManifest;
};

/**
 * Normalize an outgoing archive entry key to strict ASCII [a-zA-Z0-9._/-]
 * with zero leading slashes or `..` traversal segments.
 */
export function normalizeAsciiArchivePath(rawPath: string): SafeArchivePath {
  const unified = rawPath.replaceAll("\\", "/").trim();
  if (unified.length === 0 || TRAVERSAL_SEGMENT_RE.test(unified)) {
    throw Object.assign(new Error(`Unsafe archive path: "${rawPath}"`), {
      code: ERR_ARCHIVE_INVALID_PATH,
    });
  }

  const parts = unified
    .replace(/^\/+/, "")
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== ".");

  if (parts.length === 0) {
    throw Object.assign(
      new Error(`Empty normalized archive path: "${rawPath}"`),
      {
        code: ERR_ARCHIVE_INVALID_PATH,
      },
    );
  }

  const sanitizedSegments = parts.map((seg) => {
    const cleaned = seg
      .normalize("NFKD")
      .replace(NON_ASCII_PATH_CHAR_RE, "_")
      .replace(COLLAPSE_UNDERSCORE_RE, "_")
      .replace(/^\.+/, "");
    return cleaned.length > 0 ? cleaned : "file";
  });

  const joined = sanitizedSegments.join("/").slice(0, MAX_ARCHIVE_PATH_LEN);
  if (joined === MANIFEST_ENTRY_PATH || joined.length === 0) {
    throw Object.assign(
      new Error(`Reserved or empty archive path: "${joined}"`),
      {
        code: ERR_ARCHIVE_INVALID_PATH,
      },
    );
  }

  return joined as SafeArchivePath;
}

/**
 * Depth- and cycle-bounded egress redaction prior to archiving JSON telemetry or snapshots.
 * Tracks the active ancestor stack so shared non-cyclic DAG references are preserved.
 */
export function redactForEvidence(
  value: unknown,
  depth = 0,
  ancestors: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_REDACT_DEPTH) return "[REDACTED_MAX_DEPTH]";
  if (ancestors.has(value)) return "[REDACTED_CIRCULAR]";

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactForEvidence(item, depth + 1, ancestors));
    }

    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactForEvidence(record[key], depth + 1, ancestors);
      }
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

export function serializeRedactedJsonEntry(
  rawPath: string,
  payload: unknown,
): EvidenceArchiveInputEntry {
  const safePayload = redactForEvidence(payload);
  const bytes = UTF8_ENCODER.encode(
    `${JSON.stringify(safePayload, null, JSON_INDENT_SPACES)}\n`,
  );
  return { rawPath, mimeType: "application/json", bytes };
}

export async function buildEvidenceTarGzBundle(params: {
  readonly customerId: EvidenceCustomerId;
  readonly entries: readonly EvidenceArchiveInputEntry[];
  readonly wallTimeMs?: number;
  readonly compressionLevel?: number;
}): Promise<BuiltEvidenceBundle> {
  const nowMs = params.wallTimeMs ?? Date.now();
  const bundleId = crypto.randomUUID();
  const seenPaths = new Set<string>();
  const normalizedItems: Array<{
    readonly path: SafeArchivePath;
    readonly mimeType: string;
    readonly bytes: Uint8Array;
  }> = [];

  for (const item of params.entries) {
    const safePath = normalizeAsciiArchivePath(item.rawPath);
    if (seenPaths.has(safePath)) {
      throw Object.assign(
        new Error(`Duplicate archive entry path: "${safePath}"`),
        {
          code: ERR_ARCHIVE_DUPLICATE_PATH,
        },
      );
    }
    seenPaths.add(safePath);
    normalizedItems.push({
      path: safePath,
      mimeType: item.mimeType,
      bytes: item.bytes,
    });
  }

  // Deterministic lexicographic ordering for reproducible manifests and archive inspection
  normalizedItems.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  const manifestEntries: EvidenceManifestEntry[] = [];
  const archiveMap: Record<string, Uint8Array> = {};
  let totalUncompressedBytes = 0;

  for (const item of normalizedItems) {
    const digest = sha256Hex(item.bytes);
    totalUncompressedBytes += item.bytes.byteLength;
    manifestEntries.push({
      path: item.path,
      mimeType: item.mimeType,
      byteLength: item.bytes.byteLength,
      sha256: digest,
    });
    archiveMap[item.path] = item.bytes;
  }

  const manifest: EvidenceBundleManifest = {
    wireVersion: EVIDENCE_BUNDLE_WIRE_VERSION,
    bundleId,
    customerId: params.customerId,
    generatedAtUtc: new Date(nowMs).toISOString(),
    generatedAtEt: formatDeskDateTimeEt(nowMs),
    entryCount: manifestEntries.length,
    totalUncompressedBytes,
    entries: manifestEntries,
  };

  archiveMap[MANIFEST_ENTRY_PATH] = UTF8_ENCODER.encode(
    `${JSON.stringify(manifest, null, JSON_INDENT_SPACES)}\n`,
  );

  const archive = new Bun.Archive(archiveMap, {
    compress: "gzip",
    level: params.compressionLevel ?? GZIP_DEFAULT_LEVEL,
  });

  const archiveBytes = await archive.bytes();
  const archiveSha256 = sha256Hex(archiveBytes);

  return { archiveBytes, archiveSha256, manifest };
}

export function assertSupportedManifestWireVersion(wireVersion: number): void {
  if (!SUPPORTED_WIRE_VERSIONS.has(wireVersion)) {
    throw Object.assign(
      new Error(`Unsupported evidence manifest wireVersion: ${wireVersion}`),
      {
        code: ERR_DOD_WIRE_VERSION,
      },
    );
  }
}
