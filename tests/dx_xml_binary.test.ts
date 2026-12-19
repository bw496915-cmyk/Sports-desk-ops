/**
 * `dist/dx-xml` is the one XML command, compiled with the flags Bun 1.4.5
 * `bun build --help` actually lists. `bun compile` is not that compiler, and
 * `--aot` is not a listed flag.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function scriptFlags(command: string): string[] {
  return command
    .split(/\s+/)
    .filter((token) => token.startsWith("--"))
    .map((token) => token.split("=")[0] ?? token);
}

describe("xml:build flags", () => {
  test("every flag is listed by bun build --help, and --aot is absent", async () => {
    const pkg = (await Bun.file(join(ROOT, "package.json")).json()) as {
      scripts?: Record<string, string>;
    };
    const command = pkg.scripts?.["xml:build"] ?? "";
    expect(command).toContain("--compile");
    expect(command).toContain("--bytecode");
    expect(command).toContain(
      "--compile-exec-argv=--disallow-code-generation-from-strings=strict",
    );
    expect(command).not.toContain("--aot");

    const help = Bun.spawnSync([process.execPath, "build", "--help"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const text = `${help.stdout.toString()}\n${help.stderr.toString()}`;
    for (const flag of scriptFlags(command)) {
      expect(text, flag).toContain(flag);
    }
  });
});

describe("dist/dx-xml", () => {
  test(
    "help and parse run inside the compiled binary",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "dx-xml-"));
      const bin = join(dir, "dx-xml");
      try {
        const build = Bun.spawnSync(
          [
            process.execPath,
            "build",
            "scripts/xml_ingest_cli.ts",
            "--compile",
            "--bytecode",
            "--compile-exec-argv=--disallow-code-generation-from-strings=strict",
            `--outfile=${bin}`,
          ],
          { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
        );
        expect(build.exitCode, build.stderr.toString()).toBe(0);

        const help = Bun.spawnSync([bin, "--help"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(help.exitCode, help.stderr.toString()).toBe(0);
        expect(help.stdout.toString()).toContain("./bin/dx xml parse");
        expect(help.stdout.toString()).toContain("Example:");

        const parsed = Bun.spawnSync([bin, "parse", "-"], {
          stdin: new TextEncoder().encode("<a>1</a>"),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(parsed.exitCode, parsed.stderr.toString()).toBe(0);
        expect(JSON.parse(parsed.stdout.toString())).toEqual({ a: "1" });

        const html = Bun.spawnSync([bin, "parse", "-"], {
          stdin: new TextEncoder().encode("<!doctype html><html></html>"),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(html.exitCode).toBe(1);
        expect(html.stderr.toString()).toContain("ERR_GSLIVE_SESSION_EXPIRED");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    { timeout: 180_000 },
  );
});
