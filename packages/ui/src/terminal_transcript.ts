/**
 * @file terminal_transcript.ts
 * @description Pure helpers behind the Operator Terminal's history filter, run
 * statistics and session export.
 *
 * No DOM and no fetch: every function is total over `TerminalHistoryEntry[]`, so
 * the panel stays a renderer and the filtering/stats/export behaviour is
 * testable without a browser.
 */

import type { TerminalHistoryEntry } from "./types.ts";
import { countOccurrences } from "./text_count.ts";

/** C0 controls a PTY can emit that must not leak into search text or an export. */
// eslint-disable-next-line no-control-regex -- control characters are the point
const CONTROL_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/**
 * Last index (inclusive) of one ANSI sequence, matching `Bun.stripANSI` on Bun 1.4.5.
 * This module is linked into the browser dashboard, so the strip cannot call `Bun.stripANSI`.
 * 7-bit forms use ESC. The same sequences also arrive as C1 controls (U+0090 DCS,
 * U+0098 SOS, U+009B CSI, U+009D OSC, U+009E PM, U+009F APC). U+009C is 8-bit ST.
 */

/** CSI payload begins at `start` (the byte after ESC `[` or U+009B). */
function consumeCsi(raw: string, start: number): number {
  const len = raw.length;
  let cursor = start;
  while (cursor < len) {
    const code = raw.charCodeAt(cursor);
    if (code >= 0x20 && code <= 0x3f) {
      cursor += 1;
      continue;
    }
    if (code >= 0x40 && code <= 0x7e) return cursor;
    break;
  }
  return cursor - 1;
}

/** String payload begins at `start`. OSC also ends on BEL; the others end on ST. */
function consumeStringPayload(
  raw: string,
  start: number,
  belEnds: boolean,
): number {
  const len = raw.length;
  let cursor = start;
  while (cursor < len) {
    const code = raw.charCodeAt(cursor);
    if (belEnds && code === 0x07) return cursor;
    if (code === 0x9c) return cursor;
    if (code === 0x1b && raw.charCodeAt(cursor + 1) === 0x5c) return cursor + 1;
    cursor += 1;
  }
  return len - 1;
}

function consumeAnsiSequence(raw: string, esc: number): number {
  const len = raw.length;
  const next = esc + 1;
  if (next >= len) return esc;
  const opener = raw.charCodeAt(next);

  // CAN drops the ESC and itself. 8-bit ST after ESC drops both.
  // Other C0, DEL, and non-ASCII bytes keep the following character, which the
  // main scan then reads as a C1 introducer when it is one.
  if (opener === 0x18 || opener === 0x9c) return next;
  if (opener < 0x20 || opener === 0x7f || opener > 0x7e) return esc;

  // ESC intermediate (0x20-0x2F). One intermediate also takes the next byte.
  // Two or more intermediates stop before that byte (`ESC $( B` leaves `B`).
  if (opener >= 0x20 && opener <= 0x2f) {
    let cursor = next + 1;
    let intermediates = 1;
    while (cursor < len) {
      const code = raw.charCodeAt(cursor);
      if (code < 0x20 || code > 0x2f) break;
      intermediates += 1;
      cursor += 1;
    }
    if (intermediates === 1 && cursor < len) return cursor;
    return cursor - 1;
  }

  if (opener === 0x5b) return consumeCsi(raw, next + 1);
  if (opener === 0x5d) return consumeStringPayload(raw, next + 1, true);
  if (
    opener === 0x50 ||
    opener === 0x58 ||
    opener === 0x5e ||
    opener === 0x5f
  ) {
    return consumeStringPayload(raw, next + 1, false);
  }

  return next;
}

/** Inclusive end index of a C1 introducer at `index`, or -1 when `code` is text. */
function consumeC1(raw: string, index: number, code: number): number {
  if (code === 0x9b) return consumeCsi(raw, index + 1);
  if (code === 0x9d) return consumeStringPayload(raw, index + 1, true);
  if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
    return consumeStringPayload(raw, index + 1, false);
  }
  return -1;
}

/** Remove the sequences `Bun.stripANSI` removes. Visible text stays. */
function stripTerminalAnsi(raw: string): string {
  const len = raw.length;
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < len; i++) {
    const code = raw.charCodeAt(i);
    const end =
      code === 0x1b ? consumeAnsiSequence(raw, i) : consumeC1(raw, i, code);
    if (end < i) continue;
    if (i > start) parts.push(raw.slice(start, i));
    i = end;
    start = i + 1;
  }
  if (start < len) parts.push(raw.slice(start));
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0] ?? "";
  return parts.join("");
}

/**
 * Strip ANSI colour, OSC link wrappers and stray control characters, keeping
 * the visible text. Carriage returns collapse to newlines so a PTY progress
 * line does not search as one broken string.
 */
export function stripAnsi(raw: string): string {
  return stripTerminalAnsi(raw)
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_PATTERN, "");
}

/** One history entry that matched the filter, with its stable history index. */
export interface TerminalHistoryMatch {
  readonly entry: TerminalHistoryEntry;
  readonly historyIndex: number;
  readonly hits: number;
}

/** Outcome of applying a filter query to the history. */
export interface TerminalHistoryMatches {
  /** True when a non-empty query is filtering the history. */
  readonly active: boolean;
  /** Trimmed query as applied (empty when inactive). */
  readonly query: string;
  readonly totalEntries: number;
  /** Occurrences summed across matching entries. */
  readonly totalHits: number;
  readonly matches: readonly TerminalHistoryMatch[];
}

/**
 * Filter history by a case-insensitive substring over the command and its
 * ANSI-stripped output. An inactive filter returns every entry so callers can
 * render one code path.
 */
export function matchTerminalHistory(
  entries: readonly TerminalHistoryEntry[],
  rawQuery: string,
): TerminalHistoryMatches {
  const query = rawQuery.trim();
  if (query.length === 0) {
    return {
      active: false,
      query: "",
      totalEntries: entries.length,
      totalHits: 0,
      matches: entries.map((entry, historyIndex) => ({
        entry,
        historyIndex,
        hits: 0,
      })),
    };
  }

  const needle = query.toLowerCase();
  const matches: TerminalHistoryMatch[] = [];
  let totalHits = 0;
  entries.forEach((entry, historyIndex) => {
    const haystack =
      `${entry.command}\n${stripAnsi(entry.stdout)}`.toLowerCase();
    const hits = countOccurrences(haystack, needle);
    if (hits === 0) return;
    totalHits += hits;
    matches.push({ entry, historyIndex, hits });
  });

  return {
    active: true,
    query,
    totalEntries: entries.length,
    totalHits,
    matches,
  };
}

/** Derived run statistics for the terminal header. */
export interface TerminalHistoryStats {
  /** Every entry in the buffer, including the seeded welcome entry. */
  readonly entries: number;
  /** Entries that actually executed (the seeded welcome buffer is excluded). */
  readonly executed: number;
  readonly failed: number;
  readonly totalMs: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
}

/** Nearest-rank percentile over an ascending array. */
function nearestRank(sorted: readonly number[], percentile: number): number {
  const rank = Math.ceil((percentile / 100) * sorted.length);
  const index = Math.min(sorted.length, Math.max(1, rank)) - 1;
  return sorted[index] ?? 0;
}

/**
 * Run count, failure count and p50/p95 duration. The seeded welcome buffer is
 * excluded by its explicit `synthetic` marker rather than by a magic duration:
 * a real run can report `durationMs: 0` when it finishes inside a millisecond.
 * Latency percentiles use only the runs that measured above zero.
 */
export function summarizeTerminalHistory(
  entries: readonly TerminalHistoryEntry[],
): TerminalHistoryStats {
  const durations: number[] = [];
  let executed = 0;
  let failed = 0;
  for (const entry of entries) {
    if (entry.synthetic === true) continue;
    executed += 1;
    if (entry.exitCode !== 0) failed += 1;
    if (entry.durationMs > 0) durations.push(entry.durationMs);
  }
  durations.sort((a, b) => a - b);
  return {
    entries: entries.length,
    executed,
    failed,
    totalMs: durations.reduce((sum, ms) => sum + ms, 0),
    p50Ms: durations.length === 0 ? null : nearestRank(durations, 50),
    p95Ms: durations.length === 0 ? null : nearestRank(durations, 95),
  };
}

export interface TerminalTranscriptOptions {
  /** Export timestamp used in the header; defaults to now. */
  readonly exportedAt?: Date | number | string;
  /** `false` omits the provenance header (useful when pasting into a ticket). */
  readonly includeHeader?: boolean;
}

function toIso(value: Date | number | string): string {
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isFinite(time) ? date.toISOString() : new Date(0).toISOString();
}

function formatStat(value: number | null): string {
  return value === null ? "—" : `${value}ms`;
}

/**
 * Deterministic plain-text transcript: ANSI stripped, ISO timestamps, one block
 * per command. Suitable for a ticket, a diff or a downloaded `.txt`.
 */
export function formatTerminalTranscript(
  entries: readonly TerminalHistoryEntry[],
  options: TerminalTranscriptOptions = {},
): string {
  const stats = summarizeTerminalHistory(entries);
  const lines: string[] = [];

  if (options.includeHeader !== false) {
    lines.push("SportsDesk Operator Terminal — session transcript");
    lines.push(`exported: ${toIso(options.exportedAt ?? Date.now())}`);
    lines.push(
      `commands: ${stats.executed} · failed: ${stats.failed} · p50: ${formatStat(stats.p50Ms)} · p95: ${formatStat(stats.p95Ms)}`,
    );
    lines.push("");
  }

  for (const entry of entries) {
    lines.push(
      `$ ${entry.command}  · exit ${entry.exitCode} · ${entry.durationMs}ms · ${toIso(entry.timestamp)}`,
    );
    const body = stripAnsi(entry.stdout).replace(/\s+$/, "");
    lines.push(body.length > 0 ? body : "(no output)");
    lines.push("");
  }

  return lines.length === 0 ? "" : `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

/** Download filename for a transcript, ISO-safe on every filesystem. */
export function terminalTranscriptFilename(
  at: Date | number = Date.now(),
): string {
  return `sportsdesk-terminal-${toIso(at).replace(/[:.]/g, "-")}.txt`;
}
