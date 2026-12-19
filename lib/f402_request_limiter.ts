/**
 * Request budget and pacing for live F402 reads.
 *
 * A failed login is not the only way to look abusive: `getInfoPlayer` with `--drill-down` is one
 * request per ticket, and `--concurrency` turns those into a burst. The portal answers bursts with
 * 429/403 and, past that, a block. This wrapper makes the ceiling explicit and readable:
 *
 *   - a hard `maxRequests` budget per run (default 200, `F402_MAX_REQUESTS`)
 *   - a minimum gap between requests (default 250 ms, `F402_MIN_INTERVAL_MS`)
 *   - `Retry-After`-aware retries on 429, bounded (default 2)
 *
 * Never retries a 401/403: those need a fresh session, not another request.
 */

import { z } from "zod";

import { DEFAULT_REQUEST_JOURNAL_PATH } from "./repo_paths.ts";

export interface RequestLimiterStats {
  readonly requests: number;
  readonly maxRequests: number;
  readonly retries: number;
}

/** One append-only line per run, so "how many requests did we send?" is answerable after the fact. */
export interface RequestJournalEntry {
  readonly kind: "f402-requests";
  readonly runId: string;
  readonly label: string;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly requests: number;
  readonly retries: number;
  readonly maxRequests: number;
  readonly exhausted: boolean;
}

export interface RequestLimiter {
  fetch(url: string, init: RequestInit): Promise<Response>;
  close(): Promise<void>;
  readonly stats: RequestLimiterStats;
}

export interface RequestLimiterOptions {
  readonly maxRequests?: number;
  readonly minIntervalMs?: number;
  readonly maxRetries?: number;
  /** Name written to the journal, e.g. "performance:player". */
  readonly label?: string;
  /** Append-only journal; pass `""` to disable. Defaults to F402_REQUEST_JOURNAL or scratch/. */
  readonly journalPath?: string;
  /** Test seam. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Test seam: replace the journal writer. */
  readonly appendJournal?: (path: string, line: string) => Promise<void>;
}

const DEFAULT_JOURNAL_PATH = DEFAULT_REQUEST_JOURNAL_PATH;

async function defaultAppendJournal(path: string, line: string): Promise<void> {
  // Bun has no append primitive (`FileSink` truncates); appendFile avoids a read-modify-write race.
  const { appendFile, mkdir } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, line, { mode: 0o600 });
}

function envInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export function createRequestLimiter(
  target: {
    fetch(url: string, init: RequestInit): Promise<Response>;
    close?(): Promise<void>;
  },
  options: RequestLimiterOptions = {},
): RequestLimiter {
  const maxRequests =
    options.maxRequests ?? envInt(Bun.env.F402_MAX_REQUESTS, 200);
  const minIntervalMs =
    options.minIntervalMs ?? envInt(Bun.env.F402_MIN_INTERVAL_MS, 250);
  const maxRetries = options.maxRetries ?? 2;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const label = options.label ?? "f402";
  const journalPath =
    options.journalPath ??
    Bun.env.F402_REQUEST_JOURNAL?.trim() ??
    DEFAULT_JOURNAL_PATH;
  const appendJournal = options.appendJournal ?? defaultAppendJournal;
  const startedAtMs = Date.now();
  const runId = Bun.randomUUIDv7();

  let requests = 0;
  let exhausted = false;
  let closed = false;
  let retries = 0;
  let lastAt = 0;

  /**
   * Admission is serialized: the budget check, the pacing wait and the increment happen inside one
   * gate, so concurrent callers cannot all pass the same stale count (budget overshoot) or sleep
   * the same interval in parallel and then fire together (burst). The network call runs outside the
   * gate, so `--concurrency` still overlaps requests; only their start times are spaced.
   */
  let admission: Promise<void> = Promise.resolve();

  function reserve(isRetry: boolean): Promise<void> {
    const admitted = admission.then(async () => {
      if (requests >= maxRequests) {
        exhausted = true;
        throw new Error(
          `F402_REQUEST_BUDGET: ${maxRequests} request(s) already sent this run; raise F402_MAX_REQUESTS only after confirming the portal is answering`,
        );
      }
      const wait = lastAt + minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastAt = Date.now();
      requests += 1;
      // Counted only once the retry is admitted, so a retry refused by the budget is not journaled.
      if (isRetry) retries += 1;
    });
    // A rejected admission must not poison the gate: the caller sees the error, the chain continues.
    admission = admitted.catch(() => {});
    return admitted;
  }

  async function once(
    url: string,
    init: RequestInit,
    isRetry = false,
  ): Promise<Response> {
    await reserve(isRetry);
    return target.fetch(url, init);
  }

  return {
    async close() {
      if (closed) return;
      closed = true;
      // A transport that never carried a request is not traffic; journaling it would put
      // zero-request rows in every report (and every test that constructs a transport).
      if (journalPath !== "" && requests > 0) {
        const entry: RequestJournalEntry = {
          kind: "f402-requests",
          runId,
          label,
          startedAtMs,
          finishedAtMs: Date.now(),
          requests,
          retries,
          maxRequests,
          exhausted,
        };
        // Accounting must never break a run that otherwise succeeded.
        await appendJournal(journalPath, `${JSON.stringify(entry)}\n`).catch(
          () => {},
        );
      }
      await target.close?.();
    },
    get stats() {
      return { requests, maxRequests, retries };
    },
    async fetch(url: string, init: RequestInit): Promise<Response> {
      let response = await once(url, init);
      for (
        let attempt = 0;
        attempt < maxRetries && response.status === 429;
        attempt++
      ) {
        const retryAfter = Number.parseInt(
          response.headers.get("retry-after") ?? "",
          10,
        );
        const waitMs =
          Number.isInteger(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : 1000 * 2 ** attempt;
        await sleep(waitMs);
        response = await once(url, init, true);
      }
      return response;
    },
  };
}

export interface RequestSummary {
  readonly runs: number;
  readonly requests: number;
  readonly retries: number;
  readonly exhaustedRuns: number;
  readonly firstAtMs: number | null;
  readonly lastAtMs: number | null;
  readonly byLabel: ReadonlyArray<{
    readonly label: string;
    readonly runs: number;
    readonly requests: number;
  }>;
}

/** Aggregate journal entries at or after `sinceMs`. Pure; the reporter is the only I/O. */
export function summarizeRequests(
  entries: readonly RequestJournalEntry[],
  sinceMs: number,
): RequestSummary {
  const inWindow = entries.filter((entry) => entry.finishedAtMs >= sinceMs);
  const labels = new Map<string, { runs: number; requests: number }>();
  let requests = 0;
  let retries = 0;
  let exhaustedRuns = 0;
  let firstAtMs: number | null = null;
  let lastAtMs: number | null = null;
  for (const entry of inWindow) {
    requests += entry.requests;
    retries += entry.retries;
    if (entry.exhausted) exhaustedRuns += 1;
    const bucket = labels.get(entry.label) ?? { runs: 0, requests: 0 };
    bucket.runs += 1;
    bucket.requests += entry.requests;
    labels.set(entry.label, bucket);
    firstAtMs =
      firstAtMs === null
        ? entry.startedAtMs
        : Math.min(firstAtMs, entry.startedAtMs);
    lastAtMs =
      lastAtMs === null
        ? entry.finishedAtMs
        : Math.max(lastAtMs, entry.finishedAtMs);
  }
  return {
    runs: inWindow.length,
    requests,
    retries,
    exhaustedRuns,
    firstAtMs,
    lastAtMs,
    byLabel: [...labels.entries()]
      .map(([label, value]) => ({ label, ...value }))
      .sort(
        (a, b) => b.requests - a.requests || a.label.localeCompare(b.label),
      ),
  };
}

/**
 * The journal is local but externally editable, so parse it into an owned object instead of
 * asserting a type over `JSON.parse` output: a wrong-shaped line stays unreadable.
 */
const requestJournalEntrySchema = z.object({
  kind: z.literal("f402-requests"),
  runId: z.string(),
  label: z.string(),
  startedAtMs: z.number().int().finite(),
  finishedAtMs: z.number().int().finite(),
  requests: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  maxRequests: z.number().int().nonnegative(),
  exhausted: z.boolean(),
});

/** Read an append-only request journal; a torn or foreign line is counted, never fatal. */
export async function readRequestJournal(path: string): Promise<{
  readonly entries: RequestJournalEntry[];
  readonly unreadable: number;
}> {
  const text = await Bun.file(path)
    .text()
    .catch(() => "");
  const entries: RequestJournalEntry[] = [];
  let unreadable = 0;
  for (const line of text.split("\n").filter(Boolean)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      unreadable += 1;
      continue;
    }
    const entry = requestJournalEntrySchema.safeParse(parsed);
    if (entry.success) entries.push(entry.data);
    else unreadable += 1;
  }
  return { entries, unreadable };
}
