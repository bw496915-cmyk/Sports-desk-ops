import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/** The operation classification report emits structured JSON under --json. */
describe("operation_classification", () => {
  test("--json prints counts and an unclassified list", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "operation_classification.ts"),
        "--json",
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout.toString()) as {
      counts: Record<string, number>;
      unclassified: string[];
    };
    expect(Object.keys(report.counts).length).toBeGreaterThan(0);
    expect(Array.isArray(report.unclassified)).toBe(true);
  });

  test("a bad flag exits 2", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "operation_classification.ts"),
        "--nope",
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(result.exitCode).toBe(2);
  });
});
