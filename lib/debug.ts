/**
 * @file debug.ts
 * @description Human-facing inspect/table helpers (Bun.inspect family).
 * Machine-compared output must NOT use these (inspect punctuation is not
 * a stable contract) — JSON.stringify is for persisted/compared formats.
 * Everything here is colors-off unless stdout is a TTY.
 */

export const D_INSPECT = {
  colors: false,
  compact: true,
  sorted: true,
} as const;
export const D_INSPECT_PRETTY = {
  colors: false,
  compact: false,
  depth: 3,
  sorted: true,
} as const;

/** Deterministic one-liner for logs/debug dumps. */
export const inspectLine = (value: unknown): string =>
  Bun.inspect(value, D_INSPECT);

/** Multi-line pretty dump; colors follow the caller's TTY. */
export const inspectPretty = (value: unknown): string =>
  Bun.inspect(value, {
    ...D_INSPECT_PRETTY,
    colors: process.stdout.isTTY === true,
  });

function cellString(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "object") {
    const rendered = Bun.inspect(value, {
      colors: false,
      compact: true,
      depth: 0,
      sorted: true,
    });
    return rendered.length > 48 ? `${rendered.slice(0, 45)}…` : rendered;
  }
  const s = String(value);
  return s.length > 48 ? `${s.slice(0, 45)}…` : s;
}

/**
 * ASCII table over pre-shaped plain-object rows. Cells are normalized to
 * strings first (null/undefined → "—", objects flattened, long text
 * truncated); column order is exactly `columns`.
 */
export function formatTable(
  rows: readonly Record<string, unknown>[],
  columns: readonly string[],
): string {
  const shaped = rows.map((row) =>
    Object.fromEntries(columns.map((c) => [c, cellString(row[c])])),
  );
  return Bun.inspect.table(shaped, [...columns], {
    colors: process.stdout.isTTY === true,
  });
}
