/**
 * @file tests/bun_check_contract.test.ts
 * @description Re-measures the `bun check` / `bun --check` behaviours that
 * `docs/bun-upstream-reference.md` documents for the pinned runtime.
 *
 * Re-measures only the rows named in `docs/bun-upstream-reference.md`. It does
 * not claim `--no-follow-imports`, `bun check --aot`, `bun compile`, stdin,
 * an empty `@list`, `--watch`, `--filter` / `--parallel` / `--sequential`,
 * `--conditions`, HTML entries, or `checkJs`. Those stay historical notes.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TSCONFIG = {
  compilerOptions: {
    target: "ESNext",
    module: "Preserve",
    moduleResolution: "bundler",
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  },
  include: ["**/*.ts"],
};

const ROOT = join(import.meta.dir, "..");
const TSC_BIN = join(
  ROOT,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "tsc.cmd" : "tsc",
);
const LOCAL_TYPESCRIPT = (() => {
  try {
    return (
      JSON.parse(
        readFileSync(
          join(ROOT, "node_modules", "typescript", "package.json"),
          "utf8",
        ),
      ) as { version?: string }
    ).version;
  } catch {
    return undefined;
  }
})();
const PARITY_READY =
  LOCAL_TYPESCRIPT === process.versions.typescript && existsSync(TSC_BIN);
const CHECK_HELP = Bun.spawnSync([process.execPath, "check", "--help"], {
  stdout: "pipe",
  stderr: "pipe",
}).stdout.toString();
const HAS_NO_FOLLOW = CHECK_HELP.includes("--no-follow-imports");
const HAS_AOT = CHECK_HELP.includes("--aot");

async function tempProject(
  tsconfig: Readonly<Record<string, unknown>> = TSCONFIG,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bun-check-contract-"));
  await writeFile(join(dir, "tsconfig.json"), `${JSON.stringify(tsconfig)}\n`);
  return dir;
}

function run(
  args: readonly string[],
  cwd: string,
): { exitCode: number; output: string } {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
  };
}

async function listArtifacts(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const pattern of ["**/*.d.ts", "**/*.tsbuildinfo"]) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
      found.push(file);
    }
  }
  return found.sort();
}

describe("bun check CLI semantics", () => {
  test("a named file reports errors from the files it imports", async () => {
    const repo = await tempProject();
    await writeFile(
      join(repo, "dep.ts"),
      "export const dep: number = 'bad';\n",
    );
    await writeFile(
      join(repo, "entry.ts"),
      'import { dep } from "./dep";\nexport const use: number = dep;\n',
    );

    const result = run(["check", "entry.ts"], repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("dep.ts");
    expect(result.output).toContain("TS2322");
  });

  test("a directory outside include is still checked", async () => {
    const repo = await tempProject({ ...TSCONFIG, include: ["src"] });
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "ok.ts"), "export const ok = 1;\n");
    await mkdir(join(repo, "scripts"));
    await writeFile(
      join(repo, "scripts", "outside.ts"),
      "export const outside: number = 'bad';\n",
    );

    const result = run(["check", "scripts"], repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("scripts/outside.ts");
  });

  test("@file lists select the named files", async () => {
    const repo = await tempProject({ ...TSCONFIG, include: ["src"] });
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "ok.ts"), "export const ok = 1;\n");
    await mkdir(join(repo, "scripts"));
    await writeFile(
      join(repo, "scripts", "outside.ts"),
      "export const outside: number = 'bad';\n",
    );
    const list = join(repo, "changed.txt");
    await writeFile(list, "src/ok.ts\n");

    const result = run(["check", `@${list}`], repo);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("in 1 file");
    expect(result.output).not.toContain("scripts/outside.ts");
  });

  test("referenced projects are read from source without a build or artifacts", async () => {
    const repo = await tempProject({
      files: [],
      references: [{ path: "./pkg" }],
    });
    await mkdir(join(repo, "pkg"));
    await writeFile(
      join(repo, "pkg", "tsconfig.json"),
      `${JSON.stringify({ ...TSCONFIG, include: ["*.ts"] })}\n`,
    );
    await writeFile(
      join(repo, "pkg", "index.ts"),
      "export const bad: number = 'nope';\n",
    );

    const result = run(["check", "-b", "-p", "tsconfig.json"], repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("pkg/index.ts");
    expect(await listArtifacts(repo)).toEqual([]);
  });
});

describe("bun --check runtime semantics", () => {
  test("eval code is checked as TSX and reported at [eval]", () => {
    const result = run(
      ["--check", "-e", "const n: number = 'x';"],
      process.cwd(),
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("[eval]");
    expect(result.output).toContain("TS2322");
  });

  test("--tsconfig-override replaces the nearest tsconfig", async () => {
    const repo = await tempProject();
    await writeFile(
      join(repo, "loose.ts"),
      "export function f(x) { return x; }\n",
    );
    await writeFile(
      join(repo, "loose.json"),
      `${JSON.stringify({ ...TSCONFIG, compilerOptions: { ...TSCONFIG.compilerOptions, strict: false } })}\n`,
    );

    const strict = run(["--check", "loose.ts"], repo);
    expect(strict.exitCode).not.toBe(0);
    expect(strict.output).toContain("TS7006");

    const overridden = run(
      ["--check", "--tsconfig-override", "loose.json", "loose.ts"],
      repo,
    );
    expect(overridden.exitCode).toBe(0);
  });

  test("--loader .js:ts checks JavaScript as TypeScript", async () => {
    const repo = await tempProject();
    await writeFile(join(repo, "typed.js"), "const n: number = 1;\n");

    const plain = run(["--check", "typed.js"], repo);
    expect(plain.exitCode).not.toBe(0);
    expect(plain.output).toContain("TS8010");

    const loaded = run(["--check", "--loader", ".js:ts", "typed.js"], repo);
    expect(loaded.exitCode).toBe(0);
  });
});

describe("build-time checks", () => {
  test("bun build --check fails before writing output", async () => {
    const repo = await tempProject();
    await writeFile(
      join(repo, "bad.ts"),
      "const n: number = 'x';\nexport { n };\n",
    );

    const result = run(["build", "--check", "bad.ts", "--outdir", "out"], repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("TS2322");
    await expect(readdir(join(repo, "out"))).rejects.toThrow();
  });

  test("Bun.build({ check: true }) reports TypeScript logs", async () => {
    const repo = await tempProject();
    await writeFile(
      join(repo, "bad.ts"),
      "const n: number = 'x';\nexport { n };\n",
    );

    const result = await Bun.build({
      entrypoints: [join(repo, "bad.ts")],
      outdir: join(repo, "out"),
      tsconfig: join(repo, "tsconfig.json"),
      check: true,
      throw: false,
    });

    expect(result.success).toBe(false);
    expect(result.logs.some((log) => log.message.includes("TS2322"))).toBe(
      true,
    );
  });
});

describe("bun check deeper rows (re-measured 2026-12-06)", () => {
  test("checkJs reports a type error inside JavaScript", async () => {
    const repo = await tempProject({
      ...TSCONFIG,
      compilerOptions: {
        ...TSCONFIG.compilerOptions,
        allowJs: true,
        checkJs: true,
      },
      include: ["**/*"],
    });
    await writeFile(
      join(repo, "a.js"),
      "export const n = 1;\nn.toUpperCase();\n",
    );

    const result = run(["check", "a.js"], repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("TS2339");
  });

  test("an HTML entry checks the module its <script src> points at", async () => {
    const repo = await tempProject();
    await writeFile(
      join(repo, "index.html"),
      '<script type="module" src="./main.ts"></script>\n',
    );
    await writeFile(join(repo, "main.ts"), "export const n: number = 'x';\n");

    const result = run(["--check", "index.html"], repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("main.ts");
    expect(result.output).toContain("TS2322");
  });

  test("--conditions selects the matching export condition", async () => {
    const repo = await tempProject({
      ...TSCONFIG,
      compilerOptions: {
        ...TSCONFIG.compilerOptions,
        skipLibCheck: false,
      },
    });
    const pkgDir = join(repo, "node_modules", "condpkg");
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "condpkg",
        version: "1.0.0",
        exports: {
          ".": {
            custom: { types: "./custom.d.ts", default: "./custom.js" },
            default: { types: "./default.d.ts", default: "./default.js" },
          },
        },
      }),
    );
    await writeFile(
      join(pkgDir, "custom.d.ts"),
      "export declare const v: MissingType;\n",
    );
    await writeFile(
      join(pkgDir, "default.d.ts"),
      "export declare const v: number;\n",
    );
    await writeFile(join(pkgDir, "custom.js"), "export const v = 1;\n");
    await writeFile(join(pkgDir, "default.js"), "export const v = 1;\n");
    await writeFile(
      join(repo, "entry.ts"),
      'import { v } from "condpkg";\nexport const n: number = v;\n',
    );

    const plain = run(["--check", "entry.ts"], repo);
    expect(plain.exitCode).toBe(0);

    const custom = run(["--check", "--conditions=custom", "entry.ts"], repo);
    expect(custom.exitCode).not.toBe(0);
    expect(custom.output).toContain("custom.d.ts");
    expect(custom.output).toContain("TS2304");
  });

  test("an empty project fails instead of passing", async () => {
    const repo = await tempProject();
    const result = run(["check"], repo);
    expect(result.exitCode).toBe(1);
    expect(result.output).toMatch(
      /TS18003|Nothing to check|no TypeScript files/,
    );
  });

  test("--check does not run a file that has a type error", async () => {
    const repo = await tempProject();
    await writeFile(
      join(repo, "bad.ts"),
      'declare const Bun: { write(path: string, data: string): Promise<number> };\nBun.write("ran.txt", "1");\nexport const n: number = "x";\n',
    );

    const result = run(["--check", "bad.ts"], repo);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("TS2322");
    expect(await readdir(repo)).not.toContain("ran.txt");
  });

  test("--listFiles includes the bundled lib files a tsconfig counts", async () => {
    const repo = await tempProject();
    await writeFile(join(repo, "ok.ts"), "export const ok = 1;\n");

    const result = run(["check", "--listFiles", "ok.ts"], repo);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("bundled:///libs/");
  });
});

describe("tsc parity (activates when node_modules/typescript matches Bun's)", () => {
  test.skipIf(!PARITY_READY)(
    "bun check and tsc report the same errors for a shared fixture",
    async () => {
      const repo = await tempProject();
      await writeFile(join(repo, "a.ts"), "export const s: string = null;\n");
      await writeFile(
        join(repo, "b.ts"),
        "export function f(x) { return x; }\n",
      );
      await writeFile(
        join(repo, "c.ts"),
        "export class B { m() {} }\nexport class C extends B { override nope() {} }\n",
      );

      const bun = run(["check"], repo);
      const tsc = Bun.spawnSync(
        [TSC_BIN, "--noEmit", "--pretty", "false", "-p", "."],
        { cwd: repo, stdout: "pipe", stderr: "pipe" },
      );
      const errorLines = (text: string): string =>
        text
          .split("\n")
          .filter((line) => line.includes("error TS"))
          .sort()
          .join("\n");

      expect(tsc.exitCode).not.toBe(0);
      expect(errorLines(bun.output)).toBe(
        errorLines(tsc.stdout.toString() + tsc.stderr.toString()),
      );
    },
  );
});

describe("canary-only check rows (skip on the 1.4.5 pin)", () => {
  test.skipIf(!HAS_NO_FOLLOW)(
    "--no-follow-imports reports only the named files' errors",
    async () => {
      const repo = await tempProject();
      await writeFile(
        join(repo, "dep.ts"),
        "export const dep: number = 'x';\n",
      );
      await writeFile(
        join(repo, "entry.ts"),
        'import { dep } from "./dep";\nexport const ok: number = 1;\n',
      );

      const plain = run(["check", "entry.ts"], repo);
      expect(plain.exitCode).not.toBe(0);
      expect(plain.output).toContain("dep.ts");

      const namedOnly = run(["check", "--no-follow-imports", "entry.ts"], repo);
      expect(namedOnly.exitCode).toBe(0);
    },
  );

  test.skipIf(!HAS_AOT)(
    "--aot warns about package type errors and --all lists them",
    async () => {
      const repo = await tempProject();
      const pkg = join(repo, "node_modules", "pkg");
      await mkdir(pkg, { recursive: true });
      await writeFile(
        join(pkg, "package.json"),
        JSON.stringify({
          name: "pkg",
          version: "1.0.0",
          main: "index.ts",
          compilerOptions: { strict: true },
        }),
      );
      await writeFile(join(pkg, "index.ts"), "export const n: number = 'x';\n");
      await writeFile(
        join(repo, "entry.ts"),
        'import { n } from "pkg";\nexport const ok: number = n;\n',
      );

      const warn = run(["check", "--aot", "entry.ts"], repo);
      expect(warn.exitCode).toBe(0);
      expect(warn.output).toContain("TS100308");

      const all = run(["check", "--aot", "--all", "entry.ts"], repo);
      expect(all.exitCode).toBe(1);
      expect(all.output).toContain("node_modules/pkg/index.ts");
    },
  );
});
