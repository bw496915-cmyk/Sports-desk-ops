import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { collectTypecheckCoverage } from "../lib/typecheck_coverage.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

describe("typecheck coverage", () => {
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

  test("inherits include patterns through extends chains", async () => {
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
