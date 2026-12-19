/**
 * Read-only typed client for the GSLive Manager Tools player directory endpoints:
 *
 *   GET /manager-tools/usersList/
 *     Full-book authoritative roster (30k+ accounts) including `isSuspectedBot`, `isBlocked`,
 *     `rejectAll`, `agent`, `groupName`, `groupId`, `kind`, and `regDate` — regardless of
 *     whether an account placed a bet in a given time window.
 *
 *   GET /manager-tools/users/?partnerUser=<LOGIN>&includeGroups=true
 *     Single-player detail record with `rating`, `totalEv`, `isSuspectedBot`, `isBlocked`,
 *     `frozenGroup`, `comments`, `sportGroup`, and `allGroups`.
 *
 * Wire contract verified against `index-UVMWe0pi.js` and live Partner 118 responses.
 * Operational/live reader only: never persist raw customer rows into committed artifacts.
 */

import {
  normalizeUsersReportPlayerParam,
  parseGsliveTruthyFlag,
} from "./gslive_users_report.ts";

export const GSLIVE_USERS_LIST_URL =
  "https://plive.sportswidgets.pro/manager-tools/usersList/";
export const GSLIVE_USERS_DETAIL_URL =
  "https://plive.sportswidgets.pro/manager-tools/users/";

const GSLIVE_ORIGIN = "https://plive.sportswidgets.pro";
const GSLIVE_MANAGER_REFERER = `${GSLIVE_ORIGIN}/manager-tools/`;
const GSLIVE_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");

export type GsliveUsersDirectoryErrorCode =
  "auth_expired" | "http_error" | "api_error" | "invalid_response";

export class GsliveUsersDirectoryError extends Error {
  readonly code: GsliveUsersDirectoryErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: GsliveUsersDirectoryErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "GsliveUsersDirectoryError";
    this.code = code;
    this.details = details;
  }
}

export type GsliveDirectoryFetch = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

export interface GsliveUsersListQuery {
  readonly agentNames?: string | readonly string[];
  readonly groupNames?: string | readonly string[];
  readonly userNames?: string | readonly string[];
  readonly includeSubAgents?: boolean;
  /** Optional millisecond cache-buster (`t=`). */
  readonly cacheBustMs?: number;
}

export interface GsliveUsersListRow {
  readonly id: string;
  readonly username: string;
  /** Uppercase canonical login join key (`partnerUserID` / Fantasy402 `login`). */
  readonly partnerUserId: string;
  readonly agent: string;
  readonly groupName: string;
  readonly groupId: string;
  readonly kind: string;
  readonly isSuspectedBot: boolean;
  readonly isBlocked: boolean;
  readonly rejectAll: boolean;
  readonly regDate: string | null;
  readonly currency: string | null;
  readonly platform: string | null;
  readonly idPlayer: string | null;
  readonly store: string | null;
  readonly language: string | null;
}

export interface GsliveUsersListResult {
  readonly url: string;
  readonly capturedAt: string;
  readonly rawSha256: string;
  readonly sessionSource: string;
  readonly totalCount: number;
  readonly suspectedBotCount: number;
  readonly blockedCount: number;
  readonly rows: readonly GsliveUsersListRow[];
  readonly suspectedBots: readonly GsliveUsersListRow[];
}

export interface GsliveUserGroup {
  readonly id: string;
  readonly groupName: string;
  readonly kind: string;
  readonly writable: boolean;
}

export interface GsliveUserDetail {
  readonly id: string;
  readonly partnerUserId: string;
  readonly username: string;
  readonly regDate: string | null;
  readonly rating: string;
  readonly totalEv: number | null;
  readonly isSuspectedBot: boolean;
  readonly isBlocked: boolean;
  readonly frozenGroup: boolean;
  readonly comments: string;
  readonly sportGroup: string;
  readonly assignedProfileName: string | null;
  readonly assignedProfileKind: string | null;
  readonly allGroups: readonly GsliveUserGroup[];
  readonly url: string;
  readonly capturedAt: string;
  readonly rawSha256: string;
  readonly sessionSource: string;
}

export interface GsliveUsersListFetchOptions extends GsliveUsersListQuery {
  readonly cookieHeader: string;
  readonly sessionSource?: string;
  readonly sessionGate?: string;
  readonly fetchImpl?: GsliveDirectoryFetch;
  readonly timeoutMs?: number;
  readonly baseUrl?: string;
}

export interface GsliveUserDetailFetchOptions {
  readonly partnerUser: string;
  readonly includeGroups?: boolean;
  readonly cookieHeader: string;
  readonly sessionSource?: string;
  readonly sessionGate?: string;
  readonly fetchImpl?: GsliveDirectoryFetch;
  readonly timeoutMs?: number;
  readonly baseUrl?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textOrEmpty(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function textOrNull(value: unknown): string | null {
  const text = textOrEmpty(value);
  return text === "" ? null : text;
}

function nullableFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizePartnerLogin(value: string): string {
  return value
    .trim()
    .replace(/^player_/i, "")
    .toUpperCase();
}

/** Build the `/manager-tools/usersList/` URL, dropping empty/`"null"`/`"undefined"` params. */
export function buildUsersListUrl(
  query: GsliveUsersListQuery = {},
  baseUrl = GSLIVE_USERS_LIST_URL,
): string {
  const params = new URLSearchParams();
  const agentNames = normalizeUsersReportPlayerParam(query.agentNames);
  const groupNames = normalizeUsersReportPlayerParam(query.groupNames);
  const userNames = normalizeUsersReportPlayerParam(query.userNames);
  if (agentNames !== undefined) params.set("agentNames", agentNames);
  if (groupNames !== undefined) params.set("groupNames", groupNames);
  if (userNames !== undefined) params.set("userNames", userNames);
  if (query.includeSubAgents !== undefined) {
    params.set("includeSubAgents", String(query.includeSubAgents));
  }
  if (
    query.cacheBustMs !== undefined &&
    Number.isInteger(query.cacheBustMs) &&
    query.cacheBustMs >= 0
  ) {
    params.set("t", String(query.cacheBustMs));
  }
  const qs = params.toString();
  return qs === "" ? baseUrl : `${baseUrl}?${qs}`;
}

/** Build the `/manager-tools/users/?includeGroups=true&partnerUser=<LOGIN>` URL. */
export function buildUserDetailUrl(
  partnerUser: string,
  options: { readonly includeGroups?: boolean; readonly baseUrl?: string } = {},
): string {
  const normalized = partnerUser.trim();
  if (
    normalized === "" ||
    normalized.toLowerCase() === "undefined" ||
    normalized.toLowerCase() === "null"
  ) {
    throw new GsliveUsersDirectoryError(
      "invalid_response",
      "users: partnerUser must be a non-empty player login",
    );
  }
  const params = new URLSearchParams();
  params.set("includeGroups", String(options.includeGroups ?? true));
  params.set("partnerUser", normalized);
  return `${options.baseUrl ?? GSLIVE_USERS_DETAIL_URL}?${params.toString()}`;
}

/** Parse one row from `GET /manager-tools/usersList/`. */
export function parseUsersListRow(raw: unknown): GsliveUsersListRow | null {
  const record = asRecord(raw);
  if (record === null) return null;
  const id = textOrEmpty(record["id"] ?? record["userId"] ?? record["userID"]);
  const username = textOrEmpty(
    record["username"] ?? record["partnerUserId"] ?? record["partnerUserID"],
  );
  if (id === "" && username === "") return null;
  return {
    id,
    username,
    partnerUserId: normalizePartnerLogin(username || id),
    agent: textOrEmpty(record["agent"] ?? record["agentName"]),
    groupName: textOrEmpty(record["groupName"]),
    groupId: textOrEmpty(record["groupId"]),
    kind: textOrEmpty(record["kind"]),
    isSuspectedBot: parseGsliveTruthyFlag(record["isSuspectedBot"]),
    isBlocked: parseGsliveTruthyFlag(record["isBlocked"]),
    rejectAll: parseGsliveTruthyFlag(record["rejectAll"]),
    regDate: textOrNull(record["regDate"]),
    currency: textOrNull(record["currency"]),
    platform: textOrNull(record["platform"]),
    idPlayer: textOrNull(record["idPlayer"]),
    store: textOrNull(record["store"]),
    language: textOrNull(record["language"]),
  };
}

function parseUserGroup(raw: unknown): GsliveUserGroup | null {
  const record = asRecord(raw);
  if (record === null) return null;
  const id = textOrEmpty(record["id"]);
  const groupName = textOrEmpty(record["groupName"]);
  if (id === "" && groupName === "") return null;
  return {
    id,
    groupName,
    kind: textOrEmpty(record["kind"]),
    writable: record["writable"] !== false,
  };
}

function buildDirectoryHeaders(
  cookieHeader: string,
  sessionGate?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json, gzip, deflate, br",
    cookie: cookieHeader,
    origin: GSLIVE_ORIGIN,
    referer: GSLIVE_MANAGER_REFERER,
    "user-agent": GSLIVE_USER_AGENT,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
  };
  if (sessionGate !== undefined && sessionGate !== "") {
    headers["x-gs-session"] = sessionGate;
  }
  return headers;
}

function assertNotErrorEnvelope(parsed: unknown, endpointLabel: string): void {
  const record = asRecord(parsed);
  if (record === null) return;
  const errorCode = record["e"];
  if (
    errorCode !== undefined &&
    errorCode !== 0 &&
    errorCode !== "0" &&
    errorCode !== false
  ) {
    const desc =
      typeof record["d"] === "string" && record["d"].trim() !== ""
        ? ` (${record["d"].trim()})`
        : "";
    throw new GsliveUsersDirectoryError(
      "api_error",
      `${endpointLabel}: refused with e=${String(errorCode)}${desc}`,
      { e: errorCode },
    );
  }
}

async function fetchDirectoryJson(options: {
  readonly url: string;
  readonly endpointLabel: string;
  readonly cookieHeader: string;
  readonly sessionGate?: string;
  readonly fetchImpl?: GsliveDirectoryFetch;
  readonly timeoutMs?: number;
}): Promise<{ readonly parsed: unknown; readonly rawSha256: string }> {
  if (options.cookieHeader.trim() === "") {
    throw new GsliveUsersDirectoryError(
      "auth_expired",
      `${options.endpointLabel}: no GSLive manager session (cookie header is empty)`,
    );
  }
  const fetchImpl: GsliveDirectoryFetch = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(options.url, {
      method: "GET",
      headers: buildDirectoryHeaders(options.cookieHeader, options.sessionGate),
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? 25_000),
    });
  } catch (error) {
    throw new GsliveUsersDirectoryError(
      "http_error",
      `${options.endpointLabel} fetch failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok) {
    const status = response.status;
    if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
      throw new GsliveUsersDirectoryError(
        "auth_expired",
        `${options.endpointLabel}: HTTP ${status} — AUTH_EXPIRED (login required)`,
        { status },
      );
    }
    throw new GsliveUsersDirectoryError(
      "http_error",
      `${options.endpointLabel}: HTTP ${status}`,
      { status },
    );
  }
  const text = await response.text();
  const rawSha256 = Bun.CryptoHasher.hash("sha256", text, "hex");
  const trimmed = text.trim();
  if (trimmed === "" || trimmed.startsWith("<")) {
    throw new GsliveUsersDirectoryError(
      "invalid_response",
      `${options.endpointLabel}: received HTML or empty body instead of JSON`,
      { bytes: text.length, sha256: rawSha256 },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    throw new GsliveUsersDirectoryError(
      "invalid_response",
      `${options.endpointLabel}: response body is not valid JSON`,
      { bytes: text.length, sha256: rawSha256 },
    );
  }
  assertNotErrorEnvelope(parsed, options.endpointLabel);
  return { parsed, rawSha256 };
}

/**
 * Fetch the authoritative full-book (or filtered) player directory from
 * `GET /manager-tools/usersList/`. Unlike windowed `users-report`, this includes accounts
 * with `isSuspectedBot = true` even when they have zero bets in the current window.
 */
export async function fetchGsliveUsersList(
  options: GsliveUsersListFetchOptions,
): Promise<GsliveUsersListResult> {
  const url = buildUsersListUrl(options, options.baseUrl);
  const { parsed, rawSha256 } = await fetchDirectoryJson({
    url,
    endpointLabel: "usersList",
    cookieHeader: options.cookieHeader,
    ...(options.sessionGate === undefined
      ? {}
      : { sessionGate: options.sessionGate }),
    ...(options.fetchImpl === undefined
      ? {}
      : { fetchImpl: options.fetchImpl }),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  });
  let rawRows: readonly unknown[];
  if (Array.isArray(parsed)) {
    rawRows = parsed;
  } else {
    const rec = asRecord(parsed);
    if (rec !== null && Array.isArray(rec["r"])) {
      rawRows = rec["r"] as readonly unknown[];
    } else {
      throw new GsliveUsersDirectoryError(
        "invalid_response",
        "usersList: expected JSON array (or { e: 0, r: [...] })",
        { sha256: rawSha256 },
      );
    }
  }
  const rows: GsliveUsersListRow[] = [];
  const suspectedBots: GsliveUsersListRow[] = [];
  let blockedCount = 0;
  for (const raw of rawRows) {
    const row = parseUsersListRow(raw);
    if (row === null) continue;
    rows.push(row);
    if (row.isSuspectedBot) suspectedBots.push(row);
    if (row.isBlocked) blockedCount += 1;
  }
  const capturedAt = new Date().toISOString();
  const result: GsliveUsersListResult & {
    [INSPECT_CUSTOM]?: () => string;
  } = {
    url,
    capturedAt,
    rawSha256,
    sessionSource: options.sessionSource ?? "unknown",
    totalCount: rows.length,
    suspectedBotCount: suspectedBots.length,
    blockedCount,
    rows,
    suspectedBots,
    // Declared with the object, not added later: no shape transition after it escapes.
    [INSPECT_CUSTOM]: () =>
      `GsliveUsersListResult(total=${result.totalCount}, suspectedBots=${result.suspectedBotCount}, blocked=${result.blockedCount}, sha256=${result.rawSha256.slice(0, 12)})`,
  };
  return result;
}

/**
 * Fetch a single player's live risk profile & group memberships from
 * `GET /manager-tools/users/?includeGroups=true&partnerUser=<LOGIN>`.
 */
export async function fetchGsliveUser(
  options: GsliveUserDetailFetchOptions,
): Promise<GsliveUserDetail> {
  const url = buildUserDetailUrl(options.partnerUser, {
    ...(options.includeGroups === undefined
      ? {}
      : { includeGroups: options.includeGroups }),
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
  });
  const { parsed, rawSha256 } = await fetchDirectoryJson({
    url,
    endpointLabel: "users",
    cookieHeader: options.cookieHeader,
    ...(options.sessionGate === undefined
      ? {}
      : { sessionGate: options.sessionGate }),
    ...(options.fetchImpl === undefined
      ? {}
      : { fetchImpl: options.fetchImpl }),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  });
  const record = asRecord(parsed);
  if (record === null) {
    throw new GsliveUsersDirectoryError(
      "invalid_response",
      "users: expected JSON player object",
      { sha256: rawSha256 },
    );
  }
  const id = textOrEmpty(record["id"] ?? record["userId"]);
  const partnerRaw = textOrEmpty(
    record["partnerUserID"] ?? record["partnerUserId"] ?? record["username"],
  );
  if (id === "" && partnerRaw === "") {
    throw new GsliveUsersDirectoryError(
      "invalid_response",
      "users: player object is missing id and partnerUserID",
      { keys: Object.keys(record).sort(), sha256: rawSha256 },
    );
  }
  const rawGroups = Array.isArray(record["allGroups"])
    ? (record["allGroups"] as readonly unknown[])
    : [];
  const allGroups: GsliveUserGroup[] = [];
  for (const rawGroup of rawGroups) {
    const group = parseUserGroup(rawGroup);
    if (group !== null) allGroups.push(group);
  }
  const sportGroup = textOrEmpty(record["sportGroup"]);
  const assigned = allGroups.find((group) => group.id === sportGroup);
  const detail: GsliveUserDetail & { [INSPECT_CUSTOM]?: () => string } = {
    id,
    partnerUserId: normalizePartnerLogin(partnerRaw || options.partnerUser),
    username: textOrEmpty(record["username"] ?? partnerRaw),
    regDate: textOrNull(record["regDate"]),
    rating: textOrEmpty(record["rating"]) || "0",
    totalEv: nullableFiniteNumber(record["totalEv"]),
    isSuspectedBot: parseGsliveTruthyFlag(record["isSuspectedBot"]),
    isBlocked: parseGsliveTruthyFlag(record["isBlocked"]),
    frozenGroup: parseGsliveTruthyFlag(record["frozenGroup"]),
    comments: textOrEmpty(record["comments"]),
    sportGroup,
    assignedProfileName: assigned?.groupName ?? null,
    assignedProfileKind: assigned?.kind ?? null,
    allGroups,
    url,
    capturedAt: new Date().toISOString(),
    rawSha256,
    sessionSource: options.sessionSource ?? "unknown",
    // Declared with the object, not added later: no shape transition after it escapes.
    [INSPECT_CUSTOM]: () =>
      `GsliveUserDetail(id=${detail.id}, suspectedBot=${detail.isSuspectedBot}, blocked=${detail.isBlocked}, profileKind=${detail.assignedProfileKind ?? "unknown"}, groups=${detail.allGroups.length})`,
  };
  return detail;
}
