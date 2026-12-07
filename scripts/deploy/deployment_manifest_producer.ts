#!/usr/bin/env bun
/**
 * @description Produce and persist the post-deploy DeploymentManifest + SurfaceProvenance.
 * Usage: bun scripts/deploy/deployment_manifest_producer.ts --source dx-deploy --git-sha SHA --dist dist --pages-deployment-id ID [--surfaces-file FILE]
 */

import { resolve } from "node:path";

import {
  surfaceProvenanceSchema,
  type SurfaceProvenance,
} from "../../lib/deployment_lab/contracts.ts";
import {
  buildDeploymentManifest,
  persistProducedManifest,
} from "../../lib/deployment_lab/deployment_producer.ts";
import { DeploymentLabFault } from "../../lib/deployment_lab/errors.ts";
import { DeploymentLabR2Store } from "../../lib/deployment_lab/r2_store.ts";

const USAGE =
  "Usage: deployment_manifest_producer.ts --source dx-deploy|dx-ship --git-sha SHA --dist DIR --pages-deployment-id ID [--surfaces-file FILE]";

function arg(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_SURFACE_PROVENANCE_INVALID",
      `${name} requires a value`,
    );
  }
  return value;
}

async function readSurfaces(
  path: string | undefined,
): Promise<SurfaceProvenance[]> {
  if (path === undefined) return [];
  const parsed: unknown = JSON.parse(await Bun.file(path).text());
  if (!Array.isArray(parsed)) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_SURFACE_PROVENANCE_INVALID",
      "--surfaces-file must contain a JSON array",
    );
  }
  return parsed.map((row) => surfaceProvenanceSchema.parse(row));
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const source = arg(argv, "--source");
  if (source !== "dx-deploy" && source !== "dx-ship") {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_SURFACE_PROVENANCE_INVALID",
      "--source must be dx-deploy or dx-ship",
    );
  }
  const gitSha = arg(argv, "--git-sha");
  const dist = arg(argv, "--dist");
  const pagesId = arg(argv, "--pages-deployment-id");
  if (gitSha === undefined || dist === undefined || pagesId === undefined) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_SURFACE_PROVENANCE_INVALID",
      "git-sha, dist and pages-deployment-id are required",
    );
  }
  const store = DeploymentLabR2Store.fromEnv();
  const manifest = await buildDeploymentManifest({
    source,
    gitSha,
    distDir: resolve(dist),
    pagesDeploymentId: pagesId,
    additionalSurfaces: await readSurfaces(arg(argv, "--surfaces-file")),
  });
  const result = await persistProducedManifest(store, manifest);
  console.log(
    JSON.stringify({
      manifestKey: result.manifestKey,
      gitSha: manifest.gitSha,
      surfaces: manifest.surfaces?.map((surface) => surface.surface) ?? [],
      generationU32: result.generationU32,
      r2GenerationKey: result.r2GenerationKey,
      etag: result.etag,
    }),
  );
  return 0;
}

try {
  process.exit(await main(Bun.argv.slice(2)));
} catch (error) {
  if (error instanceof DeploymentLabFault) {
    console.error(
      `deployment_manifest_producer: ${error.code}: ${error.message}`,
    );
    process.exit(error.exitCode);
  }
  console.error(
    `deployment_manifest_producer: ERR_DEPLOY_SURFACE_PROVENANCE_INVALID: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exit(65);
}
