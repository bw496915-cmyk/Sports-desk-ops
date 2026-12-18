/**
 * @file api_usage.ts
 * @description Session-scoped API usage meter for the dashboard.
 *
 * Every dashboard request goes through `trackedFetch`, which records the endpoint
 * (method + path, dynamic ids collapsed), outcome, latency and last status. The
 * Risk Overview tab renders the snapshot; nothing leaves the page and no request body
 * or customer id is stored — only the normalized route.
 */

import { useSyncExternalStore } from "react";

export type ApiRouteSpecificity =
  | "static"
  | "param"
  | "wildcard"
  | "catch-all";

/** Evaluation precedence for `Bun.serve({ routes })`, most specific first. */
export const BUN_ROUTE_SPECIFICITY_ORDER: readonly ApiRouteSpecificity[] = [
  "static",
  "param",
  "wildcard",
  "catch-all",
] as const;

export interface BunRouteMatch {
  readonly pattern: string;
  readonly specificity: ApiRouteSpecificity;
  readonly params: Readonly<Record<string, string>>;
}

export interface ApiRequestMeta {
  readonly key: string;
  readonly method: string;
  readonly path: string;
  readonly routeParams: readonly string[];
  readonly queryParamNames: readonly string[];
  readonly specificity: ApiRouteSpecificity;
}

export interface ApiUsageRow {
  readonly key: string;
  readonly method: string;
  readonly path: string;
  readonly routeParams: readonly string[];
  readonly queryParamNames: readonly string[];
  readonly specificity: ApiRouteSpecificity;
  readonly calls: number;
  readonly ok: number;
  readonly failed: number;
  readonly pending: number;
  readonly coalesced: number;
  readonly avgMs: number | null;
  readonly lastMs: number | null;
  readonly lastStatus: number | null;
  readonly lastAtMs: number | null;
}

export interface ApiUsageSnapshot {
  readonly rows: readonly ApiUsageRow[];
  readonly calls: number;
  readonly ok: number;
  readonly failed: number;
  readonly pending: number;
  readonly coalesced: number;
  readonly avgMs: number | null;
}

interface MutableRow {
  method: string;
  path: string;
  routeParams: readonly string[];
  queryParamNames: Set<string>;
  specificity: ApiRouteSpecificity;
  calls: number;
  ok: number;
  failed: number;
  pending: number;
  coalesced: number;
  completed: number;
  totalMs: number;
  lastMs: number | null;
  lastStatus: number | null;
  lastAtMs: number | null;
}

/** Same shapes `fetch` accepts, without relying on the DOM-only `RequestInfo` alias. */
export type ApiUsageInput = string | URL | Request;

export interface ApiCallToken {
  readonly key: string;
  readonly startedAtMs: number;
  readonly coalesced: boolean;
}

const rows = new Map<string, MutableRow>();
const listeners = new Set<() => void>();
let version = 0;
let cachedVersion = -1;
let cachedSnapshot: ApiUsageSnapshot = {
  rows: [],
  calls: 0,
  ok: 0,
  failed: 0,
  pending: 0,
  coalesced: 0,
  avgMs: null,
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOGIN_RE = /^[A-Z]{2,10}\d{2,}$/i;
const LONG_ID_RE = /^[A-Za-z0-9_-]{20,}$/;

/** Collapse a path segment that is an id, login or opaque token. */
function normalizeSegment(segment: string): string {
  if (segment === "") return segment;
  if (/^\d+$/.test(segment)) return ":id";
  if (UUID_RE.test(segment)) return ":id";
  if (LOGIN_RE.test(segment)) return ":id";
  if (LONG_ID_RE.test(segment)) return ":id";
  return segment;
}

function normalizePath(pathname: string): string {
  const normalized = pathname
    .replace(/^(\/(?:api\/)?incident)\/(?!normalize\/)[^/]+\//, "$1/:id/")
    .replace(/^(\/(?:api\/)?heatmap)\/[^/]+\.png$/, "$1/:id.png")
    .split("/")
    .map(normalizeSegment)
    .join("/")
    .replace(/\/+$/, "");
  return normalized === "" ? "/" : normalized;
}

function extractRouteParamNames(pathPattern: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const seg of pathPattern.split("/")) {
    const paramMatch = /^(:[A-Za-z_][A-Za-z0-9_]*)/.exec(seg);
    const token = paramMatch ? paramMatch[1] : seg === "*" ? "*" : null;
    if (token && !seen.has(token)) {
      seen.add(token);
      found.push(token);
    }
  }
  return found;
}

/** Classifies a `Bun.serve({ routes })` pattern into its specificity tier. */
export function classifyRouteSpecificity(pattern: string): ApiRouteSpecificity {
  if (pattern === "/*" || pattern === "*") return "catch-all";
  if (pattern.includes("*")) return "wildcard";
  if (/:[A-Za-z_][A-Za-z0-9_]*/.test(pattern)) return "param";
  return "static";
}

/** Sort key for `Bun.serve({ routes })`: lower tuple ranks more specific. */
export function rankBunRoutePattern(
  pattern: string,
): readonly [number, number, number] {
  const spec = classifyRouteSpecificity(pattern);
  const tier = BUN_ROUTE_SPECIFICITY_ORDER.indexOf(spec);
  const segments = pattern.split("/").filter(Boolean);
  const staticCount = segments.filter(
    (s) => !s.startsWith(":") && s !== "*",
  ).length;
  return [tier, -staticCount, -pattern.length];
}

/** Returns route patterns ordered most-specific-first matching `Bun.serve({ routes })`. */
export function sortBunRoutesBySpecificity(
  patterns: readonly string[],
): string[] {
  return [...patterns].sort((a, b) => {
    const ra = rankBunRoutePattern(a);
    const rb = rankBunRoutePattern(b);
    return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2] || a.localeCompare(b);
  });
}

const utf8LossyDecoder = new TextDecoder("utf-8", { fatal: false });

/**
 * Decodes a single route parameter matching `BunRequest.params`: valid `%XX`
 * byte runs decode once via lossy UTF-8 (invalid bytes -> `\uFFFD`), and a `%`
 * not followed by two hex digits stays literal `%`.
 */
export function decodeBunRouteParam(raw: string): string {
  return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    const bytes = new Uint8Array(run.length / 3);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
    }
    return utf8LossyDecoder.decode(bytes);
  });
}

/**
 * Matches a pathname against `Bun.serve({ routes })` patterns (most specific first)
 * and extracts `req.params` without altering input routes.
 */
export function matchBunRoute(
  pathname: string,
  patterns: readonly string[],
): BunRouteMatch | null {
  const cleanPath = pathname.split("?")[0] || "/";
  const pathSegs = cleanPath.split("/").filter(Boolean);

  for (const pattern of sortBunRoutesBySpecificity(patterns)) {
    const specificity = classifyRouteSpecificity(pattern);
    if (specificity === "catch-all") {
      return { pattern, specificity, params: {} };
    }
    const patSegs = pattern.split("/").filter(Boolean);
    if (specificity === "wildcard") {
      const starIdx = patSegs.indexOf("*");
      const prefixSegs = patSegs.slice(0, starIdx);
      if (
        prefixSegs.length <= pathSegs.length &&
        prefixSegs.every((s, i) => s.startsWith(":") || s === pathSegs[i])
      ) {
        const params: Record<string, string> = Object.create(null);
        prefixSegs.forEach((s, i) => {
          if (s.startsWith(":")) {
            params[s.slice(1)] = decodeBunRouteParam(pathSegs[i] ?? "");
          }
        });
        return { pattern, specificity, params };
      }
      continue;
    }
    if (patSegs.length !== pathSegs.length) continue;
    const params: Record<string, string> = Object.create(null);
    let matched = true;
    for (let i = 0; i < patSegs.length; i++) {
      const p = patSegs[i] ?? "";
      const actual = pathSegs[i] ?? "";
      if (p.startsWith(":")) {
        params[p.slice(1)] = decodeBunRouteParam(actual);
      } else if (p !== actual) {
        matched = false;
        break;
      }
    }
    if (matched) return { pattern, specificity, params };
  }
  return null;
}

export type BunDispatchResult =
  | {
      readonly kind: "route";
      readonly pattern: string;
      readonly specificity: ApiRouteSpecificity;
      readonly params: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "fetch";
      readonly pattern: null;
      readonly specificity: "fetch";
      readonly params: Readonly<Record<string, string>>;
    };

/**
 * Models `Bun.serve({ routes, fetch(req, server) })` dispatch: returns the
 * most-specific matching route, or `{ kind: "fetch" }` when no route matches.
 */
export function resolveBunDispatch(
  pathname: string,
  patterns: readonly string[],
): BunDispatchResult {
  const matched = matchBunRoute(pathname, patterns);
  if (matched !== null) return { kind: "route", ...matched };
  return { kind: "fetch", pattern: null, specificity: "fetch", params: {} };
}

/** Extracts normalized method, path, route params, and query param KEYS ONLY (never values). */
export function extractApiRequestMeta(
  input: ApiUsageInput,
  method?: string | null,
): ApiRequestMeta {
  let rawUrl: string;
  let requestMethod = method ?? "GET";
  if (typeof input === "string") {
    rawUrl = input;
  } else if (input instanceof URL) {
    rawUrl = input.href;
  } else {
    rawUrl = input.url;
    requestMethod = method ?? input.method ?? "GET";
  }

  let pathname = rawUrl;
  const queryParamNames = new Set<string>();
  try {
    const parsed = new URL(rawUrl, "http://dashboard.local");
    pathname = parsed.pathname;
    for (const name of parsed.searchParams.keys()) {
      const trimmed = name.trim();
      if (trimmed.length > 0) queryParamNames.add(trimmed);
    }
  } catch {
    // ignore: malformed URL retains raw value as the API usage key
  }
  const normalizedMethod = requestMethod.toUpperCase();
  const path = normalizePath(pathname);
  return {
    key: `${normalizedMethod} ${path}`,
    method: normalizedMethod,
    path,
    routeParams: extractRouteParamNames(path),
    queryParamNames: [...queryParamNames].sort(),
    specificity: classifyRouteSpecificity(path),
  };
}

/** `GET /api/agent/:id` — query strings and identifiers are intentionally omitted. */
export function apiUsageKey(
  input: ApiUsageInput,
  method?: string | null,
): string {
  return extractApiRequestMeta(input, method).key;
}

function splitUsageKey(key: string): { method: string; path: string } {
  const spaceIdx = key.indexOf(" ");
  if (spaceIdx <= 0) return { method: "GET", path: key || "/" };
  return {
    method: key.slice(0, spaceIdx).toUpperCase(),
    path: key.slice(spaceIdx + 1) || "/",
  };
}

function mutableRow(key: string): MutableRow {
  let row = rows.get(key);
  if (row === undefined) {
    const { method, path } = splitUsageKey(key);
    row = {
      method,
      path,
      routeParams: extractRouteParamNames(path),
      queryParamNames: new Set<string>(),
      specificity: classifyRouteSpecificity(path),
      calls: 0,
      ok: 0,
      failed: 0,
      pending: 0,
      coalesced: 0,
      completed: 0,
      totalMs: 0,
      lastMs: null,
      lastStatus: null,
      lastAtMs: null,
    };
    rows.set(key, row);
  }
  return row;
}

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

/** Begin one API call; pair with {@link endApiCall}. Exported for tests. */
export function beginApiCall(
  key: string,
  coalesced = false,
  queryParamNames: readonly string[] = [],
): ApiCallToken {
  const row = mutableRow(key);
  row.calls += 1;
  row.pending += 1;
  if (coalesced) row.coalesced += 1;
  for (const name of queryParamNames) {
    const trimmed = name.trim();
    if (trimmed.length > 0) row.queryParamNames.add(trimmed);
  }
  notify();
  return { key, startedAtMs: performance.now(), coalesced };
}

/** Finish one API call; `status === null` records a transport failure. */
export function endApiCall(token: ApiCallToken, status: number | null): void {
  const row = mutableRow(token.key);
  const elapsed = Math.max(0, performance.now() - token.startedAtMs);
  row.pending = Math.max(0, row.pending - 1);
  row.completed += 1;
  row.totalMs += elapsed;
  row.lastMs = Math.round(elapsed);
  row.lastStatus = status;
  row.lastAtMs = Date.now();
  if (status !== null && status >= 200 && status < 400) row.ok += 1;
  else row.failed += 1;
  notify();
}

function buildSnapshot(): ApiUsageSnapshot {
  let calls = 0;
  let ok = 0;
  let failed = 0;
  let pending = 0;
  let coalesced = 0;
  let totalMs = 0;
  let completed = 0;
  const snapshotRows: ApiUsageRow[] = [];
  for (const [key, row] of rows) {
    calls += row.calls;
    ok += row.ok;
    failed += row.failed;
    pending += row.pending;
    coalesced += row.coalesced;
    totalMs += row.totalMs;
    completed += row.completed;
    snapshotRows.push({
      key,
      method: row.method,
      path: row.path,
      routeParams: row.routeParams,
      queryParamNames: [...row.queryParamNames].sort(),
      specificity: row.specificity,
      calls: row.calls,
      ok: row.ok,
      failed: row.failed,
      pending: row.pending,
      coalesced: row.coalesced,
      avgMs: row.completed > 0 ? Math.round(row.totalMs / row.completed) : null,
      lastMs: row.lastMs,
      lastStatus: row.lastStatus,
      lastAtMs: row.lastAtMs,
    });
  }
  snapshotRows.sort((a, b) => b.calls - a.calls || a.key.localeCompare(b.key));
  return {
    rows: snapshotRows,
    calls,
    ok,
    failed,
    pending,
    coalesced,
    avgMs: completed > 0 ? Math.round(totalMs / completed) : null,
  };
}

/** Cached so `useSyncExternalStore` sees a stable value between records. */
export function getApiUsageSnapshot(): ApiUsageSnapshot {
  if (cachedVersion !== version) {
    cachedSnapshot = buildSnapshot();
    cachedVersion = version;
  }
  return cachedSnapshot;
}

export function subscribeApiUsage(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook used by the Telemetry API Usage card. */
export function useApiUsage(): ApiUsageSnapshot {
  return useSyncExternalStore(
    subscribeApiUsage,
    getApiUsageSnapshot,
    getApiUsageSnapshot,
  );
}

/** Clear the session meter (never touches server state). */
export function resetApiUsage(): void {
  rows.clear();
  notify();
}

/** In-flight plain GETs, keyed by absolute URL; StrictMode mounts overlap. */
const inFlightGet = new Map<
  string,
  Promise<{ readonly template: Response; readonly status: number }>
>();

/** Coalesce only plain, signal-free GETs; options/headers keep their own request. */
function coalescableGet(input: ApiUsageInput, init?: RequestInit): boolean {
  if (typeof input !== "string" && !(input instanceof URL)) return false;
  if (init === undefined) return true;
  for (const key of Object.keys(init)) {
    if (key !== "method") return false;
  }
  return (init.method ?? "GET").toUpperCase() === "GET";
}

function absoluteUrl(input: ApiUsageInput): string {
  if (typeof input === "string")
    return new URL(input, "http://dashboard.local").href;
  if (input instanceof URL) return input.href;
  return input.url;
}

/**
 * Drop-in `fetch` that records endpoint usage without changing the response.
 * Concurrent identical plain GETs share one network request and each caller
 * gets its own `Response` clone; the meter reports both calls and the reuse.
 */
export async function trackedFetch(
  input: ApiUsageInput,
  init?: RequestInit,
): Promise<Response> {
  const meta = extractApiRequestMeta(input, init?.method);
  const coalescable = coalescableGet(input, init);
  const requestKey = coalescable ? `GET ${absoluteUrl(input)}` : null;
  const shared = requestKey === null ? undefined : inFlightGet.get(requestKey);
  const token = beginApiCall(
    meta.key,
    shared !== undefined,
    meta.queryParamNames,
  );

  if (shared !== undefined) {
    try {
      const { template, status } = await shared;
      endApiCall(token, status);
      return template.clone() as unknown as Response;
    } catch (error) {
      endApiCall(token, null);
      throw error;
    }
  }

  const own = (async () => {
    // Bun's global `Response` and the undici fetch typings disagree about the
    // Headers shape; the runtime returns the same class.
    const response = (await fetch(input, init)) as unknown as Response;
    return { template: response, status: response.status };
  })();

  if (requestKey !== null) {
    inFlightGet.set(requestKey, own);
    void own
      .finally(() => {
        if (inFlightGet.get(requestKey) === own) inFlightGet.delete(requestKey);
      })
      .catch(() => {});
  }

  try {
    const { template, status } = await own;
    endApiCall(token, status);
    // The template stays unread, so every caller (including late joiners) can
    // clone it; nobody may consume the shared body.
    return (coalescable ? template.clone() : template) as unknown as Response;
  } catch (error) {
    endApiCall(token, null);
    throw error;
  }
}
