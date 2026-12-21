import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/** The guard registry generator's --check mode must find artifacts current. */
describe("gen_guard_registry", () => {
  test("--check exits 0 when artifacts match the merged model", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "gen_guard_registry.ts"),
        "--check",
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(result.exitCode).toBe(0);
  });
});
