/**
 * @file lib/gslive_ajax_probe.ts
 * @description Read-only typed probe client for `POST /manager-tools/ajax.php`.
 *
 * Parses JSON envelopes via `res.text()` + `JSON.parse()` regardless of `content-type`
 * (the server labels JSON bodies `text/html; charset=UTF-8`), resolves sessions through
 * `Bun.secrets` with `Bun.env` fallback (`resolveManagerSession` — zero `security` CLI calls),
 * and classifies HTTP 403 permission denials (`NOT_PERMITTED`) distinctly from session expiry
 * (`SESSION_EXPIRED`) and Cloudflare challenges (`CHALLENGE`).
 *
 * Read-only actions only: no write actions, no session-refresh logic, no secret logging.
 */

import { MANAGER_REFERER, MANAGER_USER_AGENT } from "./manager_fetch.ts";
import {
  resolveManagerSession,
  type ActiveManagerSession,
  type ManagerSession,
  type SecretReader,
} from "./manager_session.ts";

export const GSLIVE_AJAX_URL =
  "https://plive.sportswidgets.pro/manager-tools/ajax.php" as const;

export const DEFAULT_GSLIVE_PARTNER_ID = "118" as const;

/** Upstream API contract version declared by this probe layer (matches `/api/v2` versioning). */
export const GSLIVE_AJAX_API_VERSION = 2 as const;

/** TTL for cached warm Manager Tools session before re-checking via `getBetLog`. */
export const SESSION_TTL_MS = 60_000 as const;

/** Short negative TTL after `SESSION_EXPIRED` to avoid stampeding the keychain. */
export const NEGATIVE_SESSION_TTL_MS = 5_000 as const;

/** Default symmetric jitter bound (±2.5s) applied to `SESSION_TTL_MS` cache entries. */
export const SESSION_TTL_JITTER_MS = 2_500 as const;

/** Explicit constant locking permission-refusal semantics across client, MCP, and doc tests. */
export const NOT_PERMITTED = "NOT_PERMITTED" as const;

export const API_VERSION_UNSUPPORTED = "API_VERSION_UNSUPPORTED" as const;

export type AjaxProbeStatus =
  | "OK"
  | typeof NOT_PERMITTED
  | typeof API_VERSION_UNSUPPORTED
  | "SESSION_EXPIRED"
  | "CHALLENGE"
  | "FORBIDDEN"
  | "THROTTLED"
  | "SERVER_ERROR"
  | "INVALID_JSON"
  | "API_ERROR"
  | "UNREACHABLE";

export type AjaxBodyEncoding = "form" | "json";

export type AjaxReadOnlyAction = "getBetLog" | "getBetLogEntries";

export interface AjaxEnvelope {
  readonly e: unknown;
  readonly r: unknown;
  readonly d: string | null;
}

export interface ClassifyAjaxInput {
  readonly httpStatus: number;
  readonly body: string;
  readonly contentType?: string | null;
  readonly cfMitigated?: string | null;
}

export interface AjaxClassification {
  readonly status: AjaxProbeStatus;
  readonly ok: boolean;
  readonly envelope: AjaxEnvelope | null;
  readonly error: string | null;
}

export interface AjaxProbeResult {
  readonly action: string;
  readonly encoding: AjaxBodyEncoding;
  readonly url: string;
  readonly httpStatus: number | null;
  readonly contentType: string | null;
  readonly bytes: number;
  readonly cfMitigated: string | null;
  readonly status: AjaxProbeStatus;
  readonly ok: boolean;
  readonly envelope: AjaxEnvelope | null;
  readonly error: string | null;
  readonly latencyMs: number;
  readonly checkedAt: string;
}

export class GsliveAjaxSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GsliveAjaxSessionError";
  }
}

export interface LoadManagerSessionOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly secretReader?: SecretReader | null;
}

export interface GetWarmSessionOptions extends ProbeActionOptions {
  readonly ttlMs?: number;
  readonly negativeTtlMs?: number;
  readonly jitterMs?: number;
}

export interface ProbeActionOptions extends LoadManagerSessionOptions {
  readonly encoding?: AjaxBodyEncoding;
  readonly ajaxUrl?: string;
  readonly session?: ActiveManagerSession;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly logProbe?: ((line: string) => void) | null;
}

const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");
const NOT_PERMITTED_PATTERN = /not permitted|not authorized/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrorCode(value: unknown): boolean {
  return value !== undefined && value !== 0 && value !== "0" && value !== false;
}

/**
 * Always parse via `JSON.parse()` on the raw text body — never gate on `content-type`,
 * because `/manager-tools/ajax.php` returns JSON labeled `text/html; charset=UTF-8`.
 */
function parseJsonText(
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false };
  }
}

function extractEnvelope(value: unknown): AjaxEnvelope | null {
  if (!isRecord(value) || !("e" in value)) return null;
  return {
    e: value["e"],
    r: "r" in value ? value["r"] : null,
    d: typeof value["d"] === "string" ? value["d"] : null,
  };
}

/**
 * Pure classification over an `ajax.php` HTTP response.
 *
 * `403` splits into:
 *   - `CHALLENGE` when `cf-mitigated` is non-empty,
 *   - `NOT_PERMITTED` when the JSON `{ e, r, d }` envelope or body reports permission refusal,
 *   - `FORBIDDEN` otherwise.
 * `401`, `3xx`, and empty/HTML `2xx` login bodies classify as `SESSION_EXPIRED`.
 */
export function classify(input: ClassifyAjaxInput): AjaxClassification {
  const trimmed = input.body.trim();
  const parsedResult = parseJsonText(trimmed);
  const envelope = parsedResult.ok ? extractEnvelope(parsedResult.value) : null;
  const cfMitigated = (input.cfMitigated ?? "").trim();

  if (input.httpStatus >= 300 && input.httpStatus < 400) {
    return {
      status: "SESSION_EXPIRED",
      ok: false,
      envelope,
      error: `HTTP ${input.httpStatus} redirect — manager session expired`,
    };
  }
  if (input.httpStatus === 401) {
    return {
      status: "SESSION_EXPIRED",
      ok: false,
      envelope,
      error: "HTTP 401 — manager session expired",
    };
  }
  if (input.httpStatus === 403) {
    if (cfMitigated !== "") {
      return {
        status: "CHALLENGE",
        ok: false,
        envelope,
        error: `Cloudflare challenge (cf-mitigated: ${cfMitigated})`,
      };
    }
    const detail = envelope?.d?.trim() || trimmed;
    if (
      (envelope !== null && isErrorCode(envelope.e)) ||
      NOT_PERMITTED_PATTERN.test(detail)
    ) {
      return {
        status: NOT_PERMITTED,
        ok: false,
        envelope,
        error:
          envelope?.d?.trim() ||
          "HTTP 403 — action is not permitted for this operator role",
      };
    }
    return {
      status: "FORBIDDEN",
      ok: false,
      envelope,
      error: "HTTP 403 — access denied",
    };
  }
  if (input.httpStatus === 400) {
    const parsedObj =
      parsedResult.ok && isRecord(parsedResult.value)
        ? parsedResult.value
        : null;
    const nestedErr =
      parsedObj !== null && isRecord(parsedObj["error"])
        ? parsedObj["error"]
        : null;
    const errCode =
      nestedErr !== null && typeof nestedErr["code"] === "string"
        ? nestedErr["code"]
        : "";
    const errMsg =
      nestedErr !== null && typeof nestedErr["message"] === "string"
        ? nestedErr["message"]
        : "";
    const versionHaystack = [errCode, errMsg, envelope?.d ?? "", trimmed].join(
      " ",
    );
    if (
      errCode === "UNSUPPORTED_API_VERSION" ||
      /UNSUPPORTED_API_VERSION/i.test(versionHaystack)
    ) {
      return {
        status: API_VERSION_UNSUPPORTED,
        ok: false,
        envelope,
        error:
          errMsg ||
          envelope?.d?.trim() ||
          `HTTP 400 — upstream rejected API version (UNSUPPORTED_API_VERSION)`,
      };
    }
    return {
      status: "API_ERROR",
      ok: false,
      envelope,
      error: errMsg || envelope?.d?.trim() || "HTTP 400 — bad request",
    };
  }
  if (input.httpStatus === 429) {
    return {
      status: "THROTTLED",
      ok: false,
      envelope,
      error: "HTTP 429 — rate limited",
    };
  }
  if (input.httpStatus >= 500) {
    return {
      status: "SERVER_ERROR",
      ok: false,
      envelope,
      error: `HTTP ${input.httpStatus} from ajax.php`,
    };
  }
  if (input.httpStatus < 200 || input.httpStatus >= 300) {
    return {
      status: "FORBIDDEN",
      ok: false,
      envelope,
      error: `Unexpected HTTP ${input.httpStatus} from ajax.php`,
    };
  }

  if (trimmed === "" || trimmed.startsWith("<")) {
    return {
      status: "SESSION_EXPIRED",
      ok: false,
      envelope: null,
      error: `HTTP ${input.httpStatus} returned empty or HTML body — login page`,
    };
  }
  if (!parsedResult.ok) {
    return {
      status: "INVALID_JSON",
      ok: false,
      envelope: null,
      error: `HTTP ${input.httpStatus} returned invalid JSON`,
    };
  }
  if (envelope !== null && isErrorCode(envelope.e)) {
    const message =
      envelope.d?.trim() || `API error envelope e=${String(envelope.e)}`;
    if (NOT_PERMITTED_PATTERN.test(message)) {
      return { status: NOT_PERMITTED, ok: false, envelope, error: message };
    }
    if (String(envelope.e) === "401") {
      return { status: "SESSION_EXPIRED", ok: false, envelope, error: message };
    }
    return { status: "API_ERROR", ok: false, envelope, error: message };
  }
  return { status: "OK", ok: true, envelope, error: null };
}

/**
 * Resolve the Manager Tools session using `Bun.secrets` (no `security` CLI subprocess)
 * with `Bun.env` fallback. Delegates directly to {@link resolveManagerSession}.
 */
export async function loadManagerSession(
  options: LoadManagerSessionOptions = {},
): Promise<ManagerSession> {
  return await resolveManagerSession(options.env, options.secretReader);
}

interface WarmSessionEntry {
  readonly expiresAt: number;
  readonly session: ActiveManagerSession;
  readonly healthy: boolean;
}

let cachedSession: WarmSessionEntry | null = null;
let inflightSession: Promise<ActiveManagerSession> | null = null;

/** Clear the warm session cache and any in-flight handle (for tests or operator reset). */
export function resetWarmSessionCacheForTests(): void {
  cachedSession = null;
  inflightSession = null;
}

/**
 * Invalidate the warm session cache only on session failure (`SESSION_EXPIRED`).
 * `NOT_PERMITTED` is an action-level refusal and intentionally leaves the session warm.
 */
export function invalidateWarmSessionIfExpired(status: AjaxProbeStatus): void {
  if (status === "SESSION_EXPIRED") {
    cachedSession = null;
  }
}

/**
 * Non-cryptographic fingerprint (`Bun.hash`) of a redacted response envelope for log dedupe.
 * Never hashes cookie or `x-gs-session` headers.
 */
export function envelopeFingerprint(envelope: AjaxEnvelope | null): string {
  return Bun.hash(JSON.stringify(envelope)).toString(16);
}

/**
 * Keep the keychain session warm across calls instead of re-reading `Bun.secrets` every time.
 * Collapses concurrent refreshes via `inflightSession`, applies TTL jitter to avoid stampedes,
 * and caches `SESSION_EXPIRED` under a short negative TTL (`NEGATIVE_SESSION_TTL_MS`).
 * `NOT_PERMITTED` never invalidates the cache. Throws {@link GsliveAjaxSessionError} when unconfigured.
 */
export async function getWarmSession(
  options: GetWarmSessionOptions = {},
): Promise<ActiveManagerSession> {
  const nowFn = options.now ?? Date.now;
  const nowMs = nowFn();
  const ttlMs = options.ttlMs ?? SESSION_TTL_MS;
  const negativeTtlMs = options.negativeTtlMs ?? NEGATIVE_SESSION_TTL_MS;
  const jitterMs =
    options.jitterMs ??
    (ttlMs >= SESSION_TTL_JITTER_MS * 2 ? SESSION_TTL_JITTER_MS : 0);

  if (cachedSession !== null && nowMs < cachedSession.expiresAt) {
    return cachedSession.session;
  }
  if (inflightSession !== null) {
    return inflightSession;
  }

  inflightSession = (async () => {
    const session =
      options.session ??
      (await loadManagerSession({
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.secretReader === undefined
          ? {}
          : { secretReader: options.secretReader }),
      }));
    if (session.source === "none") {
      cachedSession = null;
      throw new GsliveAjaxSessionError(
        "No GSLive manager session configured (provision via Bun.secrets or Bun.env).",
      );
    }
    const probe = await probeAction(
      "getBetLog",
      { betId: "0", partnerId: DEFAULT_GSLIVE_PARTNER_ID },
      {
        ...options,
        encoding: "form",
        session,
        now: nowFn,
      },
    );
    const healthy = probe.status === "OK";
    const baseTtl = healthy
      ? ttlMs
      : probe.status === "SESSION_EXPIRED"
        ? negativeTtlMs
        : ttlMs;
    const jitterOffset =
      jitterMs > 0 ? Math.floor(Math.random() * (jitterMs * 2)) - jitterMs : 0;
    cachedSession = {
      expiresAt: nowFn() + Math.max(1, baseTtl + jitterOffset),
      session,
      healthy,
    };
    return session;
  })().finally(() => {
    inflightSession = null;
  });

  return inflightSession;
}

function encodeParams(
  action: string,
  params: Readonly<Record<string, unknown>>,
  encoding: AjaxBodyEncoding,
): { readonly contentType: string; readonly body: string } {
  if (encoding === "json") {
    return {
      contentType: "application/json",
      body: JSON.stringify({ action, ...params }),
    };
  }
  const form = new URLSearchParams();
  form.set("action", action);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    form.set(
      key,
      typeof value === "string"
        ? value
        : typeof value === "number" || typeof value === "boolean"
          ? String(value)
          : JSON.stringify(value),
    );
  }
  return {
    contentType: "application/x-www-form-urlencoded",
    body: form.toString(),
  };
}

function withInspect(
  result: AjaxProbeResult,
): AjaxProbeResult & { readonly [INSPECT_CUSTOM]: () => string } {
  return {
    ...result,
    [INSPECT_CUSTOM]: () => {
      const http = result.httpStatus === null ? "—" : String(result.httpStatus);
      const err = result.error === null ? "" : ` — ${result.error}`;
      return `AjaxProbe(${result.action} [${result.encoding}]: ${result.status} HTTP ${http}${err})`;
    },
  };
}

const CANONICAL_GSLIVE_AJAX_URL = new URL(GSLIVE_AJAX_URL);

function assertAllowedAjaxUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(
      "Refusing ajaxUrl containing embedded credentials; expected canonical plive endpoint or loopback.",
    );
  }
  const isCanonicalProduction =
    parsed.protocol === CANONICAL_GSLIVE_AJAX_URL.protocol &&
    parsed.hostname === CANONICAL_GSLIVE_AJAX_URL.hostname &&
    parsed.port === CANONICAL_GSLIVE_AJAX_URL.port &&
    parsed.pathname === CANONICAL_GSLIVE_AJAX_URL.pathname &&
    parsed.search === "" &&
    parsed.hash === "";
  const isLoopback =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
  if (!isCanonicalProduction && !isLoopback) {
    throw new Error(
      `Refusing ajaxUrl outside allowlist (${GSLIVE_AJAX_URL} or http://127.0.0.1 / http://localhost).`,
    );
  }
  return parsed;
}

/**
 * Execute one `POST /manager-tools/ajax.php` action probe using `URL`, `Headers`,
 * `URLSearchParams` (for `encoding: "form"`, default) or JSON, and `res.text()` + `JSON.parse()`.
 *
 * Throws {@link GsliveAjaxSessionError} when no session is available; never logs or returns
 * cookie or `x-gs-session` values.
 */
export async function probeAction(
  action: string,
  params: Readonly<Record<string, unknown>> = {},
  options: ProbeActionOptions = {},
): Promise<AjaxProbeResult> {
  const encoding: AjaxBodyEncoding = options.encoding ?? "form";
  const now = options.now ?? Date.now;
  const checkedAt = new Date(now()).toISOString();
  const targetUrl = assertAllowedAjaxUrl(options.ajaxUrl ?? GSLIVE_AJAX_URL);

  const session =
    options.session ??
    (await loadManagerSession({
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.secretReader === undefined
        ? {}
        : { secretReader: options.secretReader }),
    }));
  if (session.source === "none") {
    throw new GsliveAjaxSessionError(
      "No GSLive manager session configured (provision via Bun.secrets or Bun.env).",
    );
  }

  const encoded = encodeParams(action, params, encoding);
  const headers = new Headers({
    accept: "application/json, gzip, deflate, br",
    "content-type": encoded.contentType,
    cookie: session.cookieHeader,
    referer: MANAGER_REFERER,
    "user-agent": MANAGER_USER_AGENT,
  });
  if (session.sessionGate !== "") {
    headers.set("x-gs-session", session.sessionGate);
  }

  const t0 = performance.now();
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(targetUrl, {
      method: "POST",
      headers,
      body: encoded.body,
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    const latencyMs = Math.max(0, performance.now() - t0);
    const rawBody = await res.text();
    const contentType = res.headers.get("content-type");
    const cfMitigated = res.headers.get("cf-mitigated");
    const classified = classify({
      httpStatus: res.status,
      body: rawBody,
      contentType,
      cfMitigated,
    });
    const result = withInspect({
      action,
      encoding,
      url: targetUrl.toString(),
      httpStatus: res.status,
      contentType,
      bytes: Buffer.byteLength(rawBody, "utf8"),
      cfMitigated,
      status: classified.status,
      ok: classified.ok,
      envelope: classified.envelope,
      error: classified.error,
      latencyMs,
      checkedAt,
    });
    if (options.logProbe) {
      const fp = envelopeFingerprint(result.envelope);
      options.logProbe(
        `[gslive-probe] action=${action} status=${result.status} ms=${latencyMs.toFixed(1)} fp=${fp}`,
      );
    }
    return result;
  } catch (error) {
    const latencyMs = Math.max(0, performance.now() - t0);
    const result = withInspect({
      action,
      encoding,
      url: targetUrl.toString(),
      httpStatus: null,
      contentType: null,
      bytes: 0,
      cfMitigated: null,
      status: "UNREACHABLE",
      ok: false,
      envelope: null,
      error:
        error instanceof Error && error.name === "TimeoutError"
          ? "timed out waiting for ajax.php"
          : "no response from ajax.php (network, DNS, or TLS)",
      latencyMs,
      checkedAt,
    });
    if (options.logProbe) {
      const fp = envelopeFingerprint(result.envelope);
      options.logProbe(
        `[gslive-probe] action=${action} status=${result.status} ms=${latencyMs.toFixed(1)} fp=${fp}`,
      );
    }
    return result;
  }
}

/** Read-only probe for single-bet `getBetLog`. */
export async function probeGetBetLog(
  betId = "0",
  options: ProbeActionOptions & { readonly partnerId?: string } = {},
): Promise<AjaxProbeResult> {
  const { partnerId = DEFAULT_GSLIVE_PARTNER_ID, ...probeOpts } = options;
  return await probeAction("getBetLog", { betId, partnerId }, probeOpts);
}

/** Read-only probe for bulk `getBetLogEntries`. */
export async function probeGetBetLogEntries(
  betIds: readonly string[] = [],
  options: ProbeActionOptions = {},
): Promise<AjaxProbeResult> {
  return await probeAction("getBetLogEntries", { betIds }, options);
}
