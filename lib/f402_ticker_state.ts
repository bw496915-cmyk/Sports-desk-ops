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

/** Default state directory: per-user, so a reinstall against another tree keeps the maps. */
export function defaultTickerStateDir(): string {
  return join(homedir(), ".local", "state", "sportsdesk");
}

export function resolveTickerStatePath(
  fileName: string,
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  const override = env[TELEGRAM_TICKER_STATE_DIR_ENV]?.trim();
  const dir =
    override !== undefined && override !== ""
      ? override
      : defaultTickerStateDir();
  return join(dir, fileName);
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
