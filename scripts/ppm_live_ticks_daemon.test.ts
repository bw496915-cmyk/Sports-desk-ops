import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/** The PPM live-ticks daemon documents its CLI and exits cleanly on --help. */
describe("ppm_live_ticks_daemon", () => {
  test("--help exits 0 and prints usage", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "ppm_live_ticks_daemon.ts"),
        "--help",
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("Usage:");
  });
});
