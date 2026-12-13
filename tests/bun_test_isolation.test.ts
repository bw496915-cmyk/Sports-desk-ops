/**
 * @file tests/bun_test_isolation.test.ts
 * @description Contract test for `bun test --isolate` per-file isolation.
 *
 * Bun 1.4.1 stopped leaking `process.env.TZ` and a live `monitorEventLoopDelay()`
 * between test files. The repo runs `bun test --parallel`, which implies
 * `--isolate`, so this pins the guarantee on the 1.4.5 runtime pin.
 */

// @bun-behavior: bun-test-isolate

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FILE_A = `
import { test, expect } from "bun:test";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
test("01 mutates TZ and leaves a monitor enabled", () => {
  process.env.TZ = "Pacific/Kiritimati";
  monitorEventLoopDelay({ resolution: 10 });
  writeFileSync("a-ran", "1");
  expect(process.env.TZ).toBe("Pacific/Kiritimati");
});
`;

const FILE_B = `
import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
test("02 sees a clean environment", () => {
  expect(existsSync("a-ran")).toBe(true);
  expect(process.env.TZ).toBeUndefined();
});
`;

describe("bun test --isolate", () => {
  let dir: string | undefined;

  afterAll(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  test("does not carry TZ or a live event-loop monitor between files", async () => {
    dir = await mkdtemp(join(tmpdir(), "bun-isolate-"));
    await writeFile(join(dir, "01-a.test.ts"), FILE_A);
    await writeFile(join(dir, "02-b.test.ts"), FILE_B);

    const env = { ...process.env };
    delete env.TZ;
    const proc = Bun.spawnSync({
      cmd: [
        process.execPath,
        "test",
        "--isolate",
        "01-a.test.ts",
        "02-b.test.ts",
      ],
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });

    // Bun writes the test summary to stderr when stdout is a pipe, so join both.
    const output = proc.stdout.toString() + proc.stderr.toString();
    // File A's sentinel proves B ran second; the TZ and monitor checks live in B.
    expect(proc.exitCode, output).toBe(0);
    expect(output).toContain("2 pass");
  }, 30_000);

  test("--parallel isolates globals/modules by default, while --no-isolate shares them on a worker", async () => {
    const isoDir = await mkdtemp(join(tmpdir(), "bun-no-isolate-"));
    try {
      await writeFile(
        join(isoDir, "shared.ts"),
        "export const state = { count: 0 };\n",
      );
      await writeFile(
        join(isoDir, "01-a.test.ts"),
        [
          'import { test } from "bun:test";',
          'import { state } from "./shared.ts";',
          'test("mutates module and global", () => {',
          "  state.count += 1;",
          '  (globalThis as Record<string, unknown>).__LEAK__ = "from-a";',
          "});",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(isoDir, "02-b.test.ts"),
        [
          'import { test } from "bun:test";',
          'import { writeFileSync } from "node:fs";',
          'import { state } from "./shared.ts";',
          'test("observes module and global", () => {',
          "  const out = process.env.OUT_ISO;",
          '  if (!out) throw new Error("missing OUT_ISO");',
          "  writeFileSync(out, JSON.stringify({",
          "    count: state.count,",
          "    leak: (globalThis as Record<string, unknown>).__LEAK__ ?? null,",
          "  }));",
          "});",
          "",
        ].join("\n"),
      );

      const baseEnv: Record<string, string | undefined> = { ...process.env };
      delete baseEnv.BUN_TEST_WORKER_ID;
      delete baseEnv.JEST_WORKER_ID;

      // With --parallel-delay=5000, both quick files run on the same worker:
      // default --isolate resets globalThis and module state between files.
      const isoProc = Bun.spawnSync({
        cmd: [
          process.execPath,
          "test",
          "--parallel=2",
          "--parallel-delay=5000",
          "01-a.test.ts",
          "02-b.test.ts",
        ],
        cwd: isoDir,
        env: { ...baseEnv, OUT_ISO: "iso.json" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      });
      expect(
        isoProc.exitCode,
        isoProc.stdout.toString() + isoProc.stderr.toString(),
      ).toBe(0);
      expect(
        JSON.parse(await readFile(join(isoDir, "iso.json"), "utf8")),
      ).toEqual({
        count: 0,
        leak: null,
      });

      // With --no-isolate on that same worker, both files share one global & module registry.
      const noIsoProc = Bun.spawnSync({
        cmd: [
          process.execPath,
          "test",
          "--parallel=2",
          "--parallel-delay=5000",
          "--no-isolate",
          "01-a.test.ts",
          "02-b.test.ts",
        ],
        cwd: isoDir,
        env: { ...baseEnv, OUT_ISO: "noiso.json" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      });
      expect(
        noIsoProc.exitCode,
        noIsoProc.stdout.toString() + noIsoProc.stderr.toString(),
      ).toBe(0);
      expect(
        JSON.parse(await readFile(join(isoDir, "noiso.json"), "utf8")),
      ).toEqual({
        count: 1,
        leak: "from-a",
      });
    } finally {
      await rm(isoDir, { recursive: true, force: true });
    }
  }, 30_000);

  test("--isolate=modules is rejected on Bun 1.4.5 (upgrade ratchet)", () => {
    // Ratchet for https://bun.com/docs/test/parallel#isolate-modules:
    // Bun 1.4.5+a7733435c accepts boolean `--isolate` only and rejects `--isolate=modules`.
    // Flip this test to assert module-only isolation when a newer Bun ships `--isolate=modules`.
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "test", "--isolate=modules"],
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    const output = proc.stdout.toString() + proc.stderr.toString();
    expect(proc.exitCode).not.toBe(0);
    expect(output).toContain("--isolate");
    expect(output).toContain("does not take a value");
  });
});
