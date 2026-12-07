/**
 * @file lib/deployment_lab/deployment_producer.ts
 * @description Post-deploy DeploymentManifest + SurfaceProvenance production. The caller
 * supplies platform deployment IDs; this module hashes the local artifact tree and persists
 * the manifest through the R2 strict-CAS path.
 */

import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";

import {
  deploymentManifestSchema,
  surfaceProvenanceSchema,
  type DeploymentManifest,
  type SurfaceProvenance,
} from "./contracts.ts";
import { DeploymentLabFault } from "./errors.ts";
import { sha256Hex, stableStringify } from "./evidence.ts";
import type { PagesDeploymentId } from "./ids.ts";
import type { DeploymentLabR2Store } from "./r2_store.ts";
import { WallClock } from "./wall_clock.ts";

export type DeploySource = "dx-deploy" | "dx-ship";

export interface BuildDeploymentManifestOptions {
  readonly source: DeploySource;
  readonly gitSha: string;
  readonly distDir: string;
  readonly pagesDeploymentId: PagesDeploymentId;
  readonly additionalSurfaces?: readonly SurfaceProvenance[];
  readonly nowMs?: number;
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(path)));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

export async function hashArtifactTree(dir: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const path of await listFiles(dir)) {
    hasher.update(`${relative(dir, path)}\0`);
    hasher.update(await Bun.file(path).bytes());
  }
  return hasher.digest("hex");
}

export async function buildDeploymentManifest(
  options: BuildDeploymentManifestOptions,
): Promise<DeploymentManifest> {
  if (!/^[0-9a-f]{40}$/.test(options.gitSha)) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_SURFACE_PROVENANCE_INVALID",
      "gitSha must be a full 40-character SHA",
    );
  }
  if (options.pagesDeploymentId.trim() === "") {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_SURFACE_PROVENANCE_INVALID",
      "pages platformDeploymentId is required",
    );
  }
  const pagesId = options.pagesDeploymentId.trim();
  const pagesArtifactHash = await hashArtifactTree(options.distDir);
  const deployedAt = new Date(options.nowMs ?? WallClock.nowMs()).toISOString();
  const pages = surfaceProvenanceSchema.parse({
    surface: "pages",
    gitSha: options.gitSha,
    artifactHash: pagesArtifactHash,
    platformDeploymentId: pagesId,
    deployedAt,
  });
  const bySurface = new Map<string, SurfaceProvenance>();
  bySurface.set("pages", pages);
  for (const surface of options.additionalSurfaces ?? []) {
    const parsed = surfaceProvenanceSchema.parse(surface);
    if (bySurface.has(parsed.surface)) {
      throw new DeploymentLabFault(
        "ERR_DEPLOY_SURFACE_PROVENANCE_INVALID",
        `duplicate surface: ${parsed.surface}`,
      );
    }
    bySurface.set(parsed.surface, parsed);
  }
  const surfaces = [...bySurface.values()];
  const manifest: DeploymentManifest = {
    schemaVersion: 1,
    gitSha: options.gitSha,
    artifactHash: sha256Hex(stableStringify(surfaces)),
    source: options.source,
    deployedAt,
    r2GenerationKey: "pending-cas-promotion",
    previousEtag: null,
    surfaces,
  };
  return deploymentManifestSchema.parse(manifest);
}

export async function persistProducedManifest(
  store: DeploymentLabR2Store,
  manifest: DeploymentManifest,
  expectedEtag?: string | null,
): Promise<{
  readonly manifestKey: string;
  readonly etag: string | null;
  readonly generationU32: number;
  readonly r2GenerationKey: string;
}> {
  try {
    return await store.persistDeploymentManifest(manifest, expectedEtag);
  } catch (cause) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_MANIFEST_WRITE_FAILED",
      "could not promote the deployment manifest through R2 CAS",
      cause,
    );
  }
}
