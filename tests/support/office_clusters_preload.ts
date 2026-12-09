/**
 * `bun test` preload (bunfig `[test] preload`): every test process, and every child it spawns,
 * reads the fake `config/private/office_clusters.example.json`, never the operator's real
 * gitignored registry. Tests that need another registry pass `path` to
 * `OfficeClusterRegistry.load()` or set `OFFICE_CLUSTERS_PATH` in the child env explicitly.
 */
import { fileURLToPath } from "node:url";
import { OFFICE_CLUSTERS_PATH_ENV } from "../../lib/office_cluster_registry.ts";

process.env[OFFICE_CLUSTERS_PATH_ENV] = fileURLToPath(
  import.meta.resolve("../../config/private/office_clusters.example.json"),
);
