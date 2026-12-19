/**
 * @file lib/ppm_bet_report_poller.ts
 * @description Live exact-cents delta bridge from `ppm.sportswidgets.pro`
 * `POST /manager-tools/ajax.php` (`action: "getBetReport"`) into the local
 * LinePros MCP WebSocket endpoint (`ws://127.0.0.1:8790/ingest/ws`).
 *
 * Verified live 2026-12-15 on 4,184 Partner 118 rows:
 *   - `state="1"` -> `pending`
 *   - `state="2"`: `isWin="1"` -> `win` (or `half_win` when `0 < result < (fVal-1)*bet`),
 *                  `isWin="-1"` -> `push`,
 *                  `isWin="-2"` -> `cancel`,
 *                  `isWin="0"` -> `half_lose` when `0 < fVal < 1 && 0 < |result| < bet`, else `lose`.
 *   - `isFreePlay="1"` -> `freePlay: true`.
 *   - Raw `ipAddress` is masked via `maskIpPrefixHash()` before leaving this module.
 *   - Rejects `ws+unix:` / `wss+unix:` and non-loopback `ws://` targets fail-closed.
 */

import {
  maskIpPrefixHash,
  type BetStatusLabel,
  type StructuredBetRow,
} from "../src/mcp_linepros_stream.ts";
import {
  buildPpmManagerHeaders,
  PPM_MANAGER_AJAX_URL,
  type ActivePpmManagerSession,
} from "./ppm_manager_auth.ts";

export type PpmDateFilterBy = "logTime" | "calcTime" | "betTime";

export interface PpmRawBetRow {
  readonly id?: string | number | null;
  readonly betGroupId?: string | number | null;
  readonly ticketNumber?: string | number | null;
  readonly eID?: string | number | null;
  readonly state?: string | number | null;
  readonly isWin?: string | number | null;
  readonly accept?: string | number | null;
  readonly bet?: string | number | null;
  readonly fVal?: string | number | null;
  readonly result?: string | number | null;
  readonly betGroupToWin?: string | number | null;
  readonly betGroupResult?: string | number | null;
  readonly betGroupFinalOdds?: string | number | null;
  readonly gradeTime?: string | null;
  readonly agent?: string | null;
  readonly partnerUserID?: string | null;
  readonly userID?: string | number | null;
  readonly ipAddress?: string | null;
  readonly isFreePlay?: string | number | boolean | null;
  readonly freeBetDetails?: string | null;
}

export interface PpmTicketApiSummary {
  readonly totalTickets: number;
  readonly gradedTickets: number;
  readonly pendingTickets: number;
  readonly totalRiskCents: number;
  readonly cashRiskCents: number;
  readonly freePlayRiskCents: number;
  readonly gradedRiskCents: number;
  readonly pendingRiskCents: number;
  readonly gradedToWinCents: number;
  readonly pendingToWinCents: number;
  readonly gradedResultCents: number;
  readonly gradedHouseProfitCents: number;
}

export interface PpmIpFamilyCounts {
  readonly v4: number;
  readonly v6: number;
  readonly empty: number;
  readonly other: number;
}

export class PpmHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  constructor(status: number, retryAfterMs: number | null = null) {
    super(`ppm getBetReport failed with HTTP ${status}`);
    this.name = "PpmHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export class PpmSessionRejectedError extends Error {
  constructor(
    message = "ppm getBetReport returned e=1 (session or filter error)",
  ) {
    super(message);
    this.name = "PpmSessionRejectedError";
  }
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (headerVal === null) return null;
  const trimmed = headerVal.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const sec = Number(trimmed);
  if (!Number.isFinite(sec) || sec < 0) return null;
  return Math.min(60_000, sec * 1_000);
}

/** Count IP address families across raw rows without returning or logging raw addresses. */
export function countPpmIpFamilies(
  rows: readonly PpmRawBetRow[],
): PpmIpFamilyCounts {
  let v4 = 0;
  let v6 = 0;
  let empty = 0;
  let other = 0;
  for (const row of rows) {
    const raw = typeof row.ipAddress === "string" ? row.ipAddress.trim() : "";
    if (raw === "") empty += 1;
    else if (raw.includes(":")) v6 += 1;
    else if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(raw)) v4 += 1;
    else other += 1;
  }
  return { v4, v6, empty, other };
}

export const DEFAULT_PPM_WS_URL = "ws://127.0.0.1:8790/ingest/ws" as const;
export const DEFAULT_WS_CHUNK_SIZE = 250;

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "localhost";
}

/** Validate WS target URL (blocks `ws+unix:`/`wss+unix:` and non-loopback plaintext `ws:`). */
export function validateIngestWsUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (/^wss?\+unix:/i.test(trimmed)) {
    throw new Error(
      "Refusing Unix-socket WebSocket endpoint (ws+unix:/wss+unix:)",
    );
  }
  const url = new URL(trimmed);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`Unsupported WebSocket scheme: ${url.protocol}`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("Refusing WebSocket URL with embedded credentials");
  }
  if (url.protocol === "ws:" && !isLoopbackHostname(url.hostname)) {
    throw new Error(
      "Refusing plaintext ws:// to non-loopback host; use wss:// or loopback",
    );
  }
  return url;
}

function toCents(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (s === "") return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  const cents = Math.round(n * 100);
  return Object.is(cents, -0) ? 0 : cents;
}

function toUint32(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > 0xffff_ffff) return null;
  return n;
}

/** Map verified `ppm` `getBetReport` `(state, isWin, fVal, bet, result)` to `BetStatusLabel`. */
export function mapPpmBetStatus(row: PpmRawBetRow): BetStatusLabel {
  const state = String(row.state ?? "").trim();
  if (state !== "2") return "pending";
  const isWin = String(row.isWin ?? "").trim();
  if (isWin === "-1") return "push";
  if (isWin === "-2") return "cancel";
  const bet = Number(row.bet ?? 0);
  const fVal = Number(row.fVal ?? 0);
  const result = Number(row.result ?? 0);
  if (isWin === "1") {
    if (
      Number.isFinite(bet) &&
      Number.isFinite(fVal) &&
      Number.isFinite(result) &&
      bet > 0 &&
      fVal > 1 &&
      result > 0 &&
      result < (fVal - 1) * bet - 0.01
    ) {
      return "half_win";
    }
    return "win";
  }
  if (
    Number.isFinite(bet) &&
    Number.isFinite(fVal) &&
    Number.isFinite(result) &&
    bet > 0 &&
    fVal > 0 &&
    fVal < 1 &&
    result < 0 &&
    Math.abs(result) < bet - 0.01
  ) {
    return "half_lose";
  }
  return "lose";
}

/** Version key used to emit only newly placed or mutated legs across poll ticks. */
export function computePpmRowVersion(row: PpmRawBetRow): string {
  return [
    String(row.state ?? ""),
    String(row.isWin ?? ""),
    String(row.gradeTime ?? ""),
    String(row.result ?? ""),
    String(row.betGroupResult ?? ""),
    String(row.betGroupToWin ?? ""),
    String(row.bet ?? ""),
  ].join("|");
}

/**
 * Convert a raw `ppm` `getBetReport` row into an exact-cents `StructuredBetRow`
 * with raw IP pre-masked via `maskIpPrefixHash()` before leaving this module.
 */
export function mapPpmBetReportRow(row: PpmRawBetRow): StructuredBetRow | null {
  const betGroup = toUint32(row.betGroupId);
  const betId = toUint32(row.id);
  const ticketId = toUint32(row.ticketNumber);
  const eventId = toUint32(row.eID);
  const riskCents = toCents(row.bet);
  const rawToWin = toCents(row.betGroupToWin ?? 0);
  const rawResult = toCents(row.result ?? 0);
  const status = mapPpmBetStatus(row);
  const hasExactToWin =
    row.betGroupToWin !== null &&
    row.betGroupToWin !== undefined &&
    String(row.betGroupToWin).trim() !== "";
  const parsedGroupResult =
    row.betGroupResult === null || row.betGroupResult === undefined
      ? null
      : toCents(row.betGroupResult);
  // Live PPM pending rows emit `betGroupResult: null` while carrying exact `betGroupToWin`.
  // Default to `0` only on pending legs so missing graded results still surface in `missingTickets`.
  const groupResultCents =
    parsedGroupResult !== null
      ? parsedGroupResult
      : status === "pending" && hasExactToWin
        ? 0
        : null;
  if (
    betGroup === null ||
    betId === null ||
    ticketId === null ||
    eventId === null ||
    riskCents === null ||
    riskCents < 0 ||
    riskCents > 0xffff_ffff ||
    rawToWin === null ||
    rawToWin < -2_147_483_648 ||
    rawToWin > 2_147_483_647 ||
    rawResult === null ||
    rawResult < -2_147_483_648 ||
    rawResult > 2_147_483_647 ||
    (groupResultCents !== null &&
      (groupResultCents < -2_147_483_648 || groupResultCents > 2_147_483_647))
  ) {
    return null;
  }
  const fp = row.isFreePlay;
  const freePlay =
    fp === true ||
    fp === 1 ||
    fp === "1" ||
    (typeof row.freeBetDetails === "string" &&
      row.freeBetDetails.trim() !== "");
  const maskedIp =
    typeof row.ipAddress === "string" ? maskIpPrefixHash(row.ipAddress) : null;
  const player =
    typeof row.partnerUserID === "string" && row.partnerUserID.trim() !== ""
      ? row.partnerUserID.trim()
      : row.userID !== null && row.userID !== undefined
        ? String(row.userID).trim()
        : undefined;
  const agent =
    typeof row.agent === "string" && row.agent.trim() !== ""
      ? row.agent.trim()
      : undefined;

  return {
    betGroup,
    betId,
    ticketId,
    eventId,
    status,
    riskCents,
    toWinCents: rawToWin,
    resultCents: rawResult,
    ...(groupResultCents === null ? {} : { groupResultCents }),
    freePlay,
    ...(player === undefined ? {} : { player }),
    ...(agent === undefined ? {} : { agent }),
    ...(maskedIp === null ? {} : { ipMasked: maskedIp }),
  };
}

/** Compute exact compounded ticket-grain totals directly from raw `ppm` `getBetReport` JSON. */
export function summarizePpmApiTickets(
  rows: readonly PpmRawBetRow[],
): PpmTicketApiSummary {
  const seen = new Map<
    string,
    {
      riskCents: number;
      toWinCents: number;
      resultCents: number;
      freePlay: boolean;
      statusMask: number;
    }
  >();
  for (const row of rows) {
    const bg = String(row.betGroupId ?? "").trim();
    if (bg === "") continue;
    const st = mapPpmBetStatus(row);
    const bit =
      st === "pending"
        ? 1
        : st === "win"
          ? 2
          : st === "lose"
            ? 4
            : st === "cancel"
              ? 8
              : st === "push"
                ? 16
                : st === "half_win"
                  ? 32
                  : 64;
    const fp =
      row.isFreePlay === true ||
      row.isFreePlay === 1 ||
      row.isFreePlay === "1" ||
      (typeof row.freeBetDetails === "string" &&
        row.freeBetDetails.trim() !== "");
    const existing = seen.get(bg);
    if (existing !== undefined) {
      existing.statusMask |= bit;
      if (fp) existing.freePlay = true;
    } else {
      seen.set(bg, {
        riskCents: toCents(row.bet) ?? 0,
        toWinCents: toCents(row.betGroupToWin) ?? 0,
        resultCents: toCents(row.betGroupResult) ?? 0,
        freePlay: fp,
        statusMask: bit,
      });
    }
  }
  let gradedTickets = 0;
  let pendingTickets = 0;
  let totalRiskCents = 0;
  let cashRiskCents = 0;
  let freePlayRiskCents = 0;
  let gradedRiskCents = 0;
  let pendingRiskCents = 0;
  let gradedToWinCents = 0;
  let pendingToWinCents = 0;
  let gradedResultCents = 0;

  for (const t of seen.values()) {
    totalRiskCents += t.riskCents;
    if (t.freePlay) freePlayRiskCents += t.riskCents;
    else cashRiskCents += t.riskCents;
    const isPending = (t.statusMask & 4) === 0 && (t.statusMask & 1) !== 0;
    if (isPending) {
      pendingTickets += 1;
      pendingRiskCents += t.riskCents;
      pendingToWinCents += t.toWinCents;
    } else {
      gradedTickets += 1;
      gradedRiskCents += t.riskCents;
      gradedToWinCents += t.toWinCents;
      gradedResultCents += t.resultCents;
    }
  }
  return {
    totalTickets: seen.size,
    gradedTickets,
    pendingTickets,
    totalRiskCents,
    cashRiskCents,
    freePlayRiskCents,
    gradedRiskCents,
    pendingRiskCents,
    gradedToWinCents,
    pendingToWinCents,
    gradedResultCents,
    gradedHouseProfitCents: gradedResultCents === 0 ? 0 : -gradedResultCents,
  };
}

/** Fetch a window of Partner 118 rows from `ppm.sportswidgets.pro/manager-tools/ajax.php`. */
export async function fetchPpmBetReportWindow(
  session: ActivePpmManagerSession,
  opts?: {
    readonly fromEpochSec?: number;
    readonly toEpochSec?: number;
    readonly dateFilterBy?: PpmDateFilterBy;
    readonly partnerIds?: string;
    readonly agent?: string;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
  },
): Promise<readonly PpmRawBetRow[]> {
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const toEpochSec = opts?.toEpochSec ?? Math.floor(Date.now() / 1000);
  const fromEpochSec = opts?.fromEpochSec ?? toEpochSec - 86_400;
  const params = new URLSearchParams({
    action: "getBetReport",
    partnerUserId: "",
    agent: opts?.agent ?? "",
    eventId: "",
    freeBetId: "",
    state: "",
    sId: "",
    minVolume: "0",
    maxTimeUntilScore: "0",
    mId: "",
    from: String(fromEpochSec),
    fromTime: "0",
    to: String(toEpochSec),
    toTime: "86399",
    betId: "",
    betGroupId: "",
    dateFilterBy: opts?.dateFilterBy ?? "logTime",
    partnerIds: opts?.partnerIds ?? "118",
  });
  const res = await fetchImpl(PPM_MANAGER_AJAX_URL, {
    method: "POST",
    headers: buildPpmManagerHeaders({
      contentType: "application/x-www-form-urlencoded",
      cookieHeader: session.readCookieHeader(),
      sessionGate: session.readSessionGate(),
    }),
    body: params.toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(opts?.timeoutMs ?? 20_000),
  });
  if (!res.ok) {
    throw new PpmHttpError(
      res.status,
      parseRetryAfterMs(res.headers.get("retry-after")),
    );
  }
  const text = await res.text();
  const parsed = JSON.parse(text) as {
    e?: number;
    d?: string;
    r?: { bets?: unknown };
  };
  if (parsed.e === 1) {
    throw new PpmSessionRejectedError();
  }
  const bets = parsed.r?.bets;
  if (!Array.isArray(bets)) {
    throw new Error("ppm getBetReport response missing r.bets array");
  }
  return bets as readonly PpmRawBetRow[];
}

export type PpmFetchTransport =
  "fetch-session" | "custom-fetch" | "global-fetch";

export interface PpmPollTickResult {
  readonly transport: PpmFetchTransport;
  readonly dateFilterBy: PpmDateFilterBy;
  readonly rowsQueried: number;
  readonly testAcctQueried: number | null;
  readonly fetched: number;
  readonly skippedInvalid: number;
  readonly deltasSent: number;
  readonly frames: number;
  readonly accepted: number;
  readonly inserted: number;
  readonly updated: number;
  readonly rejected: number;
  readonly resynced: boolean;
  readonly ipFamilies: PpmIpFamilyCounts;
  readonly fetchMs: number;
  readonly mapMs: number;
  readonly sendMs: number;
  readonly durationMs: number;
  readonly apiTickets: PpmTicketApiSummary;
}

export interface PpmDeltaPoller extends AsyncDisposable {
  pollOnce(): Promise<PpmPollTickResult>;
  trackedRowCount(): number;
  /** Release pooled HTTP sockets without closing the poller or clearing `seenVersions`. */
  releaseIdleTransport(): void;
  close(): void;
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * Stateful WebSocket delta poller pulling `ppm` `getBetReport` and pushing only
 * new/changed rows (pre-masked IPs, exact cents, `groupResultCents`) to
 * `ws://127.0.0.1:8790/ingest/ws`.
 */
export function createPpmDeltaPoller(opts: {
  readonly session: ActivePpmManagerSession;
  readonly wsUrl?: string;
  readonly ingestToken?: string | undefined;
  readonly dateFilterBy?: PpmDateFilterBy;
  readonly windowSec?: number;
  readonly partnerIds?: string;
  readonly chunkSize?: number;
  readonly includeTestAccounts?: boolean;
  readonly refreshSession?: () => Promise<ActivePpmManagerSession>;
  readonly fetchImpl?: typeof fetch;
  readonly disposeSessionOnClose?: boolean;
}): PpmDeltaPoller {
  const validatedUrl = validateIngestWsUrl(opts.wsUrl ?? DEFAULT_PPM_WS_URL);
  const dateFilterBy: PpmDateFilterBy = opts.dateFilterBy ?? "logTime";
  const chunkSize = Math.max(
    1,
    Math.min(1_000, opts.chunkSize ?? DEFAULT_WS_CHUNK_SIZE),
  );
  const windowSec = Math.max(60, opts.windowSec ?? 86_400);
  const seenVersions = new Map<number, string>();
  const pendingResolvers: Array<{
    resolve: (msg: Record<string, unknown>) => void;
    reject: (err: Error) => void;
  }> = [];
  let currentSession = opts.session;
  const useFetchSession =
    opts.fetchImpl === undefined && typeof Bun.FetchSession === "function";
  const transport: PpmFetchTransport =
    opts.fetchImpl !== undefined
      ? "custom-fetch"
      : useFetchSession
        ? "fetch-session"
        : "global-fetch";
  let fetchSession: Bun.FetchSession | null = null;
  let ws: WebSocket | null = null;
  let everConnected = false;
  let needsFullResync = false;
  let lastAckWriteSeq = -1;
  let closed = false;

  const closeFetchSession = (): void => {
    if (fetchSession === null) return;
    try {
      fetchSession.close();
    } catch {
      // ignore: already closed
      // already closed
    }
    fetchSession = null;
  };

  const resolveFetchImpl = (): typeof fetch | undefined => {
    if (opts.fetchImpl !== undefined) return opts.fetchImpl;
    if (!useFetchSession) return undefined;
    if (closed) throw new Error("PPM delta poller is closed");
    if (fetchSession === null) {
      fetchSession = new Bun.FetchSession();
    }
    const active = fetchSession;
    return Object.assign(
      (input: string | URL | Request, init?: RequestInit) =>
        active.fetch(input, init),
      { preconnect: () => {} },
    ) as typeof fetch;
  };

  const failPending = (err: Error): void => {
    while (pendingResolvers.length > 0) {
      pendingResolvers.shift()!.reject(err);
    }
  };

  async function fetchWithSessionRefresh(
    fromEpochSec: number,
    toEpochSec: number,
    agent = "",
  ): Promise<readonly PpmRawBetRow[]> {
    const run = (sess: ActivePpmManagerSession) => {
      const fetchImpl = resolveFetchImpl();
      return fetchPpmBetReportWindow(sess, {
        fromEpochSec,
        toEpochSec,
        dateFilterBy,
        agent,
        ...(opts.partnerIds === undefined
          ? {}
          : { partnerIds: opts.partnerIds }),
        ...(fetchImpl === undefined ? {} : { fetchImpl }),
      });
    };
    try {
      return await run(currentSession);
    } catch (err) {
      const authError =
        err instanceof PpmSessionRejectedError ||
        (err instanceof PpmHttpError &&
          (err.status === 401 || err.status === 403));
      if (!authError || opts.refreshSession === undefined) throw err;
      closeFetchSession();
      const nextSession = await opts.refreshSession();
      if (
        opts.disposeSessionOnClose === true &&
        nextSession !== currentSession
      ) {
        currentSession.dispose();
      }
      currentSession = nextSession;
      return await run(currentSession);
    }
  }

  async function ensureSocket(): Promise<WebSocket> {
    if (closed) throw new Error("PPM delta poller is closed");
    if (ws !== null && ws.readyState === WebSocket.OPEN) return ws;
    const token = (opts.ingestToken ?? "").trim();
    const sock = new WebSocket(validatedUrl.toString(), {
      perMessageDeflate: false,
      ...(token === ""
        ? {}
        : { headers: { authorization: `Bearer ${token}` } }),
    });
    ws = sock;
    sock.addEventListener("message", (evt) => {
      const next = pendingResolvers.shift();
      if (next === undefined) return;
      try {
        next.resolve(JSON.parse(String(evt.data)) as Record<string, unknown>);
      } catch (err) {
        next.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    sock.addEventListener("close", () => {
      if (ws === sock) ws = null;
      if (everConnected && !closed) needsFullResync = true;
      failPending(new Error("WebSocket closed before ack"));
    });
    await new Promise<void>((resolve, reject) => {
      sock.addEventListener(
        "open",
        () => {
          everConnected = true;
          resolve();
        },
        { once: true },
      );
      sock.addEventListener(
        "error",
        () => reject(new Error("Failed to connect to ingest WebSocket")),
        { once: true },
      );
    });
    return sock;
  }

  async function sendDeltaChunk(
    sock: WebSocket,
    rows: readonly StructuredBetRow[],
  ): Promise<Record<string, unknown>> {
    const ackPromise = new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        pendingResolvers.push({ resolve, reject });
      },
    );
    sock.send(JSON.stringify({ type: "delta", rows }));
    return await ackPromise;
  }

  async function pollOnce(): Promise<PpmPollTickResult> {
    const tTotal0 = Bun.nanoseconds();
    const toEpochSec = Math.floor(Date.now() / 1000);
    const fromEpochSec = toEpochSec - windowSec;

    const tFetch0 = Bun.nanoseconds();
    const bulkRows = await fetchWithSessionRefresh(
      fromEpochSec,
      toEpochSec,
      "",
    );
    let rawRows: readonly PpmRawBetRow[] = bulkRows;
    let testAcctQueried: number | null = null;
    if (opts.includeTestAccounts === true) {
      const testRows = await fetchWithSessionRefresh(
        fromEpochSec,
        toEpochSec,
        "TESTACCT",
      );
      testAcctQueried = testRows.length;
      if (testRows.length > 0) {
        const seenIds = new Set<string>();
        const merged: PpmRawBetRow[] = [];
        for (const r of bulkRows) {
          seenIds.add(String(r.id ?? ""));
          merged.push(r);
        }
        for (const r of testRows) {
          const idKey = String(r.id ?? "");
          if (!seenIds.has(idKey)) {
            seenIds.add(idKey);
            merged.push(r);
          }
        }
        rawRows = merged;
      }
    }
    const fetchMs = Number(((Bun.nanoseconds() - tFetch0) / 1e6).toFixed(2));

    const tMap0 = Bun.nanoseconds();
    let resynced = false;
    if (needsFullResync) {
      seenVersions.clear();
      needsFullResync = false;
      resynced = true;
    }
    const ipFamilies = countPpmIpFamilies(rawRows);
    const apiTickets = summarizePpmApiTickets(rawRows);
    const deltas: StructuredBetRow[] = [];
    const nextVersions: Array<readonly [number, string]> = [];
    let skippedInvalid = 0;

    for (const raw of rawRows) {
      const id = toUint32(raw.id);
      if (id === null) {
        skippedInvalid += 1;
        continue;
      }
      const ver = computePpmRowVersion(raw);
      if (seenVersions.get(id) === ver) continue;
      const mapped = mapPpmBetReportRow(raw);
      if (mapped === null) {
        skippedInvalid += 1;
        continue;
      }
      deltas.push(mapped);
      nextVersions.push([id, ver]);
    }
    const mapMs = Number(((Bun.nanoseconds() - tMap0) / 1e6).toFixed(2));

    let frames = 0;
    let accepted = 0;
    let inserted = 0;
    let updated = 0;
    let rejected = 0;
    let sendMs = 0;

    if (deltas.length > 0) {
      const tSend0 = Bun.nanoseconds();
      const sock = await ensureSocket();
      for (let i = 0; i < deltas.length; i += chunkSize) {
        const chunk = deltas.slice(i, i + chunkSize);
        const ack = await sendDeltaChunk(sock, chunk);
        if (ack.type !== "ack") {
          throw new Error(
            `Ingest WS rejected chunk: ${String(ack.code ?? ack.type)}`,
          );
        }
        if (typeof ack.writeSeq === "number") {
          if (ack.writeSeq < lastAckWriteSeq) {
            // Server ring restarted with a lower sequence: force full resync next tick.
            needsFullResync = true;
          }
          lastAckWriteSeq = ack.writeSeq;
        }
        frames += 1;
        accepted += Number(ack.accepted ?? 0);
        inserted += Number(ack.inserted ?? 0);
        updated += Number(ack.updated ?? 0);
        rejected += Number(ack.rejected ?? 0);
      }
      if (!needsFullResync) {
        for (const [id, ver] of nextVersions) {
          seenVersions.set(id, ver);
        }
      }
      sendMs = Number(((Bun.nanoseconds() - tSend0) / 1e6).toFixed(2));
    }

    return {
      transport,
      dateFilterBy,
      rowsQueried: bulkRows.length,
      testAcctQueried,
      fetched: rawRows.length,
      skippedInvalid,
      deltasSent: deltas.length,
      frames,
      accepted,
      inserted,
      updated,
      rejected,
      resynced,
      ipFamilies,
      fetchMs,
      mapMs,
      sendMs,
      durationMs: Number(((Bun.nanoseconds() - tTotal0) / 1e6).toFixed(2)),
      apiTickets,
    };
  }

  function close(): void {
    if (closed) return;
    closed = true;
    failPending(new Error("PPM delta poller closed"));
    if (ws !== null) {
      try {
        ws.close(1000, "poller-done");
      } catch {
        // ignore: already closed
        // already closed
      }
      ws = null;
    }
    closeFetchSession();
    if (opts.disposeSessionOnClose === true) {
      currentSession.dispose();
    }
  }

  return {
    pollOnce,
    trackedRowCount: () => seenVersions.size,
    releaseIdleTransport: () => {
      closeFetchSession();
    },
    close,
    async [Symbol.asyncDispose]() {
      close();
    },
  };
}
