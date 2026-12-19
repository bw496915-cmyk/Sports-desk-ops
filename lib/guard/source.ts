/**
 * Whole-source snapshot and canonical digest.
 *
 * `guard.toml` and `guard.env.yaml` are two files, but they are one source. Reading them
 * independently allows a torn read during an edit, so `loadGuardSource` reads the pair twice and
 * only accepts a stable pair (best-effort optimistic snapshot). In a compiled `--asset config`
 * binary the pair is immutable, so tearing is impossible there.
 *
 * The digest covers the *semantic* model, not raw bytes: comments and formatting do not invalidate
 * it, while every stream, SLA, type, and environment overlay does. Objects are key-sorted before
 * hashing, so insertion order is not part of the identity.
 *
 * Artifacts embed this digest, which turns "rebuilt and compared equal" into a durable binding:
 * `sha256:<hex>` identifies the exact source model an artifact was generated from.
 */

import {
  defaultGuardConfigPath,
  parseGuardConfig,
  type GuardConfig,
} from "./config.ts";
import {
  defaultGuardEnvPath,
  parseGuardEnvSet,
  type GuardEnvSet,
} from "./env.ts";
import { GuardConfigError } from "./errors.ts";

export const GUARD_SOURCE_SCHEMA = "sportsdesk.guard-source/v1";

export interface GuardSourceModel {
  readonly schema: typeof GUARD_SOURCE_SCHEMA;
  readonly config: GuardConfig;
  readonly envs: GuardEnvSet;
}

export interface GuardSourceSnapshot extends GuardSourceModel {
  /** `sha256:<64 lowercase hex chars>` over the canonical semantic model. */
  readonly digest: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Recursively sort object keys; arrays keep their order (array order is semantic). */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isRecord(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = canonicalize(value[key]);
  }
  return sorted;
}

/**
 * Canonical JSON for the model. Derived fields (`utiTypes`) are excluded: they are a function of
 * `types`, so including them would encode the same information twice.
 */
export function canonicalSourceJson(model: GuardSourceModel): string {
  const canonical = canonicalize({
    schema: model.schema,
    config: {
      meta: model.config.meta,
      streams: model.config.streams,
      types: model.config.types,
    },
    envs: model.envs,
  });
  const json = JSON.stringify(canonical);
  if (json === undefined) {
    throw new GuardConfigError("guard source model is not JSON-serializable");
  }
  return json;
}

export function computeSourceDigest(
  model: Pick<GuardSourceModel, "config" | "envs">,
): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(
    canonicalSourceJson({
      schema: GUARD_SOURCE_SCHEMA,
      config: model.config,
      envs: model.envs,
    }),
  );
  return `sha256:${hasher.digest("hex")}`;
}

interface RawPair {
  readonly toml: string;
  readonly yaml: string;
}

async function readText(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new GuardConfigError(`guard source not found: ${path}`);
  }
  return file.text();
}

async function readPair(configPath: string, envPath: string): Promise<RawPair> {
  const [toml, yaml] = await Promise.all([
    readText(configPath),
    readText(envPath),
  ]);
  return { toml, yaml };
}

export interface LoadGuardSourceOptions {
  readonly configPath?: string;
  readonly envPath?: string;
}

/** Load and digest the canonical TOML plus every YAML overlay as one source. */
export async function loadGuardSource(
  options: LoadGuardSourceOptions = {},
): Promise<GuardSourceSnapshot> {
  const configPath = options.configPath ?? defaultGuardConfigPath();
  const envPath = options.envPath ?? defaultGuardEnvPath();

  let stable: RawPair | null = null;
  for (let attempt = 0; attempt < 3 && stable === null; attempt += 1) {
    const first = await readPair(configPath, envPath);
    const second = await readPair(configPath, envPath);
    if (first.toml === second.toml && first.yaml === second.yaml) {
      stable = first;
    }
  }
  if (stable === null) {
    throw new GuardConfigError(
      `guard source changed while it was being read (${configPath}, ${envPath}); retry the command`,
    );
  }

  const config = parseGuardConfig(stable.toml, configPath);
  const envs = parseGuardEnvSet(stable.yaml, envPath);
  const digest = computeSourceDigest({ config, envs });

  return Object.freeze({
    schema: GUARD_SOURCE_SCHEMA,
    config,
    envs,
    digest,
  });
}
