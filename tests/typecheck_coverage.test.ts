import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { collectTypecheckCoverage } from "../lib/typecheck_coverage.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

/** Project configs actually named by the typecheck* scripts, plus their references. */
function gateProjectConfigs(root: string): string[] {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const configs = new Set<string>();
  for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
    if (name !== "typecheck" && !name.startsWith("typecheck:")) continue;
    for (const match of cmd.matchAll(/(?:^|\s)-p\s+(\S+)/g)) {
      if (match[1] !== undefined) configs.add(resolve(root, match[1]));
    }
  }
  // oxlint-disable-next-line unicorn/no-useless-spread -- live Set iteration: refs added below must be visited
  for (const configPath of configs) {
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
      references?: readonly { path: string }[];
    };
    for (const ref of cfg.references ?? [])
      configs.add(resolve(root, ref.path));
  }
  return [...configs].sort();
}

describe("typecheck coverage", () => {
  test("the compiler-loaded union covers every git-tracked TS-family file", () => {
    const configs = gateProjectConfigs(REPO_ROOT);
    expect(configs.length).toBeGreaterThan(0);
    const loaded = new Set<string>();
    for (const config of configs) {
      const r = Bun.spawnSync(
        [
          process.execPath,
          "check",
          "--no-script",
          "--listFilesOnly",
          "-p",
          config,
        ],
        { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
      );
      if (r.exitCode !== 0)
        throw new Error(
          `bun check failed for ${config}: ${r.stderr.toString()}`,
        );
      for (const line of r.stdout.toString().split("\n")) {
        const raw = line.trim();
        if (raw === "" || raw.startsWith("bundled://")) continue;
        if (!raw.startsWith(REPO_ROOT + "/")) continue;
        loaded.add(realpathSync(raw));
      }
    }
    const tracked = execFileSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
    })
      .toString()
      .split("\0")
      .filter((p) => /\.(ts|tsx|mts|cts)$/.test(p));
    const missing = tracked.filter(
      (p) => !loaded.has(realpathSync(join(REPO_ROOT, p))),
    );
    expect(missing).toEqual([]);
  }, 120_000);

  test("every root-excluded file in this repo is claimed by some project", async () => {
    const report = await collectTypecheckCoverage(REPO_ROOT);
    expect(report.rootExcludedFiles.length).toBeGreaterThan(0);
    expect(report.uncoveredFiles).toEqual([]);
  });

  test("flags a deliberately orphaned excluded file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "typecheck-coverage-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "claimed.ts"), "export const a = 1;\n");
      writeFileSync(join(dir, "src", "orphan.ts"), "export const b = 2;\n");
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {},
          include: ["src/**/*.ts"],
          exclude: ["src/orphan.ts", "src/claimed.ts"],
        }),
      );
      writeFileSync(
        join(dir, "tsconfig.satellite.json"),
        JSON.stringify({
          extends: "./tsconfig.json",
          include: ["src/claimed.ts"],
        }),
      );

      const report = await collectTypecheckCoverage(dir);
      expect(report.rootExcludedFiles).toEqual([
        "src/claimed.ts",
        "src/orphan.ts",
      ]);
      expect(report.uncoveredFiles).toEqual(["src/orphan.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("terminates on a symlinked-directory cycle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "typecheck-coverage-cycle-"));
    try {
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeFileSync(join(dir, "sub", "a.ts"), "export const a = 1;\n");
      writeFileSync(join(dir, "sub", "b.ts"), "export const b = 1;\n");
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          include: ["sub/**/*.ts"],
          exclude: ["sub/a.ts"],
        }),
      );
      symlinkSync(dir, join(dir, "sub", "loop"));

      const report = await collectTypecheckCoverage(dir);
      expect(report.uncoveredFiles).toEqual(["sub/a.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a base config in the tree claims its own include set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "typecheck-coverage-extends-"));
    try {
      mkdirSync(join(dir, "pkg", "src"), { recursive: true });
      writeFileSync(
        join(dir, "pkg", "src", "thing.ts"),
        "export const t = 1;\n",
      );
      writeFileSync(
        join(dir, "tsconfig.base.json"),
        JSON.stringify({ include: ["pkg/src/**/*.ts"] }),
      );
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          extends: "./tsconfig.base.json",
          exclude: ["pkg/src/thing.ts"],
        }),
      );
      writeFileSync(
        join(dir, "tsconfig.child.json"),
        JSON.stringify({ extends: "./tsconfig.base.json" }),
      );

      const report = await collectTypecheckCoverage(dir);
      expect(report.uncoveredFiles).toEqual([]);
      expect(dirname(join(REPO_ROOT, "tsconfig.json"))).toBe(REPO_ROOT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
