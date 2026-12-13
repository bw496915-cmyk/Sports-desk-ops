/**
 * @file lib/f402_ticker_state.ts
 * @description Durable, per-user state files for the ticker daemon.
 *
 * The maps the daemon keeps (open cards, confirmed cards, queued confirm intents)
 * used to live in the checkout's `scratch/`, so pointing the agent at another tree
 * silently orphaned every card still waiting on an operator tap (2026-12-13). They
 * are per-user now, written with a temp-then-rename so an interrupted write cannot
 * leave a map that the read side treats as "no cards".
 */

import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Override for the ticker's per-user state directory; tests and side-by-side installs use it. */
export const TELEGRAM_TICKER_STATE_DIR_ENV = "F402_TICKER_STATE_DIR" as const;

/** The three maps the daemon keeps, by file name. */
export const TICKER_STATE_FILES = {
  openCards: "f402-ticker-open-cards.json",
  confirmedCards: "f402-ticker-confirmed-cards.json",
  confirmIntents: "f402-ticker-confirm-intents.json",
} as const;

/** Last-poll heartbeat, written by the daemon and read by `--status`. */
export const TICKER_HEARTBEAT_FILE = "f402-ticker-heartbeat.json" as const;

/**
 * Retention for the confirmed ledger. It is an audit trail, not a working set:
 * every confirmed wager adds one entry and nothing ever removed them, so a
 * long-running desk grew the file without bound.
 */
export const DEFAULT_CONFIRMED_RETENTION = {
  maxAgeMs: 14 * 24 * 60 * 60_000,
  maxEntries: 500,
} as const;

/** Default state directory: per-user, so a reinstall against another tree keeps the maps. */
export function defaultTickerStateDir(): string {
  return join(homedir(), ".local", "state", "sportsdesk");
}

export function resolveTickerStateDir(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  const override = env[TELEGRAM_TICKER_STATE_DIR_ENV]?.trim();
  return override !== undefined && override !== ""
    ? override
    : defaultTickerStateDir();
}

export function resolveTickerStatePath(
  fileName: string,
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  return join(resolveTickerStateDir(env), fileName);
}

/**
 * Adopt a pre-migration file once, when the new path does not exist yet.
 * Returns true when a copy was made. Never overwrites a live file.
 */
export function adoptLegacyStateFile(
  path: string,
  legacyPath: string,
): boolean {
  if (existsSync(path) || !existsSync(legacyPath)) return false;
  mkdirSync(dirname(path), { recursive: true });
  copyFileSync(legacyPath, path);
  return true;
}

/** Write-then-rename: the reader never sees a half-written file. */
export async function writeTickerStateFile(
  path: string,
  text: string,
): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await Bun.write(tmp, text);
  renameSync(tmp, path);
}

export interface TickerStateRead<T> {
  /** Parsed value, or null when the file is missing or unparseable. */
  readonly value: T | null;
  /** Where a corrupt file was moved, when one was quarantined. */
  readonly quarantinedPath: string | null;
}

/**
 * Read a state file. A corrupt file is renamed aside rather than silently treated
 * as empty: the operator can then see what was lost instead of watching cards
 * vanish, and the next write starts from a clean file.
 */
export async function readTickerStateFile<T>(
  path: string,
  parse: (text: string) => T,
): Promise<TickerStateRead<T>> {
  const file = Bun.file(path);
  if (!(await file.exists())) return { value: null, quarantinedPath: null };
  try {
    return { value: parse(await file.text()), quarantinedPath: null };
  } catch {
    const quarantinedPath = `${path}.corrupt-${Date.now()}`;
    renameSync(path, quarantinedPath);
    return { value: null, quarantinedPath };
  }
}

export interface ConfirmedRetention {
  readonly maxAgeMs: number;
  readonly maxEntries: number;
}

export interface CompactionResult<T> {
  readonly kept: Map<string, T>;
  readonly droppedForAge: number;
  readonly droppedUnparseable: number;
  readonly droppedForCount: number;
}

/**
 * Applies retention to the confirmed ledger. Entries are ordered by their own
 * `confirmedAt`, never by map insertion order: a re-read from disk must compact
 * identically to the map that was just written.
 */
export function compactConfirmedCards<
  T extends { readonly confirmedAt: string },
>(
  cards: ReadonlyMap<string, T>,
  options: {
    readonly nowMs: number;
    readonly retention?: ConfirmedRetention;
  },
): CompactionResult<T> {
  const retention = options.retention ?? DEFAULT_CONFIRMED_RETENTION;
  const cutoff = options.nowMs - retention.maxAgeMs;
  const fresh: {
    readonly key: string;
    readonly at: number;
    readonly card: T;
  }[] = [];
  let droppedForAge = 0;
  let droppedUnparseable = 0;
  for (const [key, card] of cards) {
    const at = Date.parse(card.confirmedAt);
    if (!Number.isFinite(at)) {
      droppedUnparseable += 1;
      continue;
    }
    if (at < cutoff) {
      droppedForAge += 1;
      continue;
    }
    fresh.push({ key, at, card });
  }
  fresh.sort((a, b) => b.at - a.at);
  const kept = new Map<string, T>();
  let droppedForCount = 0;
  for (const entry of fresh) {
    if (kept.size >= retention.maxEntries) {
      droppedForCount += 1;
      continue;
    }
    kept.set(entry.key, entry.card);
  }
  return { kept, droppedForAge, droppedUnparseable, droppedForCount };
}

export interface TickerStateSummary {
  readonly stateDir: string;
  readonly openCards: number;
  readonly confirmedCards: number;
  readonly confirmIntents: number;
  readonly oldestConfirmedAt: string | null;
  readonly newestConfirmedAt: string | null;
}

/**
 * Counts for `--status`: what the daemon believes right now, without touching the
 * portal or the bot. Confirmed ranges are reported so a silent desk and an empty
 * state look different.
 */
export function summarizeTickerState(input: {
  readonly stateDir: string;
  readonly openCards: ReadonlyMap<string, unknown>;
  readonly confirmedCards: ReadonlyMap<
    string,
    { readonly confirmedAt: string }
  >;
  readonly confirmIntents: ReadonlyMap<string, unknown>;
}): TickerStateSummary {
  let oldest: string | null = null;
  let newest: string | null = null;
  for (const card of input.confirmedCards.values()) {
    const at = Date.parse(card.confirmedAt);
    if (!Number.isFinite(at)) continue;
    if (oldest === null || at < Date.parse(oldest)) oldest = card.confirmedAt;
    if (newest === null || at > Date.parse(newest)) newest = card.confirmedAt;
  }
  return {
    stateDir: input.stateDir,
    openCards: input.openCards.size,
    confirmedCards: input.confirmedCards.size,
    confirmIntents: input.confirmIntents.size,
    oldestConfirmedAt: oldest,
    newestConfirmedAt: newest,
  };
}
