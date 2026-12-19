/**
 * Environment overlays: `config/guard.env.yaml`.
 *
 * Bun's YAML parser implements the YAML merge key (`<<`) as a *shallow* merge. That matters here:
 *
 *   defaults: &defaults
 *     r2: { bucket: reports, endpoint: https://... }
 *   development:
 *     <<: *defaults
 *     r2: { bucket: reports-dev }      # endpoint is gone after the merge
 *
 * So the selected environment is deep-merged onto `defaults` here, on purpose. Anchors still do
 * their job for the top-level keys; the deep merge makes nested overrides safe instead of silently
 * dropping sibling fields.
 *
 * `YAML.parse` returns an array for a multi-document stream. A stray `---` is a configuration
 * error, not a feature, so it is rejected before any lookup.
 *
 * Compiled binary: `bun build --compile --asset config ...` embeds the file under
 * `import.meta.dir`; `defaultGuardEnvPath()` resolves that in standalone mode.
 */

import { YAML } from "bun";
import { join } from "node:path";
import { z } from "zod";

import { GuardConfigError } from "./errors.ts";

export const GUARD_ENV_PATH = "config/guard.env.yaml";
export const GUARD_ENV_NAMES = [
  "development",
  "staging",
  "production",
] as const;
export type GuardEnvName = (typeof GUARD_ENV_NAMES)[number];

/** Repo-relative in development; under `/$bunfs/root` in a `--asset config` executable. */
export function defaultGuardEnvPath(): string {
  return Bun.isStandaloneExecutable
    ? join(import.meta.dir, GUARD_ENV_PATH)
    : GUARD_ENV_PATH;
}

const strictnessSchema = z.strictObject({
  falseFreshAlarm: z.enum(["warn", "page"]),
  requireSkewZero: z.boolean(),
});

const r2Schema = z.strictObject({
  bucket: z.string().min(1),
  endpoint: z.string().refine((value) => value.startsWith("https://"), {
    message: "must be an https:// endpoint",
  }),
});

const rawEnvSchema = z.strictObject({
  evaluatedAtTz: z.literal("UTC"),
  ageUnit: z.literal("min"),
  strictness: strictnessSchema,
  r2: r2Schema,
});

export interface GuardStrictness {
  /** `warn` surfaces false-fresh skew; `page` makes it an incident. */
  readonly falseFreshAlarm: "warn" | "page";
  /** Production sets this: a non-zero skew may not be classified `ok`. */
  readonly requireSkewZero: boolean;
}

export interface GuardEnv {
  readonly name: GuardEnvName;
  readonly evaluatedAtTz: "UTC";
  readonly ageUnit: "min";
  readonly strictness: GuardStrictness;
  readonly r2: {
    readonly bucket: string;
    readonly endpoint: string;
  };
}

/** Every overlay in the file. The source digest covers all three, not just the selected one. */
export interface GuardEnvSet {
  readonly development: GuardEnv;
  readonly staging: GuardEnv;
  readonly production: GuardEnv;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGuardEnvName(value: string): value is GuardEnvName {
  return GUARD_ENV_NAMES.some((name) => name === value);
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeKey(key: string, path: string): void {
  if (UNSAFE_KEYS.has(key)) {
    throw new GuardConfigError(`${path}: refusing unsafe key "${key}"`);
  }
}

/**
 * YAML aliases can form cycles (`defaults: &d { self: *d }`). A recursive merge would loop
 * forever, so walk the parsed document first and fail with the path instead.
 */
function assertAcyclic(
  value: unknown,
  path: string,
  ancestors: Set<object>,
): void {
  if (typeof value !== "object" || value === null) return;
  if (ancestors.has(value)) {
    throw new GuardConfigError(`${path}: cyclic YAML alias`);
  }
  ancestors.add(value);
  if (Array.isArray(value)) {
    value.forEach((child, index) =>
      assertAcyclic(child, `${path}[${index}]`, ancestors),
    );
  } else {
    for (const [key, child] of Object.entries(value)) {
      assertSafeKey(key, path);
      assertAcyclic(child, `${path}.${key}`, ancestors);
    }
  }
  ancestors.delete(value);
}

function mergeRecords(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
  path: string,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    assertSafeKey(key, path);
    merged[key] = isRecord(value)
      ? mergeRecords({}, value, `${path}.${key}`)
      : value;
  }
  for (const [key, value] of Object.entries(overlay)) {
    assertSafeKey(key, path);
    if (!isRecord(value)) {
      merged[key] = value;
      continue;
    }
    const current = merged[key];
    merged[key] = mergeRecords(
      isRecord(current) ? current : {},
      value,
      `${path}.${key}`,
    );
  }
  return merged;
}

function formatIssues(source: string, error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path =
        issue.path.length > 0 ? issue.path.map(String).join(".") : "<root>";
      return `${source}: ${path}: ${issue.message}`;
    })
    .join("; ");
}

/** Pure parser used by tests and by embedded callers. */
export function parseGuardEnv(
  text: string,
  envName: string = "development",
  source: string = "<inline>",
): GuardEnv {
  const parsed: unknown = YAML.parse(text);
  if (Array.isArray(parsed)) {
    throw new GuardConfigError(
      `${source}: expected one YAML document, got ${parsed.length}; remove the stray --- separator`,
    );
  }
  if (!isRecord(parsed)) {
    throw new GuardConfigError(
      `${source}: the document root must be a mapping`,
    );
  }
  if (envName === "defaults" || !isGuardEnvName(envName)) {
    throw new GuardConfigError(
      `${source}: unknown environment "${envName}" (expected ${GUARD_ENV_NAMES.join(", ")})`,
    );
  }

  assertAcyclic(parsed, "$", new Set());

  const defaults = parsed["defaults"];
  if (!isRecord(defaults)) {
    throw new GuardConfigError(`${source}: missing the "defaults" mapping`);
  }

  const selected = parsed[envName];
  if (!isRecord(selected)) {
    throw new GuardConfigError(
      `${source}: no config for environment "${envName}"`,
    );
  }

  const merged = mergeRecords(defaults, selected, envName);
  const result = rawEnvSchema.safeParse(merged);
  if (!result.success) {
    throw new GuardConfigError(formatIssues(source, result.error), {
      cause: result.error,
    });
  }

  return Object.freeze({
    name: envName,
    evaluatedAtTz: result.data.evaluatedAtTz,
    ageUnit: result.data.ageUnit,
    strictness: Object.freeze({
      falseFreshAlarm: result.data.strictness.falseFreshAlarm,
      requireSkewZero: result.data.strictness.requireSkewZero,
    }),
    r2: Object.freeze({
      bucket: result.data.r2.bucket,
      endpoint: result.data.r2.endpoint,
    }),
  });
}

export interface LoadGuardEnvOptions {
  readonly path?: string;
  readonly env?: string;
  /** Injectable environment source; defaults to `Bun.env`. */
  readonly source?: Readonly<Record<string, string | undefined>>;
}

/**
 * Parse and validate every environment overlay. A missing overlay is a source error: the digest
 * must not silently cover only the environments someone remembered to keep.
 */
export function parseGuardEnvSet(
  text: string,
  source: string = "<inline>",
): GuardEnvSet {
  const development = parseGuardEnv(text, "development", source);
  const staging = parseGuardEnv(text, "staging", source);
  const production = parseGuardEnv(text, "production", source);
  return Object.freeze({ development, staging, production });
}

export async function loadGuardEnv(
  options: LoadGuardEnvOptions = {},
): Promise<GuardEnv> {
  const path = options.path ?? defaultGuardEnvPath();
  const envName =
    options.env ??
    options.source?.["GUARD_ENV"] ??
    Bun.env["GUARD_ENV"] ??
    "development";

  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new GuardConfigError(`guard env config not found: ${path}`);
  }
  return parseGuardEnv(await file.text(), envName, path);
}
