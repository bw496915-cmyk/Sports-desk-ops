/**
 * @file lib/ranking/bun_runtime.ts
 * @description Bun-only runtime helpers for the ranking engine: tick yield,
 *              entry detection, monotonic timing, corpus discovery,
 *              content-addressed stamps, CLI alignment, and run IDs.
 *              Everything here assumes Bun; guard at the call site when a
 *              Node fallback is actually required.
 *
 *              Probed on Bun 1.4.5: `Bun.CryptoHasher` accepts md5/sha1/
 *              sha256/sha512 but throws `Unsupported algorithm xxhash64`,
 *              so the content stamp is sha256-only.
 */

import { resolve } from "node:path";

/** Yield to the event loop for a tick (Bun-native; no setImmediate indirection). */
export function yieldTick(): Promise<void> {
  return Bun.sleep(0);
}

/** True when this module is the entry script. One resolved-path compare. */
export function isMainModule(modulePath: string): boolean {
  return (
    typeof Bun.main === "string" && resolve(Bun.main) === resolve(modulePath)
  );
}

/** Monotonic elapsed in milliseconds. Returns a function to stop the clock. */
export function startTimer(): () => number {
  const t0 = Bun.nanoseconds();
  return () => (Bun.nanoseconds() - t0) / 1_000_000;
}

/** Run identifier for tracing output back to a specific invocation. */
export function newRunId(): string {
  return Bun.randomUUIDv7();
}

const STAMP_SEGMENT_BYTES = 4096;
const STAMP_SEGMENTS = 8;
const STAMP_WHOLE_LIMIT = STAMP_SEGMENTS * STAMP_SEGMENT_BYTES;

/**
 * Cache stamp combining size + mtime + a sampled-content hash, so neither an
 * mtime-only touch busts the cache nor an mtime-preserved rewrite evades it
 * (the sampled segments cover head/middle/tail). Files up to 32 KiB are
 * hashed whole. Residual risk, accepted: a same-size, same-mtime rewrite
 * confined to an unsampled gap still collides. Returns "missing" when the
 * file does not exist.
 */
export async function contentStamp(file: Bun.BunFile): Promise<string> {
  if (!(await file.exists())) return "missing";

  const size = file.size;
  const mtime = file.lastModified;
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${size}:${mtime}:`);

  if (size > 0 && size <= STAMP_WHOLE_LIMIT) {
    hasher.update(await file.arrayBuffer());
  } else if (size > STAMP_WHOLE_LIMIT) {
    const starts = Array.from({ length: STAMP_SEGMENTS - 1 }, (_, i) =>
      Math.floor((size / STAMP_SEGMENTS) * i),
    );
    starts.push(size - STAMP_SEGMENT_BYTES);
    for (const start of starts) {
      hasher.update(
        await file
          .slice(start, Math.min(size, start + STAMP_SEGMENT_BYTES))
          .arrayBuffer(),
      );
    }
  }

  return `${size}:${mtime}:${hasher.digest("hex").slice(0, 16)}`;
}

/** True when the file's first lines look like bet rows (Login/CustomerID + AmountWagered). */
async function looksLikeBetJsonl(path: string): Promise<boolean> {
  try {
    const text = await Bun.file(path).slice(0, 65_536).text();
    let inspected = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      inspected += 1;
      if (inspected > 5) break;
      try {
        const row: unknown = JSON.parse(line);
        if (
          row !== null &&
          typeof row === "object" &&
          (("Login" in row && row.Login !== undefined) ||
            ("CustomerID" in row && row.CustomerID !== undefined)) &&
          "AmountWagered" in row
        )
          return true;
      } catch {
        // keep scanning the next line
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Locate the corpus. An explicit path wins; then the canonical fallback when
 * it exists; then the newest `*.jsonl` in `searchDir`. The fallback may
 * throw (canonical resolver does when its path is missing) — that is treated
 * as "no candidate" so discovery still runs.
 */
export async function resolveCorpus(
  explicit: string | undefined,
  searchDir: string,
  fallback: () => string,
): Promise<string> {
  if (explicit) return explicit;

  let candidate: string | undefined;
  try {
    candidate = fallback();
  } catch {
    candidate = undefined;
  }
  if (candidate !== undefined && (await Bun.file(candidate).exists()))
    return candidate;

  const discovered: Array<{ path: string; mtime: number }> = [];
  try {
    const glob = new Bun.Glob("*.jsonl");
    for await (const match of glob.scan({ cwd: searchDir, onlyFiles: true })) {
      const full = resolve(searchDir, match);
      discovered.push({ path: full, mtime: Bun.file(full).lastModified });
    }
  } catch {
    discovered.length = 0;
  }
  discovered.sort((a, b) => b.mtime - a.mtime);
  for (const entry of discovered) {
    if (await looksLikeBetJsonl(entry.path)) return entry.path;
  }
  if (candidate !== undefined) return candidate;
  return fallback(); // rethrows the canonical not-found error
}

/** Unicode-width-safe right-pad for CLI tables (customer IDs, sports, etc.). */
export function padEndWidth(str: string, width: number): string {
  const w = Bun.stringWidth(str);
  return w >= width ? str : str + " ".repeat(width - w);
}

/** Compact one-line summary of a ranking record for `--inspect-player`. */
export function formatRecord(record: unknown): string {
  return Bun.inspect(record, { colors: true, depth: 2, compact: true });
}
