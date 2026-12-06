/**
 * @file tests/bun_recorder_cli.test.ts
 * @description Pins the operator-facing CLI of the Bun snapshot/recorder scripts: `--help` is
 * non-interactive and example-led, invalid values fail fast with exit 2, and `--dry-run` never
 * mutates the recorded XML snapshot.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function run(
  script: string,
  args: readonly string[],
): { exitCode: number | null; output: string } {
  const result = Bun.spawnSync(
    [process.execPath, join(ROOT, "scripts", script), ...args],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
  );
  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
  };
}

describe("Bun recorder CLIs", () => {
  for (const script of [
    "reconcile_bun_rss_versions.ts",
    "record_bun_rss_snapshot.ts",
    "record_bun_xml_snapshot.ts",
  ]) {
    test(`${script} --help is non-interactive and example-led`, () => {
      const result = run(script, ["--help"]);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("Usage:");
      expect(result.output).toContain("Examples:");
    });
  }

  test("the RSS recorder rejects a bad date with an example", () => {
    const result = run("record_bun_rss_snapshot.ts", ["--date", "2026-13-40"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("--date must be YYYY-MM-DD");
    expect(result.output).toContain("Example:");
  });

  test("the RSS recorder rejects a flag without a value", () => {
    const result = run("record_bun_rss_snapshot.ts", ["--date"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("--date needs a value");
  });

  test("the RSS recorder rejects a non-http URL", () => {
    const result = run("record_bun_rss_snapshot.ts", [
      "--url",
      "ftp://example.com/rss.xml",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("--url must be http(s)");
  });

  test("the RSS recorder refuses to replace a dated snapshot without --force", () => {
    const result = run("record_bun_rss_snapshot.ts", ["--date", "2026-12-06"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("pass --force to replace");
  });

  test("the reconciler requires both inputs and shows the invocation", () => {
    const result = run("reconcile_bun_rss_versions.ts", []);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("--rss and --releases are required");
    expect(result.output).toContain("Examples:");
  });

  test("the XML recorder --dry-run does not write the snapshot", () => {
    const path = join(ROOT, "bench/snapshots/bun-xml-window-parse.json");
    const before = readFileSync(path, "utf8");
    const result = run("record_bun_xml_snapshot.ts", ["--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("would record");
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});
