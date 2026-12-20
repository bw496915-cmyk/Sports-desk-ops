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
      [process.execPath, "test", `./resolve/${rel}`],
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

  test("require-esm-transitive-tla pins 1.4.5 missing error code", () => {
    const result = runVendored("require-esm-transitive-tla.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("2 pass");
    expect(result.output).toContain("1 fail");
    expect(result.output).toContain(
      "(fail) require(esm) of a module with top-level await throws Node's code",
    );
  });

  test("resolve-from-many-threads passes verbatim", () => {
    const result = runVendored("resolve-from-many-threads.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain("3 pass");
    expect(result.output).toContain(" 0 fail");
  });

  test("resolver-permission-denied pins 1.4.5 error wording divergence", () => {
    const result = runVendored("resolver-permission-denied-ancestor.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("1 pass");
    expect(result.output).toContain("1 fail");
    expect(result.output).toContain("CouldntReadCurrentDirectory");
  });

  test("require-esm-while-loading pins 1.4.5 settle divergences", () => {
    const result = runVendored("require-esm-while-loading.test.ts");
    expect(result.exitCode).toBe(1);
    // Counts vary run-to-run on this pin (timing-sensitive settle cases);
    // pin the divergence signatures instead of an exact pass/fail tally.
    expect(result.output).toContain("fail");
    expect(result.output).toContain("require() async module");
    expect(result.output).toContain('"e undefined"');
  }, 60_000);

  test("import-of-a-module-being-evaluated pins 1.4.5 divergences", () => {
    const result = runVendored("import-of-a-module-being-evaluated.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("7 pass");
    expect(result.output).toContain("10 fail");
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

  test("import-custom-condition pins 1.4.5 divergences (9 pass / 3 fail)", () => {
    const result = runVendored("import-custom-condition.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("9 pass");
    expect(result.output).toContain("3 fail");
  });

  test("import-query pins 1.4.5 divergences (15 pass / 7 fail)", () => {
    const result = runVendored("import-query.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("15 pass");
    expect(result.output).toContain("7 fail");
  });

  test("query-with-a-slash pins 1.4.5 divergences (2 pass / 19 fail)", () => {
    const result = runVendored("query-with-a-slash.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("2 pass");
    expect(result.output).toContain("19 fail");
  });

  test("build-error pins 1.4.5 divergences (7 pass / 12 fail)", () => {
    const result = runVendored("build-error.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("7 pass");
    expect(result.output).toContain("12 fail");
    expect(result.output).toContain("(fail) BuildError is modifiable");
  });

  test("commonjs-file-runs-once pins 1.4.5 double-run divergences", () => {
    const result = runVendored("commonjs-file-runs-once.test.ts");
    expect(result.exitCode).toBe(1);
    // Pass/fail tallies vary run-to-run on this pin; pin the signature of
    // the divergence (CJS file evaluated twice across require/import).
    expect(result.output).toContain('"2 object 0"');
    expect(result.output).toContain("(fail) a .cjs file without exports");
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

  test("commonjs-import-order pins 1.4.5 divergences (counts vary)", () => {
    const result = runVendored("commonjs-import-order.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("(fail)");
  });

  test("import-meta-glob pins missing import.meta.glob on this pin", () => {
    const result = runVendored("import-meta-glob.test.ts");
    expect(result.exitCode).toBe(1);
    // Tallies differ by platform (isLinux/isMacOS cases): macOS measured
    // 110 fail, Linux fewer. Pin the divergence signature, not the count.
    expect(result.output).toContain("fail");
    expect(result.output).toContain("import.meta.glob is not a function");
  }, 60_000);

  test("import-of-a-file-url-with-a-query pins 1.4.5 divergences (12 pass / 18 fail)", () => {
    const result = runVendored("import-of-a-file-url-with-a-query.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("12 pass");
    expect(result.output).toContain("18 fail");
  });

  test("resolve-error pins 1.4.5 divergences (signatures; tallies are timing-adjacent)", () => {
    const result = runVendored("resolve-error.test.ts");
    expect(result.exitCode).toBe(1);
    // Several cases sit near the inner 5s timeout (re-ask-after-change), so
    // pin divergence signatures instead of an exact pass/fail tally.
    expect(result.output).toContain("fail");
    expect(result.output).toContain(
      "(fail) ResolveMessage > carries what the resolver logged while failing as notes",
    );
    expect(result.output).toContain(
      "(fail) a file of an installed package is found after it was moved away and back",
    );
    expect(result.output).toContain(
      "(fail) a failed require() is asked again after the folder has changed",
    );
  }, 60_000);

  test("resolve pins 1.4.5 divergences (signatures; tallies are platform-dependent)", () => {
    const result = runVendored("resolve.test.ts");
    expect(result.exitCode).toBe(1);
    // macOS measured 167 pass / 7 skip / 89 fail; Linux CI lands elsewhere.
    expect(result.output).toContain("fail");
    expect(result.output).toContain(
      "(fail) Bun.resolveSync takes undefined for its third argument",
    );
    expect(result.output).toContain("(fail) import override to bun");
    expect(result.output).toContain("(fail) import override to bun:test");
  }, 60_000);

  test("import-defer pins missing phase imports on this pin (signatures; tallies are timing-adjacent)", () => {
    const result = runVendored("import-defer.test.ts");
    expect(result.exitCode).toBe(1);
    // Inner --hot/--watch cases run to their own long timeouts, so tallies
    // vary with runner load; pin the phase-import divergence signatures.
    expect(result.output).toContain("fail");
    expect(result.output).toContain(
      '(fail) import defer > transpiler preserves "import source x from \\"x\\";"',
    );
    expect(result.output).toContain("(fail) import defer > import.defer()");
    expect(result.output).toContain(
      "(fail) import source > binds the WebAssembly.Module of the file",
    );
  }, 120_000);

  test("lower-using-bun-target pins 1.4.5 divergence (10 pass / 1 fail)", () => {
    const result = runVendored("lower-using-bun-target.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("10 pass");
    expect(result.output).toContain("1 fail");
    expect(result.output).toContain(
      "(fail) using / await using is not lowered when targeting bun > top-level using in a lazily-wrapped ESM module still disposes when bundled",
    );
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

  test("module-type-by-extension pins 1.4.5 commonjs divergence (5 pass / 2 fail)", () => {
    const result = runVendored("module-type-by-extension.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("5 pass");
    expect(result.output).toContain("2 fail");
    expect(result.output).toContain(
      '(fail) file.mjs below a package.json with "type": "commonjs"',
    );
    expect(result.output).toContain(
      '(fail) file.mts below a package.json with "type": "commonjs"',
    );
  });

  test("yaml/xml/json5/png loader suites pass verbatim", () => {
    for (const rel of [
      "yaml/yaml.test.js",
      "xml/xml.test.js",
      "json5/json5.test.js",
      "png/test-png-import.test.js",
    ]) {
      const result = Bun.spawnSync([process.execPath, "test", `./${rel}`], {
        cwd: upstreamDir,
        env: cleanEnv,
        timeout: 60_000,
        stdout: "pipe",
        stderr: "pipe",
      });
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
        [process.execPath, "test", `./resolve/${rel}`],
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

  test("import-after-typed-require pins 1.4.5 typed-require cache divergence", () => {
    const result = runVendored("import-after-typed-require.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("1 pass");
    expect(result.output).toContain("1 fail");
    expect(result.output).toContain(
      "(fail) import() runs a CommonJS file with exports that was require()d as a path",
    );
  });

  test("tsconfig-extends-leak passes (debug-alloc case skips on release pin)", () => {
    const result = runVendored("tsconfig-extends-leak.test.ts");
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain("1 pass");
    expect(result.output).toContain("1 skip");
    expect(result.output).toContain(" 0 fail");
  });

  test("import-below-a-refused-require pins 1.4.5 settle divergences", () => {
    const result = runVendored("import-below-a-refused-require.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("0 pass");
    expect(result.output).toContain("8 fail");
    expect(result.output).toContain(
      "(fail) an import() below a require() settles > a module of a cycle that isn't refused",
    );
    expect(result.output).toContain("timed out after 5000ms");
  }, 30_000);

  test("tsconfig-extends pins 1.4.5 decorator/jsxImportSource divergences", () => {
    const result = runVendored("tsconfig-extends.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("64 pass");
    expect(result.output).toContain("12 fail");
    for (const name of [
      "experimentalDecorators: true > of its own, where that has none",
      "experimentalDecorators: false > of its own, over another",
      "emitDecoratorMetadata: false > of a file between",
      "jsxImportSource: preact > of its own, over another",
      "jsxImportSource: react > of a file between",
    ]) {
      expect(result.output, name).toContain(`(fail) ${name}`);
    }
  });

  test("commonjs-by-module-require pins 1.4.5 detection divergences", () => {
    const result = runVendored("commonjs-by-module-require.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("8 pass");
    expect(result.output).toContain("6 fail");
    for (const name of [
      "module.require() is a CommonJS module",
      "module.require() in a function is a CommonJS module",
      "module.require() of a name is a CommonJS module",
      "module['require']() is a CommonJS module",
      "module.require?.() is a CommonJS module",
      "require.main is a CommonJS module",
    ]) {
      expect(result.output, name).toContain(
        `(fail) a file whose only CommonJS syntax is ${name}`,
      );
    }
  });
});
