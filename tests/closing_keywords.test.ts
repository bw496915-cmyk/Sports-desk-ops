import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ClosingKeywords } from "../lib/closing_keywords.ts";

describe("ClosingKeywords.find", () => {
  test("pairs a keyword with a reference across negation, fences, and GH- links", () => {
    expect(ClosingKeywords.find("This does not close #12")).toHaveLength(1);
    expect(ClosingKeywords.find("```\nFixes #3\n```")).toHaveLength(1);
    expect(ClosingKeywords.find("resolved by GH-248")[0]?.reference).toBe(
      "GH-248",
    );
    expect(
      ClosingKeywords.find(
        "resolve https://github.com/bw496915-cmyk/Sports-desk-ops/issues/89",
      )[0]?.keyword.toLowerCase(),
    ).toBe("resolve");
  });

  test("ignores a keyword with no reference, a reference with no keyword, and a blank-line gap", () => {
    expect(ClosingKeywords.find("fix the parser")).toEqual([]);
    expect(ClosingKeywords.find("tracked as #12")).toEqual([]);
    expect(ClosingKeywords.find("closed the file\n\nsee #12")).toEqual([]);
    expect(
      ClosingKeywords.find("the reference #12 comes before we close it"),
    ).toEqual([]);
  });

  test("the last keyword in a list still reaches the reference", () => {
    const text =
      "close, closes, closed, fix, fixes, fixed, resolve, resolves, resolved followed by #248";
    const hits = ClosingKeywords.find(text);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((hit) => hit.reference === "#248")).toBe(true);
  });
});

describe("agent-facing text", () => {
  const files = [
    "AGENTS.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
    "CONTRIBUTING.md",
  ];

  test("orientation docs do not pair a closing keyword with an issue reference", () => {
    const failures: string[] = [];
    for (const file of files) {
      const hits = ClosingKeywords.find(readFileSync(resolve(file), "utf8"));
      for (const hit of hits) {
        failures.push(`${file}:${hit.line}: ${hit.keyword} ${hit.reference}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

test("check:closing-keywords exits 0 on this checkout", () => {
  const run = Bun.spawnSync(
    ["bun", "run", "bin/check-closing-keywords.ts", "--no-commits"],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString()).toContain("no closing-keyword references");
});
