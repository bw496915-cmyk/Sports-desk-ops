#!/usr/bin/env bun
/**
 * @file scripts/check_workspace_hygiene.ts
 * @description Bun >= 1.4.4 extglob-powered workspace hygiene and Partner 118
 * domain/wire boundary checker.
 *
 *   bun run scripts/check_workspace_hygiene.ts
 *   bun run scripts/check_workspace_hygiene.ts --json
 *   bun run scripts/check_workspace_hygiene.ts --root <dir>
 */
import { HYGIENE_FAULTS, type OpsFaultSpec } from "../src/errors.ts";

export interface HygieneViolation {
  readonly fault: OpsFaultSpec;
  readonly path: string;
  readonly detail: string;
}

export interface WorkspaceHygieneOptions {
  /** Globs for directory trees skipped at any depth (root or nested). */
  readonly ignoredDirGlobs?: ReadonlyArray<Bun.Glob>;
  /** Globs for tracked config/schema/fixture JSON paths exempt from snapshot checks. */
  readonly allowedJsonGlobs?: ReadonlyArray<Bun.Glob>;
  /** Explicit relative paths permitted to bridge Fantasy402 and Partner 118 types. */
  readonly allowDomainBleedPaths?: ReadonlySet<string>;
}

/**
 * Leading `**\/` covers both top-level and nested directories (e.g. `workers/*\/node_modules`).
 * Dot-directories (`.git`, `.wrangler`) are already skipped by `dot: false`.
 */
export const DEFAULT_IGNORED_DIR_GLOBS: ReadonlyArray<Bun.Glob> = [
  new Bun.Glob("**/@(node_modules|dist|Scratch|reports)/**"),
];

/** Tracked repository JSON trees that are not ephemeral local snapshots. */
export const DEFAULT_ALLOWED_JSON_GLOBS: ReadonlyArray<Bun.Glob> = [
  new Bun.Glob("@(config|schema|tests/fixtures)/**"),
];

// Native Bun >= 1.4.4 extglob patterns (single glob covers root + nested via leading **/)
const GLOB_SQLITE = new Bun.Glob("**/*.@(sqlite|sqlite3|db|db-wal|db-shm)");

const GLOB_JSON_SNAPSHOT = new Bun.Glob(
  "**/*@(snapshot|dump|ledger|gslive|groups|agents|betticker|wagers)*.json",
);

// Matches unpadded (shard-1), zero-padded (shard-01), and 3+ digit (dump-100) shards at any depth
const GLOB_SHARDED_DUMPS = new Bun.Glob(
  "**/@(shard|dump|chunk)-+([0-9]).@(json|bin|ndjson)",
);

// Two-matcher composition avoids extglob backtracking on `*gslive*!(*.test|*.spec).@(ts|tsx)`
const GLOB_GSLIVE_ALL = new Bun.Glob("**/*gslive*.@(ts|tsx)");
const GLOB_NON_TEST = new Bun.Glob("**/!(*.test|*.spec).@(ts|tsx)");

const RX_F402_DOMAIN_BLEED =
  /\b(F402[A-Z]\w*|Fantasy402\w*|PaddedCustomerId|updateByColumn)\b/;
const RX_RAW_MINUS_ONE_SID = /\bsId\s*:\s*["']-1["']/;
const RX_GROUPS_CALLS_AGENTS = /\/manager-tools\/agents\//;
const RX_AGENTS_CALLS_GROUPS = /\/manager-tools\/groups\//;

function normalizeRelPath(relPath: string): string {
  return relPath.replaceAll("\\", "/").replace(/^\.\//, "");
}

function matchesAny(relPath: string, globs: ReadonlyArray<Bun.Glob>): boolean {
  for (let i = 0; i < globs.length; i++) {
    const g = globs[i];
    if (g && g.match(relPath)) return true;
  }
  return false;
}

async function* scanFiltered(
  rootDir: string,
  excludeGlobs: ReadonlyArray<Bun.Glob>,
  ...globs: ReadonlyArray<Bun.Glob>
): AsyncGenerator<string> {
  const seen = new Set<string>();
  for (let i = 0; i < globs.length; i++) {
    const glob = globs[i];
    if (!glob) continue;
    for await (const rawPath of glob.scan({
      cwd: rootDir,
      dot: false,
      onlyFiles: true,
    })) {
      const relPath = normalizeRelPath(rawPath);
      if (seen.has(relPath)) continue;
      if (matchesAny(relPath, excludeGlobs)) continue;
      seen.add(relPath);
      yield relPath;
    }
  }
}

/**
 * Copy upstream HTTP headers while stripping hop-by-hop / disallowed headers.
 * Uses `Headers.append` (never `set`) so multi-value headers like `Set-Cookie`
 * are preserved intact alongside Bun >= 1.4.4 fast `Headers` iteration.
 */
export function scrubHopHeaders(
  upstream: Headers,
  stripSet: ReadonlySet<string>,
): Headers {
  const clean = new Headers();
  for (const [name, value] of upstream) {
    if (!stripSet.has(name.toLowerCase())) {
      clean.append(name, value);
    }
  }
  return clean;
}

export async function runWorkspaceHygieneCheck(
  rootDir = ".",
  options: WorkspaceHygieneOptions = {},
): Promise<ReadonlyArray<HygieneViolation>> {
  const ignoredDirGlobs = options.ignoredDirGlobs ?? DEFAULT_IGNORED_DIR_GLOBS;
  const allowedJsonGlobs =
    options.allowedJsonGlobs ?? DEFAULT_ALLOWED_JSON_GLOBS;
  const allowDomainBleedPaths = options.allowDomainBleedPaths;
  const violations: HygieneViolation[] = [];

  for await (const relPath of scanFiltered(
    rootDir,
    ignoredDirGlobs,
    GLOB_SQLITE,
  )) {
    violations.push({
      fault: HYGIENE_FAULTS.ERR_OPS_LOCAL_SQLITE,
      path: relPath,
      detail:
        "Local SQLite artifact forbidden; persist state in Cloudflare R2 or Durable Objects",
    });
  }

  const jsonExcludes = [...ignoredDirGlobs, ...allowedJsonGlobs];
  for await (const relPath of scanFiltered(
    rootDir,
    jsonExcludes,
    GLOB_JSON_SNAPSHOT,
    GLOB_SHARDED_DUMPS,
  )) {
    violations.push({
      fault: HYGIENE_FAULTS.ERR_OPS_LOCAL_SNAPSHOT,
      path: relPath,
      detail:
        "Local JSON/sharded snapshot forbidden; use content-addressed R2 ETag CAS",
    });
  }

  for await (const relPath of scanFiltered(
    rootDir,
    ignoredDirGlobs,
    GLOB_GSLIVE_ALL,
  )) {
    if (!GLOB_NON_TEST.match(relPath)) continue;

    const fullPath = rootDir === "." ? relPath : `${rootDir}/${relPath}`;
    const source = await Bun.file(fullPath).text();

    if (!allowDomainBleedPaths?.has(relPath)) {
      const bleedMatch = RX_F402_DOMAIN_BLEED.exec(source);
      if (bleedMatch?.[1]) {
        violations.push({
          fault: HYGIENE_FAULTS.ERR_DOD_DOMAIN_BLEED,
          path: relPath,
          detail: `Partner 118 module references Fantasy402 symbol '${bleedMatch[1]}'; isolate via adapter`,
        });
      }
    }

    if (RX_RAW_MINUS_ONE_SID.test(source)) {
      violations.push({
        fault: HYGIENE_FAULTS.ERR_GSLIVE_WIRE_CONTRACT,
        path: relPath,
        detail:
          "Raw sId: '-1' sentinel detected; serialize '-1' as '' per A_ wire contract",
      });
    }

    if (
      relPath.includes("gslive_groups") &&
      RX_GROUPS_CALLS_AGENTS.test(source)
    ) {
      violations.push({
        fault: HYGIENE_FAULTS.ERR_GSLIVE_ENDPOINT_COUPLING,
        path: relPath,
        detail:
          "gslive_groups module must not couple to /manager-tools/agents/",
      });
    }

    if (
      relPath.includes("gslive_agents") &&
      RX_AGENTS_CALLS_GROUPS.test(source)
    ) {
      violations.push({
        fault: HYGIENE_FAULTS.ERR_GSLIVE_ENDPOINT_COUPLING,
        path: relPath,
        detail:
          "gslive_agents module must not couple to /manager-tools/groups/",
      });
    }
  }

  violations.sort((a, b) =>
    a.path === b.path
      ? a.fault.code.localeCompare(b.fault.code)
      : a.path.localeCompare(b.path),
  );
  return violations;
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const rootIdx = argv.indexOf("--root");
  const rootDir =
    rootIdx === -1 ? `${import.meta.dir}/..` : (argv[rootIdx + 1] ?? ".");
  const jsonMode = argv.includes("--json");

  const violations = await runWorkspaceHygieneCheck(rootDir);

  if (jsonMode) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: violations.length === 0,
          root: rootDir,
          count: violations.length,
          violations: violations.map((v) => ({
            code: v.fault.code,
            domain: v.fault.domain,
            severity: v.fault.severity,
            path: v.path,
            detail: v.detail,
          })),
        },
        null,
        2,
      )}\n`,
    );
  } else if (violations.length === 0) {
    console.log("check:workspace-hygiene: ok — 0 violations");
  } else {
    for (const v of violations) {
      console.error(`[${v.fault.code}] ${v.path} — ${v.detail}`);
    }
    console.error(
      `\ncheck:workspace-hygiene: ${violations.length} violation(s) detected.`,
    );
  }

  process.exit(violations.length === 0 ? 0 : 1);
}
