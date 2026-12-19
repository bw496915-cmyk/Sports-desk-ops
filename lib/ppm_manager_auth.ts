/**
 * @file lib/ppm_manager_auth.ts
 * @description Auth, session resolution, checkSession verification, and credential login
 * for `https://ppm.sportswidgets.pro/manager-tools/` (strictly isolated from `plive`
 * `GSLIVE_*` sessions).
 *
 * Verified against the public SPA bundle (`ppm.sportswidgets.pro/manager-tools/assets/index-CCK-57Zs.js`,
 * SHA-256 `7e313e22a39c837501d5fc8922917dbc36d4121051c5bb84d427c22588d16d33`):
 *   - Login UI:   `https://ppm.sportswidgets.pro/manager-tools/#/login`
 *   - Sign-in:    `POST /api/v3/manager-tools/signin/` (`{ checkSession: true }` or `{ username, password }`)
 *   - Common:     `GET  /api/v3/manager-tools/common/`
 *   - AJAX data:  `POST /manager-tools/ajax.php` (`{ action: "getBetReport", partnerUserId, ... }`)
 *   - Auth pair:  `Cookie: GSID=<id>` + `x-gs-session: <ganchrowSessionId>`
 *
 * Unauthenticated `checkSession` measured 2026-12-14:
 *   HTTP 403, `content-type: text/html; charset=UTF-8`, `{"e":1,"r":[],"d":"Could not log in"}`.
 *
 * Security: no cookies, session gates, usernames, or passwords are ever logged or echoed in errors.
 */

import { randomBytes } from "node:crypto";
import { CookieMap, env, secrets } from "bun";
import {
  CANONICAL_SECRETS_SERVICE,
  getSecretBounded,
  setSecretBounded,
} from "./secrets.ts";

export const PPM_MANAGER_ORIGIN = "https://ppm.sportswidgets.pro" as const;
export const PPM_MANAGER_BASE_URL =
  `${PPM_MANAGER_ORIGIN}/manager-tools/` as const;
export const PPM_MANAGER_LOGIN_URL =
  `${PPM_MANAGER_ORIGIN}/manager-tools/#/login` as const;
export const PPM_MANAGER_SIGNIN_URL =
  `${PPM_MANAGER_ORIGIN}/api/v3/manager-tools/signin/` as const;
export const PPM_MANAGER_COMMON_URL =
  `${PPM_MANAGER_ORIGIN}/api/v3/manager-tools/common/` as const;
export const PPM_MANAGER_AJAX_URL =
  `${PPM_MANAGER_ORIGIN}/manager-tools/ajax.php` as const;

export const PPM_SESSION_SECRET = {
  service: CANONICAL_SECRETS_SERVICE,
  name: "PPM_SESSION_ID",
} as const;
export const PPM_COOKIE_HEADER_SECRET = {
  service: CANONICAL_SECRETS_SERVICE,
  name: "PPM_COOKIE_HEADER",
} as const;
export const PPM_GATE_SECRET = {
  service: CANONICAL_SECRETS_SERVICE,
  name: "PPM_GANCHROW_SESSION",
} as const;
export const PPM_USERNAME_SECRET = {
  service: CANONICAL_SECRETS_SERVICE,
  name: "PPM_USERNAME",
} as const;
export const PPM_PASSWORD_SECRET = {
  service: CANONICAL_SECRETS_SERVICE,
  name: "PPM_PASSWORD",
} as const;
export const PPM_IP_MASK_SALT_SECRET = {
  service: CANONICAL_SECRETS_SERVICE,
  name: "PPM_IP_MASK_SALT",
} as const;

const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");

export type PpmSessionSource = "env-cookie" | "env" | "keychain" | "none";

const ppmSessionVault = new WeakMap<
  ActivePpmManagerSession,
  { cookieHeader: string; sessionGate: string; disposed: boolean }
>();

export interface ActivePpmManagerSession extends Disposable {
  readonly source: Exclude<PpmSessionSource, "none">;
  readonly hasGate: boolean;
  readonly disposed: boolean;
  /** Read the Cookie header from the WeakMap vault; returns `""` once disposed. */
  readCookieHeader(): string;
  /** Read `x-gs-session` from the WeakMap vault; returns `""` once disposed. */
  readSessionGate(): string;
  /** Wipe stored credentials from the WeakMap vault (idempotent). */
  dispose(): void;
  [Symbol.dispose](): void;
  toJSON(): {
    readonly source: Exclude<PpmSessionSource, "none">;
    readonly hasCookie: boolean;
    readonly hasGate: boolean;
    readonly disposed: boolean;
  };
  readonly [INSPECT_CUSTOM]: () => string;
}

export interface NoPpmManagerSession {
  readonly source: "none";
}

export type PpmManagerSession = ActivePpmManagerSession | NoPpmManagerSession;

export interface PpmSecretReader {
  get(options: {
    readonly service: string;
    readonly name: string;
  }): Promise<string | null>;
}

export interface PpmSecretWriter {
  set(options: {
    readonly service: string;
    readonly name: string;
    readonly value: string;
    readonly persist?: string;
  }): Promise<void>;
}

export interface PpmCredentialReader {
  get(name: "PPM_USERNAME" | "PPM_PASSWORD"): Promise<string | null>;
}

export type PpmSigninStatus =
  "OK" | "UNAUTHENTICATED" | "CLOUDFLARE_BLOCKED" | "REDIRECTED" | "ERROR";

export interface PpmSigninMeta {
  readonly hasSessionId: boolean;
  readonly hasGate: boolean;
  readonly hasPartner: boolean;
  readonly partner?: string | number;
}

export interface PpmSigninClassification {
  readonly status: PpmSigninStatus;
  readonly ok: boolean;
  readonly httpStatus: number;
  readonly sessionGate: string;
  readonly gsid: string;
  readonly errorCode?: number;
  readonly message?: string;
  readonly meta?: PpmSigninMeta;
}

function requireVaultEntry(session: ActivePpmManagerSession): {
  cookieHeader: string;
  sessionGate: string;
  disposed: boolean;
} {
  const entry = ppmSessionVault.get(session);
  if (entry === undefined || entry.disposed) {
    throw new Error("PPM manager session has been disposed");
  }
  return entry;
}

function makeActiveSession(
  source: Exclude<PpmSessionSource, "none">,
  cookieHeader: string,
  sessionGate: string,
): ActivePpmManagerSession {
  const hasGateInitial = sessionGate !== "";
  const dispose = (): void => {
    const entry = ppmSessionVault.get(handle);
    if (entry === undefined || entry.disposed) return;
    entry.disposed = true;
    entry.cookieHeader = "";
    entry.sessionGate = "";
    ppmSessionVault.delete(handle);
  };
  const handle: ActivePpmManagerSession = {
    source,
    get hasGate() {
      const entry = ppmSessionVault.get(handle);
      return entry !== undefined && !entry.disposed && entry.sessionGate !== "";
    },
    get disposed() {
      const entry = ppmSessionVault.get(handle);
      return entry === undefined || entry.disposed;
    },
    readCookieHeader() {
      const entry = ppmSessionVault.get(handle);
      return entry === undefined || entry.disposed ? "" : entry.cookieHeader;
    },
    readSessionGate() {
      const entry = ppmSessionVault.get(handle);
      return entry === undefined || entry.disposed ? "" : entry.sessionGate;
    },
    dispose,
    [Symbol.dispose]() {
      dispose();
    },
    toJSON() {
      const entry = ppmSessionVault.get(handle);
      const isDisposed = entry === undefined || entry.disposed;
      return {
        source,
        hasCookie: !isDisposed && entry.cookieHeader !== "",
        hasGate: isDisposed ? false : entry.sessionGate !== "",
        disposed: isDisposed,
      };
    },
    [INSPECT_CUSTOM]() {
      const entry = ppmSessionVault.get(handle);
      const isDisposed = entry === undefined || entry.disposed;
      return `PpmManagerSession(source=${source}, hasGate=${isDisposed ? false : hasGateInitial}, disposed=${isDisposed}, redacted)`;
    },
  };
  ppmSessionVault.set(handle, {
    cookieHeader,
    sessionGate,
    disposed: false,
  });
  return handle;
}

function defaultSecretReader(): PpmSecretReader | null {
  try {
    if (secrets !== undefined && typeof secrets.get === "function") {
      return { get: (options) => getSecretBounded(secrets, options) };
    }
  } catch {
    // ignore: Bun.secrets unavailable; env fallbacks still apply.
    // Bun.secrets unavailable; env fallbacks still apply.
  }
  return null;
}

function defaultSecretWriter(): PpmSecretWriter | null {
  try {
    if (secrets !== undefined && typeof secrets.set === "function") {
      return {
        set: (options) =>
          setSecretBounded(
            secrets,
            options as Parameters<typeof setSecretBounded>[1],
          ),
      };
    }
  } catch {
    // ignore: Bun.secrets unavailable.
    // Bun.secrets unavailable.
  }
  return null;
}

const MAX_PPM_MESSAGE_LEN = 200;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function safeDecodeCookieValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // ignore: fail-closed fallback return (value) when the guarded operation throws
    return value;
  }
}

function sanitizePpmMessage(
  raw: unknown,
  fallback: string,
  maxLen = MAX_PPM_MESSAGE_LEN,
): string {
  if (typeof raw !== "string") return fallback;
  let cleaned = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    cleaned += code < 0x20 || code === 0x7f ? " " : raw[i]!;
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (cleaned === "") return fallback;
  return cleaned.length > maxLen
    ? `${cleaned.slice(0, maxLen - 3)}...`
    : cleaned;
}

function normalizeCookieHeader(raw: string): string {
  if (hasControlChars(raw)) return "";
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (!trimmed.includes("=")) {
    const decoded = safeDecodeCookieValue(trimmed);
    if (decoded === "" || hasControlChars(decoded) || decoded.includes(";")) {
      return "";
    }
    return `GSID=${decoded}`;
  }
  try {
    const jar = new CookieMap(trimmed);
    const deduped = new Map<string, { name: string; value: string }>();
    let hasGsid = false;
    for (const [name, value] of jar.entries()) {
      const cleanName = name.trim();
      const cleanValue = value.trim();
      if (
        cleanName === "" ||
        cleanValue === "" ||
        hasControlChars(cleanName) ||
        hasControlChars(cleanValue) ||
        cleanName.includes(";") ||
        cleanValue.includes(";") ||
        cleanName.includes("=")
      ) {
        return "";
      }
      const key = cleanName.toUpperCase() === "GSID" ? "GSID" : cleanName;
      if (key === "GSID") hasGsid = true;
      deduped.set(key, { name: cleanName, value: cleanValue });
    }
    if (!hasGsid) return "";
    return [...deduped.values()]
      .map(({ name, value }) => `${name}=${value}`)
      .join("; ");
  } catch {
    // ignore: fail-closed fallback return ("") when the guarded operation throws
    return "";
  }
}

export function extractGsidFromSetCookie(res: Response): string {
  const cookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  for (const cookie of cookies) {
    if (hasControlChars(cookie)) return "";
  }
  for (const cookie of cookies) {
    const match = /(?:^|;\s*)GSID=([^;]+)/i.exec(cookie);
    if (match !== null) {
      const decoded = safeDecodeCookieValue(match[1]!.trim());
      if (decoded === "" || hasControlChars(decoded) || decoded.includes(";")) {
        return "";
      }
      return decoded;
    }
  }
  return "";
}

export function extractFullCookieHeaderFromSetCookie(res: Response): string {
  const cookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  const deduped = new Map<string, { name: string; value: string }>();
  let hasGsid = false;
  for (const raw of cookies) {
    if (hasControlChars(raw)) return "";
    const first = raw.split(";")[0]?.trim() ?? "";
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = safeDecodeCookieValue(first.slice(eq + 1).trim()).trim();
    if (
      name === "" ||
      value === "" ||
      hasControlChars(name) ||
      hasControlChars(value) ||
      name.includes(";") ||
      value.includes(";")
    ) {
      return "";
    }
    const key = name.toUpperCase() === "GSID" ? "GSID" : name;
    if (key === "GSID") hasGsid = true;
    deduped.set(key, { name, value });
  }
  if (!hasGsid) return "";
  return [...deduped.values()]
    .map(({ name, value }) => `${name}=${value}`)
    .join("; ");
}

function extractBodyGsid(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{")) return "";
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return "";
    }
    const parsed = value as Record<string, unknown>;
    const raw =
      typeof parsed.gsid === "string"
        ? parsed.gsid
        : typeof parsed.GSID === "string"
          ? parsed.GSID
          : "";
    return raw.trim();
  } catch {
    // ignore: fail-closed fallback return ("") when the guarded operation throws
    return "";
  }
}

/**
 * Browser-aligned headers scoped strictly to `https://ppm.sportswidgets.pro`.
 * Never sends `plive.sportswidgets.pro` Origin/Referer.
 */
export function buildPpmManagerHeaders(options?: {
  readonly accept?: string | undefined;
  readonly contentType?: string | undefined;
  readonly cookieHeader?: string | undefined;
  readonly sessionGate?: string | undefined;
}): Record<string, string> {
  const headers: Record<string, string> = {
    accept: options?.accept ?? "application/json",
    origin: PPM_MANAGER_ORIGIN,
    referer: PPM_MANAGER_BASE_URL,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
  };
  if (options?.contentType) headers["content-type"] = options.contentType;
  if (options?.cookieHeader) headers.cookie = options.cookieHeader;
  if (options?.sessionGate) headers["x-gs-session"] = options.sessionGate;
  return headers;
}

/** Resolve `x-gs-session` from `PPM_GANCHROW_SESSION` (env, then keychain). */
export async function resolvePpmSessionGate(
  environment: Readonly<Record<string, string | undefined>> = env,
  secretReader: PpmSecretReader | null = defaultSecretReader(),
): Promise<string> {
  const fromEnv = (environment.PPM_GANCHROW_SESSION ?? "").trim();
  if (fromEnv !== "" && !hasControlChars(fromEnv)) return fromEnv;
  if (secretReader === null) return "";
  try {
    const fromKeychain =
      (await secretReader.get(PPM_GATE_SECRET))?.trim() ?? "";
    return fromKeychain !== "" && !hasControlChars(fromKeychain)
      ? fromKeychain
      : "";
  } catch {
    // ignore: fail-closed fallback return ("") when the guarded operation throws
    return "";
  }
}

/**
 * Resolve the PPM Manager Tools session strictly from `PPM_*` env/keychain entries.
 * Never falls back to `plive` `GSLIVE_*` entries (verified separate auth domains).
 */
export async function resolvePpmManagerSession(
  environment: Readonly<Record<string, string | undefined>> = env,
  secretReader: PpmSecretReader | null = defaultSecretReader(),
): Promise<PpmManagerSession> {
  const envCookie = normalizeCookieHeader(environment.PPM_COOKIE_HEADER ?? "");
  if (envCookie !== "") {
    const gate = await resolvePpmSessionGate(environment, secretReader);
    return makeActiveSession("env-cookie", envCookie, gate);
  }
  const envGsid = normalizeCookieHeader(environment.PPM_SESSION_ID ?? "");
  if (envGsid !== "") {
    const gate = await resolvePpmSessionGate(environment, secretReader);
    return makeActiveSession("env", envGsid, gate);
  }
  if (secretReader !== null) {
    try {
      const fullCookie = normalizeCookieHeader(
        (await secretReader.get(PPM_COOKIE_HEADER_SECRET)) ?? "",
      );
      if (fullCookie !== "") {
        const gate = await resolvePpmSessionGate(environment, secretReader);
        return makeActiveSession("keychain", fullCookie, gate);
      }
    } catch {
      // ignore: Fall through to GSID-only entry.
      // Fall through to GSID-only entry.
    }
    try {
      const gsid = normalizeCookieHeader(
        (await secretReader.get(PPM_SESSION_SECRET)) ?? "",
      );
      if (gsid !== "") {
        const gate = await resolvePpmSessionGate(environment, secretReader);
        return makeActiveSession("keychain", gsid, gate);
      }
    } catch {
      // ignore: Locked/absent keychain is treated as unconfigured.
      // Locked/absent keychain is treated as unconfigured.
    }
  }
  return { source: "none" };
}

/** Resolve PPM credentials from `PPM_USERNAME`/`PPM_PASSWORD` (env, then keychain). */
export function createPpmCredentialReader(
  environment: Readonly<Record<string, string | undefined>> = env,
  secretReader: PpmSecretReader | null = defaultSecretReader(),
): PpmCredentialReader {
  return {
    async get(name) {
      const fromEnv = (environment[name] ?? "").trim();
      if (fromEnv !== "") return fromEnv;
      if (secretReader === null) return null;
      const entry =
        name === "PPM_USERNAME" ? PPM_USERNAME_SECRET : PPM_PASSWORD_SECRET;
      try {
        const val = (await secretReader.get(entry))?.trim() ?? "";
        return val === "" ? null : val;
      } catch {
        // ignore: fail-closed fallback return (null) when the guarded operation throws
        return null;
      }
    },
  };
}

/**
 * Classify a `POST /api/v3/manager-tools/signin/` response.
 * Parses JSON even when `content-type` is `text/html; charset=UTF-8`.
 */
export function classifyPpmSigninResponse(
  res: Response,
  rawText: string,
): PpmSigninClassification {
  const cookieGsid = extractGsidFromSetCookie(res);
  const trimmed = rawText.trim();

  if (res.status >= 300 && res.status < 400) {
    return {
      status: "REDIRECTED",
      ok: false,
      httpStatus: res.status,
      sessionGate: "",
      gsid: "",
      message: `signin redirected (HTTP ${res.status})`,
    };
  }
  if (
    /cf-challenge|cf-mitigated|__cf_bm/i.test(rawText) ||
    (trimmed.startsWith("<") && /cloudflare/i.test(rawText))
  ) {
    return {
      status: "CLOUDFLARE_BLOCKED",
      ok: false,
      httpStatus: res.status,
      sessionGate: "",
      gsid: "",
      message: "PPM signin blocked by Cloudflare challenge",
    };
  }

  let parsed: Record<string, unknown> | null = null;
  if (trimmed.startsWith("{")) {
    try {
      const value = JSON.parse(trimmed) as unknown;
      if (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value)
      ) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }

  if (res.status === 401 || res.status === 403) {
    const errCode = typeof parsed?.e === "number" ? parsed.e : undefined;
    const msg = sanitizePpmMessage(parsed?.d, `HTTP ${res.status}`);
    return {
      status: "UNAUTHENTICATED",
      ok: false,
      httpStatus: res.status,
      sessionGate: "",
      gsid: "",
      ...(errCode === undefined ? {} : { errorCode: errCode }),
      message: msg,
    };
  }

  if (!res.ok) {
    return {
      status: "ERROR",
      ok: false,
      httpStatus: res.status,
      sessionGate: "",
      gsid: "",
      message: `PPM signin returned HTTP ${res.status}`,
    };
  }

  if (parsed === null) {
    return {
      status: "ERROR",
      ok: false,
      httpStatus: res.status,
      sessionGate: "",
      gsid: "",
      message: "PPM signin returned non-JSON body",
    };
  }

  if (parsed.e === 1) {
    const msg = sanitizePpmMessage(parsed.d, "PPM signin rejected");
    return {
      status: "UNAUTHENTICATED",
      ok: false,
      httpStatus: res.status,
      sessionGate: "",
      gsid: "",
      errorCode: 1,
      message: msg,
    };
  }

  const gate =
    typeof parsed.ganchrowSessionId === "string" &&
    !hasControlChars(parsed.ganchrowSessionId)
      ? parsed.ganchrowSessionId.trim()
      : "";
  const bodyGsid =
    typeof parsed.gsid === "string"
      ? parsed.gsid.trim()
      : typeof parsed.GSID === "string"
        ? parsed.GSID.trim()
        : "";
  const hasGsid = cookieGsid !== "" || bodyGsid !== "";
  const hasSessionId =
    typeof parsed.sessionId === "string" && parsed.sessionId.trim() !== "";
  const partner =
    typeof parsed.partner === "string" || typeof parsed.partner === "number"
      ? parsed.partner
      : undefined;

  if (gate === "" && !hasSessionId && !hasGsid) {
    return {
      status: "UNAUTHENTICATED",
      ok: false,
      httpStatus: res.status,
      sessionGate: "",
      gsid: "",
      message: "PPM signin returned no session markers",
    };
  }

  return {
    status: "OK",
    ok: true,
    httpStatus: res.status,
    sessionGate: gate,
    gsid: "",
    meta: {
      hasSessionId,
      hasGate: gate !== "",
      hasPartner: partner !== undefined,
      ...(partner === undefined ? {} : { partner }),
    },
  };
}

/** Probe an existing PPM session with `POST /api/v3/manager-tools/signin/ { checkSession: true }`. */
export async function checkPpmManagerSession(
  session: ActivePpmManagerSession,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<PpmSigninClassification> {
  const vault = requireVaultEntry(session);
  const res = await fetchImpl(PPM_MANAGER_SIGNIN_URL, {
    method: "POST",
    headers: buildPpmManagerHeaders({
      contentType: "application/json",
      cookieHeader: vault.cookieHeader,
      sessionGate: vault.sessionGate,
    }),
    body: JSON.stringify({ checkSession: true }),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  return classifyPpmSigninResponse(res, await res.text());
}

/**
 * Login against `POST https://ppm.sportswidgets.pro/api/v3/manager-tools/signin/`,
 * verify the minted session via `{ checkSession: true }`, and persist only after
 * verification succeeds. Never logs or returns raw credentials.
 */
export async function loginPpmManager(options?: {
  readonly fetchImpl?: typeof fetch;
  readonly credentials?: PpmCredentialReader;
  readonly secretWriter?: PpmSecretWriter | null;
  readonly persist?: boolean;
  readonly timeoutMs?: number;
}): Promise<{
  readonly session: ActivePpmManagerSession;
  readonly check: PpmSigninClassification;
  readonly persisted: boolean;
}> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const credentials = options?.credentials ?? createPpmCredentialReader();
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const username = (await credentials.get("PPM_USERNAME")) ?? "";
  const password = (await credentials.get("PPM_PASSWORD")) ?? "";
  if (username === "" || password === "") {
    throw new Error(
      "PPM credentials missing. Store PPM_USERNAME and PPM_PASSWORD in Bun.secrets " +
        "(service com.bookdeskops.sportsdesk) via `bun scripts/ppm_manager_auth.ts set-credentials --stdin-json`.",
    );
  }

  const res = await fetchImpl(PPM_MANAGER_SIGNIN_URL, {
    method: "POST",
    headers: buildPpmManagerHeaders({
      contentType: "application/json",
    }),
    body: JSON.stringify({ username, password }),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  const loginClass = classifyPpmSigninResponse(res, text);
  if (!loginClass.ok) {
    throw new Error(
      `PPM login failed (${loginClass.status}, HTTP ${loginClass.httpStatus}): ${loginClass.message ?? "rejected"}`,
    );
  }

  const fullCookie = extractFullCookieHeaderFromSetCookie(res);
  const headerGsid = fullCookie === "" ? extractGsidFromSetCookie(res) : "";
  const bodyGsid =
    fullCookie === "" && headerGsid === "" ? extractBodyGsid(text) : "";
  const cookieHeader =
    fullCookie !== ""
      ? fullCookie
      : normalizeCookieHeader(headerGsid !== "" ? headerGsid : bodyGsid);
  if (cookieHeader === "") {
    throw new Error(
      "PPM login succeeded but did not issue a GSID cookie or session id",
    );
  }
  const session = makeActiveSession(
    "keychain",
    cookieHeader,
    loginClass.sessionGate,
  );
  let check: PpmSigninClassification;
  try {
    check = await checkPpmManagerSession(session, fetchImpl, timeoutMs);
  } finally {
    session.dispose();
  }
  if (!check.ok) {
    throw new Error(
      `PPM login minted a session that failed checkSession (${check.status}, HTTP ${check.httpStatus})`,
    );
  }

  const verifiedGate =
    check.sessionGate !== "" ? check.sessionGate : loginClass.sessionGate;
  const verifiedSession = makeActiveSession(
    "keychain",
    cookieHeader,
    verifiedGate,
  );
  let persisted = false;
  if (options?.persist !== false) {
    const writer =
      options?.secretWriter === undefined
        ? defaultSecretWriter()
        : options.secretWriter;
    if (writer !== null) {
      try {
        const gsidMatch = /(?:^|;\s*)GSID=([^;]+)/i.exec(cookieHeader);
        if (gsidMatch !== null) {
          await writer.set({
            service: PPM_SESSION_SECRET.service,
            name: PPM_SESSION_SECRET.name,
            value: gsidMatch[1]!,
            persist: "local",
          });
        }
        if (fullCookie !== "") {
          await writer.set({
            service: PPM_COOKIE_HEADER_SECRET.service,
            name: PPM_COOKIE_HEADER_SECRET.name,
            value: fullCookie,
            persist: "local",
          });
        }
        if (verifiedGate !== "") {
          await writer.set({
            service: PPM_GATE_SECRET.service,
            name: PPM_GATE_SECRET.name,
            value: verifiedGate,
            persist: "local",
          });
        }
        persisted = true;
      } catch (err) {
        verifiedSession.dispose();
        throw err;
      }
    }
  }

  return { session: verifiedSession, check, persisted };
}

/**
 * Reuse a verified existing `PPM_*` session when valid; otherwise mint via
 * `PPM_USERNAME` / `PPM_PASSWORD`. Fails closed without touching `plive` sessions.
 */
export async function ensurePpmManagerSession(options?: {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly secretReader?: PpmSecretReader | null;
  readonly secretWriter?: PpmSecretWriter | null;
  readonly credentials?: PpmCredentialReader;
  readonly fetchImpl?: typeof fetch;
}): Promise<ActivePpmManagerSession> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const existing = await resolvePpmManagerSession(
    options?.environment,
    options?.secretReader,
  );
  if (existing.source !== "none") {
    let keepExisting = false;
    try {
      const check = await checkPpmManagerSession(existing, fetchImpl);
      if (check.ok) {
        if (
          check.sessionGate !== "" &&
          check.sessionGate !== existing.readSessionGate()
        ) {
          return makeActiveSession(
            existing.source,
            existing.readCookieHeader(),
            check.sessionGate,
          );
        }
        keepExisting = true;
        return existing;
      }
    } finally {
      if (!keepExisting) existing.dispose();
    }
  }
  const { session } = await loginPpmManager({
    fetchImpl,
    ...(options?.credentials === undefined
      ? {}
      : { credentials: options.credentials }),
    ...(options?.secretWriter === undefined
      ? {}
      : { secretWriter: options.secretWriter }),
  });
  return session;
}

/**
 * Call `POST https://ppm.sportswidgets.pro/manager-tools/ajax.php` with `{ action: "getBetReport", ... }`.
 * Parses JSON regardless of `text/html; charset=UTF-8` response Content-Type.
 */
export async function fetchPpmBetReport(
  session: ActivePpmManagerSession,
  params: {
    readonly partnerUserId: string;
    readonly partnerIds?: readonly (string | number)[];
    readonly extra?: Readonly<Record<string, unknown>>;
  },
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<{
  readonly httpStatus: number;
  readonly ok: boolean;
  readonly envelope: Record<string, unknown> | null;
  readonly bets: readonly unknown[] | null;
}> {
  const vault = requireVaultEntry(session);
  const body = JSON.stringify({
    ...params.extra,
    action: "getBetReport",
    partnerUserId: params.partnerUserId,
    ...(params.partnerIds !== undefined && params.partnerIds.length > 0
      ? { partnerIds: params.partnerIds }
      : {}),
  });
  const res = await fetchImpl(PPM_MANAGER_AJAX_URL, {
    method: "POST",
    headers: buildPpmManagerHeaders({
      contentType: "application/json",
      cookieHeader: vault.cookieHeader,
      sessionGate: vault.sessionGate,
    }),
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let envelope: Record<string, unknown> | null = null;
  if (text.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        envelope = parsed as Record<string, unknown>;
      }
    } catch {
      envelope = null;
    }
  }
  const r = envelope?.r;
  const bets =
    typeof r === "object" &&
    r !== null &&
    !Array.isArray(r) &&
    Array.isArray((r as { bets?: unknown }).bets)
      ? ((r as { bets: unknown[] }).bets as readonly unknown[])
      : null;
  return {
    httpStatus: res.status,
    ok: res.ok && bets !== null,
    envelope,
    bets,
  };
}

const HEX_32B_RE = /^[0-9a-f]{64}$/i;

export interface ResolvedIpMaskSalt {
  readonly key: Buffer;
  readonly source: "env" | "keychain" | "created" | "ephemeral";
}

let cachedIpMaskSalt: ResolvedIpMaskSalt | null = null;

/** Clear the in-process `resolvePpmIpMaskSalt()` cache (used by tests or after salt rotation). */
export function resetPpmIpMaskSaltCache(): void {
  cachedIpMaskSalt = null;
}

/**
 * Load (or lazily create in macOS Keychain) the shared 32-byte HMAC-SHA256 salt
 * (`PPM_IP_MASK_SALT`) so the LinePros MCP server and PPM delta poller emit identical
 * `/24#hash` and `/48#hash` labels across restarts. Never logs or echoes salt material.
 */
export async function resolvePpmIpMaskSalt(opts?: {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly reader?: PpmSecretReader;
  readonly writer?: PpmSecretWriter;
  readonly createIfMissing?: boolean;
  readonly useCache?: boolean;
}): Promise<ResolvedIpMaskSalt> {
  const defaultCall =
    opts?.environment === undefined &&
    opts?.reader === undefined &&
    opts?.writer === undefined;
  const useCache = opts?.useCache ?? defaultCall;
  if (useCache && cachedIpMaskSalt !== null) {
    return {
      key: Buffer.from(cachedIpMaskSalt.key),
      source: cachedIpMaskSalt.source,
    };
  }
  const environment = opts?.environment ?? env;
  const fromEnv = environment.PPM_IP_MASK_SALT?.trim() ?? "";
  if (HEX_32B_RE.test(fromEnv)) {
    const resolved: ResolvedIpMaskSalt = {
      key: Buffer.from(fromEnv, "hex"),
      source: "env",
    };
    if (useCache) cachedIpMaskSalt = resolved;
    return resolved;
  }
  const reader = opts?.reader ?? secrets;
  const writer = opts?.writer ?? defaultSecretWriter();
  const createIfMissing = opts?.createIfMissing ?? true;
  try {
    const existing = (
      await getSecretBounded(reader, PPM_IP_MASK_SALT_SECRET)
    )?.trim();
    if (existing !== undefined && HEX_32B_RE.test(existing)) {
      const resolved: ResolvedIpMaskSalt = {
        key: Buffer.from(existing, "hex"),
        source: "keychain",
      };
      if (useCache) cachedIpMaskSalt = resolved;
      return resolved;
    }
    if (createIfMissing && writer !== null) {
      const generated = randomBytes(32);
      await writer.set({
        service: PPM_IP_MASK_SALT_SECRET.service,
        name: PPM_IP_MASK_SALT_SECRET.name,
        value: generated.toString("hex"),
      });
      const resolved: ResolvedIpMaskSalt = {
        key: generated,
        source: "created",
      };
      if (useCache) cachedIpMaskSalt = resolved;
      return resolved;
    }
  } catch {
    // ignore: Keychain unavailable or locked: degrade cleanly to an ephemeral CSPRNG key.
    // Keychain unavailable or locked: degrade cleanly to an ephemeral CSPRNG key.
  }
  return { key: randomBytes(32), source: "ephemeral" };
}
