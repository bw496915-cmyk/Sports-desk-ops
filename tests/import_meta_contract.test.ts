/**
 * `import.meta` contract for Bun's ESM sources.
 *
 * Bun provides both the repo-standard `import.meta.dir`/`main` and the Node-compatible
 * `dirname`/`filename` aliases. Source files must not fall back to `__dirname`/`__filename`;
 * this ratchet catches that regression and pins the alias relationships the scripts rely on.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(import.meta.dir, "..");
const FILE = fileURLToPath(import.meta.url);
const SOURCE_ROOTS = ["lib", "scripts", "services", "src", "tests", "bin"];
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
const NODE_PATH_GLOBALS = /\b__(?:dirname|filename)\b/;
const BROKEN_IMPORT_SUFFIX =
  /(?:from\s+|import\s+|import\s*\(\s*)["'][^"'#]*\?(?:[^"'#]*&)?(?:url|worker|sharedworker|inline|init)(?:[&#=][^"']*)?["']/;

function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
}
// These files test or catalogue the Node globals on purpose; the contract is about
// production sources, not the fixtures that assert the compatibility surface.
const NODE_GLOBALS_FIXTURES = new Set([
  "lib/bun_globals_contract.ts",
  "scripts/diff-bun-globals.ts",
  "tests/bun_build_target_contract.test.ts",
  "tests/bun_globals_contract.test.ts",
  "tests/bun_repl_contract.test.ts",
]);

function trackedSourceFiles(): string[] {
  const result = Bun.spawnSync({
    cmd: ["git", "ls-files", ...SOURCE_ROOTS],
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr.toString()}`);
  }
  return result.stdout
    .toString()
    .trim()
    .split("\n")
    .filter((path) =>
      SOURCE_EXTENSIONS.some((extension) => path.endsWith(extension)),
    );
}

const VITE_ENV_KEYS = ["MODE", "DEV", "PROD", "SSR", "BASE_URL"] as const;
const HAS_VITE_ENV =
  (import.meta.env as Record<string, unknown>).MODE === "test";

describe("import.meta contract", () => {
  test("dir, file, filename, path and dirname agree with the file URL", () => {
    expect(import.meta.url.startsWith("file:")).toBe(true);
    expect(import.meta.file).toBe(basename(FILE));
    expect(import.meta.filename).toBe(FILE);
    expect(import.meta.path).toBe(FILE);
    expect(import.meta.dir).toBe(dirname(FILE));
    expect(import.meta.dirname).toBe(import.meta.dir);
    if (HAS_VITE_ENV) {
      expect((import.meta.env as Record<string, unknown>).MODE).toBe("test");
      expect(import.meta.env.PATH).toBe(process.env.PATH);
    } else {
      expect(import.meta.env).toBe(process.env);
    }
    expect(typeof import.meta.require).toBe("function");
    expect(typeof import.meta.resolve).toBe("function");
    expect(import.meta.resolve("./import_meta_contract.test.ts")).toBe(
      new URL(import.meta.url).href,
    );
  });

  test("resolve is synchronous, honors a string parent, and does not check existence", () => {
    const parentUrl = new URL("file:///tmp/a/b/c.ts");
    const expected = "file:///tmp/a/b/x.ts";

    expect(typeof import.meta.resolve("./package.json")).toBe("string");
    expect(import.meta.resolve("node:fs")).toBe("node:fs");
    expect(import.meta.resolve("bun:test")).toBe("bun:test");
    expect(import.meta.resolve("./x.ts", parentUrl.href)).toBe(expected);
    // Bun 1.4.5 ignores the documented URL overload and resolves against this module.
    // Pin the observed gap; a fix should fail this line and update the contract.
    expect(import.meta.resolve("./x.ts", parentUrl)).toBe(
      new URL("./x.ts", import.meta.url).href,
    );
    expect(import.meta.resolve("./does-not-exist-contract")).toBe(
      new URL("./does-not-exist-contract", import.meta.url).href,
    );
  });

  test("resolve follows the documented (specifier, parent?) string contract", () => {
    // Bun returns a `file:` URL string (not a URL object), resolves relative specifiers against
    // the module, keeps built-in schemes, and accepts a parent directory or file URL. Resolution
    // is textual: it does not check that the target exists.
    const moduleUrl = new URL(import.meta.url).href;
    expect(import.meta.resolve("./import_meta_contract.test.ts")).toBe(
      moduleUrl,
    );
    expect(import.meta.resolve("./nested/fixture.ts")).toBe(
      new URL("./nested/fixture.ts", import.meta.url).href,
    );
    expect(import.meta.resolve("../package.json")).toBe(
      new URL("../package.json", import.meta.url).href,
    );
    expect(import.meta.resolve("node:path")).toBe("node:path");
    expect(import.meta.resolve("bun:test")).toBe("bun:test");

    // A bare specifier goes through node_modules and resolves to a file URL.
    expect(import.meta.resolve("zod").startsWith("file:")).toBe(true);

    // The parent argument is a *module* path or URL: `./x` anchors at its dirname. Passing a
    // directory as a plain path therefore resolves one level up (it is read as a file name);
    // a trailing slash is what anchors at the directory itself.
    expect(fileURLToPath(import.meta.resolve("./x.ts", import.meta.url))).toBe(
      join(import.meta.dir, "x.ts"),
    );
    expect(fileURLToPath(import.meta.resolve("./x.ts", import.meta.dir))).toBe(
      join(dirname(import.meta.dir), "x.ts"),
    );
    const nestedDir = join(import.meta.dir, "nested");
    expect(fileURLToPath(import.meta.resolve("./x.ts", `${nestedDir}/`))).toBe(
      join(nestedDir, "x.ts"),
    );
  });

  test("bun test exposes the env view (Vite keys on canary, plain process.env on 1.4.5)", () => {
    // Stable Bun 1.4.5 exposes plain `process.env` without MODE/DEV/PROD/SSR/BASE_URL;
    // canary builds populate the documented Vite env keys instead.
    const envRecord = import.meta.env as Record<string, unknown>;
    if (HAS_VITE_ENV) {
      expect(envRecord.MODE).toBe("test");
      expect(envRecord.DEV).toBe(true);
      expect(envRecord.PROD).toBe(false);
      expect(envRecord.SSR).toBe(true);
      expect(envRecord.BASE_URL).toBe("/");
    } else {
      for (const key of VITE_ENV_KEYS) {
        expect(envRecord[key]).toBeUndefined();
      }
    }
  });

  test("source files do not use Node's __dirname or __filename", async () => {
    const offenders: string[] = [];
    for (const path of trackedSourceFiles()) {
      if (path === "tests/import_meta_contract.test.ts") continue;
      if (NODE_GLOBALS_FIXTURES.has(path)) continue;
      const text = await Bun.file(join(ROOT, path)).text();
      if (NODE_PATH_GLOBALS.test(text)) offenders.push(path);
    }
    expect(offenders).toEqual([]);
  });

  test("glob and hot are absent at runtime on 1.4.5", () => {
    // Stable Bun 1.4.5+a7733435c neither exposes import.meta.glob at runtime nor rewrites
    // literal calls in bun run/bun build. On bun-canary 1.4.6-canary.1 (e13b16bc7), literal
    // import.meta.glob("./pages/*.tsx") IS rewritten at transpile time while runtime typeof
    // stays "undefined", so test a literal call in a subprocess to flip cleanly on 1.4.6+.
    expect(
      (import.meta as ImportMeta & { glob?: unknown }).glob,
    ).toBeUndefined();
    expect(import.meta.hot).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), "bun-import-meta-glob-"));
    try {
      writeFileSync(
        join(dir, "entry.ts"),
        'console.log(Object.keys(import.meta.glob("./*.ts")));\n',
        "utf8",
      );
      const proc = Bun.spawnSync({
        cmd: [process.execPath, "run", join(dir, "entry.ts")],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).not.toBe(0);
      expect(proc.stderr.toString()).toContain(
        "import.meta.glob is not a function",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("import suffixes on 1.4.5: ?raw works at runtime, other suffixes fall back, bun build rejects query strings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-import-suffix-"));
    try {
      writeFileSync(join(dir, "a.yaml"), "k: v\n", "utf8");
      writeFileSync(join(dir, "a.json"), '{"a":1}\n', "utf8");
      writeFileSync(join(dir, "a.css"), "body{color:red}\n", "utf8");
      writeFileSync(join(dir, "a.ts"), "export const x = 1;\n", "utf8");
      writeFileSync(join(dir, "bom.txt"), "\uFEFFhello\n", "utf8");
      writeFileSync(
        join(dir, "utf16.bin"),
        new Uint8Array([0xff, 0xfe, 0x80, 0x41]),
      );
      writeFileSync(
        join(dir, "counter.ts"),
        "export let n = 0; n++;\n",
        "utf8",
      );
      writeFileSync(
        join(dir, "w.ts"),
        "self.postMessage(import.meta.main);\n",
        "utf8",
      );
      writeFileSync(
        join(dir, "attr_entry.ts"),
        'import y from "./a.yaml" with { type: "text" };\nconsole.log(JSON.stringify(y));\n',
        "utf8",
      );
      writeFileSync(
        join(dir, "dot.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      writeFileSync(
        join(dir, "min.wasm"),
        new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
      );
      writeFileSync(
        join(dir, "entry.ts"),
        [
          'import yamlRaw from "./a.yaml?raw";',
          'import yamlRaw1 from "./a.yaml?raw=1";',
          'import jsonRaw from "./a.json?raw";',
          'import cssRaw from "./a.css?raw";',
          'import tsRaw from "./a.ts?raw";',
          'import bomRaw from "./bom.txt?raw";',
          'import bomAttr from "./bom.txt" with { type: "text" };',
          'import utf16Raw from "./utf16.bin?raw";',
          'import utf16Attr from "./utf16.bin" with { type: "text" };',
          'import yamlUrl from "./a.yaml?url";',
          'import jsonUrl from "./a.json?url";',
          'import cssInline from "./a.css?inline";',
          'import pngInline from "./dot.png?inline";',
          'import wasmInit from "./min.wasm?init";',
          'import * as c1 from "./counter.ts";',
          'import * as c2 from "./counter.ts?cache=bust";',
          'const workerMod = await import("./a.ts?worker");',
          'const workerUrlMod = await import("./a.ts?worker&url");',
          'const reqYaml = import.meta.require("./a.yaml");',
          'const reqYamlRaw = import.meta.require("./a.yaml?raw");',
          'const resolvedRaw = import.meta.resolve("./a.yaml?raw");',
          'const resolvedFrag = import.meta.resolve("./a.yaml#sec");',
          'const workerMain = await new Promise<boolean>((res) => { const w = new Worker(import.meta.resolve("./w.ts")); w.onmessage = (e) => { w.terminate(); res(Boolean(e.data)); }; });',
          "console.log(JSON.stringify({",
          "  yamlRaw, yamlRaw1, jsonRaw, cssRaw, tsRaw, yamlUrl, jsonUrl, cssInline,",
          "  bomFirstChar: bomRaw.charCodeAt(0),",
          "  bomMatchesAttr: bomRaw === bomAttr,",
          "  utf16FirstChar: utf16Raw.charCodeAt(0),",
          "  utf16MatchesAttr: utf16Raw === utf16Attr,",
          "  workerMain,",
          "  cacheSeparate: c1 !== c2 && c1.n === 1 && c2.n === 1,",
          "  reqYaml, reqYamlRaw,",
          "  resolvedKeepsRaw: resolvedRaw.endsWith('/a.yaml?raw'),",
          "  resolvedKeepsFrag: resolvedFrag.endsWith('/a.yaml#sec'),",
          "  pngInlineIsPath: typeof pngInline === 'string' && pngInline.endsWith('dot.png'),",
          "  wasmInitIsPath: typeof wasmInit === 'string' && wasmInit.endsWith('min.wasm'),",
          "  workerDefaultType: typeof workerMod.default,",
          "  workerUrlDefaultType: typeof workerUrlMod.default,",
          "}));",
        ].join("\n"),
        "utf8",
      );

      const run = Bun.spawnSync({
        cmd: [process.execPath, "run", join(dir, "entry.ts")],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run.exitCode).toBe(0);
      const parsed = JSON.parse(run.stdout.toString().trim()) as Record<
        string,
        unknown
      >;
      expect(parsed.yamlRaw).toBe("k: v\n");
      expect(parsed.yamlRaw1).toEqual({ k: "v" });
      expect(parsed.jsonRaw).toBe('{"a":1}\n');
      expect(parsed.cssRaw).toBe("body{color:red}\n");
      expect(parsed.tsRaw).toBe("export const x = 1;\n");
      // ?raw strips UTF-8 BOM and decodes UTF-16LE BOM as UTF-16LE (do not hash binary files via ?raw).
      expect(parsed.bomFirstChar).toBe(104);
      expect(parsed.bomMatchesAttr).toBe(true);
      expect(parsed.utf16FirstChar).toBe(0x4180);
      expect(parsed.utf16MatchesAttr).toBe(true);
      expect(parsed.workerMain).toBe(false);
      expect(parsed.cacheSeparate).toBe(true);
      expect(parsed.reqYaml).toEqual({ k: "v" });
      expect(parsed.reqYamlRaw).toEqual({ default: "k: v\n" });
      expect(parsed.resolvedKeepsRaw).toBe(true);
      expect(parsed.resolvedKeepsFrag).toBe(true);
      // Pin observed 1.4.5 gap: non-?raw suffixes ignore the query string and use the base loader.
      expect(parsed.yamlUrl).toEqual({ k: "v" });
      expect(parsed.jsonUrl).toEqual({ a: 1 });
      expect(parsed.cssInline).toEqual({});
      expect(parsed.pngInlineIsPath).toBe(true);
      expect(parsed.wasmInitIsPath).toBe(true);
      expect(parsed.workerDefaultType).toBe("undefined");
      expect(parsed.workerUrlDefaultType).toBe("undefined");

      const build = Bun.spawnSync({
        cmd: [process.execPath, "build", join(dir, "entry.ts"), "--target=bun"],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(build.exitCode).not.toBe(0);
      const buildErr = build.stderr.toString();
      expect(buildErr).toContain('Could not resolve: "./a.yaml?raw"');
      expect(buildErr).toContain('Could not resolve: "./a.yaml?url"');
      expect(buildErr).toContain('Could not resolve: "./a.css?inline"');

      // Unlike `?raw`, `with { type: "text" }` bundles cleanly under `bun build --target=bun`.
      const attrBuild = Bun.spawnSync({
        cmd: [
          process.execPath,
          "build",
          join(dir, "attr_entry.ts"),
          "--target=bun",
          "--outdir",
          join(dir, "out"),
        ],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(attrBuild.exitCode).toBe(0);
      const attrRun = Bun.spawnSync({
        cmd: [process.execPath, "run", join(dir, "out/attr_entry.js")],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(attrRun.exitCode).toBe(0);
      expect(JSON.parse(attrRun.stdout.toString().trim())).toBe("k: v\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("source files avoid import suffixes that silently fall back on 1.4.5", async () => {
    for (const bad of [
      'export { x } from "./a?url";',
      'import("./a?raw&inline")',
      'import("./a?foo=1&url")',
      'import("./a?url#hash")',
      'import "./a.css?inline";',
    ]) {
      expect(BROKEN_IMPORT_SUFFIX.test(stripJsComments(bad))).toBe(true);
    }
    for (const ok of [
      'fetch("/api?url=x")',
      '// import "./a?inline"',
      'withQuery("/a?url=x")',
      'import y from "./a.yaml?raw";',
    ]) {
      expect(BROKEN_IMPORT_SUFFIX.test(stripJsComments(ok))).toBe(false);
    }

    const offenders: string[] = [];
    for (const path of trackedSourceFiles()) {
      if (path === "tests/import_meta_contract.test.ts") continue;
      const text = stripJsComments(await Bun.file(join(ROOT, path)).text());
      if (BROKEN_IMPORT_SUFFIX.test(text)) offenders.push(path);
    }
    expect(offenders).toEqual([]);
  });
});
