/**
 * @file tests/bun_yaml_contract.test.ts
 * @description Re-measures the `Bun.YAML` claims the repo relies on: parse semantics and the
 * `.yaml` module loader. Measured 2026-12-04 on Bun 1.4.5+a7733435c.
 *
 * Not covered: official-suite conformance, `bun --hot` reloading, and userland `${ENV}`
 * interpolation (not a Bun feature). The un-awaited hydration footgun is
 * `scripts/lint-yaml-await.ts`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const CONFIG_YAML = `database:
  host: localhost
  port: 5432
  name: myapp
redis:
  host: localhost
  port: 6379
features:
  auth: true
  rateLimit: true
  analytics: false
`;

const temps: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bun-yaml-"));
  temps.push(dir);
  return dir;
}

function run(
  args: readonly string[],
  cwd: string,
): { code: number; out: string } {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    out: result.stdout.toString() + result.stderr.toString(),
  };
}

afterEach(async () => {
  await Promise.all(
    temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("Bun.YAML.parse", () => {
  test("multi-document streams, alias identity and cycles", () => {
    expect(Bun.YAML.parse("---\na: 1\n---\nb: 2\n")).toEqual([
      { a: 1 },
      { b: 2 },
    ]);

    const shared = Bun.YAML.parse("a: &x {v: 1}\nb: *x\n") as {
      a: { v: number };
      b: { v: number };
    };
    expect(shared.a).toBe(shared.b);

    const cyclic = Bun.YAML.parse("a: &x\n  self: *x\n") as {
      a: { self: unknown };
    };
    expect(cyclic.a.self).toBe(cyclic.a);
  });

  test("merge key, tags, blocks, directives and duplicates", () => {
    // Merge is shallow; this is why lib/guard/env.ts deep-merges.
    expect(
      Bun.YAML.parse(
        "defaults: &d\n  r:\n    x: 1\n    y: 2\ndev:\n  <<: *d\n  r:\n    x: 9\n",
      ),
    ).toEqual({ defaults: { r: { x: 1, y: 2 } }, dev: { r: { x: 9 } } });

    // Tags coerce unquoted scalars only.
    expect(
      Bun.YAML.parse(
        "a: !!int 42\nb: !!int '42'\nc: !!str 123\nd: !!bool true\ne: !!bool 'true'\nf: !!float 1.5\ng: !!float '1.5'\n",
      ),
    ).toEqual({
      a: 42,
      b: "42",
      c: "123",
      d: true,
      e: "true",
      f: 1.5,
      g: "1.5",
    });

    expect(Bun.YAML.parse("d: |\n  a\n  b\n")).toEqual({ d: "a\nb\n" });
    expect(Bun.YAML.parse("d: >\n  a\n  b\n")).toEqual({ d: "a b\n" });
    expect(Bun.YAML.parse("%YAML 1.2\n---\na: 1\n")).toEqual({ a: 1 });
    // Last duplicate wins; the docs do not constrain it, so it is pinned as measured.
    expect(Bun.YAML.parse("a: 1\na: 2\n")).toEqual({ a: 2 });
  });

  test("invalid YAML throws SyntaxError", () => {
    for (const source of ["invalid: yaml: content:", "\ta: 1", "a: ["]) {
      expect(() => Bun.YAML.parse(source)).toThrow(SyntaxError);
    }
  });
});

describe("YAML module loading", () => {
  test("runtime imports: default, named, dynamic, require, attribute, .yml", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "config.yaml"), CONFIG_YAML);
    await writeFile(join(dir, "data.txt"), "name: txt-yaml\nport: 8080\n");
    await writeFile(join(dir, "config2.yml"), "name: yml\nport: 9090\n");
    await writeFile(
      join(dir, "entry.ts"),
      `import config from "./config.yaml";
import { database, redis, features } from "./config.yaml";
import txt from "./data.txt" with { type: "yaml" };
import yml from "./config2.yml";
const dyn = await import("./config.yaml");
console.log(JSON.stringify({
  defaultName: config.database.name,
  named: [database.host, redis.port, features.auth],
  dynamic: [dyn.default.database.port, dyn.database.port],
  attribute: [txt.name, txt.port, yml.name],
}));
`,
    );
    await writeFile(
      join(dir, "cjs.cjs"),
      `const config = require("./config.yaml");
const { database } = require("./config.yaml");
console.log(config.database.name, database.port);
`,
    );

    const esm = run(["entry.ts"], dir);
    expect(esm.code).toBe(0);
    expect(JSON.parse(esm.out)).toEqual({
      defaultName: "myapp",
      named: ["localhost", 6379, true],
      dynamic: [5432, 5432],
      attribute: ["txt-yaml", 8080, "yml"],
    });

    const cjs = run(["cjs.cjs"], dir);
    expect(cjs.code).toBe(0);
    expect(cjs.out.trim()).toBe("myapp 5432");
  });

  test("build: bundle inlining, YAML entrypoint, browser target", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "package.json"), '{"type":"module"}\n');
    await writeFile(join(dir, "config.yaml"), CONFIG_YAML);
    await writeFile(
      join(dir, "entry.ts"),
      `import { database } from "./config.yaml";
console.log(database.name, database.port);
`,
    );

    const outdir = join(dir, "out");
    const built = await Bun.build({
      entrypoints: [join(dir, "entry.ts")],
      outdir,
      target: "bun",
    });
    expect(built.success).toBe(true);
    expect(await Bun.file(join(outdir, "entry.js")).text()).toContain(
      "localhost",
    );
    const executed = run([join(outdir, "entry.js")], dir);
    expect(executed.code).toBe(0);
    expect(executed.out.trim()).toBe("myapp 5432");

    // A YAML entrypoint becomes a JS module: default + named top-level exports.
    const yamlEntry = run(
      ["build", "config.yaml", "--outdir", "out-yaml"],
      dir,
    );
    expect(yamlEntry.code).toBe(0);
    const module = (await import(
      pathToFileURL(join(dir, "out-yaml", "config.js")).href
    )) as {
      default: { database: { name: string } };
      database: { name: string };
    };
    expect(module.default.database.name).toBe("myapp");
    expect(module.database.name).toBe("myapp");

    const browserOut = join(dir, "out-browser");
    const browser = await Bun.build({
      entrypoints: [join(dir, "entry.ts")],
      outdir: browserOut,
      target: "browser",
    });
    expect(browser.success).toBe(true);
    expect(await Bun.file(join(browserOut, "entry.js")).text()).toContain(
      "localhost",
    );
  });

  test("a cyclic alias is rejected at module import", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "cyclic.yaml"), "a: &x\n  self: *x\n");
    await writeFile(
      join(dir, "entry.ts"),
      `import cyclic from "./cyclic.yaml";\nconsole.log(cyclic);\n`,
    );

    const result = run(["entry.ts"], dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain(
      "Cyclic aliases are only supported by Bun.YAML.parse",
    );
  });
});
