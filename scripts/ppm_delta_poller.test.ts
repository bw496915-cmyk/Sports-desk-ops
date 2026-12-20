import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/** The PPM delta poller loads without side effects and documents itself. */
describe("ppm_delta_poller", () => {
  test("imports without connecting (main-guarded)", async () => {
    const mod: Record<string, unknown> = await import("./ppm_delta_poller.ts");
    expect(typeof mod).toBe("object");
  });

  test("--help exits 0 and prints usage", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "ppm_delta_poller.ts"),
        "--help",
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("--once");
  });
});
