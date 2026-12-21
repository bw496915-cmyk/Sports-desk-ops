import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TYPECHECK_EXTENSIONS,
  filterFollowImportDiagnostics,
  isTypecheckable,
  parseStagedFiles,
  typecheckableStagedFiles,
} from "../lib/staged_check.ts";

/**
 * `bun check` has no `--staged` flag, so the staged set comes from git. These cases pin the three
 * behaviours that make the script safe to run from a pre-commit hook:
 *
 * - an empty staged set exits 0 **without** invoking `bun check` (a bare `bun check` type-checks the
 *   whole project instead of nothing);
 * - a path containing a space survives, because the listing is NUL-separated;
 * - a staged type error exits nonzero, so the hook blocks the commit.
 *
 * `--no-follow-imports` is emulated: the pin (1.4.5) rejects the upstream flag, so the script filters
 * diagnostics instead. These cases pin both halves — an error in a staged file still fails, and an
 * error only in a file the staged set imports becomes a visible "hid N" note with exit 0.
 */

const ROOT = join(import.meta.dir, "..");

const spawnCheck = (root: string, args: readonly string[] = []) => {
  const result = Bun.spawnSync(
    ["bun", "run", "scripts/check_staged.ts", "--root", root, ...args],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
  );
  // `bun check` writes its success summary to stderr and type errors to stdout. Assertions target
  // substrings that contain no colour run, because `verify:fast` forces ANSI on the child; stripping
  // the codes with a regex literal trips the native linter's no-control-regex rule.
  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
  };
};

const TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      // Import-following needs real module resolution; `Preserve`+`bundler` is the repo baseline.
      module: "Preserve",
      moduleResolution: "bundler",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
    },
    include: ["**/*.ts"],
  },
  null,
  2,
);

const tempRepo = async () => {
  const dir = await mkdtemp(join(tmpdir(), "check-staged-"));
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  const git = (args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
    });
  git(["init", "-q"]);
  await writeFile(join(repo, "tsconfig.json"), `${TSCONFIG}\n`);
  // Left unstaged on purpose: each case stages exactly the file it wants counted.
  await writeFile(join(repo, "kept.ts"), "export const kept: number = 1;\n");
  return { repo, git };
};

describe("staged file selection", () => {
  test("only TypeScript extensions are checked", () => {
    for (const extension of TYPECHECK_EXTENSIONS) {
      expect(isTypecheckable(`src/file${extension}`)).toBe(true);
    }
    for (const path of ["README.md", "data/x.json", "scripts/x.sh"]) {
      expect(isTypecheckable(path)).toBe(false);
    }
  });

  test("parses NUL-separated git output and sorts what it keeps", () => {
    expect(parseStagedFiles("b.ts\0a.ts\0\0")).toEqual(["b.ts", "a.ts"]);
    expect(parseStagedFiles("")).toEqual([]);
    expect(typecheckableStagedFiles(["b.ts", "notes.md", "a.tsx"])).toEqual([
      "a.tsx",
      "b.ts",
    ]);
  });
});

describe("follow-import diagnostic filter", () => {
  test("keeps staged-file diagnostics and hides imported ones", () => {
    const stdout = [
      "dep.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.",
      "entry.ts(2,14): error TS2322: Type 'number' is not assignable to type 'string'.",
      "",
    ].join("\n");

    const filtered = filterFollowImportDiagnostics(
      stdout,
      ["entry.ts"],
      "/repo",
    );
    expect(filtered.kept).toBe(1);
    expect(filtered.hidden).toBe(1);
    expect(filtered.hasProgramError).toBe(false);
    expect(filtered.lines).toEqual([
      "entry.ts(2,14): error TS2322: Type 'number' is not assignable to type 'string'.",
    ]);
  });

  test("always keeps tsconfig and program errors", () => {
    const stdout = [
      "tsconfig.json(5,18): error TS5069: Option 'isolatedDeclarations' cannot be specified without 'declaration'.",
      "error TS2688: Cannot find type definition file for 'missing'.",
      "  The file is in the program because:",
    ].join("\n");

    const filtered = filterFollowImportDiagnostics(stdout, [], "/repo");
    expect(filtered.hidden).toBe(0);
    expect(filtered.hasProgramError).toBe(true);
    expect(filtered.lines).toHaveLength(3);
  });

  test("matches absolute diagnostic paths against relative staged paths", () => {
    const filtered = filterFollowImportDiagnostics(
      "/repo/entry.ts(1,1): error TS1: x",
      ["entry.ts"],
      "/repo",
    );
    expect(filtered.kept).toBe(1);
    expect(filtered.hidden).toBe(0);
  });
});

describe("scripts/check_staged.ts", () => {
  test("nothing staged exits 0 without widening to the whole project", async () => {
    const { repo } = await tempRepo();

    const result = spawnCheck(repo);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("nothing to check");
    // A project-wide run would report a file count; the skip must not.
    expect(result.output).not.toContain("No type errors");
  });

  test("a clean staged file passes", async () => {
    const { repo, git } = await tempRepo();
    await writeFile(join(repo, "ok.ts"), "export const ok: string = 'x';\n");
    git(["add", "ok.ts"]);

    const result = spawnCheck(repo);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("in 1 file");
  });

  test("a staged type error fails the check", async () => {
    const { repo, git } = await tempRepo();
    await writeFile(
      join(repo, "bad.ts"),
      "export const bad: number = 'nope';\n",
    );
    git(["add", "bad.ts"]);

    const result = spawnCheck(repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("TS2322");
  });

  test("a staged path containing a space is not split", async () => {
    const { repo, git } = await tempRepo();
    const spaced = join(repo, "a b.ts");
    await writeFile(spaced, "export const spaced: number = 2;\n");
    git(["add", "a b.ts"]);

    const result = spawnCheck(repo);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("in 1 file");
  });

  test("the pre-commit hook formats first, then type-checks", async () => {
    const hook = await Bun.file(join(ROOT, ".githooks", "pre-commit")).text();
    const formatAt = hook.indexOf("bun fmt --staged");
    const checkAt = hook.indexOf("exec bun run scripts/check_staged.ts");
    expect(formatAt).toBeGreaterThan(-1);
    expect(checkAt).toBeGreaterThan(formatAt);
  });

  test("--no-follow-imports hides imported-only errors", async () => {
    const { repo, git } = await tempRepo();
    await writeFile(
      join(repo, "dep.ts"),
      "export const dep: number = 'bad';\n",
    );
    await writeFile(
      join(repo, "entry.ts"),
      'import { dep } from "./dep";\nexport const use: number = dep;\n',
    );
    git(["add", "entry.ts"]);

    const plain = spawnCheck(repo);
    expect(plain.exitCode).not.toBe(0);
    expect(plain.output).toContain("dep.ts");

    const filtered = spawnCheck(repo, ["--no-follow-imports"]);
    expect(filtered.exitCode).toBe(0);
    expect(filtered.output).toContain("hid 1 error");
    expect(filtered.output).not.toContain("dep.ts(1,14)");
  });

  test("--no-follow-imports still fails on a staged error", async () => {
    const { repo, git } = await tempRepo();
    await writeFile(
      join(repo, "bad.ts"),
      "export const bad: number = 'nope';\n",
    );
    git(["add", "bad.ts"]);

    const filtered = spawnCheck(repo, ["--no-follow-imports"]);
    expect(filtered.exitCode).not.toBe(0);
    expect(filtered.output).toContain("TS2322");
    expect(filtered.output).not.toContain("hid");
  });

  test("--no-follow-imports keeps the empty-set skip", async () => {
    const { repo } = await tempRepo();

    const filtered = spawnCheck(repo, ["--no-follow-imports"]);
    expect(filtered.exitCode).toBe(0);
    expect(filtered.output).toContain("nothing to check");
  });
});
