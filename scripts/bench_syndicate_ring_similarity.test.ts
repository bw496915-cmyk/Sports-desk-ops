import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/** Smoke gate for the syndicate ring-similarity microbenchmark script. */
describe("bench_syndicate_ring_similarity", () => {
  test("runs to completion and prints the benchmark table", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "bench_syndicate_ring_similarity.ts"),
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("MICROBENCHMARK");
  });
});
