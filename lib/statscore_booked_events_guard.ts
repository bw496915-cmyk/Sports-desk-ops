/**
 * Zero-allocation gate for Statscore `booked-events.index` responses.
 *
 * The hot path allocates nothing beyond the returned verdict: classification
 * is done with `indexOf` needle scans and `charCodeAt` reads over the raw
 * body string — no `JSON.parse` (no object graph), no regex (no match
 * arrays), no `slice`/`substring` copies. Stateless verdicts are frozen
 * singletons, so repeat calls return the identical object.
 *
 * Three failure shapes are kept strictly separate:
 *  - API JSON 404: HTTP 404 whose JSON body carries `internal_code: 12`
 *    (Statscore's own not-found), reported as `api-not-found`.
 *  - HTML proxy 404: HTTP 404 whose body is an HTML error page from a
 *    proxy/CDN in front of Statscore, reported as `proxy-not-found`.
 *  - HTML 200 soft-error pages are `proxy-error`, never `active`.
 *
 * Only `active` (2xx JSON with `statscoreActive` truthy) passes the gate.
 */

export type StatscoreBookedEventsGate =
  | { readonly kind: "active" }
  | { readonly kind: "inactive" }
  | { readonly kind: "api-not-found" }
  | { readonly kind: "api-error"; readonly internalCode: number | null }
  | { readonly kind: "proxy-not-found" }
  | { readonly kind: "proxy-error" };

const ACTIVE: StatscoreBookedEventsGate = Object.freeze({
  kind: "active",
} as const);
const INACTIVE: StatscoreBookedEventsGate = Object.freeze({
  kind: "inactive",
} as const);
const API_NOT_FOUND: StatscoreBookedEventsGate = Object.freeze({
  kind: "api-not-found",
} as const);
const PROXY_NOT_FOUND: StatscoreBookedEventsGate = Object.freeze({
  kind: "proxy-not-found",
} as const);
const PROXY_ERROR: StatscoreBookedEventsGate = Object.freeze({
  kind: "proxy-error",
} as const);

const KEY_STATSCORE_ACTIVE = '"statscoreActive"';
const KEY_INTERNAL_CODE = '"internal_code"';

/** First non-whitespace char code of `body`, or -1 for an all-whitespace body. */
function firstNonWsCode(body: string): number {
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)
      return code;
  }
  return -1;
}

/**
 * Parses the integer after the first `"key"` occurrence's colon by char
 * codes. Returns `null` when the key or a well-formed integer is absent.
 * Reads at most the digits present — no substring is ever produced.
 */
function scanIntAfterKey(body: string, key: string): number | null {
  const at = body.indexOf(key);
  if (at === -1) return null;
  let i = at + key.length;
  while (i < body.length) {
    const code = body.charCodeAt(i);
    if (code === 0x3a) break; // ':'
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      i += 1;
      continue;
    }
    return null;
  }
  if (i >= body.length) return null;
  i += 1; // past ':'
  while (i < body.length) {
    const code = body.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      i += 1;
      continue;
    }
    break;
  }
  let sign = 1;
  if (body.charCodeAt(i) === 0x2d) {
    sign = -1;
    i += 1;
  }
  let value = 0;
  let digits = 0;
  while (i < body.length) {
    const code = body.charCodeAt(i);
    if (code < 0x30 || code > 0x39) break;
    value = value * 10 + (code - 0x30);
    digits += 1;
    i += 1;
  }
  return digits === 0 ? null : sign * value;
}

/**
 * Whether the first `"statscoreActive"` value is truthy:
 * `true`, `1`, `"true"`, or `"1"` (Statscore emits both boolean and
 * string/number spellings across surfaces). Char-code reads only.
 */
function scanStatscoreActive(body: string): boolean {
  const at = body.indexOf(KEY_STATSCORE_ACTIVE);
  if (at === -1) return false;
  let i = at + KEY_STATSCORE_ACTIVE.length;
  while (i < body.length && body.charCodeAt(i) !== 0x3a) i += 1;
  if (i >= body.length) return false;
  i += 1; // past ':'
  while (i < body.length) {
    const code = body.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      i += 1;
      continue;
    }
    break;
  }
  if (body.charCodeAt(i) === 0x22) i += 1; // optional opening quote
  const c0 = body.charCodeAt(i);
  if (c0 === 0x74) {
    // 't' → "true"
    return (
      body.charCodeAt(i + 1) === 0x72 &&
      body.charCodeAt(i + 2) === 0x75 &&
      body.charCodeAt(i + 3) === 0x65
    );
  }
  return c0 === 0x31; // '1'
}

/**
 * Classifies a booked-events.index response from its status and raw body.
 * No parsing beyond needle scans; safe to call on every poll tick.
 */
export function guardStatscoreBookedEvents(
  status: number,
  body: string,
): StatscoreBookedEventsGate {
  const first = firstNonWsCode(body);
  const isHtml = first === 0x3c; // '<'
  if (status === 404) {
    if (isHtml) return PROXY_NOT_FOUND;
    const internalCode = scanIntAfterKey(body, KEY_INTERNAL_CODE);
    if (internalCode === 12) return API_NOT_FOUND;
    return Object.freeze({ kind: "api-error", internalCode } as const);
  }
  if (isHtml) return PROXY_ERROR;
  if (status >= 200 && status < 300) {
    return scanStatscoreActive(body) ? ACTIVE : INACTIVE;
  }
  return Object.freeze({
    kind: "api-error",
    internalCode: scanIntAfterKey(body, KEY_INTERNAL_CODE),
  } as const);
}

/** Convenience wrapper for a fetch `Response`; reads the body exactly once. */
export async function guardStatscoreBookedEventsResponse(
  response: Response,
): Promise<StatscoreBookedEventsGate> {
  return guardStatscoreBookedEvents(response.status, await response.text());
}
