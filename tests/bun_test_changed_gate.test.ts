/**
 * @file tests/bun_test_changed_gate.test.ts
 * @description Pins the measured `bun test --changed` gate semantics on the 1.4.5 pin: a clean
 * checkout selects nothing without a base ref, a base ref selects the changed module's importer,
 * and a deleted imported module is invisible to `--changed` but recovered by
 * `scripts/ci/test-changed.sh` for both `tests/` and colocated test files.
 *
 * Each case builds a throwaway git repository in `tmpdir()`, commits a fixture, and spawns
 * `bun test` against it. The script case copies the real `scripts/ci/test-changed.sh` into the
 * fixture so the base-ref and deletion logic runs exactly as CI runs it.
 */

// @bun-behavior: bun-test-changed-gate

import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const GATE_SCRIPT = readFileSync(
  join(ROOT, "scripts/ci/test-changed.sh"),
  "utf8",
);
const dirs: string[] = [];

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(dir: string, args: readonly string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...GIT_ENV },
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${result.exitCode}): ${result.stderr.toString()}`,
    );
  }
  return result.stdout.toString();
}

function createRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "bun-changed-gate-"));
  dirs.push(dir);
  const files: Record<string, string> = {
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 1;\n",
    "tests/a.test.ts":
      'import { test, expect } from "bun:test";\nimport { a } from "../src/a";\ntest("a", () => expect(a).toBe(1));\n',
    "tests/b.test.ts":
      'import { test, expect } from "bun:test";\nimport { b } from "../src/b";\ntest("b", () => expect(b).toBe(1));\n',
    "lib/c.ts": "export const c = 1;\n",
    "lib/c.test.ts":
      'import { test, expect } from "bun:test";\nimport { c } from "./c";\ntest("c", () => expect(c).toBe(1));\n',
    // Only mentions the path; the colocated test above is the real importer.
    "tests/mention.test.ts":
      'import { test, expect } from "bun:test";\ntest("mention", () => expect("../lib/c").toContain("c"));\n',
  };
  for (const [relative, content] of Object.entries(files)) {
    const target = join(dir, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  git(dir, ["init", "-q", "."]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "chore: fixture"]);
  return dir;
}

function runBunTest(
  dir: string,
  args: readonly string[],
  env: Record<string, string> = {},
): { exitCode: number | null; output: string } {
  const result = Bun.spawnSync([process.execPath, "test", ...args], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      ...GIT_ENV,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      ...env,
    },
  });
  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
  };
}

describe("bun test --changed gate semantics (measured 2026-12-06)", () => {
  test("a clean checkout selects nothing, with or without a base ref", () => {
    const dir = createRepo();

    const bare = runBunTest(dir, ["--changed"]);
    expect(bare.exitCode).toBe(0);
    expect(bare.output).toContain("no changed files");
    expect(bare.output).toContain("Ran 0 tests across 0 files");

    const head = runBunTest(dir, ["--changed=HEAD"]);
    expect(head.exitCode).toBe(0);
    expect(head.output).toContain("Ran 0 tests across 0 files");
  });

  test("a base ref selects the changed module's importer and skips the rest", () => {
    const dir = createRepo();
    writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\n");
    writeFileSync(
      join(dir, "tests/a.test.ts"),
      'import { test, expect } from "bun:test";\nimport { a } from "../src/a";\ntest("a", () => expect(a).toBe(2));\n',
    );
    git(dir, ["commit", "-qam", "test: change a"]);

    const run = runBunTest(dir, ["--changed=HEAD~1"]);
    expect(run.exitCode).toBe(0);
    expect(run.output).toContain("tests/a.test.ts:");
    expect(run.output).not.toContain("tests/b.test.ts:");
    expect(run.output).toContain("Ran 1 test across 1 file");
  });

  test("a deleted module is invisible to --changed and the gate script runs its importers", () => {
    const dir = createRepo();
    git(dir, ["rm", "-q", "src/b.ts"]);
    git(dir, ["commit", "-qm", "test: delete b"]);

    const bare = runBunTest(dir, ["--changed"]);
    expect(bare.exitCode).toBe(0);
    expect(bare.output).toContain("Ran 0 tests across 0 files");

    mkdirSync(join(dir, "scripts/ci"), { recursive: true });
    writeFileSync(join(dir, "scripts/ci/test-changed.sh"), GATE_SCRIPT);

    const script = Bun.spawnSync(["bash", "scripts/ci/test-changed.sh"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...GIT_ENV, CI_BASE_REF: "HEAD~1", NO_COLOR: "1" },
    });
    const output = script.stdout.toString() + script.stderr.toString();

    // The importer now points at a missing module, so the recovered run fails: that is the gate
    // surfacing the deletion instead of passing on an empty selection.
    expect(script.exitCode).not.toBe(0);
    expect(output).toContain(
      "deleted module(s) not reachable through --changed",
    );
    expect(output).toContain("tests/b.test.ts");
    expect(output).toContain("Cannot find module");
  });

  test("a deleted module runs colocated importer tests too", () => {
    const dir = createRepo();
    git(dir, ["rm", "-q", "lib/c.ts"]);
    git(dir, ["commit", "-qm", "test: delete c"]);

    mkdirSync(join(dir, "scripts/ci"), { recursive: true });
    writeFileSync(join(dir, "scripts/ci/test-changed.sh"), GATE_SCRIPT);

    const script = Bun.spawnSync(["bash", "scripts/ci/test-changed.sh"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...GIT_ENV, CI_BASE_REF: "HEAD~1", NO_COLOR: "1" },
    });
    const output = script.stdout.toString() + script.stderr.toString();

    expect(script.exitCode).not.toBe(0);
    expect(output).toContain("lib/c.test.ts");
    expect(output).toContain("Cannot find module");
  });
});
