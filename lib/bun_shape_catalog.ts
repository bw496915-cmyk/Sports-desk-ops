/**
 * @file lib/bun_shape_catalog.ts
 * @description The derived Bun shape catalog (`BUN_SHAPES`, `BUN_SUBMODULE_SHAPES`,
 * `BUN_WEB_GLOBAL_SHAPES`), built on demand instead of committed.
 *
 * `scripts/bun_shapes_catalog.ts` derives the tables from the tracked-source usage scan,
 * `@types/bun` declarations and `lib/bun_shapes_overlay.ts` (~2.5 s, mostly the AST scan). The
 * result is cached under `node_modules/.cache/` keyed by a SHA-256 digest of every input, so a hit
 * costs only the input hash (~0.1 s) and any input change is a miss, never a stale table.
 *
 * Inputs hashed, path and bytes: every scanned production file, every tracked `*.test.ts` /
 * `*.test-d.ts` (evidence refs), `CATALOG_SOURCE_INPUTS`, and the installed `@types/bun` /
 * `bun-types` manifests, plus `Bun.version` (web-global `typeof` is measured at runtime).
 */

import {
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  listBunShapeScannedFiles,
  type BunShape,
  type BunSubmoduleSymbol,
  type BunWebGlobalShape,
} from "./bun_shapes.ts";
import { spawnSyncBounded } from "./spawn_sync_bounded.ts";

export interface BunShapeCatalogData {
  readonly shapes: readonly BunShape[];
  readonly submoduleShapes: readonly BunSubmoduleSymbol[];
  readonly webGlobalShapes: readonly BunWebGlobalShape[];
}

interface CachedCatalog extends BunShapeCatalogData {
  readonly digest: string;
}

const REPO_ROOT = resolve(import.meta.dir, "..");

/** Sources whose code shapes the derivation itself; a change to any of them is a miss. */
export const CATALOG_SOURCE_INPUTS = [
  "scripts/bun_shapes_catalog.ts",
  "lib/bun_shape_catalog.ts",
  "lib/bun_shapes.ts",
  "lib/bun_shapes_overlay.ts",
  "bin/bun_types.ts",
  "bin/bun_surface.ts",
  "tsconfig.json",
  "node_modules/@types/bun/package.json",
  "node_modules/bun-types/package.json",
] as const;

export const BUN_SHAPE_CACHE_DIR = "node_modules/.cache/sportsdesk-bun-shapes";

const catalogByRoot = new Map<string, Promise<BunShapeCatalogData>>();

export class BunShapeCatalog {
  /** SHA-256 over every derivation input (path, NUL, bytes, NUL). */
  static async inputsDigest(root: string = REPO_ROOT): Promise<string> {
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(`bun ${Bun.version}\0`);
    const paths = [
      ...CATALOG_SOURCE_INPUTS,
      ...(await listBunShapeScannedFiles(root)),
      ...BunShapeCatalog.trackedTestFiles(root),
    ];
    for (const path of paths) {
      const file = Bun.file(join(root, path));
      hasher.update(`${path}\0`);
      hasher.update((await file.exists()) ? await file.bytes() : "<absent>");
      hasher.update("\0");
    }
    return hasher.digest("hex");
  }

  /** Derive the tables with no cache involved. */
  static async derive(root: string = REPO_ROOT): Promise<BunShapeCatalogData> {
    const { renderBunShapeCatalog } =
      await import("../scripts/bun_shapes_catalog.ts");
    const { shapes, submoduleShapes, webGlobalShapes } =
      await renderBunShapeCatalog(root);
    return { shapes, submoduleShapes, webGlobalShapes };
  }

  /**
   * The catalog for `root`: memoized per process, cached on disk by input digest. The generator's
   * own CLI passes its renderer as `derive`: importing the entry module from inside its top-level
   * `await` would wait on itself.
   */
  static load(
    root: string = REPO_ROOT,
    derive: (
      root: string,
    ) => Promise<BunShapeCatalogData> = BunShapeCatalog.derive,
  ): Promise<BunShapeCatalogData> {
    const key = resolve(root);
    const memo = catalogByRoot.get(key);
    if (memo !== undefined) return memo;
    const loaded = BunShapeCatalog.loadUncached(key, derive);
    catalogByRoot.set(key, loaded);
    loaded.catch(() => {
      if (catalogByRoot.get(key) === loaded) catalogByRoot.delete(key);
    });
    return loaded;
  }

  static cachePath(root: string, digest: string): string {
    return join(root, BUN_SHAPE_CACHE_DIR, `${digest}.json`);
  }

  private static async loadUncached(
    root: string,
    derive: (root: string) => Promise<BunShapeCatalogData>,
  ): Promise<BunShapeCatalogData> {
    const digest = await BunShapeCatalog.inputsDigest(root);
    const path = BunShapeCatalog.cachePath(root, digest);
    const cached = await BunShapeCatalog.readCache(path, digest);
    if (cached !== null) return cached;

    const data = await derive(root);
    try {
      BunShapeCatalog.writeCache(root, digest, data);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EROFS" && code !== "EACCES" && code !== "EPERM") {
        throw error;
      }
      process.stderr.write(
        `[bun-shapes] cache not written (${code}, read-only checkout); derived in memory\n`,
      );
    }
    return data;
  }

  /** A cache file that is absent, unparsable or for another digest is a miss, not an error. */
  static async readCache(
    path: string,
    digest: string,
  ): Promise<BunShapeCatalogData | null> {
    const file = Bun.file(path);
    if (!(await file.exists())) return null;
    let parsed: unknown;
    try {
      parsed = await file.json();
    } catch {
      // ignore: a torn or corrupt cache file is rebuilt from the inputs below
      return null;
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      (parsed as Partial<CachedCatalog>).digest !== digest ||
      !Array.isArray((parsed as Partial<CachedCatalog>).shapes) ||
      !Array.isArray((parsed as Partial<CachedCatalog>).submoduleShapes) ||
      !Array.isArray((parsed as Partial<CachedCatalog>).webGlobalShapes)
    ) {
      return null;
    }
    const { shapes, submoduleShapes, webGlobalShapes } =
      parsed as CachedCatalog;
    return { shapes, submoduleShapes, webGlobalShapes };
  }

  /** Atomic rename so parallel test processes never read a half-written file; prunes old digests. */
  private static writeCache(
    root: string,
    digest: string,
    data: BunShapeCatalogData,
  ): void {
    const dir = join(root, BUN_SHAPE_CACHE_DIR);
    mkdirSync(dir, { recursive: true });
    const finalPath = BunShapeCatalog.cachePath(root, digest);
    const tmpPath = `${finalPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const record: CachedCatalog = { digest, ...data };
    writeFileSync(tmpPath, JSON.stringify(record));
    renameSync(tmpPath, finalPath);
    for (const name of readdirSync(dir)) {
      if (name !== `${digest}.json` && name.endsWith(".json")) {
        rmSync(join(dir, name), { force: true });
      }
    }
  }

  private static trackedTestFiles(root: string): string[] {
    const result = spawnSyncBounded(
      ["git", "-C", root, "ls-files", "-z", "*.test.ts", "*.test-d.ts"],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `ERR_SHAPE_CATALOG_GIT_FAILED: git ls-files exited ${String(result.exitCode)}`,
      );
    }
    return result.stdout
      .toString()
      .split("\0")
      .filter((file) => file !== "")
      .sort();
  }
}
