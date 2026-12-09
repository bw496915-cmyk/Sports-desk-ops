import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import {
  LINK_EVIDENCE_TYPES,
  type LinkEvidenceTypeName,
} from "../lib/f402_analyze_config.ts";
import type { EvidenceType } from "../lib/f402_analyze_link.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

type AssertEqual<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : never
  : never;

const EVIDENCE_TYPE_EQUALS_CONFIG_NAME: AssertEqual<
  EvidenceType,
  LinkEvidenceTypeName
> = true;

const EVIDENCE_TYPE_EQUALS_TUPLE_ELEMENT: AssertEqual<
  EvidenceType,
  (typeof LINK_EVIDENCE_TYPES)[number]
> = true;

function walkAst(node: ts.Node, visit: (current: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walkAst(child, visit));
}

describe("f402 link evidence-type single source of truth", () => {
  test("EvidenceType and LinkEvidenceTypeName are identical at type and runtime levels", () => {
    expect(EVIDENCE_TYPE_EQUALS_CONFIG_NAME).toBe(true);
    expect(EVIDENCE_TYPE_EQUALS_TUPLE_ELEMENT).toBe(true);

    const uniqueConfigTypes = new Set<string>(LINK_EVIDENCE_TYPES);
    expect(uniqueConfigTypes.size).toBe(LINK_EVIDENCE_TYPES.length);

    const linkSource = readFileSync(
      resolve(REPO_ROOT, "lib/f402_analyze_link.ts"),
      "utf8",
    );
    const sf = ts.createSourceFile(
      "lib/f402_analyze_link.ts",
      linkSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    const emittedTypes = new Set<string>();
    walkAst(sf, (node) => {
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "type" &&
        ts.isStringLiteral(node.initializer)
      ) {
        emittedTypes.add(node.initializer.text);
      }
    });

    expect([...emittedTypes].sort()).toEqual([...LINK_EVIDENCE_TYPES].sort());
  });

  test("lib/f402_analyze_link.ts derives EvidenceType from LINK_EVIDENCE_TYPES / LinkEvidenceTypeName instead of a duplicate union", () => {
    const linkSource = readFileSync(
      resolve(REPO_ROOT, "lib/f402_analyze_link.ts"),
      "utf8",
    );
    const sf = ts.createSourceFile(
      "lib/f402_analyze_link.ts",
      linkSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    let evidenceAlias: ts.TypeAliasDeclaration | undefined;
    walkAst(sf, (node) => {
      if (
        ts.isTypeAliasDeclaration(node) &&
        node.name.text === "EvidenceType"
      ) {
        evidenceAlias = node;
      }
    });

    expect(evidenceAlias).toBeDefined();
    expect(
      ts.isUnionTypeNode(evidenceAlias!.type),
      "EvidenceType must derive from LinkEvidenceTypeName / LINK_EVIDENCE_TYPES, not duplicate a string-literal union",
    ).toBe(false);
    const aliasText = evidenceAlias!.type.getText(sf).trim();
    expect(
      aliasText === "LinkEvidenceTypeName" ||
        aliasText === "(typeof LINK_EVIDENCE_TYPES)[number]",
      `Expected EvidenceType to alias LinkEvidenceTypeName or (typeof LINK_EVIDENCE_TYPES)[number], got: ${aliasText}`,
    ).toBe(true);
  });
});
