/**
 * @file tests/contracts_package_boundary.test.ts
 * @description The published package ships `src` + `dist` only, so both the runtime graph and the
 * type graph must stay inside `src`.
 *
 * Two tools, because they see different edges:
 *
 *  - `Bun.Transpiler.scan` + `scanImports` for the runtime graph. They disagree: `scan` adds
 *    `require.resolve` and drops unreachable-code imports; `scanImports` adds `require()` /
 *    `import x = require()` and keeps dead-code imports. Neither sees `import type`,
 *    `import.meta.resolve`, `new URL(..., import.meta.url)` or import attributes.
 *  - `ts.createSourceFile` for the type graph. It sees `import type`, inline `{ type X }`,
 *    `export type`, `import x = require()`, `typeof import("…")` and dynamic imports — the edges
 *    that decide whether consumers need `allowArbitraryExtensions`.
 *
 * A non-literal dynamic import (`import(\`./x-${id}.ts\`)`) is statically unresolvable by either
 * tool; the package uses none, and the asset assertions would catch a new one that resolves data.
 */

import { describe, expect, test } from "bun:test";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import * as ts from "typescript-legacy";

const SRC_ROOT = resolve(import.meta.dir, "../packages/contracts/src");
const PACKAGE_DIR = resolve(SRC_ROOT, "..");
const PACKAGE_JSON = resolve(
  import.meta.dir,
  "../packages/contracts/package.json",
);
const ENTRY = resolve(SRC_ROOT, "index.ts");

const CODE_EXTENSIONS = [".ts", ".tsx", ".js"] as const;
const TEST_FILE = /\.(?:test|spec)\.(?:ts|tsx|js)$/;

interface FoundImport {
  readonly file: string;
  readonly path: string;
  readonly kind: string;
}

interface PackageGraph {
  readonly files: readonly string[];
  readonly assets: ReadonlyMap<string, readonly string[]>;
  readonly bare: ReadonlyMap<string, readonly FoundImport[]>;
  readonly unresolved: readonly FoundImport[];
}

function loaderFor(file: string): "ts" | "tsx" | "js" {
  if (file.endsWith(".tsx")) return "tsx";
  if (file.endsWith(".js")) return "js";
  return "ts";
}

const transpilers = new Map<string, Bun.Transpiler>();

function transpilerFor(loader: "ts" | "tsx" | "js"): Bun.Transpiler {
  const existing = transpilers.get(loader);
  if (existing !== undefined) return existing;
  const created = new Bun.Transpiler({ loader });
  transpilers.set(loader, created);
  return created;
}

function isCodeFile(file: string): boolean {
  return CODE_EXTENSIONS.some((extension) => file.endsWith(extension));
}

function isBareSpecifier(path: string): boolean {
  return !path.startsWith(".") && !path.startsWith("/");
}

function isBuiltin(specifier: string): boolean {
  return specifier.startsWith("node:") || specifier.startsWith("bun:");
}

function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@")
    ? `${parts[0]}/${parts[1]}`
    : (parts[0] ?? "");
}

async function exists(path: string): Promise<boolean> {
  return Bun.file(path).exists();
}

/**
 * Resolve like TypeScript's ESM output: `.js` specifiers may target `.ts`/`.tsx`, extensionless
 * specifiers may hit a sibling file or an `index`, and data assets (`.toml`) resolve exactly.
 */
async function resolveSpecifier(
  fromFile: string,
  specifier: string,
): Promise<string | null> {
  const base = resolve(dirname(fromFile), specifier);
  const candidates: string[] = [];
  if (base.endsWith(".js")) {
    const stem = base.slice(0, -".js".length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, base);
  } else if (
    CODE_EXTENSIONS.some((extension) => base.endsWith(extension)) ||
    base.endsWith(".toml")
  ) {
    candidates.push(base);
  } else {
    candidates.push(
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
      `${base}/index.js`,
    );
  }
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  return null;
}

async function scanRuntimeImports(file: string): Promise<FoundImport[]> {
  const relativePath = relative(SRC_ROOT, file);
  const text = await Bun.file(file).text();
  const transpiler = transpilerFor(loaderFor(relativePath));
  const imports = [
    ...transpiler.scan(text).imports,
    ...transpiler.scanImports(text),
  ];
  const seen = new Set<string>();
  const found: FoundImport[] = [];
  for (const imported of imports) {
    const key = `${imported.kind}\0${imported.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({
      file: relativePath,
      path: imported.path,
      kind: imported.kind,
    });
  }
  return found;
}

/** Every module specifier in the file, including type-only and import-type edges. */
function scanTypeSpecifiers(file: string, text: string): string[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier !== undefined && ts.isStringLiteralLike(specifier)) {
        specifiers.push(specifier.text);
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const expression = node.moduleReference.expression;
      if (ts.isStringLiteralLike(expression)) specifiers.push(expression.text);
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (
        ts.isLiteralTypeNode(argument) &&
        ts.isStringLiteralLike(argument.literal)
      ) {
        specifiers.push(argument.literal.text);
      }
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const argument = node.arguments[0];
      if (argument !== undefined && ts.isStringLiteralLike(argument)) {
        specifiers.push(argument.text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(source);
  return specifiers;
}

/** Follow the runtime graph from `src/index.ts`; data assets are recorded, not traversed. */
async function scanPackageGraph(): Promise<PackageGraph> {
  const files = new Set<string>();
  const assets = new Map<string, string[]>();
  const bare = new Map<string, FoundImport[]>();
  const unresolved: FoundImport[] = [];
  const queue: string[] = [ENTRY];

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (files.has(file)) continue;
    files.add(file);

    for (const imported of await scanRuntimeImports(file)) {
      if (isBareSpecifier(imported.path)) {
        const list = bare.get(imported.path) ?? [];
        list.push(imported);
        bare.set(imported.path, list);
        continue;
      }
      const target = await resolveSpecifier(file, imported.path);
      if (target === null) {
        unresolved.push(imported);
        continue;
      }
      if (isCodeFile(target)) {
        queue.push(target);
      } else {
        const importers = assets.get(target) ?? [];
        importers.push(imported.file);
        assets.set(target, importers);
      }
    }
  }

  return { files: [...files], assets, bare, unresolved };
}

async function runtimeFiles(): Promise<string[]> {
  const files: string[] = [];
  const glob = new Bun.Glob("**/*.{ts,tsx,js}");
  for await (const file of glob.scan({ cwd: SRC_ROOT })) {
    if (file.endsWith(".d.ts")) continue;
    if (TEST_FILE.test(file)) continue;
    files.push(resolve(SRC_ROOT, file));
  }
  return files;
}

async function typeGraphFiles(): Promise<string[]> {
  const files: string[] = [];
  const glob = new Bun.Glob("**/*.{ts,tsx}");
  for await (const file of glob.scan({ cwd: SRC_ROOT })) {
    if (TEST_FILE.test(file)) continue;
    files.push(resolve(SRC_ROOT, file));
  }
  return files;
}

describe("packages/contracts publish boundary", () => {
  test("the runtime graph from index.ts resolves and has no dead modules", async () => {
    const graph = await scanPackageGraph();
    expect(graph.unresolved).toEqual([]);
    expect(
      [...graph.files].map((file) => relative(SRC_ROOT, file)).sort(),
    ).toEqual(
      (await runtimeFiles()).map((file) => relative(SRC_ROOT, file)).sort(),
    );
  });

  test("tokens.toml is the only data asset and is imported by the loader", async () => {
    const graph = await scanPackageGraph();
    expect(
      [...graph.assets].map(([asset, importers]) => [
        relative(SRC_ROOT, asset),
        importers,
      ]),
    ).toEqual([["tokens.toml", ["tokens.loader.js"]]]);
  });

  test("runtime bare imports are declared or built in", async () => {
    const graph = await scanPackageGraph();
    const pkg = (await Bun.file(PACKAGE_JSON).json()) as {
      dependencies?: Readonly<Record<string, string>>;
      peerDependencies?: Readonly<Record<string, string>>;
      optionalDependencies?: Readonly<Record<string, string>>;
    };
    const declared = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ]);
    const undeclared = [...graph.bare]
      .filter(([specifier]) => !isBuiltin(specifier))
      .filter(([specifier]) => !declared.has(packageName(specifier)))
      .map(([specifier, importers]) => ({ specifier, importers }));
    expect(undeclared).toEqual([]);
  });

  test("every module specifier in the type graph stays inside src/", async () => {
    const escapes: { file: string; path: string }[] = [];
    for (const file of await typeGraphFiles()) {
      const text = await Bun.file(file).text();
      for (const specifier of scanTypeSpecifiers(file, text)) {
        if (isBareSpecifier(specifier)) continue;
        const target = resolve(dirname(file), specifier);
        const rel = relative(SRC_ROOT, target);
        if (rel.startsWith("..") || isAbsolute(rel)) {
          escapes.push({ file: relative(SRC_ROOT, file), path: specifier });
        }
      }
    }
    expect(escapes).toEqual([]);
  });

  test("TypeScript sources never reference a .toml module", async () => {
    const offenders: { file: string; path: string }[] = [];
    for (const file of await typeGraphFiles()) {
      const text = await Bun.file(file).text();
      for (const specifier of scanTypeSpecifiers(file, text)) {
        if (specifier.endsWith(".toml")) {
          offenders.push({
            file: relative(SRC_ROOT, file),
            path: specifier,
          });
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the type graph covers every runtime edge", async () => {
    const missed: FoundImport[] = [];
    for (const file of await runtimeFiles()) {
      const text = await Bun.file(file).text();
      const specifiers = new Set(scanTypeSpecifiers(file, text));
      for (const imported of await scanRuntimeImports(file)) {
        // JSX transpilation synthesizes `react` edges that are not in the source.
        if (file.endsWith(".tsx") && imported.path.startsWith("react"))
          continue;
        if (!specifiers.has(imported.path)) missed.push(imported);
      }
    }
    expect(missed).toEqual([]);
  });

  test("every exports target exists under its condition root", async () => {
    interface ExportTarget {
      readonly types?: string;
      readonly bun?: string;
      readonly default?: string;
    }
    const pkg = (await Bun.file(PACKAGE_JSON).json()) as {
      main?: string;
      types?: string;
      exports?: Readonly<Record<string, ExportTarget | string>>;
    };
    const failures: {
      subpath: string;
      condition: string;
      target: string;
      reason: "missing" | "outside-root";
    }[] = [];

    const check = async (
      subpath: string,
      condition: "types" | "bun" | "default",
      target: string | undefined,
    ): Promise<void> => {
      if (target === undefined) return;
      const absolute = resolve(PACKAGE_DIR, target);
      if (!(await exists(absolute))) {
        failures.push({ subpath, condition, target, reason: "missing" });
        return;
      }
      const root = resolve(
        PACKAGE_DIR,
        condition === "default" ? "dist" : "src",
      );
      const rel = relative(root, absolute);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        failures.push({ subpath, condition, target, reason: "outside-root" });
      }
    };

    for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
      const conditions =
        typeof target === "string"
          ? { types: target, bun: target, default: target }
          : target;
      await check(subpath, "types", conditions.types);
      await check(subpath, "bun", conditions.bun);
      await check(subpath, "default", conditions.default);
    }
    await check("(main)", "default", pkg.main);
    await check("(types)", "types", pkg.types);

    expect(failures).toEqual([]);
  });

  test("the loader is typed for consumers and src/ is packaged", async () => {
    expect(await exists(resolve(SRC_ROOT, "tokens.loader.d.ts"))).toBe(true);
    const pkg = (await Bun.file(PACKAGE_JSON).json()) as {
      files?: readonly string[];
    };
    expect(pkg.files).toEqual(
      expect.arrayContaining([expect.stringMatching(/^src(?:\/\*\*)?$/)]),
    );
    expect(pkg.files).toContain("dist");
  });
});
