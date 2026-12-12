export const ERR_OPS_UPLOAD_EMPTY = "ERR_OPS_UPLOAD_EMPTY";
export const ERR_OPS_UPLOAD_UNSUPPORTED_TYPE =
  "ERR_OPS_UPLOAD_UNSUPPORTED_TYPE";
export const ERR_OPS_UPLOAD_MAGIC_MISMATCH = "ERR_OPS_UPLOAD_MAGIC_MISMATCH";

export type AllowedEvidenceMime =
  | "image/png"
  | "image/jpeg"
  | "application/pdf"
  | "application/gzip"
  | "application/zip"
  | "application/json"
  | "text/csv"
  | "text/plain";

const BYTE_PNG_0 = 0x89;
const BYTE_PNG_1 = 0x50;
const BYTE_PNG_2 = 0x4e;
const BYTE_PNG_3 = 0x47;
const BYTE_PNG_4 = 0x0d;
const BYTE_PNG_5 = 0x0a;
const BYTE_PNG_6 = 0x1a;
const BYTE_PNG_7 = 0x0a;

const BYTE_JPEG_0 = 0xff;
const BYTE_JPEG_1 = 0xd8;
const BYTE_JPEG_2 = 0xff;

const BYTE_PDF_0 = 0x25; // '%'
const BYTE_PDF_1 = 0x50; // 'P'
const BYTE_PDF_2 = 0x44; // 'D'
const BYTE_PDF_3 = 0x46; // 'F'
const BYTE_PDF_4 = 0x2d; // '-'

const BYTE_GZIP_0 = 0x1f;
const BYTE_GZIP_1 = 0x8b;

const BYTE_ZIP_0 = 0x50; // 'P'
const BYTE_ZIP_1 = 0x4b; // 'K'
const BYTE_ZIP_LOCAL_2 = 0x03;
const BYTE_ZIP_LOCAL_3 = 0x04;
const BYTE_ZIP_EMPTY_2 = 0x05;
const BYTE_ZIP_EMPTY_3 = 0x06;

const BYTE_NUL = 0x00;
const UTF8_PROBE_LIMIT_BYTES = 8 * 1024;

const PNG_SIG = new Uint8Array([
  BYTE_PNG_0,
  BYTE_PNG_1,
  BYTE_PNG_2,
  BYTE_PNG_3,
  BYTE_PNG_4,
  BYTE_PNG_5,
  BYTE_PNG_6,
  BYTE_PNG_7,
]);
const JPEG_SIG = new Uint8Array([BYTE_JPEG_0, BYTE_JPEG_1, BYTE_JPEG_2]);
const PDF_SIG = new Uint8Array([
  BYTE_PDF_0,
  BYTE_PDF_1,
  BYTE_PDF_2,
  BYTE_PDF_3,
  BYTE_PDF_4,
]);
const GZIP_SIG = new Uint8Array([BYTE_GZIP_0, BYTE_GZIP_1]);

const EXT_TO_ALLOWED_MIMES: Readonly<
  Record<string, readonly AllowedEvidenceMime[]>
> = {
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".pdf": ["application/pdf"],
  ".gz": ["application/gzip"],
  ".tgz": ["application/gzip"],
  ".zip": ["application/zip"],
  ".json": ["application/json"],
  ".jsonl": ["application/json", "text/plain"],
  ".csv": ["text/csv", "text/plain"],
  ".txt": ["text/plain"],
  ".log": ["text/plain"],
};

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export type MagicSniffResult =
  | { readonly ok: true; readonly mime: AllowedEvidenceMime }
  | {
      readonly ok: false;
      readonly code:
        | typeof ERR_OPS_UPLOAD_EMPTY
        | typeof ERR_OPS_UPLOAD_UNSUPPORTED_TYPE
        | typeof ERR_OPS_UPLOAD_MAGIC_MISMATCH;
      readonly detail: string;
    };

function hasPrefix(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.byteLength < prefix.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function isZipHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  if (bytes[0] !== BYTE_ZIP_0 || bytes[1] !== BYTE_ZIP_1) return false;
  const isLocal =
    bytes[2] === BYTE_ZIP_LOCAL_2 && bytes[3] === BYTE_ZIP_LOCAL_3;
  const isEmpty =
    bytes[2] === BYTE_ZIP_EMPTY_2 && bytes[3] === BYTE_ZIP_EMPTY_3;
  return isLocal || isEmpty;
}

function isValidUtf8Text(bytes: Uint8Array): boolean {
  const probeLen = Math.min(bytes.byteLength, UTF8_PROBE_LIMIT_BYTES);
  const slice = bytes.subarray(0, probeLen);
  for (let i = 0; i < slice.byteLength; i += 1) {
    if (slice[i] === BYTE_NUL) return false;
  }
  try {
    STRICT_UTF8_DECODER.decode(bytes);
    return true;
  } catch {
    // ignore: TextDecoder({ fatal: true }) throws TypeError on invalid UTF-8 byte sequences
    return false;
  }
}

function extractLowerExt(filename: string): string {
  const lastDot = filename.lastIndexOf(".");
  if (lastDot < 0) return "";
  return filename.slice(lastDot).toLowerCase();
}

export function sniffEvidenceMime(
  bytes: Uint8Array,
  filename: string,
  declaredMime: string,
): MagicSniffResult {
  if (bytes.byteLength === 0) {
    return {
      ok: false,
      code: ERR_OPS_UPLOAD_EMPTY,
      detail: `Empty upload "${filename}"`,
    };
  }

  const ext = extractLowerExt(filename);
  const allowedForExt = EXT_TO_ALLOWED_MIMES[ext];
  if (!allowedForExt) {
    return {
      ok: false,
      code: ERR_OPS_UPLOAD_UNSUPPORTED_TYPE,
      detail: `Unsupported file extension "${ext || "(none)"}" for "${filename}"`,
    };
  }

  let detected: AllowedEvidenceMime | null = null;

  if (hasPrefix(bytes, PNG_SIG)) {
    detected = "image/png";
  } else if (hasPrefix(bytes, JPEG_SIG)) {
    detected = "image/jpeg";
  } else if (hasPrefix(bytes, PDF_SIG)) {
    detected = "application/pdf";
  } else if (hasPrefix(bytes, GZIP_SIG)) {
    detected = "application/gzip";
  } else if (isZipHeader(bytes)) {
    detected = "application/zip";
  } else if (isValidUtf8Text(bytes)) {
    if (ext === ".json") {
      try {
        JSON.parse(STRICT_UTF8_DECODER.decode(bytes));
        detected = "application/json";
      } catch {
        return {
          ok: false,
          code: ERR_OPS_UPLOAD_MAGIC_MISMATCH,
          detail: `File "${filename}" failed JSON syntax validation`,
        };
      }
    } else if (ext === ".csv") {
      detected = "text/csv";
    } else {
      detected = "text/plain";
    }
  }

  if (detected === null) {
    return {
      ok: false,
      code: ERR_OPS_UPLOAD_UNSUPPORTED_TYPE,
      detail: `Unrecognized binary signature for "${filename}"`,
    };
  }

  if (!allowedForExt.includes(detected)) {
    return {
      ok: false,
      code: ERR_OPS_UPLOAD_MAGIC_MISMATCH,
      detail: `Extension "${ext}" does not match sniffed MIME "${detected}"`,
    };
  }

  // Reject explicit Content-Type spoofing when caller sends a concrete non-generic MIME
  const normalizedDeclared = (declaredMime.split(";")[0] ?? "")
    .trim()
    .toLowerCase();
  if (
    normalizedDeclared.length > 0 &&
    normalizedDeclared !== "application/octet-stream" &&
    normalizedDeclared !== detected &&
    !(detected === "text/csv" && normalizedDeclared === "text/plain")
  ) {
    return {
      ok: false,
      code: ERR_OPS_UPLOAD_MAGIC_MISMATCH,
      detail: `Declared MIME "${normalizedDeclared}" conflicts with sniffed "${detected}"`,
    };
  }

  return { ok: true, mime: detected };
}
