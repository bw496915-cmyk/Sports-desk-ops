/**
 * Fail-closed pure JSONC parsing utilities for `sportsdesk-ops`.
 *
 * Guards native `Bun.JSONC.parse` against:
 * 1. Non-string / `Uint8Array` coercion (e.g. `Uint8Array` stringifying to `"123,34,..."`).
 * 2. Invalid UTF-8 byte sequences (fatal `TextDecoder("utf-8", { fatal: true, ignoreBOM: false })`
 *    instead of silent U+FFFD replacement, while stripping UTF-8 BOM `EF BB BF`).
 * 3. Silent trailing tokens after the root value via a zero-allocation O(N) EOF scanner.
 * 4. Oversized or non-regular files (pre- and post-read `maxBytes` TOCTOU guard).
 *
 * @file lib/jsonc_strict.ts
 */

import { readFileSync, statSync } from "node:fs";

export const DEFAULT_JSONC_MAX_BYTES = 1_048_576;

const UTF8_FATAL_STRIP_BOM = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: false,
});

export interface JsoncTrailingToken {
  readonly index: number;
  readonly snippet: string;
}

function isJsoncWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0xa0 ||
    code === 0xfeff
  );
}

function skipJsoncTrivia(text: string, start: number): number {
  let i = start;
  const len = text.length;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (isJsoncWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === 0x2f && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x2f) {
        i += 2;
        while (i < len) {
          const c = text.charCodeAt(i);
          if (c === 0x0a || c === 0x0d) break;
          i += 1;
        }
        continue;
      }
      if (next === 0x2a) {
        i += 2;
        while (
          i + 1 < len &&
          !(text.charCodeAt(i) === 0x2a && text.charCodeAt(i + 1) === 0x2f)
        ) {
          i += 1;
        }
        i = i + 1 < len ? i + 2 : len;
        continue;
      }
    }
    break;
  }
  return i;
}

/** Skip a `"` or `'` string. `start` is the opening quote. Bun.JSONC accepts both. */
function skipJsoncQuoted(text: string, start: number, quote: number): number {
  let i = start + 1;
  const len = text.length;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 0x5c) {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return len;
}

/**
 * Zero-allocation O(N) EOF check for a string that already passed `Bun.JSONC.parse()`.
 * Returns the first trailing token after the root value, or `null` when clean.
 * `"` and `'` strings are opaque, so a `}` or `]` inside either quote is not a closer.
 */
export function findJsoncTrailingToken(
  text: string,
): JsoncTrailingToken | null {
  const len = text.length;
  let i = skipJsoncTrivia(text, 0);
  if (i >= len) return null;

  const first = text.charCodeAt(i);
  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    while (i < len) {
      i = skipJsoncTrivia(text, i);
      if (i >= len) break;
      const ch = text.charCodeAt(i);
      if (ch === 0x22 || ch === 0x27) {
        i = skipJsoncQuoted(text, i, ch);
      } else if (ch === 0x7b || ch === 0x5b) {
        depth += 1;
        i += 1;
      } else if (ch === 0x7d || ch === 0x5d) {
        depth -= 1;
        i += 1;
        if (depth === 0) break;
      } else {
        i += 1;
      }
    }
  } else if (first === 0x22 || first === 0x27) {
    i = skipJsoncQuoted(text, i, first);
  } else {
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (isJsoncWhitespace(ch)) break;
      if (ch === 0x2f && i + 1 < len) {
        const next = text.charCodeAt(i + 1);
        if (next === 0x2f || next === 0x2a) break;
      }
      if (
        ch === 0x2c ||
        ch === 0x7d ||
        ch === 0x5d ||
        ch === 0x7b ||
        ch === 0x5b ||
        ch === 0x22
      ) {
        break;
      }
      i += 1;
    }
  }

  const end = skipJsoncTrivia(text, i);
  if (end < len) {
    return {
      index: end,
      snippet: text
        .slice(end, Math.min(len, end + 32))
        .replace(/\s+/g, " ")
        .trim(),
    };
  }
  return null;
}

/** Decode UTF-8 bytes strictly (rejecting invalid sequences and stripping UTF-8 BOM). */
export function decodeStrictUtf8Jsonc(
  bytes: Uint8Array,
  source = "<bytes>",
): string {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError(`ERR_JSONC_INPUT_TYPE:${typeof bytes}`);
  }
  try {
    return UTF8_FATAL_STRIP_BOM.decode(bytes);
  } catch {
    throw new Error(`ERR_JSONC_INVALID_UTF8:${source}`);
  }
}

/** Parse a JSONC string strictly (type check, native `Bun.JSONC.parse`, O(N) strict EOF). */
export function parseJsoncStrict(input: unknown): unknown {
  if (typeof input !== "string") {
    throw new TypeError(
      `ERR_JSONC_INPUT_TYPE:${input === null ? "null" : typeof input}`,
    );
  }
  const parsed = Bun.JSONC.parse(input);
  const trailing = findJsoncTrailingToken(input);
  if (trailing !== null) {
    throw new Error(
      `ERR_JSONC_TRAILING_TOKENS:${trailing.index}:${trailing.snippet}`,
    );
  }
  return parsed;
}

/** Parse UTF-8 JSONC bytes strictly (fatal UTF-8 + BOM strip + `parseJsoncStrict`). */
export function parseJsoncBytesStrict(
  bytes: Uint8Array,
  maxBytes = DEFAULT_JSONC_MAX_BYTES,
  source = "<bytes>",
): unknown {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`ERR_JSONC_BAD_LIMIT:${maxBytes}`);
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error(`ERR_JSONC_TOO_LARGE:${bytes.byteLength}`);
  }
  const text = decodeStrictUtf8Jsonc(bytes, source);
  return parseJsoncStrict(text);
}

/** Synchronous strict JSONC file reader with regular-file, pre/post-read size, UTF-8, and EOF guards. */
export function readJsoncStrictSync(
  filePath: string,
  maxBytes = DEFAULT_JSONC_MAX_BYTES,
): unknown {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`ERR_JSONC_BAD_LIMIT:${maxBytes}`);
  }
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(filePath);
  } catch {
    throw new Error(`ERR_JSONC_MISSING:${filePath}`);
  }
  if (!st.isFile()) {
    throw new Error(`ERR_JSONC_NOT_A_FILE:${filePath}`);
  }
  if (st.size > maxBytes) {
    throw new Error(`ERR_JSONC_TOO_LARGE:${st.size}`);
  }
  const raw = readFileSync(filePath);
  return parseJsoncBytesStrict(
    new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    maxBytes,
    filePath,
  );
}

/** Async strict JSONC file reader using `Bun.file().bytes()` with regular-file, size, UTF-8, and EOF guards. */
export async function readJsoncStrict(
  filePath: string,
  maxBytes = DEFAULT_JSONC_MAX_BYTES,
): Promise<unknown> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`ERR_JSONC_BAD_LIMIT:${maxBytes}`);
  }
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(filePath);
  } catch {
    throw new Error(`ERR_JSONC_MISSING:${filePath}`);
  }
  if (!st.isFile()) {
    throw new Error(`ERR_JSONC_NOT_A_FILE:${filePath}`);
  }
  if (st.size > maxBytes) {
    throw new Error(`ERR_JSONC_TOO_LARGE:${st.size}`);
  }
  const raw = await Bun.file(filePath).bytes();
  return parseJsoncBytesStrict(raw, maxBytes, filePath);
}
