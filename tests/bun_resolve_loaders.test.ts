/**
 * @file tests/bun_resolve_loaders.test.ts
 * @description Loader-format parity with oven-sh/bun test/js/bun/resolve
 * ({yaml,xml,json5,png} suites at 9749a87), run against byte-identical
 * vendored fixtures under tests/fixtures/bun-resolve-upstream (git blob
 * hashes verified against upstream).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import emptyYaml from "./fixtures/bun-resolve-upstream/yaml/yaml-empty.yaml";
import yamlFromCustomTypeAttribute from "./fixtures/bun-resolve-upstream/yaml/yaml-fixture.yaml.txt" with { type: "yaml" };
import emptyXml from "./fixtures/bun-resolve-upstream/xml/xml-empty.xml";
import xmlFixture, * as xmlNamespace from "./fixtures/bun-resolve-upstream/xml/xml-fixture.xml";
import xmlFromCustomTypeAttribute from "./fixtures/bun-resolve-upstream/xml/xml-fixture.xml.txt" with { type: "xml" };
import emptyJson5 from "./fixtures/bun-resolve-upstream/json5/json5-empty.json5";
import json5FromCustomTypeAttribute from "./fixtures/bun-resolve-upstream/json5/json5-fixture.json5.txt" with { type: "json5" };
import pngPath from "./fixtures/bun-resolve-upstream/png/test-png.png";
import * as withTypeEmpty from "./fixtures/bun-resolve-upstream/with-type-module/export-esModule-annotation-empty.cjs";
import * as withTypeNoDefault from "./fixtures/bun-resolve-upstream/with-type-module/export-esModule-annotation-no-default.cjs";
import * as withTypeAnnotation from "./fixtures/bun-resolve-upstream/with-type-module/export-esModule-annotation.cjs";
import * as withTypeNoAnnotation from "./fixtures/bun-resolve-upstream/with-type-module/export-esModule-no-annotation.cjs";
import * as withoutTypeEmpty from "./fixtures/bun-resolve-upstream/without-type-module/export-esModule-annotation-empty.cjs";
import * as withoutTypeNoDefault from "./fixtures/bun-resolve-upstream/without-type-module/export-esModule-annotation-no-default.cjs";
import * as withoutTypeAnnotation from "./fixtures/bun-resolve-upstream/without-type-module/export-esModule-annotation.cjs";
import * as withoutTypeNoAnnotation from "./fixtures/bun-resolve-upstream/without-type-module/export-esModule-no-annotation.cjs";

const ROOT = import.meta.dir;
const fixture = (rel: string): string =>
  resolve(ROOT, "fixtures/bun-resolve-upstream", rel);

const expectedYamlFixture = {
  framework: "next",
  bundle: { packages: { "@emotion/react": true } },
  array: [
    { entry_one: "one", entry_two: "two" },
    { entry_one: "three", nested: [{ entry_one: "four" }] },
  ],
  dev: { one: { two: { three: 4 } }, foo: 123, "foo.bar": "baz" },
};

const expectedSmallFixture = {
  framework: "next",
  bundle: { packages: { "@emotion/react": true } },
};

const expectedXmlFixture = {
  config: {
    "@framework": "next",
    bundle: {
      package: [
        { "@name": "@emotion/react", "@enabled": "true" },
        { "@name": "lodash", "@enabled": "false" },
      ],
    },
    dev: { "@port": "3000", "#text": "watch ", b: "on" },
    empty: "",
  },
};

describe("YAML loader (upstream resolve/yaml)", () => {
  test("via dynamic import", async () => {
    const yaml = (await import(fixture("yaml/yaml-fixture.yaml"))).default;
    expect(yaml).toEqual(expectedYamlFixture);
  });

  test("via import type yaml", () => {
    expect(
      yamlFromCustomTypeAttribute as unknown as Record<string, unknown>,
    ).toEqual(expectedSmallFixture);
  });

  test("via dynamic import with type attribute", async () => {
    const yaml = (
      await import(fixture("yaml/yaml-fixture.yaml.txt"), {
        with: { type: "yaml" },
      })
    ).default;
    expect(yaml).toEqual(expectedSmallFixture);
  });

  test("empty via import statement yields null", () => {
    expect(emptyYaml).toBe(null);
  });

  test("yml extension works", async () => {
    const yaml = (await import(fixture("yaml/yaml-fixture.yml"))).default;
    expect(yaml).toEqual(expectedSmallFixture);
  });
});

describe("XML loader (upstream resolve/xml)", () => {
  test("via import statement", () => {
    expect(xmlFixture).toEqual(expectedXmlFixture);
  });

  test("the root element is also a named export", () => {
    expect(xmlNamespace.config).toEqual(expectedXmlFixture.config);
    expect(xmlNamespace.default).toEqual(expectedXmlFixture);
  });

  test("via dynamic import and require", async () => {
    const xml = (await import(fixture("xml/xml-fixture.xml"))).default;
    expect(xml).toEqual(expectedXmlFixture);
    const required = require(fixture("xml/xml-fixture.xml")) as {
      config: unknown;
    };
    expect(required.config).toEqual(expectedXmlFixture.config);
  });

  test("via import type xml and dynamic attribute import", async () => {
    expect(
      xmlFromCustomTypeAttribute as unknown as Record<string, unknown>,
    ).toEqual({ note: { "@importance": "high", "#text": "remember" } });
    const xml = (
      await import(fixture("xml/xml-fixture.xml.txt"), {
        with: { type: "xml" },
      })
    ).default;
    expect(xml).toEqual({
      note: { "@importance": "high", "#text": "remember" },
    });
  });

  test("an empty file is an empty object, like the other data loaders", () => {
    expect(emptyXml).toEqual({});
  });

  test("files in the encodings XML requires are decoded before parsing", async () => {
    const expected = { doc: { "@lang": "français", "#text": "café 日本" } };
    expect((await import(fixture("xml/xml-utf16le-bom.xml"))).default).toEqual(
      expected,
    );
    expect((await import(fixture("xml/xml-utf16be-bom.xml"))).default).toEqual(
      expected,
    );
    expect((await import(fixture("xml/xml-utf8-bom.xml"))).default).toEqual(
      expected,
    );
    expect((await import(fixture("xml/xml-latin1.xml"))).default).toEqual({
      doc: { "@lang": "français", "#text": "café" },
    });
  });

  test("a malformed file is a build error with the parser's message and location", async () => {
    let error: unknown;
    try {
      await import(fixture("xml/xml-malformed.xml"));
    } catch (caught) {
      error = caught;
    }
    expect((error as { name?: string })?.name).toBe("BuildMessage");
    expect((error as Error).message).toBe(
      "Expected closing tag </port> but found </bad>",
    );
    expect((error as { position?: unknown }).position).toMatchObject({
      line: 3,
      column: 13,
      lineText: "  <port>8080</bad>",
    });
  });
});

describe("XML loader deep nesting", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "xml-deep-"));
    const depth = 2_000_000;
    writeFileSync(
      join(dir, "deep.xml"),
      "<a>".repeat(depth) + "</a>".repeat(depth),
    );
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a document nested too deeply to parse is a build error, not a crash", async () => {
    let error: unknown;
    try {
      await import(join(dir, "deep.xml"));
    } catch (caught) {
      error = caught;
    }
    expect((error as { name?: string })?.name).toBe("BuildMessage");
    expect((error as Error).message).toBe("Nesting is too deep");
  });
});

describe("JSON5 loader (upstream resolve/json5)", () => {
  test("via dynamic import", async () => {
    const json5 = (await import(fixture("json5/json5-fixture.json5"))).default;
    expect(json5).toEqual(expectedYamlFixture);
  });

  test("via import type json5", () => {
    expect(
      json5FromCustomTypeAttribute as unknown as Record<string, unknown>,
    ).toEqual(expectedSmallFixture);
  });

  test("via dynamic import with type attribute", async () => {
    const json5 = (
      await import(fixture("json5/json5-fixture.json5.txt"), {
        with: { type: "json5" },
      })
    ).default;
    expect(json5).toEqual(expectedSmallFixture);
  });

  test("null value via import statement", () => {
    expect(emptyJson5).toBe(null);
  });
});

describe("repeated file loads (upstream resolve/load-same-*-a-lot)", () => {
  const metaPath = fixture("load-same-js-file-a-lot.js");
  const emptyPath = fixture("load-same-empty-js-file-a-lot.js");

  test("load the same file 10000 times", async () => {
    const meta = {
      url: metaPath.toLocaleLowerCase(),
      dir: resolve(ROOT, "fixtures/bun-resolve-upstream").toLocaleLowerCase(),
      file: "load-same-js-file-a-lot.js",
      path: metaPath.toLocaleLowerCase(),
      dirname: resolve(
        ROOT,
        "fixtures/bun-resolve-upstream",
      ).toLocaleLowerCase(),
      filename: metaPath.toLocaleLowerCase(),
    };
    const prev = Bun.unsafe.gcAggressionLevel();
    Bun.unsafe.gcAggressionLevel(0);
    try {
      for (let i = 0; i < 10_000; i++) {
        const {
          default: { url, dir, file, path, dirname, filename },
        } = (await import(`${metaPath}?i=${i}`)) as {
          default: Record<string, string>;
        };
        expect(url).toBe(`file://${meta.url}?i=${i}`);
        expect(dir).toBe(meta.dir);
        expect(file).toBe(meta.file);
        expect(path).toBe(meta.path);
        expect(dirname).toBe(meta.dirname);
        expect(filename).toBe(meta.filename);
      }
    } finally {
      Bun.gc(true);
      Bun.unsafe.gcAggressionLevel(prev);
    }
  }, 30_000);

  test("load the same empty JS file 10000 times", async () => {
    const prev = Bun.unsafe.gcAggressionLevel();
    Bun.unsafe.gcAggressionLevel(0);
    try {
      for (let i = 0; i < 10_000; i++) {
        const { default: obj } = (await import(`${emptyPath}?i=${i}`)) as {
          default: unknown;
        };
        expect(obj).toEqual({});
      }
    } finally {
      Bun.gc(true);
      Bun.unsafe.gcAggressionLevel(prev);
    }
  }, 30_000);
});

describe("JSONC loader (upstream resolve/jsonc.test.ts)", () => {
  function runEntry(dir: string, entry: string): string {
    const result = Bun.spawnSync([process.execPath, entry], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  }

  test("empty package.json and tsconfig.json import as {}", () => {
    const dir = mkdtempSync(join(tmpdir(), "jsonc-empty-"));
    try {
      writeFileSync(join(dir, "package.json"), "");
      writeFileSync(join(dir, "tsconfig.json"), "");
      writeFileSync(
        join(dir, "index.ts"),
        [
          'import pkg from "./package.json";',
          'import cfg from "./tsconfig.json";',
          "console.log(JSON.stringify(pkg), JSON.stringify(cfg));",
          "",
        ].join("\n"),
      );
      expect(runEntry(dir, "index.ts").trim()).toBe("{} {}");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("import anything.jsonc as jsonc (comments, trailing comma)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jsonc-"));
    try {
      const jsoncFile = '{\n    // comment\n    "trailingComma": 0,\n  }';
      writeFileSync(join(dir, "anything.jsonc"), jsoncFile);
      const mod = (await import(join(dir, "anything.jsonc"))) as {
        default: unknown;
      };
      expect(mod.default).toEqual({ trailingComma: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("imported JSON strings match JSON.parse exactly", () => {
    const dir = mkdtempSync(join(tmpdir(), "jsonc-weird-"));
    try {
      const json =
        '{"lone":"\\ud800","pair":"\\ud83d\\ude00","mix":"a\\udfffz","e":"caf\\u00e9\\ud800x","lit":"é🚀","esc\\nkey":"a\\n\\"b\\""}';
      writeFileSync(join(dir, "weird.json"), json);
      writeFileSync(join(dir, "weird.jsonc"), json);
      writeFileSync(
        join(dir, "index.ts"),
        [
          'import w from "./weird.json";',
          'import c from "./weird.jsonc";',
          'const file = await Bun.file(import.meta.dir + "/weird.json").text();',
          "const expected = JSON.parse(file);",
          "const units = (o: any) => JSON.stringify(Object.entries(o).map(([k, v]) => [...(k + v as string)].map((s) => s.codePointAt(0))));",
          'if (units(w) !== units(expected)) throw new Error("json import != JSON.parse");',
          'if (units(c) !== units(expected)) throw new Error("jsonc import != JSON.parse");',
          'if (units(Bun.JSONC.parse(file)) !== units(expected)) throw new Error("Bun.JSONC.parse != JSON.parse");',
          'console.log("ok");',
          "",
        ].join("\n"),
      );
      expect(runEntry(dir, "index.ts").trim()).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("module type by extension (upstream resolve/module-type-by-extension)", () => {
  const sloppy = "globalThis.seen = (function () { return typeof this; })();\n";

  function runMatrix(
    type: string | undefined,
    ext: string,
  ): { dynamic: string; static: string } {
    const dir = mkdtempSync(join(tmpdir(), "module-type-"));
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify(type === undefined ? {} : { type }),
      );
      writeFileSync(join(dir, `file.${ext}`), sloppy);
      writeFileSync(
        join(dir, "main.js"),
        `import("./file.${ext}").then(it => console.log(JSON.stringify(Object.keys(it)), globalThis.seen));\n`,
      );
      writeFileSync(
        join(dir, "static.mjs"),
        `import * as it from "./file.${ext}";\nconsole.log(JSON.stringify(Object.keys(it)), globalThis.seen);\n`,
      );
      const run = (entry: string): string => {
        const result = Bun.spawnSync([process.execPath, entry], {
          cwd: dir,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        return result.stdout.toString();
      };
      return { dynamic: run("main.js"), static: run("static.mjs") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("pinned 1.4.5 matrix: explicit commonjs type makes .mjs/.mts CJS-shaped", () => {
    for (const ext of ["mjs", "mts"]) {
      // Upstream main expects "[] undefined" for every package type; on
      // 1.4.5 an explicit "type": "commonjs" still wins over the extension.
      expect(runMatrix("commonjs", ext)).toEqual({
        dynamic: '["default"] object\n',
        static: '["default"] object\n',
      });
      expect(runMatrix("module", ext)).toEqual({
        dynamic: "[] undefined\n",
        static: "[] undefined\n",
      });
      expect(runMatrix(undefined, ext)).toEqual({
        dynamic: "[] undefined\n",
        static: "[] undefined\n",
      });
    }
  });

  test("a .mjs file can use require() and __filename", () => {
    const dir = mkdtempSync(join(tmpdir(), "module-type-require-"));
    try {
      writeFileSync(join(dir, "package.json"), '{ "type": "commonjs" }');
      writeFileSync(join(dir, "main.mjs"), 'import "./file.mjs";\n');
      writeFileSync(
        join(dir, "file.mjs"),
        'console.log(typeof require("node:path").join, typeof __filename);\n',
      );
      const result = Bun.spawnSync([process.execPath, "main.mjs"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString()).toBe("function string\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Upstream load-file-loader-a-lot.test.ts is deliberately skipped: the
// internal Loader.registry object it measured no longer exists, so the
// 100k-import stress path cannot be exercised from JS on this pin.
test.skip("a file: loader file can be imported 10,000 times (upstream skipped)", async () => {
  for (let i = 0; i < 1000; i++) {
    await import(
      resolve(
        import.meta.dir,
        "fixtures/bun-resolve-upstream/an-empty-file-with-a-strange-extension.weird?j" +
          i,
      )
    );
  }
});

describe("vendored upstream test files (resolve/esModule + import-meta-resolve)", () => {
  test("esModule.test.ts passes verbatim on this pin", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "test",
        resolve(ROOT, "fixtures/bun-resolve-upstream/esModule.test.ts"),
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    const output = result.stdout.toString() + result.stderr.toString();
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
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    const output = result.stdout.toString() + result.stderr.toString();
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("15 pass");
  });
});

describe("non-English entry points and imports (upstream resolve/non-english-import)", () => {
  test("latin1 and utf16 filenames run and import", () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-test-non-english-"));
    try {
      const latin1 = String.fromCodePoint(0xc7).repeat(4);
      const utf16 = "\u{1F600}".repeat(4);
      const names = [
        `${latin1}-latin1-prefix.js`,
        `latin1-suffix-${latin1}.js`,
        `${utf16}-utf16-prefix.js`,
        `utf16-suffix-${utf16}.js`,
      ];
      for (const name of names) {
        const inputPath = join(dir, name);
        writeFileSync(inputPath, "console.log(42);");
        const result = Bun.spawnSync([process.execPath, inputPath], {
          cwd: dir,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(result.stdout.toString()).toBe("42\n");
      }

      const entryPath = join(dir, "entry.js");
      writeFileSync(
        entryPath,
        names
          .map((name) => `import ${JSON.stringify(join(dir, name))};`)
          .join("\n"),
      );
      const entry = Bun.spawnSync([process.execPath, entryPath], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(entry.exitCode, entry.stderr.toString()).toBe(0);
      expect(entry.stdout.toString()).toBe("42\n".repeat(names.length));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("vendored upstream resolve suites via local harness shim", () => {
  const upstreamDir = resolve(ROOT, "fixtures/bun-resolve-upstream");
  const runVendored = (rel: string): { exitCode: number; output: string } => {
    const result = Bun.spawnSync(
      [process.execPath, "test", `./resolve/${rel}`],
      {
        cwd: upstreamDir,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      exitCode: result.exitCode ?? 1,
      output: result.stdout.toString() + result.stderr.toString(),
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
    expect(result.output).toContain("110 fail");
    expect(result.output).toContain("import.meta.glob is not a function");
  }, 60_000);

  test("import-of-a-file-url-with-a-query pins 1.4.5 divergences (12 pass / 18 fail)", () => {
    const result = runVendored("import-of-a-file-url-with-a-query.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("12 pass");
    expect(result.output).toContain("18 fail");
  });

  test("resolve-error pins 1.4.5 divergences (35 pass / 8 fail)", () => {
    const result = runVendored("resolve-error.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("35 pass");
    expect(result.output).toContain("8 fail");
    expect(result.output).toContain(
      "(fail) ResolveMessage > carries what the resolver logged while failing as notes",
    );
    expect(result.output).toContain(
      "(fail) a file of an installed package is found after it was moved away and back",
    );
  }, 60_000);

  test("resolve pins 1.4.5 divergences (167 pass / 7 skip / 89 fail)", () => {
    const result = runVendored("resolve.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("167 pass");
    expect(result.output).toContain("7 skip");
    expect(result.output).toContain("89 fail");
    expect(result.output).toContain(
      "(fail) Bun.resolveSync takes undefined for its third argument",
    );
    expect(result.output).toContain("(fail) import override to bun");
  }, 60_000);

  test("import-defer pins missing phase imports on this pin (30 pass / 104 fail)", () => {
    const result = runVendored("import-defer.test.ts");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("30 pass");
    expect(result.output).toContain("104 fail");
    expect(result.output).toContain(
      '(fail) import defer > transpiler preserves "import source x from \\"x\\";"',
    );
    expect(result.output).toContain("(fail) import defer > import.defer()");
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

describe("PNG loader (upstream resolve/png)", () => {
  test("png import resolves to the fixture path", () => {
    expect(resolve(String(pngPath))).toBe(fixture("png/test-png.png"));
  });
});

describe("esModule annotation (upstream resolve/esModule-annotation)", () => {
  const ns = (mod: unknown): Record<string, any> => mod as Record<string, any>;

  test('without type: "module"', () => {
    expect(ns(withoutTypeEmpty).default).toEqual({});
    expect(ns(withoutTypeEmpty).__esModule).toBeUndefined();
    expect(ns(withoutTypeNoDefault).default).toEqual({ __esModule: true });
    expect(ns(withoutTypeNoDefault).__esModule).toBeUndefined();
    expect(ns(withoutTypeAnnotation).default).toBe(true);
    expect(ns(withoutTypeAnnotation).__esModule).toBeUndefined();
    expect(ns(withoutTypeNoAnnotation).default).toEqual({ default: true });
    expect(ns(withoutTypeNoAnnotation).__esModule).toBeUndefined();
  });

  test('with type: "module"', () => {
    expect(ns(withTypeEmpty).default).toEqual({});
    expect(ns(withTypeEmpty).__esModule).toBeUndefined();
    expect(ns(withTypeNoDefault).default).toEqual({ __esModule: true });
    expect(ns(withTypeNoDefault).__esModule).toBe(true);
    expect(ns(withTypeAnnotation).default).toEqual({
      default: true,
      __esModule: true,
    });
    expect(ns(withTypeAnnotation).__esModule).toBe(true);
    expect(ns(withTypeNoAnnotation).default).toEqual({ default: true });
    // Upstream asserts the annotation module again here; the no-annotation
    // namespace has no __esModule on the pinned runtime.
    expect(ns(withTypeNoAnnotation).__esModule).toBeUndefined();
  });

  test("ownKeys trap throws instead of yielding an empty namespace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cjs-ownkeys-"));
    try {
      writeFileSync(
        join(dir, "mod.cjs"),
        'module.exports = new Proxy({ __esModule: true, a: 1 }, {\n  ownKeys() { throw new Error("ownKeys trap"); },\n});\n',
      );
      await expect(import(join(dir, "mod.cjs"))).rejects.toThrow(
        "ownKeys trap",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("__esModule getter is never called", () => {
    const dir = mkdtempSync(join(tmpdir(), "cjs-esmodule-getter-"));
    try {
      writeFileSync(
        join(dir, "getter.cjs"),
        [
          "globalThis.getterCalls = 0;",
          'Object.defineProperty(exports, "__esModule", {',
          "  get() { globalThis.getterCalls++; return true; },",
          "});",
          'exports.default = "default";',
          'exports.named = "named";',
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "entry.mjs"),
        [
          'import def, { named } from "./getter.cjs";',
          "console.log(JSON.stringify({ defaultImport: typeof def, named, getterCalls: globalThis.getterCalls }));",
          "",
        ].join("\n"),
      );
      const result = Bun.spawnSync([process.execPath, "entry.mjs"], {
        cwd: dir,
        env: {
          ...process.env,
          BUN_JSC_crashOnDisallowedVMEntry: "1",
          BUN_ENABLE_CRASH_REPORTING: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString()).toBe(
        '{"defaultImport":"object","named":"named","getterCalls":0}\n',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("empty file by loader type (upstream resolve/import-empty)", () => {
  const emptyPath = fixture("empty-file");
  let counter = 0;
  const bust = (type: string): string => `${emptyPath}?t=${type}-${counter++}`;

  test("text and file types", async () => {
    const text = (await import(bust("text"), {
      with: { type: "text" },
    })) as { default: unknown };
    expect(text.default).toBe("");
    const file = (await import(bust("file"), {
      with: { type: "file" },
    })) as { default: unknown };
    expect(String(file.default)).toStartWith(emptyPath);
  });

  test("css and html types", async () => {
    const css = (await import(bust("css"), {
      with: { type: "css" },
    })) as { default: unknown };
    expect(css.default).toEqual({});
    const html = (await import(bust("html"), {
      with: { type: "html" },
    })) as { default: { index: unknown } };
    expect(String(html.default.index)).toContain("empty-file");
  });

  test("js-like types yield an empty module", async () => {
    for (const type of ["jsx", "js", "ts", "tsx"] as const) {
      const mod = (await import(bust(type), { with: { type } })) as {
        default?: unknown;
      };
      expect(mod.default).toBeUndefined();
      expect(Object.keys(mod)).toEqual([]);
    }
  });

  test("json rejects, jsonc/yaml/toml yield {}", async () => {
    await expect(
      import(bust("json"), { with: { type: "json" } }),
    ).rejects.toThrow(/JSON Parse error/);
    for (const type of ["jsonc", "yaml", "toml"] as const) {
      const mod = (await import(bust(type), { with: { type } })) as {
        default: unknown;
      };
      expect(mod.default).toEqual({});
    }
  });

  test("wasm/base64/dataurl yield the path; sqlite types yield Database", async () => {
    const { Database } = await import("bun:sqlite");
    for (const type of ["wasm", "base64", "dataurl"] as const) {
      const mod = (await import(bust(type), { with: { type } })) as {
        default: unknown;
      };
      expect(String(mod.default)).toStartWith(emptyPath);
    }
    for (const type of ["sqlite", "sqlite_embedded"] as const) {
      const mod = (await import(bust(type), { with: { type } })) as {
        default: unknown;
        db: unknown;
      };
      expect(mod.default).toBeInstanceOf(Database);
      expect(mod.db).toBeInstanceOf(Database);
    }
  });
});
