/**
 * Replay transport: primary = FetchSession + session-file cookie; secondary = localhost proxy.
 * A WebView profile is never read (Bun.FetchSession has no dataStore): export it once with
 * `bun run session:login --from-profile <dir>`, then point F402_SESSION_FILE at the result.
 * @deprecated F402_COOKIE — use the session file from a WebView login.
 */

import { join } from "node:path";

import {
  F402_BROWSER_HEADER,
  F402_BROWSER_HEADER_VALUE,
} from "./f402_browser_headers.ts";
import { createRequestLimiter } from "./f402_request_limiter.ts";
import {
  readF402Session,
  refreshF402Session,
  writeF402Session,
} from "./f402_session.ts";

export const DEPRECATED_F402_COOKIE_ENV = "F402_COOKIE";

export function resolveF402WebViewProfileDir(
  env: NodeJS.ProcessEnv = Bun.env,
): string {
  const explicit = env.F402_WEBVIEW_PROFILE?.trim();
  if (explicit !== undefined && explicit !== "") return explicit;
  return join(import.meta.dir, "../scratch/f402-manager-webview-profile");
}

export function warnIfDeprecatedCookieEnv(
  env: NodeJS.ProcessEnv = Bun.env,
): void {
  const raw = env[DEPRECATED_F402_COOKIE_ENV]?.trim();
  if (raw === undefined || raw === "") return;
  console.warn(
    `[deprecated] ${DEPRECATED_F402_COOKIE_ENV} is deprecated; use F402_SESSION_FILE (bun run session:login) or F402_REPLAY_PROXY_URL`,
  );
}

import { defineStateGraph } from "./state_machine.ts";

export type F402ReplayTransportStateKind = "open" | "reminting_401" | "closed";

export const F402_REPLAY_TRANSPORT_STATES = [
  "open",
  "reminting_401",
  "closed",
] as const;

export const F402_REPLAY_TRANSPORT_GRAPH = defineStateGraph(
  "F402ReplayTransport",
  F402_REPLAY_TRANSPORT_STATES,
  {
    open: ["reminting_401", "closed"],
    reminting_401: ["open", "closed"],
    closed: [],
  },
);

export interface F402ReplayTransport {
  readonly label:
    "datastore-fetch-session" | "session-file" | "proxy" | "deprecated-cookie";
  readonly state: F402ReplayTransportStateKind | undefined;
  fetch(url: string, init: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

/** Budget/pacing applied to every transport consumer; `false` disables it. */
export interface TransportRequestLimit {
  readonly maxRequests?: number;
  readonly minIntervalMs?: number;
  readonly journalPath?: string;
}

export interface F402ReplayTransportOptions {
  readonly proxyUrl?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam: replace the Bun FetchSession wire call. */
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  /** Test seam: replace 401 re-mint (default: `refreshF402Session` + `writeF402Session`). */
  readonly refreshSession?: () => Promise<void>;
  readonly readSession?: () => ReturnType<typeof readF402Session>;
  /**
   * When false, a 401 is returned to the caller instead of triggering the default re-mint, which
   * opens a WebView. Set by the browser-free `renewToken` path (`lib/f402_session_renew.ts`), which
   * must never fall back to a browser. Default: true.
   */
  readonly remintOn401?: boolean;
  /**
   * Budget and pacing for every call this transport makes. Default: on (250 ms gap, 200 requests)
   * unless a `fetchImpl` test seam is injected. `false` disables it; an object overrides the knobs.
   * The consumer name in the journal comes from `label`.
   */
  readonly requestLimit?: boolean | TransportRequestLimit;
  /** Journal label, e.g. "probe:f402" or "capture:all-live". Defaults to the transport label. */
  readonly label?: string;
}

export async function createF402ReplayTransport(
  options?: F402ReplayTransportOptions,
): Promise<F402ReplayTransport> {
  const env = options?.env ?? Bun.env;
  warnIfDeprecatedCookieEnv(env);

  const requestLimit = options?.requestLimit;
  const limitTransport = (
    transport: F402ReplayTransport,
  ): F402ReplayTransport => {
    // Off only for an explicit `false` or an unconfigured test seam (`fetchImpl` injected).
    const enabled =
      requestLimit !== false &&
      (options?.fetchImpl === undefined || requestLimit !== undefined);
    if (!enabled) return transport;
    const overrides = typeof requestLimit === "object" ? requestLimit : {};
    const limiter = createRequestLimiter(transport, {
      label: options?.label ?? transport.label,
      ...(overrides.maxRequests === undefined
        ? {}
        : { maxRequests: overrides.maxRequests }),
      ...(overrides.minIntervalMs === undefined
        ? {}
        : { minIntervalMs: overrides.minIntervalMs }),
      ...(overrides.journalPath === undefined
        ? {}
        : { journalPath: overrides.journalPath }),
    });
    return {
      get label() {
        return transport.label;
      },
      get state() {
        return transport.state;
      },
      fetch: (url: string, init: RequestInit) => limiter.fetch(url, init),
      close: () => limiter.close(),
    };
  };

  const proxy = (
    options?.proxyUrl ??
    env.F402_REPLAY_PROXY_URL?.trim() ??
    ""
  ).replace(/\/$/, "");
  if (proxy !== "") {
    let proxyClosed = false;
    return limitTransport({
      label: "proxy",
      get state() {
        return proxyClosed ? "closed" : "open";
      },
      async fetch(url: string, init: RequestInit): Promise<Response> {
        if (proxyClosed) {
          throw new Error("F402ReplayTransport is closed");
        }
        const target = new URL(url);
        const proxyUrl = `${proxy}${target.pathname}${target.search}`;
        const headers = new Headers(init.headers);
        if (!headers.has(F402_BROWSER_HEADER)) {
          headers.set(F402_BROWSER_HEADER, F402_BROWSER_HEADER_VALUE);
        }
        headers.set("x-f402-upstream", url);
        const proxyToken = env.F402_REPLAY_PROXY_TOKEN?.trim() ?? "";
        if (proxyToken !== "" && !headers.has("x-replay-proxy-token")) {
          headers.set("x-replay-proxy-token", proxyToken);
        }
        // Never follow redirects through the proxy branch: a follow would
        // leave the authenticated proxy (bypassing its egress) and carry
        // x-replay-proxy-token to the redirect target (custom headers are
        // not stripped cross-host). Surface 3xx to the caller instead.
        return fetch(proxyUrl, { ...init, headers, redirect: "manual" });
      },
      async close(): Promise<void> {
        proxyClosed = true;
      },
    });
  }

  const bunSession = new Bun.FetchSession({
    tls: { rejectUnauthorized: true },
  });

  const readSession = options?.readSession ?? (() => readF402Session());
  const initial = readSession();
  const deprecatedCookie = env[DEPRECATED_F402_COOKIE_ENV]?.trim() ?? "";

  const wireFetch =
    options?.fetchImpl ??
    ((url: string, init: RequestInit) => bunSession.fetch(url, init));

  let transportState: F402ReplayTransportStateKind = "open";
  let remintFlight: Promise<void> | null = null;
  let hasObservedSessionFile = initial !== null;

  async function fetchOnce(
    url: string,
    init: RequestInit,
    retryAfterRemint = false,
  ): Promise<Response> {
    if (transportState === "closed") {
      throw new Error("F402ReplayTransport is closed");
    }
    const headers = new Headers(init.headers);
    if (retryAfterRemint) {
      // The retry must carry the reminted session, not the caller's stale
      // credentials: callers (e.g. the ticker probe) pre-set cookie/auth
      // from the session the portal just rejected, and the injection below
      // only fills absent headers.
      headers.delete("cookie");
      headers.delete("authorization");
    }
    if (!headers.has(F402_BROWSER_HEADER)) {
      headers.set(F402_BROWSER_HEADER, F402_BROWSER_HEADER_VALUE);
    }
    const session = readSession();
    if (session !== null) {
      hasObservedSessionFile = true;
      if (!headers.has("cookie")) headers.set("cookie", session.cookieHeader);
      if (
        !headers.has("authorization") &&
        session.authorizationHeader !== undefined
      ) {
        headers.set("authorization", session.authorizationHeader);
      }
    } else if (deprecatedCookie !== "" && !headers.has("cookie")) {
      headers.set("cookie", deprecatedCookie);
    }
    return wireFetch(url, { ...init, headers });
  }

  async function runRemintOnce(): Promise<void> {
    if (options?.refreshSession !== undefined) {
      await options.refreshSession();
      if (readSession() !== null) hasObservedSessionFile = true;
      return;
    }
    const fresh = await refreshF402Session({ env });
    writeF402Session(fresh);
    hasObservedSessionFile = true;
  }

  function remintAfterUnauthorizedSingleflight(): Promise<void> {
    if (transportState === "closed") {
      return Promise.reject(new Error("F402ReplayTransport is closed"));
    }
    if (remintFlight !== null) {
      return remintFlight;
    }
    transportState = "reminting_401";
    remintFlight = runRemintOnce().finally(() => {
      remintFlight = null;
      if (transportState === "reminting_401") {
        transportState = "open";
      }
    });
    return remintFlight;
  }

  return limitTransport({
    get label() {
      return hasObservedSessionFile
        ? "session-file"
        : deprecatedCookie !== ""
          ? "deprecated-cookie"
          : "datastore-fetch-session";
    },
    get state() {
      return transportState;
    },
    async fetch(url: string, init: RequestInit): Promise<Response> {
      let response = await fetchOnce(url, init);
      if (response.status !== 401 || options?.remintOn401 === false) {
        return response;
      }
      try {
        await remintAfterUnauthorizedSingleflight();
      } catch {
        transportState = "open";
        // ignore: fail-closed fallback return (response) when the guarded operation throws
        return response;
      }
      response = await fetchOnce(url, init, true);
      return response;
    },
    async close(): Promise<void> {
      transportState = "closed";
      bunSession.close();
    },
  });
}

/** @deprecated Prefer {@link createF402ReplayTransport}. */
export function cookieHeaderFromEnv(env: NodeJS.ProcessEnv = Bun.env): string {
  warnIfDeprecatedCookieEnv(env);
  const session = readF402Session();
  if (session !== null) return session.cookieHeader;
  return env[DEPRECATED_F402_COOKIE_ENV]?.trim() ?? "";
}
