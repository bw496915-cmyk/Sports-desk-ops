/**
 * @file tests/bun_environment_contract.test.ts
 * @description Re-measures the `.env` loading order, `--env-file` flags, quoting/expansion and
 * `Bun.env` aliases documented on the pinned Bun environment-variables page.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEYS = [
  "BASE",
  "PROD",
  "DEV",
  "TEST",
  "LOCAL",
  "PRODLOCAL",
  "DEVLOCAL",
  "TESTLOCAL",
  "OVERRIDE",
  "FOO",
  "ONLY2",
  "STAGING",
  "STAGINGLOCAL",
] as const;

const ISOLATED_HOME = mkdtempSync(join(tmpdir(), "bun-env-home-"));
mkdirSync(join(ISOLATED_HOME, ".config"));
mkdirSync(join(ISOLATED_HOME, ".cache"));
const dirs: string[] = [ISOLATED_HOME];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "bun-env-contract-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

function cleanEnv(): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;
  for (const name of [
    "NODE_ENV",
    "BUN_OPTIONS",
    "BUN_INSTALL",
    "BUN_CONFIG_REGISTRY",
    "BUN_CONFIG_TOKEN",
    "NPM_CONFIG_REGISTRY",
    "NPM_CONFIG_TOKEN",
    "NPM_CONFIG_USERCONFIG",
  ]) {
    delete env[name];
  }
  env.HOME = ISOLATED_HOME;
  env.XDG_CONFIG_HOME = join(ISOLATED_HOME, ".config");
  env.XDG_CACHE_HOME = join(ISOLATED_HOME, ".cache");
  return env;
}

function printEnv(
  dir: string,
  args: readonly string[],
  env: Record<string, string> = cleanEnv(),
): Record<string, string | undefined> {
  const script = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(
    [...KEYS],
  )}.map((key) => [key, process.env[key]]))))`;
  const result = Bun.spawnSync([process.execPath, ...args, "-e", script], {
    cwd: dir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
  return JSON.parse(result.stdout.toString()) as Record<
    string,
    string | undefined
  >;
}

const PRECEDENCE_FILES = {
  ".env": "BASE=dotenv\nOVERRIDE=dotenv\n",
  ".env.production": "PROD=prod\nOVERRIDE=production\n",
  ".env.development": "DEV=dev\nOVERRIDE=development\n",
  ".env.test": "TEST=test\nOVERRIDE=test\n",
  ".env.local": "LOCAL=local\nOVERRIDE=local\n",
  ".env.production.local": "PRODLOCAL=prodlocal\nOVERRIDE=prodlocal\n",
  ".env.development.local": "DEVLOCAL=devlocal\nOVERRIDE=devlocal\n",
  ".env.test.local": "TESTLOCAL=testlocal\nOVERRIDE=testlocal\n",
};

describe("Bun .env loading contract", () => {
  test("NODE_ENV selects the env-specific files; unset behaves like development", () => {
    const dir = project(PRECEDENCE_FILES);

    // The page does not name a default when NODE_ENV is unset; measured behavior is development.
    expect(printEnv(dir, [])).toEqual({
      BASE: "dotenv",
      DEV: "dev",
      LOCAL: "local",
      DEVLOCAL: "devlocal",
      OVERRIDE: "devlocal",
    });
    expect(
      printEnv(dir, [], { ...cleanEnv(), NODE_ENV: "production" }),
    ).toEqual({
      BASE: "dotenv",
      PROD: "prod",
      LOCAL: "local",
      PRODLOCAL: "prodlocal",
      OVERRIDE: "prodlocal",
    });
    expect(printEnv(dir, [], { ...cleanEnv(), NODE_ENV: "test" })).toEqual({
      BASE: "dotenv",
      TEST: "test",
      TESTLOCAL: "testlocal",
      OVERRIDE: "testlocal",
    });
  });

  test("existing shell variables win over .env", () => {
    const dir = project({ ".env": "FOO=dotenv\n" });
    const env = { ...cleanEnv(), FOO: "shell" };
    expect(printEnv(dir, [], env).FOO).toBe("shell");
  });
});

describe("Bun --env-file contract", () => {
  test("--env-file replaces the default set; a later flag wins", () => {
    const dir = project({
      ".env": "BASE=dotenv\n",
      ".env.a": "OVERRIDE=first\n",
      ".env.b": "OVERRIDE=second\n",
    });
    expect(printEnv(dir, ["--env-file=.env.a", "--env-file=.env.b"])).toEqual({
      OVERRIDE: "second",
    });
  });

  test("--no-env-file disables defaults but still honors --env-file", () => {
    const dir = project({ ".env": "BASE=dotenv\n", ".env.2": "ONLY2=two\n" });
    expect(printEnv(dir, ["--no-env-file"])).toEqual({});
    expect(printEnv(dir, ["--no-env-file", "--env-file=.env.2"])).toEqual({
      ONLY2: "two",
    });
  });

  test("--cwd resolves a relative --env-file against the new directory", () => {
    const dir = project({ ".env.2": "ONLY2=two\n" });
    const env = cleanEnv();
    const script = `console.log(String(process.env.ONLY2))`;
    const result = Bun.spawnSync(
      [process.execPath, "--cwd", dir, "--env-file=.env.2", "-e", script],
      { cwd: tmpdir(), env, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe("two");
  });
});

describe("Bun .env quoting and expansion", () => {
  test("quotes, escapes, comments, multiline and unsupported variables", () => {
    const dir = project({
      ".env.quotes": [
        "QBASE=world",
        "SINGLE='hello$QBASE'",
        'DOUBLE="hello$QBASE"',
        "BACKTICK=`hello$QBASE`",
        "ESCAPED=hello\\$QBASE",
        "BRACE=${QBASE}-x",
        "UNDEF=pre$NOPE-post",
        "EXPORTED=before",
        "export EXPORTED=after",
        "HASH=value # comment",
        'SPACED="a b"',
        'MULTILINE="line1',
        'line2"',
        "",
      ].join("\n"),
    });
    const script = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(
      [
        "QBASE",
        "SINGLE",
        "DOUBLE",
        "BACKTICK",
        "ESCAPED",
        "BRACE",
        "UNDEF",
        "EXPORTED",
        "HASH",
        "SPACED",
        "MULTILINE",
      ],
    )}.map((key) => [key, process.env[key]]))))`;
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--env-file=.env.quotes",
        "-e",
        script,
      ],
      { cwd: dir, env: cleanEnv(), stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      QBASE: "world",
      SINGLE: "helloworld",
      DOUBLE: "helloworld",
      BACKTICK: "helloworld",
      ESCAPED: "hello$QBASE",
      BRACE: "world-x",
      UNDEF: "pre-post",
      EXPORTED: "after",
      HASH: "value",
      SPACED: "a b",
      MULTILINE: "line1\nline2",
    });
  });
});

describe("Bun.env aliases", () => {
  test("Bun.env is process.env; import.meta.env is process.env on 1.4.5", () => {
    expect(Bun.env).toBe(process.env);
    const metaEnv = (import.meta as { env?: Record<string, unknown> }).env;
    if (metaEnv === process.env) {
      expect(metaEnv).toBe(process.env);
    } else {
      // The 1.4.6-canary test runner injects Vite's env object (91 keys against 84);
      // 1.4.5 predates it and keeps `import.meta.env === process.env`.
      expect(metaEnv).toMatchObject({
        MODE: "test",
        DEV: true,
        PROD: false,
        SSR: true,
        BASE_URL: "/",
      });
    }

    const name = `BUN_ENV_ALIAS_${process.pid}`;
    try {
      Bun.env[name] = "via-bun";
      expect(process.env[name]).toBe("via-bun");
      process.env[name] = "via-process";
      expect(Bun.env[name]).toBe("via-process");
      delete Bun.env[name];
      expect(process.env[name]).toBeUndefined();
    } finally {
      delete process.env[name];
    }
  });

  test.skipIf(process.platform === "win32")(
    "a node symlink disables automatic .env loading",
    () => {
      const dir = project({ ".env": "BASE=dotenv\n" });
      const bin = join(dir, "bin");
      mkdirSync(bin);
      symlinkSync(process.execPath, join(bin, "node"));
      const script = "console.log(String(process.env.BASE))";
      const result = Bun.spawnSync([join(bin, "node"), "-e", script], {
        cwd: dir,
        env: {
          ...cleanEnv(),
          PATH: `${bin}:${process.env.PATH ?? ""}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim()).toBe("undefined");
    },
  );
});

describe("environment mutation and tooling", () => {
  test("BUN_OPTIONS prepends arguments", () => {
    const dir = project({ ".env.opt": "OPT=from-options\n" });
    const result = Bun.spawnSync(
      [process.execPath, "-e", "console.log(String(process.env.OPT))"],
      {
        cwd: dir,
        env: { ...cleanEnv(), BUN_OPTIONS: "--env-file=.env.opt" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe("from-options");
  });

  test("bunfig env = false disables defaults but keeps explicit --env-file", () => {
    const dir = project({
      "bunfig.toml": "env = false\n",
      ".env": "BF=dotenv\n",
    });
    const script = "console.log(String(process.env.BF))";
    const run = (args: string[]): string =>
      Bun.spawnSync([process.execPath, ...args, "-e", script], {
        cwd: dir,
        env: cleanEnv(),
        stdout: "pipe",
        stderr: "pipe",
      })
        .stdout.toString()
        .trim();
    expect(run([])).toBe("undefined");
    expect(run(["--env-file=.env"])).toBe("dotenv");
  });

  test("BUN_RUNTIME_TRANSPILER_CACHE_PATH writes .pile files; 0 disables", () => {
    const dir = project({});
    const source = Array.from(
      { length: 400 },
      (_, index) => `export const value${index}: number = ${index};`,
    ).join("\n");
    writeFileSync(join(dir, "big.ts"), source);
    const cacheDir = join(dir, "cache");
    mkdirSync(cacheDir);
    const run = (value: string) =>
      Bun.spawnSync([process.execPath, "big.ts"], {
        cwd: dir,
        env: { ...cleanEnv(), BUN_RUNTIME_TRANSPILER_CACHE_PATH: value },
        stdout: "pipe",
        stderr: "pipe",
      });
    const pileCount = (): number =>
      readdirSync(cacheDir, { recursive: true })
        .map(String)
        .filter((name) => name.endsWith(".pile")).length;

    expect(run(cacheDir).exitCode).toBe(0);
    expect(pileCount()).toBe(1);

    // Content-addressed: an identical file under another name adds no second entry.
    writeFileSync(join(dir, "big-copy.ts"), source);
    expect(run(cacheDir).exitCode).toBe(0);
    expect(pileCount()).toBe(1);

    rmSync(cacheDir, { recursive: true, force: true });
    mkdirSync(cacheDir);
    expect(run("0").exitCode).toBe(0);
    expect(pileCount()).toBe(0);

    // Files at or below 4 KB are not cached.
    const smallDir = project({});
    const smallCache = join(smallDir, "cache");
    mkdirSync(smallCache);
    writeFileSync(join(smallDir, "small.ts"), "export const small = 1;\n");
    const smallRun = Bun.spawnSync([process.execPath, "small.ts"], {
      cwd: smallDir,
      env: { ...cleanEnv(), BUN_RUNTIME_TRANSPILER_CACHE_PATH: smallCache },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(smallRun.exitCode).toBe(0);
    expect(
      readdirSync(smallCache, { recursive: true }).filter((name) =>
        String(name).endsWith(".pile"),
      ),
    ).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "a worker thread inherits values from a piped --env-file",
    async () => {
      const dir = project({
        "parent.ts": `import { Worker } from "node:worker_threads";
const worker = new Worker(new URL("./worker.ts", import.meta.url));
worker.on("message", (message) => {
  console.log(JSON.stringify({ parent: process.env.PIPEONLY ?? "unset", ...message }));
  process.exit(0);
});`,
        "worker.ts": `import { parentPort } from "node:worker_threads";
parentPort?.postMessage({ worker: process.env.PIPEONLY ?? "unset" });`,
      });
      const proc = Bun.spawn(
        [process.execPath, "--env-file=/dev/stdin", "parent.ts"],
        {
          cwd: dir,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      proc.stdin.write("PIPEONLY=workerok\n");
      proc.stdin.end();
      const output = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      expect(JSON.parse(output.trim())).toEqual({
        parent: "workerok",
        worker: "workerok",
      });
    },
  );

  test("bun --print process.env prints an inspected ProcessEnv object", () => {
    const result = Bun.spawnSync([process.execPath, "--print", "process.env"], {
      env: cleanEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toMatch(/^ProcessEnv \{\n/);
  });

  test("NODE_ENV values other than production/test fall back to development files", () => {
    const dir = project({
      ".env": "BASE=base\n",
      ".env.development": "DEV=dev\n",
      ".env.development.local": "DEVLOCAL=devlocal\n",
      ".env.staging": "STAGING=staging\n",
      ".env.staging.local": "STAGINGLOCAL=staginglocal\n",
      ".env.local": "LOCAL=local\n",
    });
    const staging = printEnv(dir, [], { ...cleanEnv(), NODE_ENV: "staging" });
    expect(staging).toMatchObject({
      BASE: "base",
      DEV: "dev",
      DEVLOCAL: "devlocal",
      LOCAL: "local",
    });
    expect(staging.STAGING).toBeUndefined();
    expect(staging.STAGINGLOCAL).toBeUndefined();

    const empty = printEnv(dir, [], { ...cleanEnv(), NODE_ENV: "" });
    expect(empty).toMatchObject({ DEV: "dev", DEVLOCAL: "devlocal" });
  });

  test("programmatic assignment stringifies; default spawns keep the launch snapshot", () => {
    const name = `BUN_ASSIGN_${process.pid}`;
    try {
      (process.env as Record<string, string>)[name] = 42 as never;
      expect(process.env[name]).toBe("42");

      const script = `console.log(String(process.env.${name}))`;
      const snapshot = Bun.spawnSync([process.execPath, "-e", script], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(snapshot.stdout.toString().trim()).toBe("undefined");

      const explicit = Bun.spawnSync([process.execPath, "-e", script], {
        stdout: "pipe",
        stderr: "pipe",
        env: process.env,
      });
      expect(explicit.stdout.toString().trim()).toBe("42");
    } finally {
      delete process.env[name];
    }
  });

  test(".env empty and whitespace-only values are empty strings", () => {
    const dir = project({ ".env.empty": "EMPTY=\nSPACED=   \n" });
    const script = `console.log(JSON.stringify({ EMPTY: process.env.EMPTY, SPACED: process.env.SPACED }))`;
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--env-file=.env.empty",
        "-e",
        script,
      ],
      { cwd: dir, env: cleanEnv(), stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      EMPTY: "",
      SPACED: "",
    });
  });

  test("bun run loads .env for package scripts", () => {
    const dir = project({
      ".env": "RUNVAR=dotenv-run\n",
      "package.json": JSON.stringify({
        name: "env-run-probe",
        scripts: {
          show: 'bun -e "console.log(String(process.env.RUNVAR))"',
        },
      }),
    });
    const result = Bun.spawnSync([process.execPath, "run", "show"], {
      cwd: dir,
      env: cleanEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("dotenv-run");
  });

  test.skipIf(process.platform === "win32")(
    "bun test --parallel reuses a piped --env-file",
    async () => {
      const dir = project({
        "a.test.ts": `import { test } from "bun:test"; test("a", () => { console.log("PARVAR=" + String(process.env.PARVAR)); });`,
        "b.test.ts": `import { test } from "bun:test"; test("b", () => { console.log("PARVAR=" + String(process.env.PARVAR)); });`,
      });
      const proc = Bun.spawn(
        [
          process.execPath,
          "test",
          "--parallel",
          "--env-file=/dev/stdin",
          "a.test.ts",
          "b.test.ts",
        ],
        {
          cwd: dir,
          env: cleanEnv(),
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      proc.stdin.write("PARVAR=from-pipe\n");
      proc.stdin.end();
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const output = stdout + stderr;
      expect(await proc.exited).toBe(0);
      expect(output.match(/PARVAR=from-pipe/g)).toHaveLength(2);
    },
  );
});
