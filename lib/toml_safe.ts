/**
 * TOML-safe projection helpers around `Bun.TOML.stringify`.
 *
 * TOML cannot represent `null` (stringify throws) and drops `undefined` object fields itself, but
 * throws on `undefined` array entries. Most report documents are JSON-shaped (nullable fields), so
 * they are projected first: null/undefined object fields are omitted, null/undefined array entries
 * are dropped. Values TOML can hold (strings, booleans, finite numbers, Temporal/Date, nested
 * objects/arrays) pass through unchanged.
 *
 * @file lib/toml_safe.ts
 */

const TOML_TEMPORAL_TAGS = new Set([
  "[object Temporal.Instant]",
  "[object Temporal.PlainDateTime]",
  "[object Temporal.PlainDate]",
  "[object Temporal.PlainTime]",
]);

/**
 * Strip `null`/`undefined` entries because `Bun.TOML.stringify` rejects `null`.
 * `Temporal.ZonedDateTime` fails closed: Bun's TOML writer drops its time zone
 * and calendar, so passing it through would silently lossy-serialize.
 */
export function stripNullishForToml(value: unknown): unknown {
  return projectTomlValue(value, new Set<object>());
}

function circularTomlError(): TypeError {
  return new TypeError(
    "ERR_TOML_CIRCULAR_STRUCTURE: cannot project circular value; Bun.TOML.stringify cannot represent cycles",
  );
}

function isPlainTomlTable(value: object, tag: string): boolean {
  if (tag !== "[object Object]") return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === null) return true;
  if (Object.getPrototypeOf(proto) !== null) return false;
  const ctor: unknown = proto.constructor;
  return typeof ctor === "function" && ctor.name === "Object";
}

function projectTomlValue(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return value;
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object Temporal.ZonedDateTime]") {
    throw new TypeError(
      "ERR_TOML_ZONEDDATETIME_UNSUPPORTED: Temporal.ZonedDateTime drops time zone/calendar in Bun.TOML.stringify; convert to Instant or ISO string first",
    );
  }
  if (TOML_TEMPORAL_TAGS.has(tag)) {
    return value;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw circularTomlError();
    ancestors.add(value);
    try {
      return value
        .map((item) => projectTomlValue(item, ancestors))
        .filter((item) => item !== undefined);
    } finally {
      ancestors.delete(value);
    }
  }
  if (typeof value === "object") {
    if (!isPlainTomlTable(value, tag)) {
      throw new TypeError(
        `ERR_TOML_UNSUPPORTED_OBJECT: cannot project non-plain ${tag}; only plain tables, arrays, Date and supported Temporal values are TOML-safe`,
      );
    }
    if (ancestors.has(value)) throw circularTomlError();
    ancestors.add(value);
    try {
      // Null-prototype map: an own `__proto__` key from parsed TOML must stay an
      // ordinary property instead of mutating this object's prototype.
      const out: Record<string, unknown> = Object.create(null);
      for (const [key, entry] of Object.entries(value)) {
        const cleaned = projectTomlValue(entry, ancestors);
        if (cleaned !== undefined) out[key] = cleaned;
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  }
  return value;
}

/**
 * Serialize an object as a TOML document (optionally prefixed with a `#` comment header). Throws a
 * TypeError when the sanitized top level is not a table, mirroring Bun.TOML.stringify's requirement.
 */
export function toTomlDocument(
  value: unknown,
  options: { readonly header?: string } = {},
): string {
  const cleaned = stripNullishForToml(value);
  if (
    cleaned === null ||
    cleaned === undefined ||
    typeof cleaned !== "object" ||
    Array.isArray(cleaned)
  ) {
    throw new TypeError(
      "toTomlDocument expects an object at the top level (a TOML document is a table)",
    );
  }
  const topProto = Object.getPrototypeOf(cleaned);
  if (topProto !== Object.prototype && topProto !== null) {
    throw new TypeError(
      "toTomlDocument expects an object at the top level (a TOML document is a table)",
    );
  }
  const body = Bun.TOML.stringify(cleaned as Record<string, unknown>) ?? "";
  const text = body.endsWith("\n") ? body : `${body}\n`;
  const header = options.header?.trim();
  return header ? `# ${header}\n${text}` : text;
}
