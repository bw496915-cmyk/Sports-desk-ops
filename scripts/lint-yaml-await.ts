#!/usr/bin/env bun
/**
 * @file scripts/lint-yaml-await.ts
 * @description Flags an un-awaited async file-method call passed straight into `YAML.parse`.
 *
 * Why this lint exists and the file-backed-Blob lint does not:
 *
 * - A file-backed `Bun.file()` handle (including `slice(0)` and `new Blob([handle])`) is refused
 *   by `Bun.TOML/YAML/XML/JSON5.parse` with `TypeError`, code `ERR_INVALID_ARG_TYPE`,
 *   `"File blob cannot be used here"`. A missing path lands there too, before IO. The runtime
 *   message already names the fix, and wrapped blobs are syntactically opaque (a `new Blob([handle])`
 *   looks exactly like `new Blob([bytes])`), so a static detector would be unsound.
 * - `Bun.JSONC.parse` / `Bun.JSONL.parse` do NOT run that guard: they stringify the handle to
 *   `"[object Blob]"` and throw their own `SyntaxError`.
 * - Hydration is `await file.text()`, `await file.bytes()`, or `await file.arrayBuffer()`.
 *   `await file.json()` returns a plain object and `await file.blob()` keeps the lazy tag, so
 *   neither hydrates.
 * - But `YAML.parse(file.text())` without `await` is silent: `String(Promise)` is
 *   `"[object Promise]"`, which parses as the plausible-looking value `["object Promise"]`.
 *   TOML/XML/JSON5 fail loudly on the same mistake; only YAML needs a lint.
 *
 * The check is exact at the syntax level: the argument is a `CallExpression` whose callee is a
 * property access in `{text, bytes, json, arrayBuffer, blob}` and is not wrapped in `await`.
 * No taint tracking, no cross-line bindings. Deliberately parsing the literal string
 * `"[object Promise]"` is the only false positive.
 */

import ts from "typescript-legacy";
import { join, relative } from "node:path";

import { listSourceFiles } from "../lib/source_files.ts";

const ROOT = join(import.meta.dir, "..");

/** Async `Blob`/`BunFile` methods: all return a Promise when not awaited. */
const ASYNC_FILE_METHODS: ReadonlySet<string> = new Set([
  "text",
  "bytes",
  "json",
  "arrayBuffer",
  "blob",
]);

export interface YamlAwaitViolation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly method: string;
  readonly snippet: string;
}

function unparenthesize(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

/** `YAML.parse(...)` or `Bun.YAML.parse(...)`. */
function isYamlParseCall(node: ts.CallExpression): boolean {
  const callee = unparenthesize(node.expression);
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "parse") {
    return false;
  }
  const owner = unparenthesize(callee.expression);
  if (ts.isIdentifier(owner)) return owner.text === "YAML";
  if (ts.isPropertyAccessExpression(owner) && owner.name.text === "YAML") {
    const root = unparenthesize(owner.expression);
    return ts.isIdentifier(root) && root.text === "Bun";
  }
  return false;
}

function asyncMethodOf(node: ts.Expression): string | undefined {
  const expr = unparenthesize(node);
  if (!ts.isCallExpression(expr)) return undefined;
  const callee = unparenthesize(expr.expression);
  if (!ts.isPropertyAccessExpression(callee)) return undefined;
  const method = callee.name.text;
  return ASYNC_FILE_METHODS.has(method) ? method : undefined;
}

/** Violations in one source text, without touching the filesystem. */
export function findYamlAwaitViolations(
  sourceText: string,
  file: string,
): YamlAwaitViolation[] {
  const sourceFile = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const violations: YamlAwaitViolation[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isYamlParseCall(node)) {
      const argument = node.arguments[0];
      if (argument !== undefined) {
        const unwrapped = unparenthesize(argument);
        const method = ts.isAwaitExpression(unwrapped)
          ? undefined
          : asyncMethodOf(unwrapped);
        if (method !== undefined) {
          const start = unwrapped.getStart(sourceFile);
          const { line, character } =
            sourceFile.getLineAndCharacterOfPosition(start);
          violations.push({
            file,
            line: line + 1,
            column: character + 1,
            method,
            snippet: sourceText
              .slice(start, unwrapped.getEnd())
              .split("\n")[0]!
              .slice(0, 120),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

/** Every tracked source file under `root`. */
export async function lintYamlAwait(
  root: string,
): Promise<YamlAwaitViolation[]> {
  const files = await listSourceFiles(root, ["ts", "tsx", "mts", "cts"]);
  const violations: YamlAwaitViolation[] = [];
  for (const file of files) {
    const text = await Bun.file(join(root, file)).text();
    violations.push(
      ...findYamlAwaitViolations(text, relative(root, join(root, file))),
    );
  }
  return violations;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const verbose = argv.includes("--verbose");
  const explicit = argv.filter((argument) => !argument.startsWith("--"));

  const violations =
    explicit.length > 0
      ? (
          await Promise.all(
            explicit.map(async (file) =>
              findYamlAwaitViolations(await Bun.file(file).text(), file),
            ),
          )
        ).flat()
      : await lintYamlAwait(ROOT);

  if (verbose) {
    console.log(
      `lint-yaml-await: ${violations.length} un-awaited hydration call(s) in YAML.parse`,
    );
  }
  for (const violation of violations) {
    console.log(
      `${violation.file}:${violation.line}:${violation.column}: ` +
        `YAML.parse(${violation.method}(...)) is un-awaited; ` +
        `await it (text()/bytes()/arrayBuffer() hydrate, json()/blob() do not). ` +
        `Runtime value: ["object Promise"]. At: ${violation.snippet}`,
    );
  }
  if (violations.length > 0) process.exit(1);

  console.log("lint-yaml-await: no un-awaited hydration calls into YAML.parse");
}
