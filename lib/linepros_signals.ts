/**
 * @file lib/linepros_signals.ts
 * @description Pure parsers and classifiers for LinePros PAM, Wrapper, API error, and admin auth
 * signals documented on docs.linepros.com (`api-error-codes#page-34`,
 * `web-pam-integration-espanol#page-37..40`, `android-pam-integration-english#page-7,#page-13`,
 * `android-pam-integration-espanol#page-19,#page-22`, `gs-wrapper#page-278..279`, and
 * `authenticating-an-admin-user#page-26`).
 */

export type LineProsErrorCategory =
  "geo_restricted" | "security_code_failure" | "session_customer_mismatch";

export interface LineProsErrorMatch {
  readonly code: number;
  readonly category: LineProsErrorCategory;
}

const CODE_TOKEN_RE =
  /(?<![0-9a-fxA-FX])(1100[1-3]|1200[5-7]|1206[45])(?![0-9a-fA-F])/;

const ERROR_CODE_RANGES: readonly {
  readonly min: number;
  readonly max: number;
  readonly category: LineProsErrorCategory;
}[] = [
  { min: 11_001, max: 11_003, category: "geo_restricted" },
  { min: 12_005, max: 12_007, category: "security_code_failure" },
  { min: 12_064, max: 12_065, category: "session_customer_mismatch" },
];

export const LINEPROS_API_ERROR_CODES = {
  geoRestricted: [11_001, 11_002, 11_003] as const,
  securityCodeFailure: [12_005, 12_006, 12_007] as const,
  sessionCustomerMismatch: [12_064, 12_065] as const,
} as const;

function categoryForCode(code: number): LineProsErrorCategory | null {
  if (!Number.isInteger(code)) return null;
  for (const range of ERROR_CODE_RANGES) {
    if (code >= range.min && code <= range.max) return range.category;
  }
  return null;
}

/**
 * Classifies a numeric LinePros API error code or message string. Guards against hex addresses
 * (e.g. `0x120640a1de...`) so embedded substrings never trigger false matches.
 */
export function classifyLineProsErrorCode(
  input: number | string | null | undefined,
): LineProsErrorMatch | null {
  if (typeof input === "number") {
    const category = categoryForCode(input);
    return category === null ? null : { code: input, category };
  }
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (trimmed === "") return null;
  if (/^\d{5}$/.test(trimmed)) {
    const code = Number(trimmed);
    const category = categoryForCode(code);
    return category === null ? null : { code, category };
  }
  const hit = CODE_TOKEN_RE.exec(trimmed);
  if (hit === null) return null;
  const code = Number(hit[1]);
  const category = categoryForCode(code);
  return category === null ? null : { code, category };
}

export type LineProsUserAgentKind =
  "android_go_pay_webview" | "other" | "missing";

export interface LineProsUserAgentClassification {
  readonly kind: LineProsUserAgentKind;
  readonly hasAndroidGoPayToken: boolean;
}

const ANDROID_GO_PAY_TOKEN = "android-go-pay";

/** Classifies a LinePros wagering client User-Agent (`android-pam-integration-*`). */
export function classifyLineProsUserAgent(
  rawUserAgent: string | null | undefined,
): LineProsUserAgentClassification {
  if (typeof rawUserAgent !== "string" || rawUserAgent.trim() === "") {
    return { kind: "missing", hasAndroidGoPayToken: false };
  }
  const hasToken = rawUserAgent.toLowerCase().includes(ANDROID_GO_PAY_TOKEN);
  return {
    kind: hasToken ? "android_go_pay_webview" : "other",
    hasAndroidGoPayToken: hasToken,
  };
}

const IFRAME_SESSION_PATH_RE =
  /\/iframe-session\/([A-Za-z0-9_-]{1,128})(?=[/?#]|$)/;

/** Extracts a safe session identifier from a `/iframe-session/<id>` URL or pathname (`gs-wrapper#page-279`). */
export function extractIframeSessionId(
  urlOrPath: string | null | undefined,
): string | null {
  if (typeof urlOrPath !== "string" || urlOrPath.trim() === "") return null;
  const raw = urlOrPath.trim();
  let pathname = raw;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    try {
      pathname = new URL(raw).pathname;
    } catch {
      // ignore: fail-closed fallback return (null) when the guarded operation throws
      return null;
    }
  }
  if (
    pathname.includes("..") ||
    pathname.includes("\\") ||
    pathname.includes("\0")
  ) {
    return null;
  }
  const match = IFRAME_SESSION_PATH_RE.exec(pathname);
  return match === null ? null : (match[1] ?? null);
}

export interface LineProsAdminAuth401Envelope {
  readonly timestampIso: string;
  readonly timestampMs: number;
  readonly code: number;
  readonly matchedError: LineProsErrorMatch | null;
}

const ISO_8601_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Validates a LinePros admin auth 401 JSON envelope containing an ISO-8601 `timestamp` and numeric
 * `code` (or `errorCode`), returning `null` when either field is absent or malformed.
 */
export function parseAdminAuth401Envelope(
  raw: unknown,
): LineProsAdminAuth401Envelope | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const rawTs = rec["timestamp"];
  if (typeof rawTs !== "string" || !ISO_8601_RE.test(rawTs.trim())) {
    return null;
  }
  const timestampIso = rawTs.trim();
  const timestampMs = Date.parse(timestampIso);
  if (!Number.isFinite(timestampMs)) return null;

  const rawCode = rec["code"] ?? rec["errorCode"];
  if (typeof rawCode !== "number" || !Number.isInteger(rawCode)) {
    return null;
  }
  return {
    timestampIso,
    timestampMs,
    code: rawCode,
    matchedError: classifyLineProsErrorCode(rawCode),
  };
}
