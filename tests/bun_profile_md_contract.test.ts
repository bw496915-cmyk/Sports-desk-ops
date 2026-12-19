/**
 * @file tests/bun_profile_md_contract.test.ts
 * @description Pins Bun 1.4.5 Markdown CPU and heap profiles.
 * `BUN_OPTIONS` is covered with a shebang script. The filename suffix does not select
 * Markdown; `--cpu-prof-md` and `--heap-prof-md` do.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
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
  scratch = mkdtempSync(join(tmpdir(), "bun-profile-md-"));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function writeApp(name: string): string {
  const path = join(scratch, name);
  writeFileSync(
    path,
    [
      "#!/usr/bin/env bun",
      "function work(n: number): number {",
      "  let sum = 0;",
      "  for (let i = 0; i < n; i++) sum += Math.sqrt(i);",
      "  return sum;",
      "}",
      "console.log(work(200_000));",
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return path;
}

describe("BUN_OPTIONS --cpu-prof-md", () => {
  test("writes a Markdown CPU profile under the requested relative directory", () => {
    const app = writeApp("myapp");
    const result = Bun.spawnSync([app], {
      cwd: scratch,
      env: {
        ...process.env,
        BUN_OPTIONS: "--cpu-prof-md --cpu-prof-dir ./profiles",
        NO_COLOR: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");

    const profileDir = join(scratch, "profiles");
    const files = readdirSync(profileDir).filter((name) =>
      name.endsWith(".md"),
    );
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^CPU\.\d{8}\.\d{6}\.\d+\.0\.001\.md$/);
    const report = readFileSync(join(profileDir, files[0]!), "utf8");
    expect(report.startsWith("# CPU Profile\n")).toBe(true);
    expect(report).toContain("## Hot Functions (Self Time)");
    expect(report).toContain("## Call Tree (Total Time)");
    expect(report).toContain("## Function Details");
    expect(report).toContain("## Files");
  });

  test("creates a missing --cpu-prof-dir and keeps the profile out of cwd", () => {
    const app = writeApp("myapp-missing");
    const dirName = "nested/profiles";
    const result = Bun.spawnSync([app], {
      cwd: scratch,
      env: {
        ...process.env,
        BUN_OPTIONS: `--cpu-prof-md --cpu-prof-dir ./${dirName}`,
        NO_COLOR: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(readdirSync(join(scratch, dirName))).toHaveLength(1);
    expect(readdirSync(scratch).filter((name) => name.endsWith(".md"))).toEqual(
      [],
    );
  });
});

const BURN = `
function hot(n: number): number {
  let s = 0;
  for (let i = 0; i < n; i++) s += i % 7;
  return s;
}
let total = 0;
for (let i = 0; i < 30; i++) total += hot(100_000);
console.log(total);
`;

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "bun-prof-md-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runBun(args: readonly string[]): { code: number | null; err: string } {
  const result = Bun.spawnSync([process.execPath, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, err: result.stderr.toString() };
}

describe("profile filename and report shape", () => {
  test("a .md name is Markdown only when the format flag is set", () => {
    withDir((dir) => {
      const script = join(dir, "bench.ts");
      writeFileSync(script, BURN);
      const cpu = runBun([
        "--cpu-prof-md",
        "--cpu-prof-dir",
        dir,
        "--cpu-prof-name",
        "cpu.md",
        script,
      ]);
      expect(cpu.code).toBe(0);
      expect(cpu.err).toBe("");
      const cpuText = readFileSync(join(dir, "cpu.md"), "utf8");
      expect(cpuText.startsWith("# CPU Profile\n")).toBe(true);
      for (const heading of [
        "## Hot Functions (Self Time)",
        "## Call Tree (Total Time)",
        "## Function Details",
        "## Files",
      ]) {
        expect(cpuText).toContain(heading);
      }
      expect(cpuText).toContain(
        "| Duration | Samples | Interval | Functions |",
      );

      const heap = runBun([
        "--heap-prof-md",
        "--heap-prof-dir",
        dir,
        "--heap-prof-name",
        "heap.md",
        script,
      ]);
      expect(heap.code).toBe(0);
      expect(heap.err).toBe(
        `Heap profile written to: ${join(dir, "heap.md")}\n`,
      );
      const heapText = readFileSync(join(dir, "heap.md"), "utf8");
      expect(heapText.startsWith("# Bun Heap Profile\n")).toBe(true);
      expect(heapText).toContain("complete heap data");
      for (const heading of [
        "## Summary",
        "## Top 50 Types by Retained Size",
        "## Top 50 Largest Objects",
        "## Retainer Chains",
        "How the top 20 largest objects are kept alive",
      ]) {
        expect(heapText).toContain(heading);
      }
      expect(heapText.toLowerCase().includes("allocation")).toBe(false);

      expect(
        runBun([
          "--cpu-prof-md",
          "--cpu-prof-dir",
          dir,
          "--cpu-prof-name",
          "out.cpuprofile",
          script,
        ]).code,
      ).toBe(0);
      expect(
        readFileSync(join(dir, "out.cpuprofile"), "utf8").startsWith(
          "# CPU Profile\n",
        ),
      ).toBe(true);

      expect(
        runBun([
          "--cpu-prof",
          "--cpu-prof-dir",
          dir,
          "--cpu-prof-name",
          "out.md",
          script,
        ]).code,
      ).toBe(0);
      expect(
        readFileSync(join(dir, "out.md"), "utf8").startsWith('{"nodes"'),
      ).toBe(true);

      expect(
        runBun([
          "--heap-prof-md",
          "--heap-prof-dir",
          dir,
          "--heap-prof-name",
          "out.heapprofile",
          script,
        ]).code,
      ).toBe(0);
      expect(
        readFileSync(join(dir, "out.heapprofile"), "utf8").startsWith(
          "# Bun Heap Profile\n",
        ),
      ).toBe(true);

      const heapJson = runBun([
        "--heap-prof",
        "--heap-prof-dir",
        dir,
        "--heap-prof-name",
        "heap-json.md",
        script,
      ]);
      expect(heapJson.code).toBe(0);
      expect(heapJson.err).toBe("");
      expect(
        readFileSync(join(dir, "heap-json.md"), "utf8").startsWith(
          '{"snapshot"',
        ),
      ).toBe(true);
    });
  });

  test("cpu writes both formats; heap keeps markdown and warns", () => {
    withDir((dir) => {
      const script = join(dir, "bench.ts");
      writeFileSync(script, BURN);
      const cpu = runBun([
        "--cpu-prof",
        "--cpu-prof-md",
        "--cpu-prof-dir",
        dir,
        "--cpu-prof-name",
        "cpu.md",
        script,
      ]);
      expect(cpu.code).toBe(0);
      expect(cpu.err).toBe("");
      expect(
        readFileSync(join(dir, "cpu.md.cpuprofile"), "utf8").startsWith(
          '{"nodes"',
        ),
      ).toBe(true);
      expect(
        readFileSync(join(dir, "cpu.md.md"), "utf8").startsWith(
          "# CPU Profile\n",
        ),
      ).toBe(true);

      const heapDir = join(dir, "heap");
      mkdirSync(heapDir);
      const heap = runBun([
        "--heap-prof",
        "--heap-prof-md",
        "--heap-prof-dir",
        heapDir,
        "--heap-prof-name",
        "heap.md",
        script,
      ]);
      expect(heap.code).toBe(0);
      expect(heap.err).toContain(
        "warn: Both --heap-prof and --heap-prof-md specified; using --heap-prof-md (markdown format)",
      );
      expect(readdirSync(heapDir)).toEqual(["heap.md"]);
    });
  });

  test("a thrown script still leaves the exit profiles", () => {
    withDir((dir) => {
      const script = join(dir, "throw.ts");
      writeFileSync(script, `throw new Error("profile-boom");\n`);
      const cpu = runBun([
        "--cpu-prof-md",
        "--cpu-prof-dir",
        dir,
        "--cpu-prof-name",
        "cpu.md",
        script,
      ]);
      expect(cpu.code).toBe(1);
      expect(readFileSync(join(dir, "cpu.md"), "utf8")).toBe(
        "No samples collected.\n",
      );

      const heap = runBun([
        "--heap-prof-md",
        "--heap-prof-dir",
        dir,
        "--heap-prof-name",
        "heap.md",
        script,
      ]);
      expect(heap.code).toBe(1);
      expect(heap.err).toContain(
        `Heap profile written to: ${join(dir, "heap.md")}`,
      );
      expect(
        readFileSync(join(dir, "heap.md"), "utf8").startsWith(
          "# Bun Heap Profile\n",
        ),
      ).toBe(true);
    });
  });

  test("a missing relative directory is created for heap and refused for cpu", () => {
    withDir((dir) => {
      const script = join(dir, "bench.ts");
      writeFileSync(script, BURN);
      const cpu = runBun([
        "--cpu-prof-md",
        "--cpu-prof-dir",
        dir,
        "--cpu-prof-name",
        "sub/cpu.md",
        script,
      ]);
      expect(cpu.code).toBe(0);
      expect(cpu.err).toContain("WriteFailed: Failed to write CPU profile");
      expect(readdirSync(dir)).toEqual(["bench.ts"]);

      const heap = runBun([
        "--heap-prof-md",
        "--heap-prof-dir",
        dir,
        "--heap-prof-name",
        "sub/heap.md",
        script,
      ]);
      expect(heap.code).toBe(0);
      expect(heap.err).toBe(
        `Heap profile written to: ${join(dir, "sub/heap.md")}\n`,
      );
      expect(
        readFileSync(join(dir, "sub/heap.md"), "utf8").startsWith(
          "# Bun Heap Profile\n",
        ),
      ).toBe(true);
    });
  });

  test("interval 0 is recorded as 1us", () => {
    withDir((dir) => {
      const script = join(dir, "bench.ts");
      writeFileSync(script, BURN);
      const result = runBun([
        "--cpu-prof-md",
        "--cpu-prof-interval=0",
        "--cpu-prof-dir",
        dir,
        "--cpu-prof-name",
        "cpu.md",
        script,
      ]);
      expect(result.code).toBe(0);
      const row = readFileSync(join(dir, "cpu.md"), "utf8")
        .split("\n")
        .find((line) => line.includes("1us"));
      expect(row).toContain("|");
    });
  });
});
