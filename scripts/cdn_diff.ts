#!/usr/bin/env bun
/**
 * Diff the pinned CDN manifest against a live capture — on SHA-256, not on
 * the version label (the label has already disagreed with the hashes once:
 * pinned `vendorVersion` 1.0.287 vs the hash set that shipped as 291).
 *
 *   bun scripts/cdn_diff.ts [--pinned=<path>] [--live=<path>]
 *
 * Defaults: pinned `verification/manager-boot-oracle/pinned/cdn-manifest.json`,
 * live `fixtures/cdn-live.json`. The live file is a manual capture (e.g. a
 * performance-inventory export saved in the pinned manifest's shape:
 * `{ vendorVersion?, assets: { "<url>": { sha256, bytes } } }`); this script
 * never fetches live itself, so there is no `--execute` path — it only ever
 * reads local files. A missing live capture prints what the diff needs and
 * exits 0; a missing/malformed pin fails closed with exit 1. Drift
 * (changed, missing, or added assets) exits 1.
 *
 * Real pinned shape (measured): assets keyed by full URL, each
 * `{ sha256, sri, bytes, role, source, ... }` — the size field is `bytes`.
 * A live capture using `size` is accepted as an alias.
 */

import {
  argValue,
  parseDryRunMode,
  planStep,
  type PlanLog,
} from "../lib/dry_run_plan.ts";

export interface CdnAssetPin {
  readonly sha256: string;
  readonly bytes: number | null;
}

export interface CdnManifestShape {
  readonly vendorVersion: string | null;
  readonly assets: ReadonlyMap<string, CdnAssetPin>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate/normalize a parsed CDN manifest at the file boundary. */
export function asCdnManifest(
  value: unknown,
  source: string,
): CdnManifestShape {
  if (!isRecord(value) || !isRecord(value.assets)) {
    throw new Error(`${source}: expected an object with an \`assets\` record`);
  }
  const assets = new Map<string, CdnAssetPin>();
  for (const [url, raw] of Object.entries(value.assets)) {
    if (!isRecord(raw) || typeof raw.sha256 !== "string") {
      throw new Error(
        `${source}: asset ${JSON.stringify(url)} has no string sha256`,
      );
    }
    const bytes =
      typeof raw.bytes === "number"
        ? raw.bytes
        : typeof raw.size === "number"
          ? raw.size
          : null;
    assets.set(url, { sha256: raw.sha256, bytes });
  }
  return {
    vendorVersion:
      typeof value.vendorVersion === "string" ? value.vendorVersion : null,
    assets,
  };
}

export interface CdnDrift {
  readonly vendorVersion: {
    readonly pinned: string | null;
    readonly live: string | null;
  };
  readonly changed: readonly {
    readonly url: string;
    readonly from: string;
    readonly to: string;
    readonly bytesDelta: number | null;
  }[];
  readonly missing: readonly string[];
  readonly added: readonly string[];
  readonly unchanged: number;
}

/** Diff by SHA-256 per URL. The version label is reported, never diffed on. */
export function diffCdnManifests(
  pinned: CdnManifestShape,
  live: CdnManifestShape,
): CdnDrift {
  const changed: CdnDrift["changed"][number][] = [];
  const missing: string[] = [];
  let unchanged = 0;
  for (const [url, pin] of pinned.assets) {
    const now = live.assets.get(url);
    if (now === undefined) {
      missing.push(url);
    } else if (now.sha256 !== pin.sha256) {
      changed.push({
        url,
        from: pin.sha256,
        to: now.sha256,
        bytesDelta:
          now.bytes !== null && pin.bytes !== null
            ? now.bytes - pin.bytes
            : null,
      });
    } else {
      unchanged += 1;
    }
  }
  const added = [...live.assets.keys()].filter(
    (url) => !pinned.assets.has(url),
  );
  return {
    vendorVersion: { pinned: pinned.vendorVersion, live: live.vendorVersion },
    changed,
    missing,
    added,
    unchanged,
  };
}

export function hasDrift(drift: CdnDrift): boolean {
  return drift.changed.length + drift.missing.length + drift.added.length > 0;
}

const DEFAULT_PINNED =
  "verification/manager-boot-oracle/pinned/cdn-manifest.json";
const DEFAULT_LIVE = "fixtures/cdn-live.json";

export interface MainDeps {
  readonly log?: PlanLog;
  readonly errorLog?: PlanLog;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  deps: MainDeps = {},
): Promise<number> {
  const log: PlanLog = deps.log ?? ((line) => console.log(line));
  const errorLog: PlanLog = deps.errorLog ?? ((line) => console.error(line));
  const mode = parseDryRunMode(argv);
  const pinnedPath = argValue(argv, "--pinned") ?? DEFAULT_PINNED;
  const livePath = argValue(argv, "--live") ?? DEFAULT_LIVE;

  planStep(
    mode,
    "cdn-diff",
    { pinned: pinnedPath, live: livePath, key: "sha256" },
    log,
  );

  let pinned: CdnManifestShape;
  try {
    pinned = asCdnManifest(await Bun.file(pinnedPath).json(), pinnedPath);
  } catch (err) {
    errorLog(
      `[error] pinned manifest unreadable (${pinnedPath}): ` +
        (err instanceof Error ? err.message : String(err)),
    );
    return 1;
  }

  if (!(await Bun.file(livePath).exists())) {
    log(
      `[dry] live capture missing (${livePath}): save a performance-inventory ` +
        `export there in the pinned shape ({ vendorVersion?, assets: { url: { sha256, bytes } } }).`,
    );
    log(
      `[dry] would diff ${pinned.assets.size} pinned assets on sha256 ` +
        `(pinned vendorVersion=${pinned.vendorVersion ?? "(none)"}; label is reported, not trusted).`,
    );
    return 0;
  }

  let live: CdnManifestShape;
  try {
    live = asCdnManifest(await Bun.file(livePath).json(), livePath);
  } catch (err) {
    errorLog(
      `[error] live capture malformed (${livePath}): ` +
        (err instanceof Error ? err.message : String(err)),
    );
    return 1;
  }

  const drift = diffCdnManifests(pinned, live);
  log(JSON.stringify(drift, null, 2));
  return hasDrift(drift) ? 1 : 0;
}

if (import.meta.main) {
  process.exit(await main());
}
