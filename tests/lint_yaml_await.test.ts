/**
 * @file tests/lint_yaml_await.test.ts
 * @description Contract for `scripts/lint-yaml-await.ts`: only an un-awaited async file-method
 * call passed straight into YAML.parse is a finding.
 */

import { describe, expect, test } from "bun:test";
import { findYamlAwaitViolations } from "../scripts/lint-yaml-await.ts";

const lint = (source: string) => findYamlAwaitViolations(source, "probe.ts");

describe("lint-yaml-await", () => {
  test("flags un-awaited hydration calls into YAML.parse", () => {
    for (const [source, method] of [
      ["YAML.parse(file.text());", "text"],
      ["Bun.YAML.parse(file.bytes());", "bytes"],
      ["YAML.parse(file.json());", "json"],
      ["Bun.YAML.parse(file.arrayBuffer());", "arrayBuffer"],
      ["YAML.parse(file.blob());", "blob"],
      ["YAML.parse((file.text()));", "text"],
    ] as const) {
      const violations = lint(source);
      expect(violations, source).toHaveLength(1);
      expect(violations[0]?.method).toBe(method);
      expect(violations[0]?.line).toBe(1);
    }
  });

  test("accepts awaited hydration and plain values", () => {
    for (const source of [
      "YAML.parse(await file.text());",
      "Bun.YAML.parse(await file.bytes());",
      "YAML.parse(await file.arrayBuffer());",
      "YAML.parse(text);",
      "YAML.parse(fileText);",
      "YAML.parse(String(file.text()));",
      "YAML.parse(file.text().then(String));",
    ]) {
      expect(lint(source), source).toEqual([]);
    }
  });

  test("leaves other parsers alone", () => {
    expect(lint("TOML.parse(file.text());")).toEqual([]);
    expect(lint("XML.parse(file.text());")).toEqual([]);
    expect(lint("JSON5.parse(file.text());")).toEqual([]);
    expect(lint("other.parse(file.text());")).toEqual([]);
  });

  test("reports the source position", () => {
    const violations = lint("const x = 1;\nYAML.parse(file.text());\n");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(2);
    expect(violations[0]?.column).toBeGreaterThan(11);
    expect(violations[0]?.snippet).toBe("file.text()");
  });
});
