import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { LINK_EVIDENCE_TYPES } from "../lib/f402_analyze_config.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

const EXCLUDED_POLICY_TESTS = new Set([
  "tests/f402_link_evidence_coverage_policy.test.ts",
  "tests/f402_evidence_type_policy.test.ts",
]);

function collectStringLiterals(source: string, filePath: string): Set<string> {
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const literals = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      literals.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return literals;
}

describe("f402 link evidence test coverage policy", () => {
  test("every LINK_EVIDENCE_TYPES entry is referenced as a string literal in at least one f402 test file", () => {
    const proc = Bun.spawnSync(["git", "ls-files", "tests/"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);

    const testFiles = new TextDecoder()
      .decode(proc.stdout)
      .split(/\r?\n/)
      .filter(
        (p) =>
          p.startsWith("tests/f402_") &&
          p.endsWith(".test.ts") &&
          !EXCLUDED_POLICY_TESTS.has(p),
      );

    // Also include untracked tests/f402_link_evidence_signals.test.ts during local pre-staging runs.
    const signalsRel = "tests/f402_link_evidence_signals.test.ts";
    if (
      existsSync(resolve(REPO_ROOT, signalsRel)) &&
      !testFiles.includes(signalsRel)
    ) {
      testFiles.push(signalsRel);
    }

    const referenced = new Set<string>();
    for (const rel of testFiles) {
      const abs = resolve(REPO_ROOT, rel);
      if (!existsSync(abs)) continue;
      const source = readFileSync(abs, "utf8");
      for (const lit of collectStringLiterals(source, rel)) {
        referenced.add(lit);
      }
    }

    const uncovered = LINK_EVIDENCE_TYPES.filter(
      (evidenceType) => !referenced.has(evidenceType),
    );
    expect(uncovered).toEqual([]);
  });
});
