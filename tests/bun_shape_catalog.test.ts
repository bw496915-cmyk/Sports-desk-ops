import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunShapeCatalog } from "../lib/bun_shape_catalog.ts";

const ROOT = resolve(import.meta.dir, "..");
const scratch: string[] = [];

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bun-shape-catalog-"));
  scratch.push(dir);
  return dir;
}

function git(root: string, ...args: string[]): void {
  const proc = Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "ignore",
    stderr: "pipe",
    env: {
      ...Bun.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  }
}

function put(root: string, path: string, text: string): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** A tiny tracked repo: one scanned production file, one test file, one derivation input. */
function fixtureRepo(): string {
  const root = tempDir();
  git(root, "init", "-q");
  put(root, "lib/reader.ts", "export const f = Bun.file('x');\n");
  put(root, "tests/reader.test.ts", "// evidence\n");
  put(root, "lib/bun_shapes_overlay.ts", "export const OVERLAY = 1;\n");
  git(
    root,
    "add",
    "lib/reader.ts",
    "tests/reader.test.ts",
    "lib/bun_shapes_overlay.ts",
  );
  return root;
}

describe("BunShapeCatalog.inputsDigest", () => {
  test("is stable for unchanged inputs", async () => {
    const root = fixtureRepo();
    expect(await BunShapeCatalog.inputsDigest(root)).toBe(
      await BunShapeCatalog.inputsDigest(root),
    );
  });

  test("changes when a scanned production file, a tracked test or a derivation input changes", async () => {
    const root = fixtureRepo();
    const seen = new Set([await BunShapeCatalog.inputsDigest(root)]);
    put(root, "lib/reader.ts", "export const f = Bun.mmap('x');\n");
    seen.add(await BunShapeCatalog.inputsDigest(root));
    put(root, "tests/reader.test.ts", "// evidence moved\n");
    seen.add(await BunShapeCatalog.inputsDigest(root));
    put(root, "lib/bun_shapes_overlay.ts", "export const OVERLAY = 2;\n");
    seen.add(await BunShapeCatalog.inputsDigest(root));
    expect(seen.size).toBe(4);
  });

  test("ignores untracked files, which the derivation cannot see either", async () => {
    const root = fixtureRepo();
    const before = await BunShapeCatalog.inputsDigest(root);
    put(root, "lib/untracked.ts", "export const s = Bun.serve;\n");
    expect(await BunShapeCatalog.inputsDigest(root)).toBe(before);
  });

  test("fails closed outside a git checkout", async () => {
    await expect(BunShapeCatalog.inputsDigest(tempDir())).rejects.toThrow(
      "ERR_SHAPE_CATALOG_GIT_FAILED",
    );
  });
});

describe("BunShapeCatalog.readCache", () => {
  const data = {
    shapes: [],
    submoduleShapes: [],
    webGlobalShapes: [],
  };

  test("returns the tables for a matching digest", async () => {
    const path = join(tempDir(), "a.json");
    writeFileSync(path, JSON.stringify({ digest: "abc", ...data }));
    expect(await BunShapeCatalog.readCache(path, "abc")).toEqual(data);
  });

  test("treats absent, corrupt, foreign-digest and malformed files as a miss", async () => {
    const dir = tempDir();
    const corrupt = join(dir, "corrupt.json");
    writeFileSync(corrupt, '{"digest":"abc","shapes":[');
    const foreign = join(dir, "foreign.json");
    writeFileSync(foreign, JSON.stringify({ digest: "other", ...data }));
    const malformed = join(dir, "malformed.json");
    writeFileSync(malformed, JSON.stringify({ digest: "abc", shapes: [] }));

    for (const path of [
      join(dir, "absent.json"),
      corrupt,
      foreign,
      malformed,
    ]) {
      expect(await BunShapeCatalog.readCache(path, "abc")).toBeNull();
    }
  });
});

describe("BunShapeCatalog.load", () => {
  test("memoizes per root and leaves a cache file for the current digest", async () => {
    const first = BunShapeCatalog.load(ROOT);
    expect(BunShapeCatalog.load(ROOT)).toBe(first);
    const catalog = await first;
    expect(catalog.shapes.length).toBeGreaterThan(0);

    const digest = await BunShapeCatalog.inputsDigest(ROOT);
    expect(
      await BunShapeCatalog.readCache(
        BunShapeCatalog.cachePath(ROOT, digest),
        digest,
      ),
    ).toEqual(catalog);
  });

  test("derivation fails closed when git cannot list tracked tests", () => {
    const proc = Bun.spawnSync(
      [
        "bun",
        "-e",
        "const { renderBunShapeCatalog } = await import('./scripts/bun_shapes_catalog.ts'); await renderBunShapeCatalog(process.cwd());",
      ],
      {
        cwd: ROOT,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...Bun.env, GIT_DIR: join(tempDir(), "missing.git") },
        timeout: 60_000,
      },
    );
    expect(proc.exitCode).not.toBe(0);
    expect(proc.stderr.toString()).toContain("ERR_SHAPE_CATALOG_GIT_FAILED");
    expect(proc.stderr.toString()).not.toContain("ERR_SHAPE_NO_EVIDENCE");
  }, 70_000);

  test("the generator CLI terminates (its entry module is never re-imported)", async () => {
    const proc = Bun.spawn(["bun", "scripts/bun_shapes_catalog.ts"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const [stdout, exitCode] = await Promise.all([
      proc.stdout.text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("[bun-shapes] catalog derived:");
  }, 70_000);
});
