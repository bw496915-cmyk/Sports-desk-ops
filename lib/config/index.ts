/**
 * Single application config loader.
 *
 * The caller supplies an environment object (default Bun.env); no module mutates Bun.env.
 * Overrides are section-level partials: each top-level section may be a Partial<Section>,
 * and the merge is shallow per section. There is deliberately no recursive DeepPartial.
 *
 * Secrets are NOT fields here. They stay in the environment and are validated by
 * runRuntimePreflightAudit() (src/telemetry/runtime-preflight.ts), never serialized in config.
 */
import { resolve } from "node:path";
import { F402_BETS_JSONL_OPERATOR_DEFAULT } from "../f402_bets_corpus_path.ts";

/** Where a value comes from. A local path must be an explicit, reasoned exemption. */
export type SourceRef =
  | { readonly kind: "r2_manifest"; readonly manifestKey: string }
  | { readonly kind: "live_api"; readonly endpoint: string }
  | {
      readonly kind: "local_exempt";
      readonly path: string;
      readonly reason: string;
    }
  | {
      readonly kind: "fixture";
      readonly path: string;
      readonly generation: string;
    };

export type AppEnvironment = "development" | "test" | "production";

export interface RuntimeConfig {
  readonly environment: AppEnvironment;
  readonly strict: boolean;
}

export interface RankingConfig {
  readonly windowDays: number;
  readonly topLimit: number;
  readonly minWagers: number;
}

export interface SourcesConfig {
  readonly agentTree: SourceRef;
  readonly dodbin: SourceRef;
  readonly customerProfiles: SourceRef;
  readonly betsCorpus: SourceRef;
}

export interface AppConfig {
  readonly runtime: RuntimeConfig;
  readonly ranking: RankingConfig;
  readonly sources: SourcesConfig;
}

/** Section-level partials only; fields inside each section are complete when overridden. */
export interface AppConfigOverrides {
  readonly runtime?: Partial<RuntimeConfig>;
  readonly ranking?: Partial<RankingConfig>;
  readonly sources?: Partial<SourcesConfig>;
}

const REPO = resolve(import.meta.dir, "../..");

export const DEFAULT_APP_CONFIG: AppConfig = {
  runtime: { environment: "production", strict: false },
  ranking: { windowDays: 30, topLimit: 100, minWagers: 1 },
  sources: {
    agentTree: { kind: "r2_manifest", manifestKey: "agent-tree/latest.json" },
    dodbin: {
      kind: "local_exempt",
      path: resolve(REPO, "data/sportsdesk_unified_baseline_v54.dodbin"),
      reason: "legacy DOD6 v5.4 spine has no R2 producer yet",
    },
    customerProfiles: {
      kind: "local_exempt",
      path: resolve(REPO, "data/customer-profiles.json"),
      reason: "generated local customer projection",
    },
    betsCorpus: {
      kind: "local_exempt",
      path: F402_BETS_JSONL_OPERATOR_DEFAULT,
      reason: "operator-local 30d bets corpus; no R2 producer yet",
    },
  },
};

function asEnvironment(value: string | undefined): AppEnvironment | null {
  return value === "development" || value === "test" || value === "production"
    ? value
    : null;
}

function positiveIntEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0)
    throw new RangeError(`${name} must be a positive number`);
  return Math.floor(n);
}

export function loadAppConfig(
  overrides: AppConfigOverrides = {},
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): AppConfig {
  const environment = asEnvironment(env.SPORTSDESK_ENV);
  if (env.SPORTSDESK_ENV !== undefined && environment === null) {
    throw new RangeError("SPORTSDESK_ENV must be development|test|production");
  }
  const runtimeFromEnv: RuntimeConfig = {
    environment: environment ?? DEFAULT_APP_CONFIG.runtime.environment,
    strict: env.SPORTSDESK_STRICT === "1" || env.SPORTSDESK_STRICT === "true",
  };
  const rankingFromEnv: RankingConfig = {
    windowDays: positiveIntEnv(
      env,
      "SPORTSDESK_RANKING_WINDOW_DAYS",
      DEFAULT_APP_CONFIG.ranking.windowDays,
    ),
    topLimit: positiveIntEnv(
      env,
      "SPORTSDESK_RANKING_TOP_LIMIT",
      DEFAULT_APP_CONFIG.ranking.topLimit,
    ),
    minWagers: positiveIntEnv(
      env,
      "SPORTSDESK_RANKING_MIN_WAGERS",
      DEFAULT_APP_CONFIG.ranking.minWagers,
    ),
  };
  const betsCorpusEnv = env.F402_BETS_JSONL?.trim();
  const sourcesFromEnv: Partial<SourcesConfig> =
    betsCorpusEnv === undefined || betsCorpusEnv === ""
      ? {}
      : {
          betsCorpus: {
            kind: "local_exempt",
            path: betsCorpusEnv,
            reason: "F402_BETS_JSONL env override",
          },
        };
  return {
    runtime: {
      ...DEFAULT_APP_CONFIG.runtime,
      ...runtimeFromEnv,
      ...overrides.runtime,
    },
    ranking: {
      ...DEFAULT_APP_CONFIG.ranking,
      ...rankingFromEnv,
      ...overrides.ranking,
    },
    sources: {
      ...DEFAULT_APP_CONFIG.sources,
      ...sourcesFromEnv,
      ...overrides.sources,
    },
  };
}

/** Read the one local path out of an explicit local_exempt/fixture ref. */
export function sourceRefPath(ref: SourceRef): string | null {
  return ref.kind === "local_exempt" || ref.kind === "fixture"
    ? ref.path
    : null;
}

/** Resolve the single configured DOD6 spine path; there is no DODBIN_PATH env var. */
export function dodbinPath(config: AppConfig = loadAppConfig()): string {
  const path = sourceRefPath(config.sources.dodbin);
  if (path === null) throw new Error("sources.dodbin is not a local SourceRef");
  return path;
}
