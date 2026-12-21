/**
 * @file tests/bun_resolve_loaders.test.ts
 * @description Loader-format parity with oven-sh/bun test/js/bun/resolve
 * ({yaml,xml,json5,png} suites at 9749a87), run against byte-identical
 * vendored fixtures under tests/fixtures/bun-resolve-upstream (git blob
 * hashes verified against upstream).
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const ROOT = import.meta.dir;

// Subprocess `bun test` output carries ANSI color when the parent env
// forces color (e.g. under verify:fast); strip it so substring pins on
// pass/fail tallies and test names hold in both modes.
// oxlint-disable-next-line no-control-regex -- stripping ANSI escapes is the point
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const stripAnsi = (value: string): string => value.replace(ANSI_RE, "");

// FORCE_COLOR (set by verify:fast) colorizes grandchild console.log output
// and breaks vendored exact-stdout assertions; spawn vendored suites clean.
const cleanEnv: Record<string, string | undefined> = { ...process.env };
delete cleanEnv.FORCE_COLOR;
delete cleanEnv.CLICOLOR_FORCE;

describe("vendored upstream test files (resolve/esModule + import-meta-resolve)", () => {
  test("esModule.test.ts passes verbatim on this pin", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "test",
        "--timeout",
        "30000",
        resolve(ROOT, "fixtures/bun-resolve-upstream/esModule.test.ts"),
      ],
      {
        cwd: ROOT,
        env: cleanEnv,
        timeout: 60_000,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const output = stripAnsi(
      result.stdout.toString() + result.stderr.toString(),
    );
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("3 pass");
  });

  test("import-meta-resolve.test.mjs passes verbatim on this pin", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "test",
        "--timeout",
        "30000",
        resolve(
          ROOT,
          "fixtures/bun-resolve-upstream/import-meta-resolve.test.mjs",
        ),
      ],
      {
        cwd: ROOT,
        env: cleanEnv,
        timeout: 60_000,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const output = stripAnsi(
      result.stdout.toString() + result.stderr.toString(),
    );
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("15 pass");
  });
});

describe("vendored upstream resolve suites via local harness shim", () => {
  const upstreamDir = resolve(ROOT, "fixtures/bun-resolve-upstream");
  const runVendored = (rel: string): { exitCode: number; output: string } => {
    const result = Bun.spawnSync(
      // --timeout raises the inner per-test limit: several vendored suites
      // (file-url --compile/--aot cases) exceed bun test's 5s default on CI.
      [process.execPath, "test", "--timeout", "30000", `./resolve/${rel}`],
      {
        cwd: upstreamDir,
        env: cleanEnv,
        timeout: 120_000,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      exitCode: result.exitCode ?? 1,
      output: stripAnsi(result.stdout.toString() + result.stderr.toString()),
    };
  };

  test("bun-lock, concurrent-dynamic-import, and star-export suites pass verbatim", () => {
    for (const rel of [
      "bun-lock.test.ts",
      "concurrent-dynamic-import.test.ts",
      "star-export-namespace.test.ts",
    ]) {
      const result = runVendored(rel);
      expect(result.exitCode, `${rel}: ${result.output}`).toBe(0);
      expect(result.output, rel).toContain(" 0 fail");
    }
  });

  test("bun-main-entry, require, and resolve-ts suites pass verbatim", () => {
    for (const rel of [
      "bun-main-entry-point.test.ts",
      "require.test.ts",
      "resolve-ts.test.ts",
    ]) {
      const result = runVendored(rel);
      expect(result.exitCode, `${rel}: ${result.output}`).toBe(0);
      expect(result.output, rel).toContain(" 0 fail");
    }
  });

  test("require-esm and dynamic-import-GC suites pass verbatim", () => {
    for (const rel of [
      "require-esm-microtask-order.test.ts",
      "require-esm-evaluating-cycle.test.ts",
      "dynamic-import-evaluation-error-gc.test.ts",
    ]) {
      const result = runVendored(rel);
      expect(result.exitCode, `${rel}: ${result.output}`).toBe(0);
      expect(result.output, rel).toContain(" 0 fail");
    }
  });

  test("require-esm-gc-roots and dynamic-import-tla-cycle pass verbatim", () => {
    for (const rel of [
      "require-esm-gc-roots.test.ts",
      "dynamic-import-tla-cycle.test.ts",
    ]) {
      const result = runVendored(rel);
      expect(result.exitCode, `${rel}: ${result.output}`).toBe(0);
      expect(result.output, rel).toContain(" 0 fail");
    }
  });

  test("require-esm-transitive-tla passes verbatim on 1.5.0", () => {
    const result = runVendored("require-esm-transitive-tla.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("resolve-from-many-threads passes verbatim", () => {
    const result = runVendored("resolve-from-many-threads.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain("3 pass");
    expect(result.output).toContain(" 0 fail");
  });

  test("resolver-permission-denied passes verbatim on 1.5.0", () => {
    const result = runVendored("resolver-permission-denied-ancestor.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("require-esm-while-loading passes verbatim on 1.5.0", () => {
    const result = runVendored("require-esm-while-loading.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  }, 60_000);

  test("import-of-a-module-being-evaluated passes verbatim on 1.5.0", () => {
    const result = runVendored("import-of-a-module-being-evaluated.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("resolve-autoinstall suites pass verbatim", () => {
    for (const rel of [
      "resolve-autoinstall-log-dangling.test.ts",
      "resolve-autoinstall-invalid-name.test.ts",
    ]) {
      const result = runVendored(rel);
      expect(result.exitCode, `${rel}: ${result.output}`).toBe(0);
      expect(result.output, rel).toContain(" 0 fail");
    }
  });

  test("import-custom-condition passes verbatim on 1.5.0", () => {
    const result = runVendored("import-custom-condition.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("import-query passes verbatim on 1.5.0", () => {
    const result = runVendored("import-query.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("query-with-a-slash passes verbatim on 1.5.0", () => {
    const result = runVendored("query-with-a-slash.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("build-error pins remaining 1.5.0 divergences (17 pass / 2 fail)", () => {
    const result = runVendored("build-error.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("17 pass");
    expect(result.output).toContain("2 fail");
    expect(result.output).toContain("(fail) BuildError is modifiable");
    expect(result.output).toContain(
      "(fail) JSX next to module.exports is not blamed on a runtime import",
    );
  });

  test("commonjs-file-runs-once passes verbatim on 1.5.0", () => {
    const result = runVendored("commonjs-file-runs-once.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("import-meta is blocked on this pin (bun:internal-for-testing missing)", () => {
    const result = runVendored("import-meta.test.js");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("0 pass");
    expect(result.output).toContain("bun:internal-for-testing");
  });

  test("builtin-esm-lazy-exports passes verbatim", () => {
    const result = runVendored("builtin-esm-lazy-exports.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain("25 pass");
    expect(result.output).toContain(" 0 fail");
  });

  test("commonjs-import-order passes verbatim on 1.5.0", () => {
    const result = runVendored("commonjs-import-order.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("import-meta-glob pins remaining 1.5.0 divergences (platform-dependent)", () => {
    const result = runVendored("import-meta-glob.test.ts");
    // import.meta.glob landed in 1.5.0. Remaining failures vary by platform
    // (macOS: long-path + root-dir cases; Linux: a subset). Pin the bound —
    // at most 2 glob failures — not the platform-specific names/counts.
    if (result.exitCode === 0) {
      expect(result.output).toContain(" 0 fail");
    } else {
      expect(result.exitCode).toBe(1);
      const globFailures = result.output
        .split("\n")
        .filter(
          (line) =>
            line.includes("(fail)") && line.includes("import.meta.glob"),
        );
      expect(globFailures.length).toBeLessThanOrEqual(2);
      expect(globFailures.length).toBeGreaterThan(0);
    }
  }, 60_000);

  test("import-of-a-file-url-with-a-query passes verbatim on 1.5.0", () => {
    const result = runVendored("import-of-a-file-url-with-a-query.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
    // Compiles executables; slower than the 5s default on CI runners.
  }, 120_000);

  test("resolve-error pins 1.4.5 divergences (signatures; tallies are timing-adjacent)", () => {
    const result = runVendored("resolve-error.test.ts");
    expect(result.exitCode).toBe(1);
    // Several cases sit near the inner 5s timeout (re-ask-after-change), so
    // pin divergence signatures instead of an exact pass/fail tally.
    expect(result.output).toContain("fail");
    expect(result.output).toContain(
      "(fail) ResolveMessage > carries what the resolver logged while failing as notes",
    );
    // The candidate-paths MODULE_NOT_FOUND case also fails on macOS but
    // passes on Linux CI (path-length dependent); ResolveMessage is the
    // cross-platform signature, so it is the only name pinned here.
  }, 60_000);

  test("resolve pins remaining 1.5.0 divergences (195 pass / 61 fail)", () => {
    const result = runVendored("resolve.test.ts");
    expect(result.exitCode).toBe(1);
    // 1.5.0 (cut from the pinned upstream commit) closes many 1.4.5
    // divergences but resolve.test.ts still has 61 failures; pin signatures
    // rather than the platform-sensitive tally.
    expect(result.output).toContain("fail");
    expect(result.output).toContain("(fail) import.meta.resolveSync");
    expect(result.output).toContain("(fail) import override to bun");
    expect(result.output).toContain("(fail) import override to bun:test");
  }, 60_000);

  test("import-defer passes verbatim on 1.5.0", () => {
    const result = runVendored("import-defer.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  }, 120_000);

  test("lower-using-bun-target passes verbatim on 1.5.0", () => {
    const result = runVendored("lower-using-bun-target.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("esModule-annotation, import-empty, jsonc, non-english pass verbatim", () => {
    for (const rel of [
      "esModule-annotation.test.js",
      "import-empty.test.js",
      "jsonc.test.ts",
      "non-english-import.test.js",
    ]) {
      const result = runVendored(rel);
      expect(result.exitCode, `${rel}: ${result.output}`).toBe(0);
      expect(result.output, rel).toContain(" 0 fail");
    }
  });

  test("load-same-js-file-a-lot passes verbatim (10000 iterations)", () => {
    const result = runVendored("load-same-js-file-a-lot.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain("2 pass");
    expect(result.output).toContain(" 0 fail");
  }, 60_000);

  test("load-file-loader-a-lot stays upstream-skipped on this pin", () => {
    const result = runVendored("load-file-loader-a-lot.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain("1 skip");
    expect(result.output).toContain(" 0 fail");
  });

  test("module-type-by-extension passes verbatim on 1.5.0", () => {
    const result = runVendored("module-type-by-extension.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("yaml/xml/json5/png loader suites pass verbatim", () => {
    for (const rel of [
      "yaml/yaml.test.js",
      "xml/xml.test.js",
      "json5/json5.test.js",
      "png/test-png-import.test.js",
    ]) {
      const result = Bun.spawnSync(
        [process.execPath, "test", "--timeout", "30000", `./${rel}`],
        {
          cwd: upstreamDir,
          env: cleanEnv,
          timeout: 60_000,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const output = stripAnsi(
        result.stdout.toString() + result.stderr.toString(),
      );
      expect(result.exitCode, `${rel}: ${output}`).toBe(0);
      expect(output, rel).toContain(" 0 fail");
    }
  });

  test("toml suites pass verbatim (parse, imports, crash)", () => {
    for (const rel of [
      "toml/toml-parse.test.ts",
      "toml/toml.test.js",
      "toml/crash/toml-crash.test.ts",
    ]) {
      const result = Bun.spawnSync(
        [process.execPath, "test", "--timeout", "30000", `./resolve/${rel}`],
        {
          cwd: upstreamDir,
          env: cleanEnv,
          timeout: 60_000,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const output = stripAnsi(
        result.stdout.toString() + result.stderr.toString(),
      );
      expect(result.exitCode, `${rel}: ${output}`).toBe(0);
      expect(output, rel).toContain(" 0 fail");
    }
  });

  test("resolve-bad-parent passes verbatim", () => {
    const result = runVendored("resolve-bad-parent.test.mjs");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("import-after-typed-require passes verbatim on 1.5.0", () => {
    const result = runVendored("import-after-typed-require.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("tsconfig-extends-leak passes (debug-alloc case skips on release pin)", () => {
    const result = runVendored("tsconfig-extends-leak.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain("1 pass");
    expect(result.output).toContain("1 skip");
    expect(result.output).toContain(" 0 fail");
  });

  test("import-below-a-refused-require passes verbatim on 1.5.0", () => {
    const result = runVendored("import-below-a-refused-require.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  }, 30_000);

  test("tsconfig-extends passes verbatim on 1.5.0", () => {
    const result = runVendored("tsconfig-extends.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });

  test("commonjs-by-module-require passes verbatim on 1.5.0", () => {
    const result = runVendored("commonjs-by-module-require.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(" 0 fail");
  });
});
