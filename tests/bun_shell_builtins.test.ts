/**
 * @file tests/bun_shell_builtins.test.ts
 * @description Bun Shell builtin contract on the pinned runtime.
 *
 * Re-measures the table in `docs/bun-upstream-reference.md` ("Bun Shell builtins"): `seq`
 * rejects `inf`/`nan` instead of hanging, `[[ ]]` returns exit 1 for empty operands instead of
 * panicking, `echo` parses `-e`/`-E`/combined flags with the documented escapes, a failing
 * builtin inside `$(...)` does not take the interpreter down, and no `__bunstr_N` marker reaches
 * stdout. The fixes landed upstream in Bun 1.3.10; the pin is 1.4.5, so this asserts the pin and
 * not the fix version.
 */

import { describe, expect, test } from "bun:test";

const $ = Bun.$;

interface ShellResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function shell(command: ReturnType<typeof $>): Promise<ShellResult> {
  const result = await command.nothrow().quiet();
  return {
    exitCode: result.exitCode,
    stdout: result.text(),
    stderr: result.stderr.toString(),
  };
}

/** A pre-fix crash is a signal death (exit 128+n) or a panic on stderr. */
function expectNoCrash(result: ShellResult, label: string): void {
  expect(result.exitCode, label).toBeLessThan(128);
  expect(result.stderr, label).not.toContain("panic");
  expect(result.stderr, label).not.toContain("Segmentation fault");
}

// @bun-behavior: bun-shell-builtins

describe("Bun Shell: seq", () => {
  for (const argument of ["inf", "nan", "-inf"]) {
    test(`seq ${argument} fails instead of hanging`, async () => {
      const result = await shell($`seq ${argument}`);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("seq:");
      expect(result.stdout).toBe("");
    }, 5000);
  }

  test("seq -w with no operands reports a usage error", async () => {
    const result = await shell($`seq -w`);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("seq");
    expectNoCrash(result, "seq -w");
  }, 5000);
});

describe("Bun Shell: [[ ]] file tests", () => {
  for (const flag of ["-d", "-f"]) {
    test(`[[ ${flag} "" ]] exits 1`, async () => {
      const result = await shell($`[[ ${flag} "" ]]`);
      expect(result.exitCode).toBe(1);
      expectNoCrash(result, `[[ ${flag} "" ]]`);
    });
  }
});

describe("Bun Shell: echo flags and escapes", () => {
  test("echo treats backslash escapes literally by default", async () => {
    expect((await shell($`echo "a\tb"`)).stdout).toBe("a\\tb\n");
  });

  test("-e enables escapes and -E disables them", async () => {
    expect((await shell($`echo -e "a\tb"`)).stdout).toBe("a\tb\n");
    expect((await shell($`echo -E "a\tb"`)).stdout).toBe("a\\tb\n");
  });

  test("combined flags parse: -ne, -en and -nE", async () => {
    expect((await shell($`echo -ne "a\nb"`)).stdout).toBe("a\nb");
    expect((await shell($`echo -en "a\tb"`)).stdout).toBe("a\tb");
    expect((await shell($`echo -nE "a\tb"`)).stdout).toBe("a\\tb");
  });

  test("documented escapes resolve under -e", async () => {
    // Leading "x"/"y" keep a trailing newline from hiding a truncating escape.
    expect((await shell($`echo -e "x\ay"`)).stdout).toBe("x\u0007y\n");
    expect((await shell($`echo -e "x\ey"`)).stdout).toBe("x\u001by\n");
    expect((await shell($`echo -e "x\vy"`)).stdout).toBe("x\u000by\n");
    expect((await shell($`echo -e "\0101"`)).stdout).toBe("A\n");
    expect((await shell($`echo -e "\x41\x42"`)).stdout).toBe("AB\n");
    expect((await shell($`echo -e "a\cb"`)).stdout).toBe("a");
  });
});

describe("Bun Shell: builtin errors inside $(...)", () => {
  const cases = [
    ["ls", $`echo $(ls /nonexistent-dir-probe)`],
    ["mkdir", $`echo $(mkdir /tmp)`],
    ["touch", $`echo $(touch /nonexistent-dir-probe/x)`],
    ["cp", $`echo $(cp /nonexistent-dir-probe/a /nonexistent-dir-probe/b)`],
  ] as const;

  for (const [name, command] of cases) {
    test(`${name} failure in a substitution does not crash the interpreter`, async () => {
      expectNoCrash(await shell(command), name);
    });
  }
});

describe("Bun Shell: interpolation markers", () => {
  test("a spaced value followed by multi-byte text leaks no __bunstr marker", async () => {
    const spaced = "a b";
    const multibyte = "é";
    const result = await shell($`echo ${spaced} ${multibyte}`);
    expect(result.stdout).toBe("a b é\n");
    expect(result.stdout).not.toContain("__bunstr");
  });
});
