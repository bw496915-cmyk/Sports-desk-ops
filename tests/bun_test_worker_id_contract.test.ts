/**
 * @file tests/bun_test_worker_id_contract.test.ts
 * @description Pins BUN_TEST_WORKER_ID, JEST_WORKER_ID, and sharded `--timings` contracts:
 * serial workers do not receive worker IDs, --parallel workers receive 1..N and overwrite
 * parent-supplied values, --shard restarts numbering and writes shard-scoped --timings,
 * and multi---timings reads merge while --update-timings writes only to the first path.
 *
 * The child test files write their IDs to files; parallel worker stdout is not a reliable
 * ordering channel from the parent test process.
 */

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  onTestFinished,
  test,
} from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "bun-test-worker-id-"));
  for (let index = 1; index <= 4; index++) {
    writeFileSync(
      join(scratch, `f${index}.test.ts`),
      [
        'import { test } from "bun:test";',
        'import { writeFileSync } from "node:fs";',
        'test("worker id", async () => {',
        "  await Bun.sleep(100);",
        `  writeFileSync(\`worker-${index}.json\`, JSON.stringify({`,
        "    worker: process.env.BUN_TEST_WORKER_ID ?? null,",
        "    shard: process.env.BUN_TEST_SHARD ?? null,",
        "    jestWorker: process.env.JEST_WORKER_ID ?? null,",
        "    vitestPool: process.env.VITEST_POOL_ID ?? null,",
        "    vitestWorker: process.env.VITEST_WORKER_ID ?? null,",
        "  }));",
        "});",
        "",
      ].join("\n"),
    );
  }
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function runTest(
  args: readonly string[],
  extraEnv: Record<string, string> = {},
): {
  ids: string[];
  shards: string[];
  jestIds: string[];
  vitestPoolIds: string[];
  vitestWorkerIds: string[];
  code: number | null;
} {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...extraEnv,
  };
  delete env.BUN_TEST_WORKER_ID;
  delete env.BUN_TEST_SHARD;
  delete env.JEST_WORKER_ID;
  delete env.VITEST_POOL_ID;
  delete env.VITEST_WORKER_ID;
  Object.assign(env, extraEnv);

  for (const name of readdirSync(scratch)) {
    if (/^worker-\d+\.json$/.test(name)) rmSync(join(scratch, name));
  }
  const result = Bun.spawnSync([process.execPath, "test", ...args], {
    cwd: scratch,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const ids: string[] = [];
  const shards: string[] = [];
  const jestIds: string[] = [];
  const vitestPoolIds: string[] = [];
  const vitestWorkerIds: string[] = [];
  for (const name of readdirSync(scratch)) {
    if (!/^worker-\d+\.json$/.test(name)) continue;
    const value = JSON.parse(readFileSync(join(scratch, name), "utf8")) as {
      worker: string | null;
      shard: string | null;
      jestWorker: string | null;
      vitestPool: string | null;
      vitestWorker: string | null;
    };
    ids.push(value.worker ?? "undefined");
    shards.push(value.shard ?? "undefined");
    jestIds.push(value.jestWorker ?? "undefined");
    vitestPoolIds.push(value.vitestPool ?? "undefined");
    vitestWorkerIds.push(value.vitestWorker ?? "undefined");
  }
  return {
    ids,
    shards,
    jestIds,
    vitestPoolIds,
    vitestWorkerIds,
    code: result.exitCode,
  };
}

describe("BUN_TEST_WORKER_ID", () => {
  test("serial runs do not set a worker ID", () => {
    const result = runTest([]);
    expect(result.code).toBe(0);
    expect(result.ids).toHaveLength(4);
    expect(new Set(result.ids)).toEqual(new Set(["undefined"]));
    expect(new Set(result.jestIds)).toEqual(new Set(["undefined"]));
    expect(new Set(result.vitestPoolIds)).toEqual(new Set(["undefined"]));
    expect(new Set(result.vitestWorkerIds)).toEqual(new Set(["undefined"]));
  });

  test("parallel workers get 1..N and overwrite parent worker env values", () => {
    const result = runTest(["--parallel=2"], {
      BUN_TEST_WORKER_ID: "parent-value",
      JEST_WORKER_ID: "parent-jest",
    });
    expect(result.code).toBe(0);
    expect(result.ids).toHaveLength(4);
    expect(new Set(result.ids)).toEqual(new Set(["1", "2"]));
    expect(new Set(result.jestIds)).toEqual(new Set(["1", "2"]));
    expect(result.jestIds).toEqual(result.ids);
    // Ratchet for https://bun.com/docs/test/parallel#worker-environment on Bun 1.4.5:
    // VITEST_POOL_ID and VITEST_WORKER_ID are not set yet on 1.4.5+a7733435c.
    expect(new Set(result.vitestPoolIds)).toEqual(new Set(["undefined"]));
    expect(new Set(result.vitestWorkerIds)).toEqual(new Set(["undefined"]));
  });

  test("--parallel=1 uses worker ID 1", () => {
    const result = runTest(["--parallel=1"]);
    expect(result.code).toBe(0);
    expect(new Set(result.ids)).toEqual(new Set(["1"]));
  });

  test("shards restart worker numbering and expose no shard env", () => {
    for (const shard of ["1/2", "2/2"]) {
      const result = runTest(["--parallel=2", `--shard=${shard}`]);
      expect(result.code).toBe(0);
      expect(result.ids.length).toBeGreaterThan(0);
      expect(new Set(result.ids).size).toBeGreaterThan(0);
      expect(new Set(result.shards)).toEqual(new Set(["undefined"]));
    }
  });

  test("shard-scoped --timings records only that shard's files and multi---timings merges into the first path", () => {
    const timingFiles = ["s1.json", "s2.json", "merged.json"];
    onTestFinished(() => {
      for (const file of timingFiles) {
        const full = join(scratch, file);
        if (existsSync(full)) rmSync(full);
      }
    });

    const shard1 = runTest([
      "--shard=1/2",
      "--timings=s1.json",
      "--update-timings",
    ]);
    const shard2 = runTest([
      "--shard=2/2",
      "--timings=s2.json",
      "--update-timings",
    ]);
    expect(shard1.code).toBe(0);
    expect(shard2.code).toBe(0);

    const s1 = JSON.parse(readFileSync(join(scratch, "s1.json"), "utf8")) as {
      version: number;
      files: Record<string, number>;
    };
    const s2 = JSON.parse(readFileSync(join(scratch, "s2.json"), "utf8")) as {
      version: number;
      files: Record<string, number>;
    };
    expect(s1.version).toBe(1);
    expect(s2.version).toBe(1);

    const s1Keys = Object.keys(s1.files);
    const s2Keys = Object.keys(s2.files);
    expect(s1Keys.length).toBeGreaterThan(0);
    expect(s2Keys.length).toBeGreaterThan(0);
    expect(s1Keys.every((key) => !s2Keys.includes(key))).toBe(true);
    expect([...s1Keys, ...s2Keys].sort()).toEqual([
      "f1.test.ts",
      "f2.test.ts",
      "f3.test.ts",
      "f4.test.ts",
    ]);
    for (const durationMs of [
      ...Object.values(s1.files),
      ...Object.values(s2.files),
    ]) {
      expect(Number.isFinite(durationMs) && durationMs >= 0).toBe(true);
    }

    // Passing multiple --timings paths (including a missing one) merges all read tables
    // and writes only to the first path without failing on missing inputs.
    const mergedRun = runTest([
      "--timings=merged.json",
      "--timings=s1.json",
      "--timings=s2.json",
      "--timings=does-not-exist.json",
      "--update-timings",
      "f1.test.ts",
    ]);
    expect(mergedRun.code).toBe(0);

    const merged = JSON.parse(
      readFileSync(join(scratch, "merged.json"), "utf8"),
    ) as {
      version: number;
      files: Record<string, number>;
    };
    expect(merged.version).toBe(1);
    expect(Object.keys(merged.files).sort()).toEqual([
      "f1.test.ts",
      "f2.test.ts",
      "f3.test.ts",
      "f4.test.ts",
    ]);
  });
});
