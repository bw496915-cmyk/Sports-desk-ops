/**
 * @file lib/office_cluster_registry.ts
 * @description Runtime loader for the per-office / cross-office IP-tracker cluster registry.
 *
 * The registry names customer logins, office and master agent IDs, shared IPs and wallets, so it
 * lives in a gitignored private file and never in source. Resolution order:
 *
 * 1. `OFFICE_CLUSTERS_PATH` (absolute, or relative to the repository root)
 * 2. `config/private/office_clusters.json`
 *
 * A missing file yields an empty registry and one warning per process. A file that exists but does
 * not match {@link OfficeClusterRegistry.schema} throws {@link OfficeClusterRegistryError}: a
 * malformed registry must not silently look like "no clusters". The fake template is
 * `config/private/office_clusters.example.json`.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { OfficeIpClusterSummary } from "./bet_ticker_ip_tracker_bridge.ts";
import { parseConfig, validateConfig } from "./config_file.ts";
import { UsageError } from "./usage_error.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

export const OFFICE_CLUSTERS_PATH_ENV = "OFFICE_CLUSTERS_PATH";
export const DEFAULT_OFFICE_CLUSTERS_RELPATH =
  "config/private/office_clusters.json";
export const EXAMPLE_OFFICE_CLUSTERS_RELPATH =
  "config/private/office_clusters.example.json";

export type OfficeClusterRegistryErrorCode =
  "ERR_OFFICE_CLUSTERS_UNREADABLE" | "ERR_OFFICE_CLUSTERS_INVALID";

export class OfficeClusterRegistryError extends UsageError {
  override readonly name: string = "OfficeClusterRegistryError";
  readonly code: OfficeClusterRegistryErrorCode;

  constructor(
    code: OfficeClusterRegistryErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.code = code;
  }
}

export interface OfficeClusterLoadOptions {
  /** Explicit file path; wins over the environment. */
  readonly path?: string;
  /** Environment to resolve `OFFICE_CLUSTERS_PATH` from (defaults to `Bun.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Sink for the missing-file warning (defaults to `console.warn`, once per process). */
  readonly warn?: (message: string) => void;
}

export interface OfficeClusterLoadResult {
  readonly path: string;
  readonly source: "env" | "default" | "explicit";
  readonly found: boolean;
  readonly clusters: readonly OfficeIpClusterSummary[];
}

const nonEmpty = z.string().trim().min(1);

const clusterSchema = z.strictObject({
  officeAgentId: nonEmpty,
  masterAgentId: nonEmpty,
  matchClassification: z.enum([
    "PER_OFFICE_IP_MATCH",
    "CROSS_OFFICE_BEARD_BRIDGE",
    "BOTH_PER_OFFICE_AND_CROSS_OFFICE",
    "ISOLATED_SINGLE_ACCOUNT_IP",
  ]),
  sharedIpOrSubnet: nonEmpty,
  matchedLoginsInOffice: z.array(nonEmpty),
  crossOfficeLogins: z.array(
    z.strictObject({ loginId: nonEmpty, officeAgentId: nonEmpty }),
  ),
  bridgedPolymarketWallets: z.array(z.string().regex(/^0x[0-9a-fA-F]+$/)),
  modeASessionDwellSeconds: z.number().finite().nonnegative(),
  mfcsCompositeScore: z.number().finite().min(0).max(100),
  activeRotations: z.array(nonEmpty),
  recommendedDeskAction: z.string(),
});

const registrySchema = z.strictObject({
  $comment: z.string().optional(),
  version: z.literal(1),
  clusters: z.array(clusterSchema),
});

type SchemaCluster = z.output<typeof clusterSchema>;
// Compile-time proof that the schema and the exported interface describe the same shape.
const _schemaMatchesInterface: (c: SchemaCluster) => OfficeIpClusterSummary = (
  c,
) => c;
void _schemaMatchesInterface;

export class OfficeClusterRegistry {
  static readonly schema = registrySchema;
  private static warned = false;

  static resolvePath(
    options: Pick<OfficeClusterLoadOptions, "path" | "env"> = {},
  ): {
    path: string;
    source: OfficeClusterLoadResult["source"];
  } {
    if (options.path !== undefined && options.path.trim() !== "") {
      return { path: resolve(REPO_ROOT, options.path), source: "explicit" };
    }
    const fromEnv = (options.env ?? Bun.env)[OFFICE_CLUSTERS_PATH_ENV]?.trim();
    if (fromEnv !== undefined && fromEnv !== "") {
      return {
        path: isAbsolute(fromEnv) ? fromEnv : resolve(REPO_ROOT, fromEnv),
        source: "env",
      };
    }
    return {
      path: resolve(REPO_ROOT, DEFAULT_OFFICE_CLUSTERS_RELPATH),
      source: "default",
    };
  }

  /** Validates an already-parsed registry document; throws `ERR_OFFICE_CLUSTERS_INVALID`. */
  static parse(
    value: unknown,
    source = "office clusters",
  ): readonly OfficeIpClusterSummary[] {
    try {
      return Object.freeze(
        validateConfig(value, registrySchema, source).clusters,
      );
    } catch (error) {
      throw new OfficeClusterRegistryError(
        "ERR_OFFICE_CLUSTERS_INVALID",
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
  }

  static load(options: OfficeClusterLoadOptions = {}): OfficeClusterLoadResult {
    const { path, source } = OfficeClusterRegistry.resolvePath(options);
    const display = OfficeClusterRegistry.displayPath(path);
    if (!existsSync(path)) {
      OfficeClusterRegistry.warnMissing(display, source, options.warn);
      return { path, source, found: false, clusters: [] };
    }
    if (statSync(path).isDirectory()) {
      throw new OfficeClusterRegistryError(
        "ERR_OFFICE_CLUSTERS_UNREADABLE",
        `${display}: is a directory`,
      );
    }
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      throw new OfficeClusterRegistryError(
        "ERR_OFFICE_CLUSTERS_UNREADABLE",
        `${display}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    let parsed: unknown;
    try {
      parsed = parseConfig(raw, "json5", display);
    } catch (error) {
      throw new OfficeClusterRegistryError(
        "ERR_OFFICE_CLUSTERS_INVALID",
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
    return {
      path,
      source,
      found: true,
      clusters: OfficeClusterRegistry.parse(parsed, display),
    };
  }

  /** Test seam: lets a test observe the once-per-process warning again. */
  static resetWarningForTests(): void {
    OfficeClusterRegistry.warned = false;
  }

  private static displayPath(path: string): string {
    const rel = relative(REPO_ROOT, path);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
  }

  private static warnMissing(
    display: string,
    source: OfficeClusterLoadResult["source"],
    warn: ((message: string) => void) | undefined,
  ): void {
    if (OfficeClusterRegistry.warned) return;
    OfficeClusterRegistry.warned = true;
    const hint =
      source === "env"
        ? `${OFFICE_CLUSTERS_PATH_ENV} points at a missing file`
        : `set ${OFFICE_CLUSTERS_PATH_ENV} or copy ${EXAMPLE_OFFICE_CLUSTERS_RELPATH} to ${DEFAULT_OFFICE_CLUSTERS_RELPATH}`;
    (warn ?? console.warn)(
      `[office-clusters] WARN: private cluster registry not found at ${display}; IP-tracker clusters are EMPTY (${hint}).`,
    );
  }
}
