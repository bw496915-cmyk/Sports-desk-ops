import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/** The Blob hydration probe passes against the pinned Bun runtime. */
describe("probe-blob", () => {
  test("all probe cases match the pin", () => {
    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "probe-blob.ts")],
      { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("cases match the 1.4.5 pin");
  });
});
