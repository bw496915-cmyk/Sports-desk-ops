import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * Locks the Bun.semver standing rule that orientation docs used to restate.
 * The npm `semver` package stays a devDependency because Discover catalog
 * install checks need `includePrerelease`, which `Bun.semver.satisfies` ignores.
 */

const SEMVER_IMPORT_RE =
  /(?:from\s+|require\(\s*|req\(\s*)["']semver(?:\/[^"']*)?["']/g;

const SEMVER_IMPORT_ALLOWLIST = new Set(["tests/market_index.test.ts"]);

function trackedSourceFiles(): string[] {
  const listed = Bun.spawnSync(
    ["git", "ls-files", "*.ts", "*.tsx", "*.js", "*.mjs", "*.cjs"],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(listed.exitCode).toBe(0);
  return listed.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim())
    .filter((file) => file !== "" && !file.startsWith("node_modules/"));
}

describe("Bun.semver shape", () => {
  test("a prerelease range is tuple-bound and a third argument does not opt into prereleases", () => {
    const satisfies = Bun.semver.satisfies as (
      version: string,
      range: string,
      options?: unknown,
    ) => boolean;
    expect(satisfies("1.4.5-canary.1", ">=1.4.4-0")).toBe(false);
    expect(
      Bun.semver.order("1.4.5-canary.1", "1.4.4-0"),
    ).toBeGreaterThanOrEqual(0);
    const range = ">=0.2.0-0 <0.3.0-0";
    expect(satisfies("0.2.2-rc.1", range)).toBe(false);
    expect(satisfies("0.2.2-rc.1", range, { includePrerelease: true })).toBe(
      false,
    );
  });
});

describe("semver dependency allowlist", () => {
  test("npm semver is a devDependency and only the Discover catalog test imports it", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.semver).toBeUndefined();
    expect(pkg.devDependencies?.semver).toBe("7.8.6");

    const offenders: string[] = [];
    for (const file of trackedSourceFiles()) {
      if (SEMVER_IMPORT_ALLOWLIST.has(file)) continue;
      const text = readFileSync(file, "utf8");
      SEMVER_IMPORT_RE.lastIndex = 0;
      if (SEMVER_IMPORT_RE.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);

    const allowed = readFileSync("tests/market_index.test.ts", "utf8");
    SEMVER_IMPORT_RE.lastIndex = 0;
    expect(SEMVER_IMPORT_RE.test(allowed)).toBe(true);
  });
});
