/**
 * TOML-safe projection helpers around `Bun.TOML.stringify`, plus the YAML
 * Temporal normalization `Bun.YAML.stringify` needs (it emits `{}` for
 * Temporal/Date values on Bun 1.4.5).
 *
 * TOML cannot represent `null` (stringify throws) and drops `undefined` object fields itself, but
 * throws on `undefined` array entries. Most report documents are JSON-shaped (nullable fields), so
 * they are projected first: null/undefined object fields are omitted, null/undefined array entries
 * are dropped. Values TOML can hold (strings, booleans, finite numbers, Temporal/Date, nested
 * objects/arrays) pass through unchanged in TOML mode; YAML mode rewrites
 * Date/Temporal values to ISO strings and fails closed on the rest.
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
  return projectTomlValue(value, new Set<object>(), "toml");
}

/**
 * Project a TOML-shaped value for `Bun.YAML.stringify`: Date and supported
 * Temporal values become ISO strings (YAML would otherwise emit `{}`),
 * unsupported Temporal values and scalars fail closed, and the same
 * cycle/plain-object rules as TOML mode apply.
 */
export function normalizeForYaml(value: unknown): unknown {
  return projectTomlValue(value, new Set<object>(), "yaml");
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

type TomlProjectionMode = "toml" | "yaml";

const YAML_TEMPORAL_TAGS = new Set([
  "[object Temporal.Instant]",
  "[object Temporal.PlainDateTime]",
  "[object Temporal.PlainDate]",
  "[object Temporal.PlainTime]",
  "[object Temporal.ZonedDateTime]",
]);

const UNSUPPORTED_TEMPORAL_TAGS = new Set([
  "[object Temporal.PlainYearMonth]",
  "[object Temporal.PlainMonthDay]",
  "[object Temporal.Duration]",
]);

function projectTomlValue(
  value: unknown,
  ancestors: Set<object>,
  mode: TomlProjectionMode,
): unknown {
  if (value === null || value === undefined) return undefined;
  if (mode === "yaml") {
    if (typeof value === "bigint") {
      throw new TypeError(
        "ERR_TOML_UNSUPPORTED_SCALAR: BigInt cannot be represented in TOML/YAML output; convert explicitly",
      );
    }
    if (typeof value === "function" || typeof value === "symbol") {
      throw new TypeError(
        `ERR_TOML_UNSUPPORTED_SCALAR: ${typeof value} cannot be represented in TOML/YAML output`,
      );
    }
  }
  if (value instanceof Date) {
    if (mode === "toml") return value;
    if (Number.isNaN(value.getTime())) {
      throw new TypeError(
        "ERR_TOML_INVALID_DATE: invalid Date cannot be normalized for YAML output",
      );
    }
    return value.toISOString();
  }
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object Temporal.ZonedDateTime]") {
    if (mode === "yaml") return String(value);
    throw new TypeError(
      "ERR_TOML_ZONEDDATETIME_UNSUPPORTED: Temporal.ZonedDateTime drops time zone/calendar in Bun.TOML.stringify; convert to Instant or ISO string first",
    );
  }
  if (UNSUPPORTED_TEMPORAL_TAGS.has(tag)) {
    // YAML mode keeps these as their ISO-8601 strings; TOML mode fails closed.
    if (mode === "yaml") return String(value);
    throw new TypeError(
      `ERR_TOML_TEMPORAL_UNSUPPORTED: ${tag} has no TOML date/time literal; convert to an ISO string first`,
    );
  }
  if (TOML_TEMPORAL_TAGS.has(tag)) {
    return mode === "yaml" && YAML_TEMPORAL_TAGS.has(tag)
      ? String(value)
      : value;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw circularTomlError();
    ancestors.add(value);
    try {
      return value
        .map((item) => projectTomlValue(item, ancestors, mode))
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
        const cleaned = projectTomlValue(entry, ancestors, mode);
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

/**
 * Serialize a TOML-shaped value as YAML. Normalizes Date/Temporal values to
 * ISO strings first (Bun's YAML writer emits `{}` for them on 1.4.5) and
 * applies the same cycle/plain-object guards as TOML mode.
 */
export function toYamlFromToml(value: unknown): string {
  const cleaned = normalizeForYaml(value);
  if (
    cleaned === null ||
    cleaned === undefined ||
    typeof cleaned !== "object" ||
    Array.isArray(cleaned)
  ) {
    throw new TypeError(
      "toYamlFromToml expects an object at the top level (a YAML document is a table)",
    );
  }
  const topProto = Object.getPrototypeOf(cleaned);
  if (topProto !== Object.prototype && topProto !== null) {
    throw new TypeError(
      "toYamlFromToml expects an object at the top level (a YAML document is a table)",
    );
  }
  return Bun.YAML.stringify(cleaned as Record<string, unknown>);
}
