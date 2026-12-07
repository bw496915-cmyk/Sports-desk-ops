/**
 * @file lib/deployment_lab/pages_manifest.ts
 * @description Build-time Pages dist manifest hashing. Never import this module
 * from a Pages Function: it reads the filesystem and uses Bun hashing.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import { sha256Hex } from "./evidence.ts";
import { stableStringify } from "./canonical_json.ts";
import type { ProofReleaseId } from "./ids.ts";
import {
  pagesBundleManifestSchema,
  type PagesAssetEntry,
  type PagesBundleManifest,
} from "./pages_proof.ts";

export function pagesArtifactSha256(
  entries: readonly PagesAssetEntry[],
): string {
  const canonical = [...entries]
    .sort((left, right) => left.path.localeCompare(right.path))
    .map((entry) => ({ path: entry.path, sha256: entry.sha256 }));
  return sha256Hex(stableStringify(canonical));
}

export function buildPagesBundleManifest(input: {
  readonly entries: readonly PagesAssetEntry[];
  readonly releaseId: ProofReleaseId;
  readonly builtAtMs: number;
}): PagesBundleManifest {
  return pagesBundleManifestSchema.parse({
    schemaVersion: 1,
    releaseId: input.releaseId,
    builtAtMs: input.builtAtMs,
    assetCount: input.entries.length,
    artifactSha256: pagesArtifactSha256(input.entries),
  });
}

export function readPagesBundleEntries(
  root: string,
  excludedAbsolutePaths: readonly string[] = [],
): PagesAssetEntry[] {
  const rootAbsolute = resolve(root);
  const excluded = new Set(excludedAbsolutePaths.map((path) => resolve(path)));
  const entries: PagesAssetEntry[] = [];
  const visit = (dir: string): void => {
    for (const child of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, child.name);
      if (child.isDirectory()) {
        visit(absolute);
        continue;
      }
      if (!child.isFile()) continue;
      if (excluded.has(absolute)) continue;
      const path = relative(rootAbsolute, absolute).split(sep).join("/");
      entries.push({
        path,
        sha256: new Bun.CryptoHasher("sha256")
          .update(readFileSync(absolute))
          .digest("hex"),
      });
    }
  };
  visit(rootAbsolute);
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}
