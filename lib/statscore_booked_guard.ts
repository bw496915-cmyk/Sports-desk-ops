/**
 * Cursor-based classification guard for Statscore `booked-events.index`.
 *
 * Companion to the stateless string guard in statscore_booked_events_guard.ts:
 * this module classifies raw response *bytes* (no decoding allocation on the
 * inspection path) into a mutable cursor, so hot polling code can reuse one
 * cursor object. Kinds mirror the wire reality:
 *  - API JSON 404 `internal_code: 12` is a client-db miss (soft fallback).
 *  - HTML 404 is a proxy/ingress failure, never the API's answer.
 *  - HTML on 200 is a login/WAF trap page, never a mountable payload.
 *  - 429/5xx are upstream transients (retryable), distinct from content 404s.
 */

export const STATSCORE_KIND_OK_MOUNT = 0 as const;
export const STATSCORE_KIND_API_CLIENT_DB_MISS = 1 as const;
export const STATSCORE_KIND_API_JSON_404 = 2 as const;
export const STATSCORE_KIND_PROXY_HTML_404 = 3 as const;
export const STATSCORE_KIND_HTML_200_TRAP = 4 as const;
export const STATSCORE_KIND_INVALID_CLIENT_ID = 5 as const;
export const STATSCORE_KIND_UPSTREAM_TRANSIENT = 6 as const;
export const STATSCORE_KIND_INACTIVE = 7 as const;

export type StatscoreOutcomeKind =
  | typeof STATSCORE_KIND_OK_MOUNT
  | typeof STATSCORE_KIND_API_CLIENT_DB_MISS
  | typeof STATSCORE_KIND_API_JSON_404
  | typeof STATSCORE_KIND_PROXY_HTML_404
  | typeof STATSCORE_KIND_HTML_200_TRAP
  | typeof STATSCORE_KIND_INVALID_CLIENT_ID
  | typeof STATSCORE_KIND_UPSTREAM_TRANSIENT
  | typeof STATSCORE_KIND_INACTIVE;

/** Minimal shell context the preflight gate reads; supplied by the host page config. */
export interface StatscoreShellContext {
  readonly statscoreActive: boolean;
  readonly hideStatscore?: boolean;
}

export interface StatscoreGuardCursor {
  kind: StatscoreOutcomeKind;
  outcome32: number;
  httpStatus: number;
  internalCode: number;
  retryable: boolean;
  softFallback: boolean;
}

export function createStatscoreGuardCursor(): StatscoreGuardCursor {
  return {
    kind: STATSCORE_KIND_INACTIVE,
    outcome32: STATSCORE_KIND_INACTIVE,
    httpStatus: 0,
    internalCode: 0,
    retryable: false,
    softFallback: false,
  };
}

function setKind(
  cursor: StatscoreGuardCursor,
  kind: StatscoreOutcomeKind,
  httpStatus: number,
  internalCode: number,
  retryable: boolean,
  softFallback: boolean,
): void {
  cursor.kind = kind;
  cursor.outcome32 = kind;
  cursor.httpStatus = httpStatus;
  cursor.internalCode = internalCode;
  cursor.retryable = retryable;
  cursor.softFallback = softFallback;
}

/** Only an OK_MOUNT outcome may mount the widget. */
export function isStatscoreMountAllowed(outcome32: number): boolean {
  return outcome32 === STATSCORE_KIND_OK_MOUNT;
}

/**
 * Pre-flight gate evaluated before any network call. Returns the outcome32
 * packed into the cursor. Mount is allowed only when the shell has Statscore
 * active, not hidden, and the client id is a usable positive integer.
 */
export function evaluateStatscorePreflight(
  cfg: StatscoreShellContext,
  clientId: number,
  cursor: StatscoreGuardCursor,
): number {
  if (!Number.isSafeInteger(clientId) || clientId < 1) {
    setKind(cursor, STATSCORE_KIND_INVALID_CLIENT_ID, 0, 0, false, false);
    return cursor.outcome32;
  }
  if (!cfg.statscoreActive || cfg.hideStatscore === true) {
    setKind(cursor, STATSCORE_KIND_INACTIVE, 0, 0, false, false);
    return cursor.outcome32;
  }
  setKind(cursor, STATSCORE_KIND_OK_MOUNT, 0, 0, false, false);
  return cursor.outcome32;
}

const BYTE_LT = 0x3c; // '<'
const BYTE_QUOTE = 0x22; // '"'
const BYTE_COLON = 0x3a; // ':'
const BYTE_T = 0x74; // 't'
const BYTE_R = 0x72; // 'r'
const BYTE_U = 0x75; // 'u'
const BYTE_E = 0x65; // 'e'
const BYTE_1 = 0x31; // '1'
const BYTE_MINUS = 0x2d; // '-'

function isWs(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/** Index of `needle` (ASCII) in `hay` starting at `from`, or -1. No allocation. */
function indexOfBytes(hay: Uint8Array, needle: string, from: number): number {
  const n = needle.length;
  outer: for (let i = from; i + n <= hay.length; i++) {
    for (let j = 0; j < n; j++) {
      if (hay[i + j] !== needle.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

function scanIntAfterKey(hay: Uint8Array, key: string): number | null {
  const at = indexOfBytes(hay, key, 0);
  if (at === -1) return null;
  let i = at + key.length;
  while (i < hay.length && hay[i] !== BYTE_COLON) {
    if (!isWs(hay[i]!)) return null;
    i += 1;
  }
  if (i >= hay.length) return null;
  i += 1;
  while (i < hay.length && isWs(hay[i]!)) i += 1;
  let sign = 1;
  if (hay[i] === BYTE_MINUS) {
    sign = -1;
    i += 1;
  }
  let value = 0;
  let digits = 0;
  while (i < hay.length) {
    const code = hay[i]!;
    if (code < 0x30 || code > 0x39) break;
    value = value * 10 + (code - 0x30);
    digits += 1;
    i += 1;
  }
  return digits === 0 ? null : sign * value;
}

function scanStatscoreActive(hay: Uint8Array): boolean {
  const key = '"statscoreActive"';
  const at = indexOfBytes(hay, key, 0);
  if (at === -1) return false;
  let i = at + key.length;
  while (i < hay.length && hay[i] !== BYTE_COLON) i += 1;
  if (i >= hay.length) return false;
  i += 1;
  while (i < hay.length && isWs(hay[i]!)) i += 1;
  if (hay[i] === BYTE_QUOTE) i += 1;
  const c0 = hay[i];
  if (c0 === BYTE_T) {
    return (
      hay[i + 1] === BYTE_R && hay[i + 2] === BYTE_U && hay[i + 3] === BYTE_E
    );
  }
  return c0 === BYTE_1;
}

/**
 * Classifies one booked-events response into `cursor` (mutated, returned for
 * chaining). `body` is the bounded scratch slice — classification only needs
 * the head bytes; `contentType` breaks the tie for empty bodies.
 */
export function guardStatscoreBookedEventsResponse(
  cfg: StatscoreShellContext,
  clientId: number,
  httpStatus: number,
  contentType: string | null,
  body: Uint8Array,
  cursor: StatscoreGuardCursor,
): StatscoreGuardCursor {
  void cfg;
  void clientId;
  let first = -1;
  for (let i = 0; i < body.length; i++) {
    if (!isWs(body[i]!)) {
      first = body[i]!;
      break;
    }
  }
  const isHtml =
    first === BYTE_LT ||
    (first === -1 && contentType !== null && contentType.includes("text/html"));

  if (httpStatus === 429 || (httpStatus >= 500 && httpStatus < 600)) {
    setKind(
      cursor,
      STATSCORE_KIND_UPSTREAM_TRANSIENT,
      httpStatus,
      0,
      true,
      false,
    );
    return cursor;
  }
  if (httpStatus === 404) {
    if (isHtml) {
      setKind(
        cursor,
        STATSCORE_KIND_PROXY_HTML_404,
        httpStatus,
        0,
        false,
        false,
      );
      return cursor;
    }
    const internalCode = scanIntAfterKey(body, '"internal_code"');
    if (internalCode === 12) {
      setKind(
        cursor,
        STATSCORE_KIND_API_CLIENT_DB_MISS,
        httpStatus,
        12,
        false,
        true,
      );
      return cursor;
    }
    setKind(
      cursor,
      STATSCORE_KIND_API_JSON_404,
      httpStatus,
      internalCode ?? 0,
      false,
      true,
    );
    return cursor;
  }
  if (isHtml) {
    setKind(cursor, STATSCORE_KIND_HTML_200_TRAP, httpStatus, 0, false, false);
    return cursor;
  }
  if (httpStatus >= 200 && httpStatus < 300) {
    if (scanStatscoreActive(body)) {
      setKind(cursor, STATSCORE_KIND_OK_MOUNT, httpStatus, 0, false, false);
    } else {
      setKind(cursor, STATSCORE_KIND_INACTIVE, httpStatus, 0, false, false);
    }
    return cursor;
  }
  setKind(
    cursor,
    STATSCORE_KIND_UPSTREAM_TRANSIENT,
    httpStatus,
    scanIntAfterKey(body, '"internal_code"') ?? 0,
    true,
    false,
  );
  return cursor;
}
