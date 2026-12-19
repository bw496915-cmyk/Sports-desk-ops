/**
 * Compiled-binary hardening contract.
 *
 * On Bun 1.4.5 the direct `bun build --compile
 * --disallow-code-generation-from-strings=strict` flag and the
 * `Bun.build({ compile: { disallowCodeGenerationFromStrings } })` option are
 * silently ignored. The same flag via `--compile-exec-argv` is embedded and
 * enforced. The repo's compiled artifacts use the exec-argv form; this test
 * proves both the build-script form and the resulting binary.
 *
 * Verified 2026-11-23 on Bun 1.4.5 (a7733435c) and 1.4.4-canary.1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const work = mkdtempSync(join(tmpdir(), "build-hardening-"));
mkdirSync(join(work, ".home"), { recursive: true });
mkdirSync(join(work, ".xdg"), { recursive: true });
writeFileSync(join(work, ".npmrc"), "");
afterAll(() => rmSync(work, { recursive: true, force: true }));

const isolatedEnv: Record<string, string> = {
  HOME: join(work, ".home"),
  XDG_CONFIG_HOME: join(work, ".xdg"),
  BUN_INSTALL: join(work, ".bun"),
  BUN_INSTALL_CACHE_DIR: join(work, ".cache"),
  NPM_CONFIG_USERCONFIG: join(work, ".npmrc"),
};

const PROBE_SOURCE = `
import vm from "node:vm";

const mode = process.env.MODE ?? "eval";
if (mode === "eval") {
  new Function("return 1 + 1")();
} else if (mode === "vm") {
  vm.runInNewContext("1 + 1");
} else if (mode === "import") {
  const specifier = process.env.SPECIFIER ?? "./payload.ts";
  await import(specifier);
} else if (mode === "literal") {
  await import("./payload.ts");
} else {
  throw new Error("unknown mode: " + mode);
}
console.log("ok:" + mode);
`;

writeFileSync(join(work, "payload.ts"), 'console.log("payload-loaded");\n');
writeFileSync(join(work, "probe.ts"), PROBE_SOURCE);

function binaryPath(name: string): string {
  return join(work, process.platform === "win32" ? `${name}.exe` : name);
}

function build(outfile: string, extra: readonly string[]): void {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "build",
      join(work, "probe.ts"),
      "--compile",
      ...extra,
      "--outfile",
      outfile,
    ],
    {
      cwd: work,
      env: {
        ...process.env,
        ...isolatedEnv,
        BUN_OPTIONS: "",
        NODE_OPTIONS: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `bun build failed (${result.exitCode}): ${result.stderr.toString()}`,
    );
  }
}

interface RunResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

function run(binary: string, mode: string, specifier?: string): RunResult {
  const result = Bun.spawnSync([binary], {
    cwd: work,
    env: {
      ...process.env,
      ...isolatedEnv,
      // Keep ambient options from making the control binary strict.
      BUN_OPTIONS: "",
      NODE_OPTIONS: "",
      MODE: mode,
      ...(specifier === undefined ? {} : { SPECIFIER: specifier }),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

const control = binaryPath("control");
const strict = binaryPath("strict");

beforeAll(() => {
  build(control, []);
  build(strict, [
    "--compile-exec-argv=--disallow-code-generation-from-strings=strict",
  ]);
});

describe("compiled binary hardening", () => {
  test("the control binary evaluates code from strings", () => {
    const result = run(control, "eval");
    expect(result.code).toBe(0);
    expect(result.out).toContain("ok:eval");
  });

  test("--compile-exec-argv embeds strict string-code blocking", () => {
    const result = run(strict, "eval");
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("EvalError");
    expect(result.err).toContain("Code generation from strings disallowed");
  });

  test("strict blocks vm code generation", () => {
    const result = run(strict, "vm");
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("EvalError");
  });

  test("strict blocks a non-literal dynamic import", () => {
    const result = run(strict, "import", "./payload.ts");
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("EvalError");
  });

  test("strict keeps a statically bundled import runnable", () => {
    const result = run(strict, "literal");
    expect(result.code).toBe(0);
    expect(result.out).toContain("payload-loaded");
    expect(result.out).toContain("ok:literal");
  });

  test("compiled artifact scripts use the effective flag form", () => {
    const pkg = JSON.parse(
      readFileSync(join(ROOT, "package.json"), "utf8"),
    ) as { readonly scripts?: Readonly<Record<string, string>> };
    const scripts = pkg.scripts ?? {};

    const compiled = Object.entries(scripts).filter(
      ([, command]) =>
        command.includes("bun build") && command.includes("--compile"),
    );
    const direct = compiled.filter(([, command]) =>
      command
        .split(/\s+/)
        .some(
          (token) =>
            token === "--disallow-code-generation-from-strings" ||
            token.startsWith("--disallow-code-generation-from-strings="),
        ),
    );
    expect(direct).toEqual([]);

    for (const name of [
      "points:shadow-price:build",
      "points:shadow-price:analyze",
      "xml:build",
    ]) {
      expect(scripts[name] ?? "").toContain(
        "--compile-exec-argv=--disallow-code-generation-from-strings=strict",
      );
    }
    expect(scripts["xml:build"] ?? "").toContain("--bytecode");
    expect(scripts["xml:build"] ?? "").not.toContain("--aot");
  });
});
