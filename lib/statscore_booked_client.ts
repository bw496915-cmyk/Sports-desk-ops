/**
 * Statscore `booked-events.index` fetcher behind the cursor guard
 * (statscore_booked_guard.ts): preflight gate (zero network when inactive),
 * bounded scratch inspection, transient retries with full jitter, structured
 * miss/proxy/trap telemetry, and a sampled success log. Payloads are parsed
 * only on the OK_MOUNT path; a body larger than the scratch buffer is
 * re-read from a cloned response instead of being truncated into a parse
 * failure.
 */
import {
  STATSCORE_KIND_API_CLIENT_DB_MISS,
  STATSCORE_KIND_API_JSON_404,
  STATSCORE_KIND_HTML_200_TRAP,
  STATSCORE_KIND_INVALID_CLIENT_ID,
  STATSCORE_KIND_OK_MOUNT,
  STATSCORE_KIND_PROXY_HTML_404,
  STATSCORE_KIND_UPSTREAM_TRANSIENT,
  createStatscoreGuardCursor,
  evaluateStatscorePreflight,
  guardStatscoreBookedEventsResponse,
  isStatscoreMountAllowed,
  type StatscoreGuardCursor,
  type StatscoreOutcomeKind,
} from "./statscore_booked_guard.ts";

const DEFAULT_REQUEST_TIMEOUT_MS = 2500 as const;
const DEFAULT_SCRATCH_BYTES = 16384 as const; // 16 KiB ceiling for JSON/HTML header inspection
const MAX_TRANSIENT_RETRIES = 2 as const;
const RETRY_BASE_DELAYS_MS: readonly number[] = [150, 400] as const;
const HTTP_STATUS_CLIENT_TIMEOUT = 504 as const;
const UINT32_RANGE = 0x1_0000_0000 as const;

export interface StatscoreShellContext {
  readonly statscoreActive: boolean;
  readonly hideStatscore?: boolean;
  readonly partnerId16: number;
  readonly statScoreIdV3U32: number;
}

export interface StatscoreBookedEventQuery {
  readonly baseUrl: string;
  readonly clientId: number;
  readonly clientEventId: string;
  readonly product?: string;
  readonly traceId: string;
}

export interface StatscoreStructuredLogEntry {
  readonly event:
    | "statscore.miss"
    | "statscore.api_404"
    | "statscore.proxy_html_404"
    | "statscore.html_200_trap"
    | "statscore.invalid_client_id"
    | "statscore.invalid_json_200"
    | "statscore.transient_retry"
    | "statscore.transient_exhausted"
    | "statscore.booked_ok";
  readonly level: "info" | "warn" | "error";
  readonly traceId: string;
  readonly tsMs: number;
  readonly durationNs: bigint;
  readonly partnerId16: number;
  readonly statScoreIdV3U32: number;
  readonly clientId: number;
  readonly clientEventId: string;
  readonly httpStatus: number;
  readonly internalCode: number;
  readonly softFallback: boolean;
  readonly attempt: number;
}

export interface StatscoreProxyHtml404Alert {
  readonly alertCode: "ALERT_STATSCORE_PROXY_HTML_404";
  readonly traceId: string;
  readonly tsMs: number;
  readonly partnerId16: number;
  readonly statScoreIdV3U32: number;
  readonly clientId: number;
  readonly clientEventId: string;
  readonly httpStatus: number;
  readonly contentType: string | null;
  readonly sampleBytesRead: number;
}

export interface StatscoreClock {
  nowMs(): number;
  nowNs(): bigint;
}

export interface FetchBookedEventOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly cursor?: StatscoreGuardCursor;
  readonly scratchBuffer?: Uint8Array;
  readonly clock?: StatscoreClock;
  readonly logSuccessSampleRate?: number; // 0..1 (defaults to 0 so 200 OK stays silent unless sampled)
  readonly emitLog?: (entry: StatscoreStructuredLogEntry) => void;
  readonly onProxyHtml404Alert?: (
    alert: StatscoreProxyHtml404Alert,
  ) => void | Promise<void>;
}

export interface BookedEventGuardResult<TPayload = unknown> {
  readonly outcome32: number;
  readonly kind: StatscoreOutcomeKind;
  readonly mountAllowed: boolean;
  readonly softFallback: boolean;
  readonly httpStatus: number;
  readonly internalCode: number;
  readonly payload: TPayload | null;
}

const defaultClock: StatscoreClock = {
  nowMs: () => Date.now(),
  nowNs: () => BigInt(Math.trunc(performance.now() * 1_000_000)),
};

const defaultEmitLog = (entry: StatscoreStructuredLogEntry): void => {
  // Serialize bigint durationNs safely as string in structured JSON stdout
  console.log(
    JSON.stringify({
      ...entry,
      durationNs: entry.durationNs.toString(),
    }),
  );
};

// Lazy module-level scratch instances (never allocated at module evaluation)
let jitterWord32: Uint32Array | null = null;
let utf8Decoder: TextDecoder | null = null;

function nextUnitRandom(): number {
  if (jitterWord32 === null) {
    jitterWord32 = new Uint32Array(1);
  }
  crypto.getRandomValues(jitterWord32);
  return jitterWord32[0]! / UINT32_RANGE;
}

function computeFullJitterDelayMs(attemptIndex: number): number {
  const capMs =
    RETRY_BASE_DELAYS_MS[
      Math.min(attemptIndex, RETRY_BASE_DELAYS_MS.length - 1)
    ] ?? 400;
  return Math.floor(nextUnitRandom() * capMs);
}

function shouldSampleSuccess(rate: number): boolean {
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  return nextUnitRandom() < rate;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface BoundedRead {
  readonly bytes: Uint8Array;
  readonly truncated: boolean;
}

/**
 * Streams response bytes into a preallocated `scratch` buffer up to
 * `scratch.byteLength`, cancelling any excess to prevent unbounded
 * allocations on large HTML 404s. `truncated` reports whether the body
 * exceeded the buffer (the caller may re-read a clone for the payload).
 */
async function readBoundedResponseIntoScratch(
  response: { readonly body: ReadableStream<Uint8Array> | null },
  scratch: Uint8Array,
): Promise<BoundedRead> {
  const body = response.body;
  if (body === null) {
    return { bytes: scratch.subarray(0, 0), truncated: false };
  }
  const reader = body.getReader();
  let offset = 0;
  let truncated = false;
  try {
    while (offset < scratch.byteLength) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      const remaining = scratch.byteLength - offset;
      if (value.byteLength <= remaining) {
        scratch.set(value, offset);
        offset += value.byteLength;
      } else {
        scratch.set(value.subarray(0, remaining), offset);
        offset += remaining;
        truncated = true;
        await reader.cancel();
        break;
      }
    }
    if (offset === scratch.byteLength && !truncated) {
      // Body may continue past a perfectly-filled buffer; peek one chunk.
      const extra = await reader
        .read()
        .catch(() => ({ done: true, value: undefined }));
      if (
        !extra.done &&
        extra.value !== undefined &&
        extra.value.byteLength > 0
      ) {
        truncated = true;
        await reader.cancel();
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { bytes: scratch.subarray(0, offset), truncated };
}

function buildBookedEventsUrl(query: StatscoreBookedEventQuery): string {
  const base = query.baseUrl.endsWith("/")
    ? query.baseUrl
    : `${query.baseUrl}/`;
  const url = new URL("booked-events.index", base);
  url.searchParams.set("client_id", String(query.clientId));
  url.searchParams.set("client_event_id", query.clientEventId);
  url.searchParams.set("product", query.product ?? "prematchcenter");
  return url.toString();
}

/**
 * Fetches Statscore `booked-events.index` behind the guard:
 * 1. Aborts immediately BEFORE `fetch` when !cfg.statscoreActive (0 network calls).
 * 2. Emits structured `statscore.miss` logs on API 404s with `internal_code === 12`.
 * 3. Emits error telemetry & invokes `onProxyHtml404Alert` on HTML proxy/ingress 404s.
 * 4. Retries upstream transients (429/5xx/timeout/transport) with full jitter.
 */
export async function fetchBookedEventWithGuard<TPayload = unknown>(
  cfg: StatscoreShellContext,
  query: StatscoreBookedEventQuery,
  options: FetchBookedEventOptions = {},
): Promise<BookedEventGuardResult<TPayload>> {
  const cursor = options.cursor ?? createStatscoreGuardCursor();
  const clock = options.clock ?? defaultClock;
  const emitLog = options.emitLog ?? defaultEmitLog;
  const log = (
    event: StatscoreStructuredLogEntry["event"],
    level: StatscoreStructuredLogEntry["level"],
    durationNs: bigint,
    httpStatus: number,
    internalCode: number,
    softFallback: boolean,
    attempt: number,
  ): void => {
    emitLog({
      event,
      level,
      traceId: query.traceId,
      tsMs: clock.nowMs(),
      durationNs,
      partnerId16: cfg.partnerId16,
      statScoreIdV3U32: cfg.statScoreIdV3U32,
      clientId: query.clientId,
      clientEventId: query.clientEventId,
      httpStatus,
      internalCode,
      softFallback,
      attempt,
    });
  };

  // 1. Pre-flight gate: abort BEFORE fetch when !statscoreActive or invalid clientId
  const preflightOutcome = evaluateStatscorePreflight(
    cfg,
    query.clientId,
    cursor,
  );
  if (!isStatscoreMountAllowed(preflightOutcome)) {
    if (cursor.kind === STATSCORE_KIND_INVALID_CLIENT_ID) {
      log("statscore.invalid_client_id", "warn", 0n, 0, 0, false, 0);
    }
    return {
      outcome32: cursor.outcome32,
      kind: cursor.kind,
      mountAllowed: false,
      softFallback: false,
      httpStatus: 0,
      internalCode: 0,
      payload: null,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const scratch =
    options.scratchBuffer ?? new Uint8Array(DEFAULT_SCRATCH_BYTES);
  const requestUrl = buildBookedEventsUrl(query);

  for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
    const startNs = clock.nowNs();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Awaited<ReturnType<typeof fetchFn>>;
    let clone: Awaited<ReturnType<typeof fetchFn>> | null = null;
    let bounded: BoundedRead;
    try {
      try {
        response = await fetchFn(requestUrl, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        // Boundary cast: this repo's type env carries both undici and Bun
        // fetch Response flavors; clone() returns the fetcher's flavor.
        clone = response.clone() as unknown as Awaited<
          ReturnType<typeof fetchFn>
        >;
        bounded = await readBoundedResponseIntoScratch(response, scratch);
      } finally {
        clearTimeout(timer);
      }
    } catch {
      const durationNs = clock.nowNs() - startNs;
      if (attempt < MAX_TRANSIENT_RETRIES) {
        log(
          "statscore.transient_retry",
          "warn",
          durationNs,
          HTTP_STATUS_CLIENT_TIMEOUT,
          0,
          false,
          attempt,
        );
        await sleepMs(computeFullJitterDelayMs(attempt));
        continue;
      }
      guardStatscoreBookedEventsResponse(
        cfg,
        query.clientId,
        HTTP_STATUS_CLIENT_TIMEOUT,
        null,
        scratch.subarray(0, 0),
        cursor,
      );
      log(
        "statscore.transient_exhausted",
        "error",
        durationNs,
        cursor.httpStatus,
        0,
        false,
        attempt,
      );
      return {
        outcome32: cursor.outcome32,
        kind: cursor.kind,
        mountAllowed: false,
        softFallback: false,
        httpStatus: cursor.httpStatus,
        internalCode: 0,
        payload: null,
      };
    }

    const durationNs = clock.nowNs() - startNs;
    const contentType = response.headers.get("content-type");
    const bodySlice = bounded.bytes;
    guardStatscoreBookedEventsResponse(
      cfg,
      query.clientId,
      response.status,
      contentType,
      bodySlice,
      cursor,
    );

    // 2. Bounded transient retry on HTTP 429 / 5xx (guard-classified)
    if (cursor.retryable) {
      if (attempt < MAX_TRANSIENT_RETRIES) {
        log(
          "statscore.transient_retry",
          "warn",
          durationNs,
          cursor.httpStatus,
          cursor.internalCode,
          false,
          attempt,
        );
        await sleepMs(computeFullJitterDelayMs(attempt));
        continue;
      }
      log(
        "statscore.transient_exhausted",
        "error",
        durationNs,
        cursor.httpStatus,
        cursor.internalCode,
        false,
        attempt,
      );
      return {
        outcome32: cursor.outcome32,
        kind: cursor.kind,
        mountAllowed: false,
        softFallback: false,
        httpStatus: cursor.httpStatus,
        internalCode: cursor.internalCode,
        payload: null,
      };
    }

    // 3. Expected API JSON 404 (internal_code: 12 ClientDb miss) -> soft fallback
    if (cursor.kind === STATSCORE_KIND_API_CLIENT_DB_MISS) {
      log(
        "statscore.miss",
        "info",
        durationNs,
        cursor.httpStatus,
        cursor.internalCode,
        true,
        attempt,
      );
      return {
        outcome32: cursor.outcome32,
        kind: cursor.kind,
        mountAllowed: false,
        softFallback: true,
        httpStatus: cursor.httpStatus,
        internalCode: cursor.internalCode,
        payload: null,
      };
    }

    // 4. Other API JSON 404 (non-12 internal code) -> soft fallback
    if (cursor.kind === STATSCORE_KIND_API_JSON_404) {
      log(
        "statscore.api_404",
        "warn",
        durationNs,
        cursor.httpStatus,
        cursor.internalCode,
        true,
        attempt,
      );
      return {
        outcome32: cursor.outcome32,
        kind: cursor.kind,
        mountAllowed: false,
        softFallback: true,
        httpStatus: cursor.httpStatus,
        internalCode: cursor.internalCode,
        payload: null,
      };
    }

    // 5. HTML Proxy / CDN 404 -> error telemetry + alert hook
    if (cursor.kind === STATSCORE_KIND_PROXY_HTML_404) {
      log(
        "statscore.proxy_html_404",
        "error",
        durationNs,
        cursor.httpStatus,
        0,
        false,
        attempt,
      );
      if (options.onProxyHtml404Alert !== undefined) {
        await options.onProxyHtml404Alert({
          alertCode: "ALERT_STATSCORE_PROXY_HTML_404",
          traceId: query.traceId,
          tsMs: clock.nowMs(),
          partnerId16: cfg.partnerId16,
          statScoreIdV3U32: cfg.statScoreIdV3U32,
          clientId: query.clientId,
          clientEventId: query.clientEventId,
          httpStatus: cursor.httpStatus,
          contentType,
          sampleBytesRead: bodySlice.byteLength,
        });
      }
      return {
        outcome32: cursor.outcome32,
        kind: cursor.kind,
        mountAllowed: false,
        softFallback: false,
        httpStatus: cursor.httpStatus,
        internalCode: 0,
        payload: null,
      };
    }

    // 6. HTML-on-200 login/WAF trap -> block mount
    if (cursor.kind === STATSCORE_KIND_HTML_200_TRAP) {
      log(
        "statscore.html_200_trap",
        "error",
        durationNs,
        cursor.httpStatus,
        0,
        false,
        attempt,
      );
      return {
        outcome32: cursor.outcome32,
        kind: cursor.kind,
        mountAllowed: false,
        softFallback: false,
        httpStatus: cursor.httpStatus,
        internalCode: 0,
        payload: null,
      };
    }

    // 7. Valid HTTP 200 JSON response -> decode and mount widget
    if (
      cursor.kind === STATSCORE_KIND_OK_MOUNT &&
      isStatscoreMountAllowed(cursor.outcome32)
    ) {
      let parsedPayload: TPayload | null = null;
      try {
        // Truncated scratch (body > buffer) re-reads the clone in full; the
        // 16 KiB ceiling bounds only the inspection path, never the payload.
        const text =
          bounded.truncated && clone !== null
            ? await clone.text()
            : (utf8Decoder ??= new TextDecoder()).decode(bodySlice);
        parsedPayload = JSON.parse(text) as TPayload;
      } catch {
        // Truncated/invalid 200 JSON -> fail closed without misclassifying as gate-disabled
        log(
          "statscore.invalid_json_200",
          "error",
          durationNs,
          cursor.httpStatus,
          0,
          false,
          attempt,
        );
        return {
          outcome32: STATSCORE_KIND_UPSTREAM_TRANSIENT,
          kind: STATSCORE_KIND_UPSTREAM_TRANSIENT,
          mountAllowed: false,
          softFallback: false,
          httpStatus: cursor.httpStatus,
          internalCode: 0,
          payload: null,
        };
      }
      if (shouldSampleSuccess(options.logSuccessSampleRate ?? 0)) {
        log(
          "statscore.booked_ok",
          "info",
          durationNs,
          cursor.httpStatus,
          0,
          false,
          attempt,
        );
      }
      return {
        outcome32: cursor.outcome32,
        kind: STATSCORE_KIND_OK_MOUNT,
        mountAllowed: true,
        softFallback: false,
        httpStatus: cursor.httpStatus,
        internalCode: 0,
        payload: parsedPayload,
      };
    }

    break;
  }

  return {
    outcome32: cursor.outcome32,
    kind: cursor.kind,
    mountAllowed: false,
    softFallback: cursor.softFallback,
    httpStatus: cursor.httpStatus,
    internalCode: cursor.internalCode,
    payload: null,
  };
}
