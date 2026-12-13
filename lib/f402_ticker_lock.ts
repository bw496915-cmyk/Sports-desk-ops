/**
 * @file lib/f402_ticker_lock.ts
 * @description One ticker daemon per state directory.
 *
 * Two copies of the daemon (a manual `--once` beside the LaunchAgent, or a bad
 * install loaded twice) would both drain the ticker and both send the same card,
 * and their last-writer-wins state writes could drop a confirmation the other
 * just recorded. The lock is a pid file in the same per-user directory as the
 * state, with stale detection so a killed daemon does not wedge the agent.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

/** Lock file name inside the ticker's state directory. */
export const TICKER_LOCK_FILE = "f402-ticker-daemon.lock" as const;

export interface TickerLockInfo {
  readonly pid: number;
  readonly acquiredAt: string;
  readonly argv: readonly string[];
}

export type TickerLockAcquisition =
  | {
      readonly ok: true;
      /** What was cleared to take the lock, when a dead holder had left it behind. */
      readonly recovered: TickerLockInfo | null;
      release(): void;
    }
  | {
      readonly ok: false;
      readonly holder: TickerLockInfo | null;
      readonly reason: string;
    };

/** Signal 0: no signal sent, but the kernel answers whether the pid exists. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readTickerLock(path: string): TickerLockInfo | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return null;
    const record = value as Record<string, unknown>;
    const pid = record["pid"];
    const acquiredAt = record["acquiredAt"];
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
      return null;
    }
    if (typeof acquiredAt !== "string") return null;
    const argv = Array.isArray(record["argv"])
      ? record["argv"].filter(
          (item): item is string => typeof item === "string",
        )
      : [];
    return { pid, acquiredAt, argv };
  } catch {
    return null;
  }
}

/**
 * Takes the lock, or reports who holds it. A holder whose pid is gone is cleared
 * once and reported in `recovered`: that is the crash case, not a second daemon.
 */
export function acquireTickerLock(options: {
  readonly path: string;
  readonly pid?: number;
  readonly argv?: readonly string[];
  readonly now?: () => Date;
  readonly isAlive?: (pid: number) => boolean;
}): TickerLockAcquisition {
  const pid = options.pid ?? process.pid;
  const argv = options.argv ?? process.argv.slice(2);
  const now = options.now ?? ((): Date => new Date());
  const isAlive = options.isAlive ?? isProcessAlive;
  const body = JSON.stringify({
    pid,
    acquiredAt: now().toISOString(),
    argv,
  } satisfies TickerLockInfo);

  const write = (): void => {
    // A first run has no state directory yet; the lock is what creates it, so a
    // fresh install must not fail with ENOENT before it ever polls.
    mkdirSync(dirname(options.path), { recursive: true });
    const fd = openSync(options.path, "wx", 0o600);
    try {
      writeSync(fd, body);
    } finally {
      closeSync(fd);
    }
  };

  const release = (): void => {
    // Only remove a lock that is still ours: a successor may have rewritten it
    // after a stale takeover, and deleting theirs would let a third copy in.
    const current = readTickerLock(options.path);
    if (current?.pid !== pid) return;
    try {
      unlinkSync(options.path);
    } catch {
      // Already gone (a concurrent release or a cleaned directory); nothing to do.
    }
  };

  try {
    write();
    return { ok: true, recovered: null, release };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      return {
        ok: false,
        holder: null,
        reason: `cannot create lock at ${options.path}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const holder = readTickerLock(options.path);
  if (holder !== null && isAlive(holder.pid)) {
    return { ok: false, holder, reason: `pid ${holder.pid} is running` };
  }

  // Stale: the holder is gone, unreadable, or was never written completely.
  if (existsSync(options.path)) {
    try {
      unlinkSync(options.path);
    } catch {
      // Someone else cleared it first; the retry below is the referee either way.
    }
  }
  try {
    write();
  } catch (error) {
    return {
      ok: false,
      holder,
      reason: `lost the stale-lock race: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return { ok: true, recovered: holder, release };
}
