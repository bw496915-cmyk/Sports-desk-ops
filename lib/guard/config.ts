/**
 * The guard's declarative source of truth: `config/guard.toml`.
 *
 * TOML is parsed by Bun at the boundary and validated once with zod. Dates in TOML arrive as
 * `Temporal.Instant` / `PlainDateTime` / `PlainDate` objects (Bun 1.4.5), not strings, so they are
 * converted here and the rest of the system only ever sees ISO strings.
 *
 * Adding a stream or a type is a TOML edit. The cross-field checks below keep the registry
 * internally derivable: a type key, canonical id, MIME type and UTI may not drift apart.
 *
 * Compiled binary: `bun build --compile --asset config ...` embeds `config/` under
 * `import.meta.dir` (/$bunfs/root). `defaultGuardConfigPath()` switches to that root in standalone
 * mode, so `loadGuardConfig()` does not depend on the process cwd.
 */

import { TOML } from "bun";
import { join } from "node:path";
import { z } from "zod";

import { GuardConfigError } from "./errors.ts";

export const GUARD_CONFIG_PATH = "config/guard.toml";

/** Repo-relative in development; under `/$bunfs/root` in a `--asset config` executable. */
export function defaultGuardConfigPath(): string {
  return Bun.isStandaloneExecutable
    ? join(import.meta.dir, GUARD_CONFIG_PATH)
    : GUARD_CONFIG_PATH;
}

const TYPE_ID_PATTERN = /^sportsdesk(?:\.[a-z0-9-]+)+$/;
const UTI_PATTERN = /^com\.sportsdesk(?:\.[a-z0-9-]+)+$/;
const CONFORMANCE_PATTERN = /^(?:public|com\.sportsdesk)(?:\.[a-z0-9-]+)+$/;
const MIME_PATTERN = /^application\/vnd\.sportsdesk(?:\.[a-z0-9-]+)+\+json$/;
const SCHEMA_PREFIX = "https://schemas.sportsdesk.com/";
const UTC_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** TOML date-times are Temporal objects; accept an ISO string as well for tests and older Buns. */
function tomlInstantToIso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  const tag = Object.prototype.toString.call(value);
  switch (tag) {
    case "[object Temporal.Instant]":
    case "[object Temporal.PlainDateTime]":
    case "[object Temporal.PlainDate]":
      return String(value);
    default:
      return null;
  }
}

const instantSchema = z.preprocess(
  (value) => tomlInstantToIso(value) ?? value,
  z
    .string()
    .regex(
      UTC_INSTANT_PATTERN,
      "must be a UTC instant such as 2026-11-28T00:00:00Z",
    )
    .refine(
      (value) => !Number.isNaN(Date.parse(value)),
      "must parse as a date",
    ),
);

const typeSchema = z.strictObject({
  id: z.string().regex(TYPE_ID_PATTERN, "must look like sportsdesk.<name>"),
  mime: z
    .string()
    .regex(
      MIME_PATTERN,
      "must be an application/vnd.sportsdesk.*+json media type",
    ),
  schema: z.string().refine((value) => value.startsWith(SCHEMA_PREFIX), {
    message: `must start with ${SCHEMA_PREFIX}`,
  }),
  uti: z
    .string()
    .regex(UTI_PATTERN, "must look like com.sportsdesk.<name>")
    .optional(),
  conforms: z
    .string()
    .regex(
      CONFORMANCE_PATTERN,
      "must be public.<root> (a declared com.sportsdesk UTI is also allowed)",
    )
    .optional(),
  description: z.string().min(1).optional(),
});

const streamSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/, "must be a lowercase slug"),
  source: z.string().min(1),
  slaMin: z.number().int().positive(),
  emptyOk: z.boolean(),
  emptyState: z.enum(["empty", "ok"]).optional(),
});

const rawGuardConfigSchema = z.strictObject({
  meta: z.strictObject({
    evaluatedAtTz: z.literal("UTC"),
    ageUnit: z.literal("min"),
    registryUpdatedAt: instantSchema,
  }),
  streams: z.array(streamSchema).min(1),
  types: z
    .record(z.string(), typeSchema)
    .refine(
      (types) => Object.keys(types).length > 0,
      "the type registry may not be empty",
    ),
});

type RawGuardConfig = z.infer<typeof rawGuardConfigSchema>;

export type GuardEmptyState = "empty" | "ok";

export interface GuardStream {
  readonly name: string;
  readonly source: string;
  readonly slaMin: number;
  readonly emptyOk: boolean;
  /** Classification applied when a stream reports zero rows. */
  readonly emptyState: GuardEmptyState;
}

export interface GuardType {
  /** The TOML table key, e.g. `stream.wagers`. */
  readonly key: string;
  readonly id: string;
  readonly mime: string;
  readonly schema: string;
  readonly uti: string | null;
  readonly conforms: string | null;
  readonly description: string | null;
}

export interface UtiType extends GuardType {
  readonly uti: string;
  readonly conforms: string;
}

export interface GuardMeta {
  readonly evaluatedAtTz: "UTC";
  readonly ageUnit: "min";
  readonly registryUpdatedAt: string;
}

export interface GuardConfig {
  readonly meta: GuardMeta;
  readonly streams: readonly GuardStream[];
  readonly types: Readonly<Record<string, GuardType>>;
  /** Only entries that declare a UTI - the surface the Apple adapter may emit. */
  readonly utiTypes: readonly UtiType[];
}

export function isUtiType(type: GuardType): type is UtiType {
  return type.uti !== null && type.conforms !== null;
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

/**
 * Cross-field rules zod cannot express on a single table. These are intentionally strict: the
 * canonical id, MIME type and UTI are derived from the key, so one edited field cannot silently
 * publish an inconsistent Content-Type or Apple declaration.
 */
function assertRegistryIntegrity(raw: RawGuardConfig, source: string): void {
  const streamNames = new Set<string>();
  for (const stream of raw.streams) {
    if (streamNames.has(stream.name)) {
      throw new GuardConfigError(
        `${source}: duplicate stream name "${stream.name}"`,
      );
    }
    streamNames.add(stream.name);
  }

  const ids = new Set<string>();
  const mimes = new Set<string>();
  const utis = new Set<string>();

  for (const [key, type] of Object.entries(raw.types)) {
    const expectedId = `sportsdesk.${key}`;
    if (type.id !== expectedId) {
      throw new GuardConfigError(
        `${source}: types.${key}.id is "${type.id}", expected "${expectedId}" (derived from the table key)`,
      );
    }
    const expectedMime = `application/vnd.${type.id}+json`;
    if (type.mime !== expectedMime) {
      throw new GuardConfigError(
        `${source}: types.${key}.mime is "${type.mime}", expected "${expectedMime}" (derived from id)`,
      );
    }
    if (ids.has(type.id))
      throw new GuardConfigError(`${source}: duplicate type id "${type.id}"`);
    if (mimes.has(type.mime))
      throw new GuardConfigError(
        `${source}: duplicate MIME type "${type.mime}"`,
      );
    ids.add(type.id);
    mimes.add(type.mime);

    const uti = type.uti;
    const conforms = type.conforms;
    if ((uti === undefined) !== (conforms === undefined)) {
      throw new GuardConfigError(
        `${source}: types.${key} must declare both uti and conforms, or neither`,
      );
    }
    if (uti !== undefined && conforms !== undefined) {
      const expectedUti = `com.${type.id}`;
      if (uti !== expectedUti) {
        throw new GuardConfigError(
          `${source}: types.${key}.uti is "${uti}", expected "${expectedUti}" (derived from id)`,
        );
      }
      if (utis.has(uti))
        throw new GuardConfigError(`${source}: duplicate UTI "${uti}"`);
      utis.add(uti);
    }
  }

  for (const [key, type] of Object.entries(raw.types)) {
    const conforms = type.conforms;
    if (conforms === undefined) continue;
    if (conforms !== "public.json" && !utis.has(conforms)) {
      throw new GuardConfigError(
        `${source}: types.${key}.conforms is "${conforms}", which is neither public.json nor a declared UTI`,
      );
    }
  }
}

function buildConfig(raw: RawGuardConfig): GuardConfig {
  const streams: GuardStream[] = raw.streams.map((stream) => ({
    name: stream.name,
    source: stream.source,
    slaMin: stream.slaMin,
    emptyOk: stream.emptyOk,
    emptyState: stream.emptyState ?? "empty",
  }));

  const types: Record<string, GuardType> = {};
  for (const [key, type] of Object.entries(raw.types)) {
    types[key] = {
      key,
      id: type.id,
      mime: type.mime,
      schema: type.schema,
      uti: type.uti ?? null,
      conforms: type.conforms ?? null,
      description: type.description ?? null,
    };
  }

  const utiTypes = Object.values(types).filter(isUtiType);

  return Object.freeze({
    meta: Object.freeze({
      evaluatedAtTz: raw.meta.evaluatedAtTz,
      ageUnit: raw.meta.ageUnit,
      registryUpdatedAt: raw.meta.registryUpdatedAt,
    }),
    streams: Object.freeze(streams),
    types: Object.freeze(types),
    utiTypes: Object.freeze(utiTypes),
  });
}

/** Pure parser used by tests and by callers that embed the TOML text in a compiled binary. */
export function parseGuardConfig(
  text: string,
  source: string = "<inline>",
): GuardConfig {
  let parsed: unknown;
  try {
    parsed = TOML.parse(text);
  } catch (cause) {
    throw new GuardConfigError(`${source}: TOML parse failed`, { cause });
  }

  const result = rawGuardConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new GuardConfigError(formatIssues(source, result.error), {
      cause: result.error,
    });
  }

  assertRegistryIntegrity(result.data, source);
  return buildConfig(result.data);
}

/** Load the canonical registry. A missing named file is an error, never a silent default. */
export async function loadGuardConfig(
  path: string = defaultGuardConfigPath(),
): Promise<GuardConfig> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new GuardConfigError(`guard config not found: ${path}`);
  }
  return parseGuardConfig(await file.text(), path);
}
