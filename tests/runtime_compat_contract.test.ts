import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as ts from "typescript";

/**
 * Guard rails for the runtime-compatibility notes that touch this repo.
 *
 * Measured on Bun 1.4.4:
 * - the isolated linker is the default for new monorepos and `bun.lock`
 *   records `configVersion: 1`; existing lockfiles keep the hoisted linker, and
 *   `linker` stays a machine-owned key (AGENTS.md, lib/pm_policy.ts);
 * - `res.writeHeader()` is gone from Node 26 — `writeHead()` is the API.
 *
 * The writeHeader ban is a call-expression check. A function declaration or a
 * free call of a local helper (the shape that broke PR #812) is not the removed
 * HTTP method. Hard-coded Node-API module versions are not scanned: the tree
 * has no addon selector, and a whole-tree substring for that token matched
 * comments and this test.
 */

const ROOT = process.cwd();
const SKIP_PREFIXES = [
  ".agents/",
  ".worktrees/",
  "dist/",
  "node_modules/",
  "scratch/",
  "Scratch/",
  "tests/fixtures/",
  "verification/",
];
const SELF = "tests/runtime_compat_contract.test.ts";

interface BunLock {
  readonly lockfileVersion?: number;
  readonly configVersion?: number;
}

export interface WriteHeaderCall {
  readonly line: number;
  readonly excerpt: string;
}

function scriptKind(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (
    filePath.endsWith(".js") ||
    filePath.endsWith(".mjs") ||
    filePath.endsWith(".cjs")
  ) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function isWriteHeaderCallee(expr: ts.Expression): boolean {
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text === "writeHeader";
  }
  if (
    ts.isElementAccessExpression(expr) &&
    ts.isStringLiteralLike(expr.argumentExpression)
  ) {
    return expr.argumentExpression.text === "writeHeader";
  }
  return false;
}

/**
 * Member calls of the removed Node HTTP method: `res.writeHeader(...)` and
 * `res["writeHeader"](...)`. Function declarations and free calls
 * (`writeHeader(...)`) are local helpers and are ignored.
 */
export function findRemovedWriteHeaderCalls(
  source: string,
  filePath: string,
): WriteHeaderCall[] {
  if (!source.includes("writeHeader")) return [];
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(filePath),
  );
  const hits: WriteHeaderCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isWriteHeaderCallee(node.expression)) {
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push({
        line: pos.line + 1,
        excerpt: node.getText(sf).replace(/\s+/g, " ").slice(0, 160),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("runtime compatibility contracts", () => {
  test("bun.lock records configVersion 1 and the project does not pin the machine-owned linker", () => {
    // bun.lock is JSONC: trailing commas are legal there, so JSON.parse is not.
    const parsed = Bun.JSON5.parse(
      readFileSync(resolve(ROOT, "bun.lock"), "utf8"),
    ) as BunLock;
    expect(parsed.configVersion).toBe(1);
    expect(parsed.lockfileVersion).toBeGreaterThanOrEqual(2);

    const bunfig = Bun.TOML.parse(
      readFileSync(resolve(ROOT, "bunfig.toml"), "utf8"),
    ) as Record<string, unknown>;
    // `linker` is machine-owned (lib/pm_policy.ts); a project pin would silently
    // override the default isolated linker and must fail here.
    const install = bunfig["install"];
    const pinned =
      "linker" in bunfig ||
      (typeof install === "object" &&
        install !== null &&
        "linker" in (install as Record<string, unknown>));
    expect(pinned).toBe(false);
  });

  test("writeHeader member calls are the removed HTTP API; declarations and free helpers are not", () => {
    const helper = `
      function writeHeader(view: DataView, offset: number): void {
        view.setUint8(offset, 1);
      }
      writeHeader(new DataView(new ArrayBuffer(8)), 0);
    `;
    expect(findRemovedWriteHeaderCalls(helper, "helper.ts")).toEqual([]);

    const removed = `
      function respond(res: { writeHeader(code: number): void }): void {
        res.writeHeader(200);
        res["writeHeader"](204);
      }
    `;
    const hits = findRemovedWriteHeaderCalls(removed, "http.ts");
    expect(hits.map((hit) => hit.excerpt)).toEqual([
      "res.writeHeader(200)",
      'res["writeHeader"](204)',
    ]);
  });

  test("no tracked source calls the removed writeHeader HTTP method", async () => {
    const sources = await trackedSources();
    expect(sources.length).toBeGreaterThan(100);

    const offenders: string[] = [];
    for (const file of sources) {
      const text = await Bun.file(resolve(ROOT, file)).text();
      const hits = findRemovedWriteHeaderCalls(text, file);
      for (const hit of hits) {
        offenders.push(`${file}:${hit.line} ${hit.excerpt}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("deploy_docs.sh loads credentials explicitly, because --bun no longer reads .env", () => {
    const script = readFileSync(
      resolve(ROOT, "scripts/deploy/deploy_docs.sh"),
      "utf8",
    );
    expect(script).toContain("cloudflare.env");
    expect(script).toContain("pages.env");
  });
});

async function trackedSources(): Promise<string[]> {
  const listed = Bun.spawnSync(["git", "ls-files", "*.ts", "*.tsx", "*.js"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(listed.exitCode).toBe(0);
  return listed.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim())
    .filter((file) => file !== "" && file !== SELF)
    .filter((file) => !SKIP_PREFIXES.some((prefix) => file.startsWith(prefix)));
}
