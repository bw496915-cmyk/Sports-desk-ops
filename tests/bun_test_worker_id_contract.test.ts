/**
 * @file tests/bun_test_worker_id_contract.test.ts
 * @description Pins which worker-id variables Bun 1.4.5 sets for `bun test`.
 * The database-name example keys off `BUN_TEST_WORKER_ID` only.
 */

// @bun-behavior: bun-test-worker-id

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEYS = [
  "BUN_TEST_WORKER_ID",
  "JEST_WORKER_ID",
  "VITEST_POOL_ID",
  "VITEST_WORKER_ID",
] as const;

interface ProbeRow {
  readonly where: "top" | "test";
  readonly file: string;
  readonly pid: number;
  readonly ppid: number;
  readonly env: Record<(typeof KEYS)[number], string | null>;
  readonly shard: string | null;
  /** Epoch ms when the test body began (test rows only). */
  readonly startedAt: number | null;
  /** Epoch ms when the test body ended (test rows only). */
  readonly endedAt: number | null;
}

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isProbeRow(value: unknown): value is ProbeRow {
  if (!isRecord(value)) return false;
  if (value.where !== "top" && value.where !== "test") return false;
  if (typeof value.file !== "string") return false;
  if (typeof value.pid !== "number") return false;
  if (typeof value.ppid !== "number") return false;
  if (value.shard !== null && typeof value.shard !== "string") return false;
  for (const field of ["startedAt", "endedAt"] as const) {
    if (value[field] !== null && typeof value[field] !== "number") return false;
  }
  if (!isRecord(value.env)) return false;
  for (const key of KEYS) {
    const entry = value.env[key];
    if (entry !== null && typeof entry !== "string") return false;
  }
  return true;
}

function appTestName(workerId: string | null): string {
  const id = workerId === null ? undefined : workerId;
  return `app_test_${id ?? "1"}`;
}

function suite(): { dir: string; probe: string } {
  const dir = mkdtempSync(join(tmpdir(), "bun-worker-id-"));
  dirs.push(dir);
  const probe = join(dir, "probe.jsonl");
  const source = `
import { appendFileSync } from "node:fs";
import { test } from "bun:test";
const keys = ${JSON.stringify(KEYS)};
function record(where: "top" | "test", startedAt: number | null = null, endedAt: number | null = null) {
  const out = process.env.PROBE_OUT;
  if (out === undefined) throw new Error("PROBE_OUT");
  const env: Record<string, string | null> = {};
  for (const key of keys) {
    const value = process.env[key];
    env[key] = value === undefined ? null : value;
  }
  const shard = process.env.BUN_TEST_SHARD;
  appendFileSync(
    out,
    JSON.stringify({
      where,
      file: import.meta.path.split("/").pop(),
      pid: process.pid,
      ppid: process.ppid,
      env,
      shard: shard === undefined ? null : shard,
      startedAt,
      endedAt,
    }) + "\\n",
  );
}
record("top");
test("worker env", async () => {
  const startedAt = Date.now();
  const sleep = Number(process.env.PROBE_SLEEP ?? "0");
  if (sleep > 0) await Bun.sleep(sleep);
  record("test", startedAt, Date.now());
});
`;
  writeFileSync(join(dir, "a.test.ts"), source);
  writeFileSync(join(dir, "b.test.ts"), source);
  writeFileSync(join(dir, "c.test.ts"), source);
  writeFileSync(join(dir, "d.test.ts"), source);
  return { dir, probe };
}

function run(
  dir: string,
  probe: string,
  args: readonly string[],
  extra: Record<string, string> = {},
  sleep = "0",
): { exitCode: number | null; pid: number; rows: ProbeRow[] } {
  const env: Record<string, string | undefined> = {
    ...process.env,
    NO_COLOR: "1",
    PROBE_OUT: probe,
    PROBE_SLEEP: sleep,
    ...extra,
  };
  for (const key of KEYS) {
    if (!Object.hasOwn(extra, key)) delete env[key];
  }
  const result = Bun.spawnSync([process.execPath, "test", ...args], {
    cwd: dir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = readFileSync(probe, "utf8").trim();
  const rows =
    text === ""
      ? []
      : text.split("\n").map((line) => {
          const value: unknown = JSON.parse(line);
          if (!isProbeRow(value)) throw new Error(`probe row: ${line}`);
          return value;
        });
  const tests = rows.filter((row) => row.where === "test");
  for (const row of tests) {
    const top = rows.find(
      (candidate) => candidate.where === "top" && candidate.file === row.file,
    );
    if (top === undefined)
      throw new Error(`missing top-level row for ${row.file}`);
    expect(top.env).toEqual(row.env);
    expect(top.pid).toBe(row.pid);
  }
  return { exitCode: result.exitCode, pid: result.pid, rows: tests };
}

/** True when two rows were running at the same time (the overlap the parallel test claims). */
function overlaps(rows: readonly ProbeRow[]): boolean {
  const [a, b] = rows;
  if (
    a === undefined ||
    b === undefined ||
    a.startedAt === null ||
    a.endedAt === null ||
    b.startedAt === null ||
    b.endedAt === null
  ) {
    return false;
  }
  return a.startedAt < b.endedAt && b.startedAt < a.endedAt;
}

describe("BUN_TEST_WORKER_ID", () => {
  test("a clean run without --parallel leaves all four names unset", () => {
    const { dir, probe } = suite();
    const result = run(dir, probe, ["a.test.ts", "b.test.ts"]);
    expect(result.exitCode).toBe(0);
    expect(result.rows).toHaveLength(2);
    expect(new Set(result.rows.map((row) => row.pid))).toEqual(
      new Set([result.pid]),
    );
    for (const row of result.rows) {
      expect(row.env.BUN_TEST_WORKER_ID).toBeNull();
      expect(row.env.JEST_WORKER_ID).toBeNull();
      expect(row.env.VITEST_POOL_ID).toBeNull();
      expect(row.env.VITEST_WORKER_ID).toBeNull();
      expect(appTestName(row.env.BUN_TEST_WORKER_ID)).toBe("app_test_1");
    }
  });

  test("without --parallel a parent worker id is inherited", () => {
    const { dir, probe } = suite();
    const inherited = Object.fromEntries(KEYS.map((key) => [key, "99"]));
    const result = run(dir, probe, ["a.test.ts", "b.test.ts"], inherited);
    expect(result.exitCode).toBe(0);
    expect(result.rows.map((row) => row.pid)).toEqual([result.pid, result.pid]);
    for (const row of result.rows) {
      for (const key of KEYS) expect(row.env[key]).toBe("99");
      expect(appTestName(row.env.BUN_TEST_WORKER_ID)).toBe("app_test_99");
    }
  });

  test("--parallel=1 stamps worker 1 inside the bun test process", () => {
    const { dir, probe } = suite();
    const result = run(dir, probe, ["--parallel=1", "a.test.ts", "b.test.ts"]);
    expect(result.exitCode).toBe(0);
    expect(result.rows).toHaveLength(2);
    for (const row of result.rows) {
      expect(row.pid).toBe(result.pid);
      expect(row.env.BUN_TEST_WORKER_ID).toBe("1");
      expect(row.env.JEST_WORKER_ID).toBe("1");
      expect(row.env.VITEST_POOL_ID).toBeNull();
      expect(row.env.VITEST_WORKER_ID).toBeNull();
      expect(appTestName(row.env.BUN_TEST_WORKER_ID)).toBe("app_test_1");
    }
  });

  test("one file under --parallel=4 stays in the bun test process as worker 1", () => {
    const { dir, probe } = suite();
    const result = run(dir, probe, ["--parallel=4", "a.test.ts"]);
    expect(result.exitCode).toBe(0);
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0];
    expect(row).toBeDefined();
    if (row === undefined) return;
    expect(row.pid).toBe(result.pid);
    expect(row.env.BUN_TEST_WORKER_ID).toBe("1");
    expect(row.env.JEST_WORKER_ID).toBe("1");
    expect(row.env.VITEST_POOL_ID).toBeNull();
    expect(row.env.VITEST_WORKER_ID).toBeNull();
  });

  test("--parallel=2 gives overlapping files worker slots 1 and 2", () => {
    const { dir, probe } = suite();
    const result = run(
      dir,
      probe,
      ["--parallel=2", "a.test.ts", "b.test.ts"],
      {},
      "300",
    );
    expect(result.exitCode).toBe(0);
    expect(result.rows).toHaveLength(2);
    const ids = result.rows.map((row) => row.env.BUN_TEST_WORKER_ID).sort();
    // The rows are the evidence: pid, worker id and start/end survive a failure.
    expect(ids, JSON.stringify(result.rows)).toEqual(["1", "2"]);
    expect(new Set(result.rows.map((row) => row.pid)).size).toBe(2);
    for (const row of result.rows) {
      expect(row.pid).not.toBe(result.pid);
      expect(row.ppid).toBe(result.pid);
      expect(row.env.JEST_WORKER_ID).toBe(row.env.BUN_TEST_WORKER_ID);
      expect(row.env.VITEST_POOL_ID).toBeNull();
      expect(row.env.VITEST_WORKER_ID).toBeNull();
      expect(row.shard).toBeNull();
      expect(appTestName(row.env.BUN_TEST_WORKER_ID)).toBe(
        `app_test_${row.env.BUN_TEST_WORKER_ID}`,
      );
    }
  });

  test("the timing probe tells a serial run from a parallel one", () => {
    const { dir, probe } = suite();
    const serial = run(
      dir,
      probe,
      ["--parallel=1", "a.test.ts", "b.test.ts"],
      {},
      "300",
    );
    expect(serial.exitCode).toBe(0);
    expect(serial.rows.map((row) => row.env.BUN_TEST_WORKER_ID)).toEqual([
      "1",
      "1",
    ]);
    // The negative half of the evidence: one worker running both files cannot overlap.
    expect(overlaps(serial.rows)).toBe(false);
  });

  test("each shard numbers workers from 1 again", () => {
    const { dir, probe } = suite();
    const files = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"];
    const first = run(
      dir,
      probe,
      ["--shard=1/2", "--parallel=2", ...files],
      {},
      "250",
    );
    const secondProbe = join(dir, "probe-shard-2.jsonl");
    const second = run(
      dir,
      secondProbe,
      ["--shard=2/2", "--parallel=2", ...files],
      {},
      "250",
    );
    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    for (const result of [first, second]) {
      expect(
        result.rows.map((row) => row.env.BUN_TEST_WORKER_ID).sort(),
      ).toEqual(["1", "2"]);
      for (const row of result.rows) {
        expect(row.shard).toBeNull();
        expect(row.env.JEST_WORKER_ID).toBe(row.env.BUN_TEST_WORKER_ID);
        expect(appTestName(row.env.BUN_TEST_WORKER_ID)).toBe(
          `app_test_${row.env.BUN_TEST_WORKER_ID}`,
        );
      }
    }
    const firstFiles = first.rows.map((row) => row.file).sort();
    const secondFiles = second.rows.map((row) => row.file).sort();
    expect(firstFiles).not.toEqual(secondFiles);
    expect(new Set([...firstFiles, ...secondFiles])).toEqual(new Set(files));
  });

  test("--parallel overwrites the Bun ids and keeps inherited Vitest ids", () => {
    const { dir, probe } = suite();
    const inherited = Object.fromEntries(KEYS.map((key) => [key, "99"]));
    const result = run(
      dir,
      probe,
      ["--parallel=2", "a.test.ts", "b.test.ts"],
      inherited,
      "300",
    );
    expect(result.exitCode).toBe(0);
    const ids = result.rows.map((row) => row.env.BUN_TEST_WORKER_ID).sort();
    expect(ids, JSON.stringify(result.rows)).toEqual(["1", "2"]);
    for (const row of result.rows) {
      expect(row.env.JEST_WORKER_ID).toBe(row.env.BUN_TEST_WORKER_ID);
      expect(row.env.VITEST_POOL_ID).toBe("99");
      expect(row.env.VITEST_WORKER_ID).toBe("99");
    }
  });
});
