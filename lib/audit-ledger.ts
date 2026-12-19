/**
 * @file lib/audit-ledger.ts
 * @description Byte-accurate JSONL audit ledger reader built on `Bun.JSONL.parseChunk`.
 *
 * Uses `Uint8Array` input so UTF-8 BOMs are stripped natively and byte offsets (`result.read`)
 * stay zero-copy. Hashes raw bytes via `sha256HexBytes` (`Bun.CryptoHasher("sha256")`) —
 * NEVER `Bun.sha(bytes, "sha256")`, which throws `Unknown encoding: sha256` on Bun 1.4.5
 * (`Bun.sha` is SHA-512/256).
 *
 * Splits reads into:
 * - `readLedgerStrict`: single `parseChunk` pass; flags `partial: !done || error !== null` so
 *   callers refuse to issue a revision on corrupt/truncated input.
 * - `readLedgerLenient`: recovers past corrupt lines (skipping leading whitespace/newlines from
 *   `result.read` before scanning to the next `\n`) so operator counts return all valid rows
 *   and report `skipped`.
 * - `iterLedger`: streaming `AsyncGenerator` using the same safe corrupt-line recovery loop.
 */

import { join } from "node:path";
import { REPO_ROOT } from "./repo_paths.ts";
import { sha256HexBytes } from "./sha256_hex.ts";

/** Repo-anchored default JSONL audit ledger path (avoids cwd-relative `./...` drift). */
export const DEFAULT_AUDIT_LEDGER_PATH = join(
  REPO_ROOT,
  "audit",
  "audit-ledger.jsonl",
);

export interface LedgerRow {
  deliveryId: string;
  kind: "CRITICAL" | "STEAM" | "LATENCY" | "RECREATIONAL" | string;
  ts: number;
  ticket?: string;
  status?: "queued" | "delivered" | "acknowledged" | "dlq";
  operatorNotes?: string;
  payload?: Record<string, unknown>;
}

export interface LedgerReadResult {
  readonly rows: readonly LedgerRow[];
  readonly bytes: Uint8Array;
  readonly lineCount: number;
  readonly partial: boolean;
  readonly error: SyntaxError | null;
  readonly revision: string;
}

export interface LedgerLenientResult {
  readonly rows: readonly LedgerRow[];
  readonly count: number;
  readonly skipped: number;
  readonly errors: number;
}

export interface LedgerStatusChip {
  readonly text: string;
  readonly tone: "amber" | "slate";
}

/** Formats the footer visibility chip for lenient reads (`skipped > 0` surfaces amber). */
export function formatLedgerStatusChip(status: {
  readonly count: number;
  readonly skipped: number;
}): LedgerStatusChip {
  if (status.skipped > 0) {
    return {
      text: `▲ ${status.skipped} skipped · ledger partial`,
      tone: "amber",
    };
  }
  return {
    text: `● ${status.count} queued alerts`,
    tone: "slate",
  };
}

export type IncidentManifestResult =
  | {
      readonly ok: true;
      readonly status: 200;
      readonly body: {
        readonly revision: string;
        readonly alert: LedgerRow;
        readonly ledger: {
          readonly bytes: number;
          readonly lines: number;
          readonly sha256: string;
        };
      };
    }
  | {
      readonly ok: false;
      readonly status: 404;
      readonly body: { readonly code: "NOT_FOUND" };
    }
  | {
      readonly ok: false;
      readonly status: 503;
      readonly body: {
        readonly code: "LEDGER_PARTIAL";
        readonly error: string;
      };
    };

/**
 * Count non-empty lines in raw UTF-8/JSONL bytes, ignoring blank lines and handling a missing
 * trailing newline (matches `Bun.JSONL.parseChunk`, which skips empty lines cleanly).
 */
export function countNonEmptyLines(bytes: Uint8Array): number {
  let count = 0;
  let hasContent = false;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0x0a) {
      if (hasContent) count++;
      hasContent = false;
    } else if (b !== 0x0d && b !== 0x20 && b !== 0x09) {
      hasContent = true;
    }
  }
  if (hasContent) count++;
  return count;
}

/**
 * Advance past a corrupt JSONL line starting at `result.read`.
 *
 * CRITICAL (measured on Bun 1.4.5): when line N succeeds and line N+1 is invalid, `result.read`
 * points AT the `\n` (`0x0a`) terminating line N — NOT inside line N+1. Skipping whitespace/EOLs
 * first avoids an infinite loop on the same corrupt line.
 */
function advancePastCorruptLine(buf: Uint8Array, readOffset: number): number {
  let i = Math.max(0, readOffset);
  while (
    i < buf.length &&
    (buf[i] === 0x0a || buf[i] === 0x0d || buf[i] === 0x20 || buf[i] === 0x09)
  ) {
    i++;
  }
  while (i < buf.length && buf[i] !== 0x0a) {
    i++;
  }
  if (i < buf.length) i++;
  return i;
}

/**
 * Strict full-file read for incident manifests, revision pinning, and evidence bundles.
 * Refuses to silently treat a truncated or corrupt JSONL file as complete (`partial: true`).
 */
export async function readLedgerStrict(
  path: string = DEFAULT_AUDIT_LEDGER_PATH,
): Promise<LedgerReadResult> {
  const f = Bun.file(path);
  if (!(await f.exists())) {
    const empty = new Uint8Array(0);
    return {
      rows: [],
      bytes: empty,
      lineCount: 0,
      partial: false,
      error: null,
      revision: sha256HexBytes(empty),
    };
  }

  const bytes = new Uint8Array(await f.arrayBuffer());
  const result = Bun.JSONL.parseChunk(bytes);
  const rows = result.values as LedgerRow[];
  const error = result.error instanceof SyntaxError ? result.error : null;
  const partial = !result.done || result.error !== null;

  return {
    rows,
    bytes,
    lineCount: countNonEmptyLines(bytes),
    partial,
    error,
    revision: sha256HexBytes(bytes),
  };
}

/**
 * Lenient read for operator counts / header chips: recovers past corrupt lines so valid rows
 * after a bad line are still returned, reporting exact `skipped` and `errors`.
 */
export async function readLedgerLenient(
  path: string = DEFAULT_AUDIT_LEDGER_PATH,
): Promise<LedgerLenientResult> {
  const f = Bun.file(path);
  if (!(await f.exists())) {
    return { rows: [], count: 0, skipped: 0, errors: 0 };
  }

  const bytes = new Uint8Array(await f.arrayBuffer());
  const rows: LedgerRow[] = [];
  let buf = bytes;
  let errors = 0;

  while (buf.length > 0) {
    const result = Bun.JSONL.parseChunk(buf);
    for (let i = 0; i < result.values.length; i++) {
      rows.push(result.values[i] as LedgerRow);
    }
    if (result.error) {
      errors++;
      const skip = advancePastCorruptLine(buf, result.read);
      if (skip === 0) break;
      buf = buf.subarray(skip);
      continue;
    }
    if (result.done || result.read === 0) break;
    buf = buf.subarray(result.read);
  }

  const lineCount = countNonEmptyLines(bytes);
  return {
    rows,
    count: rows.length,
    skipped: Math.max(0, lineCount - rows.length),
    errors,
  };
}

/**
 * Streaming JSONL ledger reader that yields rows incrementally and recovers cleanly from corrupt
 * lines without stalling on `buf[result.read] === 0x0a`.
 */
export async function* iterLedger(
  path: string = DEFAULT_AUDIT_LEDGER_PATH,
): AsyncGenerator<LedgerRow, { count: number; errors: number }> {
  const f = Bun.file(path);
  if (!(await f.exists())) {
    return { count: 0, errors: 0 };
  }

  let buf: Uint8Array = new Uint8Array(0);
  let count = 0;
  let errors = 0;

  for await (const chunk of f.stream()) {
    const merged = new Uint8Array(buf.length + chunk.length);
    merged.set(buf);
    merged.set(chunk, buf.length);
    buf = merged;

    while (buf.length > 0) {
      const result = Bun.JSONL.parseChunk(buf);
      for (let i = 0; i < result.values.length; i++) {
        yield result.values[i] as LedgerRow;
        count++;
      }

      if (result.error) {
        errors++;
        const nextLine = advancePastCorruptLine(buf, result.read);
        if (nextLine === buf.length && buf[buf.length - 1] !== 0x0a) {
          // Wait for the rest of this corrupt line from the next chunk.
          buf = buf.subarray(result.read);
          break;
        }
        buf = buf.subarray(nextLine);
        continue;
      }

      buf = buf.subarray(result.read);
      break;
    }
  }

  while (buf.length > 0) {
    const final = Bun.JSONL.parseChunk(buf);
    for (let i = 0; i < final.values.length; i++) {
      yield final.values[i] as LedgerRow;
      count++;
    }
    if (final.error) {
      errors++;
      const skip = advancePastCorruptLine(buf, final.read);
      if (skip === 0) break;
      buf = buf.subarray(skip);
      continue;
    }
    break;
  }

  return { count, errors };
}

/**
 * Builds an incident manifest response using `readLedgerStrict`: refuses to issue a revision
 * (`503 LEDGER_PARTIAL`) when the ledger is truncated or corrupt.
 */
export async function buildIncidentManifest(
  deliveryId: string,
  path: string = DEFAULT_AUDIT_LEDGER_PATH,
): Promise<IncidentManifestResult> {
  const { rows, bytes, lineCount, partial, error, revision } =
    await readLedgerStrict(path);
  if (partial) {
    return {
      ok: false,
      status: 503,
      body: {
        code: "LEDGER_PARTIAL",
        error: error?.message ?? "incomplete ledger",
      },
    };
  }
  const alert = rows.find((r) => r.deliveryId === deliveryId);
  if (!alert) {
    return { ok: false, status: 404, body: { code: "NOT_FOUND" } };
  }
  return {
    ok: true,
    status: 200,
    body: {
      revision,
      alert,
      ledger: {
        bytes: bytes.byteLength,
        lines: lineCount,
        sha256: revision,
      },
    },
  };
}
