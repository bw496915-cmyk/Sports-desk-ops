/**
 * @file tests/bun_npmrc_contract.test.ts
 * @description Re-measures the `.npmrc` load order, environment substitution, credential
 * matching and option translation documented on the pinned package-manager page.
 *
 * Every install runs against in-process mock registries with an isolated HOME/XDG and a
 * temp cache, so the operator's global bunfig and `BUN_CONFIG_REGISTRY` cannot leak in.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Recorded = { port: number; path: string; auth: string | null };

const requests: Recorded[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
const roots: string[] = [];

function startRegistry(): number {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      requests.push({
        port: server.port ?? 0,
        path: new URL(request.url).pathname,
        auth: request.headers.get("authorization"),
      });
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  return server.port ?? 0;
}

afterAll(() => {
  for (const server of servers) server.stop(true);
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function cleanEnv(home: string, cache: string): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;
  for (const name of [
    "BUN_CONFIG_REGISTRY",
    "BUN_CONFIG_TOKEN",
    "BUN_INSTALL",
    "BUN_OPTIONS",
    "NPM_CONFIG_REGISTRY",
    "NPM_CONFIG_TOKEN",
    "NPM_CONFIG_USERCONFIG",
    "NPM_CONFIG_IGNORE_SCRIPTS",
    "XDG_CACHE_HOME",
    "npm_config_ignore_scripts",
    "npm_config_registry",
    "npm_config_token",
    "npm_config_userconfig",
  ]) {
    delete env[name];
  }
  env.HOME = home;
  env.XDG_CONFIG_HOME = join(home, ".config");
  env.XDG_CACHE_HOME = join(home, ".cache");
  env.BUN_INSTALL_CACHE_DIR = cache;
  return env;
}

function project(
  files: Record<string, string>,
  homeFiles: Record<string, string> = {},
): { root: string; home: string; proj: string; cache: string } {
  const root = mkdtempSync(join(tmpdir(), "bun-npmrc-contract-"));
  roots.push(root);
  const home = join(root, "home");
  const proj = join(root, "proj");
  mkdirSync(home);
  mkdirSync(join(home, ".config"));
  mkdirSync(proj);
  for (const [name, content] of Object.entries(homeFiles)) {
    writeFileSync(join(home, name), content);
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(proj, name, ".."), { recursive: true });
    writeFileSync(join(proj, name), content);
  }
  return { root, home, proj, cache: join(root, "cache") };
}

function missingPackage(): Record<string, string> {
  return {
    "package.json": JSON.stringify({
      name: "npmrc-probe",
      version: "1.0.0",
      dependencies: { "missing-pkg-xyz": "1.0.0" },
    }),
  };
}

type Context = {
  root: string;
  home: string;
  proj: string;
  cache: string;
};

async function runBun(
  context: Context,
  args: string[],
  extraEnv: Record<string, string> = {},
  withCache = true,
): Promise<{ stdout: string; stderr: string }> {
  requests.length = 0;
  const env = cleanEnv(context.home, context.cache);
  if (!withCache) delete env.BUN_INSTALL_CACHE_DIR;
  const proc = Bun.spawn([process.execPath, ...args], {
    cwd: context.proj,
    env: { ...env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  return { stdout, stderr };
}

async function install(
  context: Context,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
  withCache = true,
): Promise<{ stdout: string; stderr: string }> {
  return runBun(context, ["install", ...args], extraEnv, withCache);
}

/** Pack a tiny package at test time and serve its npm metadata + tarball. */
async function startPackageRegistry(name: string): Promise<number> {
  const packageDir = mkdtempSync(join(tmpdir(), "bun-npmrc-pkg-"));
  roots.push(packageDir);
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ name, version: "1.0.0", main: "index.js" }),
  );
  writeFileSync(join(packageDir, "index.js"), `module.exports = "${name}";\n`);
  const packed = Bun.spawnSync([process.execPath, "pm", "pack"], {
    cwd: packageDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (packed.exitCode !== 0) {
    throw new Error(packed.stderr.toString());
  }
  const tarballName = readdirSync(packageDir).find((entry) =>
    entry.endsWith(".tgz"),
  );
  if (!tarballName) throw new Error("bun pm pack produced no tarball");
  const tarball = readFileSync(join(packageDir, tarballName));

  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      requests.push({
        port: Number(url.port),
        path,
        auth: request.headers.get("authorization"),
      });
      if (path === `/${name}`) {
        return Response.json({
          name,
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": {
              name,
              version: "1.0.0",
              main: "index.js",
              dist: {
                tarball: `${url.origin}/${name}-1.0.0.tgz`,
              },
            },
          },
        });
      }
      if (path === `/${name}-1.0.0.tgz`) {
        return new Response(tarball);
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  return server.port ?? 0;
}

function lastRequest(): Recorded | undefined {
  return requests.at(-1);
}

describe(".npmrc load order", () => {
  test("user < project .npmrc < bunfig < env < --registry", async () => {
    const first = startRegistry();
    const second = startRegistry();
    const context = project(missingPackage(), {
      ".npmrc": `registry=http://127.0.0.1:${first}/\n`,
    });
    writeFileSync(
      join(context.proj, ".npmrc"),
      `registry=http://127.0.0.1:${second}/\n`,
    );

    await install(context);
    expect(lastRequest()?.port).toBe(second);

    writeFileSync(
      join(context.proj, "bunfig.toml"),
      `[install]\nregistry = "http://127.0.0.1:${first}/"\n`,
    );
    await install(context);
    expect(lastRequest()?.port).toBe(first);

    await install(context, [], {
      BUN_CONFIG_REGISTRY: `http://127.0.0.1:${second}/`,
    });
    expect(lastRequest()?.port).toBe(second);

    await install(context, [`--registry=http://127.0.0.1:${first}/`], {
      BUN_CONFIG_REGISTRY: `http://127.0.0.1:${second}/`,
    });
    expect(lastRequest()?.port).toBe(first);
  });

  test("NPM_CONFIG_USERCONFIG replaces ~/.npmrc and project .npmrc wins", async () => {
    const user = startRegistry();
    const projectRegistry = startRegistry();
    const context = project(missingPackage(), {
      ".npmrc": `registry=http://127.0.0.1:${user}/\n`,
    });
    const userconfig = join(context.root, "userconfig.npmrc");
    writeFileSync(
      userconfig,
      `registry=http://127.0.0.1:${projectRegistry}/\n`,
    );

    await install(context, [], { NPM_CONFIG_USERCONFIG: userconfig });
    expect(lastRequest()?.port).toBe(projectRegistry);

    writeFileSync(
      join(context.proj, ".npmrc"),
      `registry=http://127.0.0.1:${user}/\n`,
    );
    await install(context, [], { NPM_CONFIG_USERCONFIG: userconfig });
    expect(lastRequest()?.port).toBe(user);
  });
});

describe(".npmrc values and credentials", () => {
  function authContext(port: number, lines: string[]) {
    return project({
      ...missingPackage(),
      ".npmrc": [`registry=http://127.0.0.1:${port}/`, ...lines, ""].join("\n"),
    });
  }

  test("${NAME} stays literal when unset; ${NAME?} becomes empty", async () => {
    const port = startRegistry();
    const literal = authContext(port, [
      `//127.0.0.1:${port}/:_authToken=\${TOKEN}`,
    ]);
    await install(literal);
    expect(lastRequest()?.auth).toBe("Bearer ${TOKEN}");

    const omitted = authContext(port, [
      `//127.0.0.1:${port}/:_authToken=\${TOKEN?}`,
    ]);
    await install(omitted);
    expect(lastRequest()?.auth).toBeNull();

    const provided = authContext(port, [
      `//127.0.0.1:${port}/:_authToken=\${TOKEN}`,
    ]);
    await install(provided, [], { TOKEN: "secret-token" });
    expect(lastRequest()?.auth).toBe("Bearer secret-token");
  });

  test("comments, escapes and whitespace follow npm's rules", async () => {
    const port = startRegistry();
    const cases: Array<[string, string]> = [
      ["abc#comment", "Bearer abc"],
      ["abc\\#def", "Bearer abc#def"],
      ["abc\\;def", "Bearer abc;def"],
      ["  spaced  ", "Bearer spaced"],
    ];
    for (const [value, expected] of cases) {
      const context = authContext(port, [
        `//127.0.0.1:${port}/:_authToken=${value}`,
      ]);
      await install(context);
      expect(lastRequest()?.auth).toBe(expected);
    }
  });

  test("credential matching drops path segments until a key matches", async () => {
    const port = startRegistry();
    const make = (lines: string[]) =>
      project({
        ...missingPackage(),
        ".npmrc": [
          `registry=http://127.0.0.1:${port}/team/a/`,
          ...lines,
          "",
        ].join("\n"),
      });
    const full = make([
      `//127.0.0.1:${port}/team/a/:_authToken=full`,
      `//127.0.0.1:${port}/team/:_authToken=team`,
      `//127.0.0.1:${port}/:_authToken=host`,
    ]);
    await install(full);
    expect(lastRequest()?.auth).toBe("Bearer full");

    const team = make([
      `//127.0.0.1:${port}/team/:_authToken=team`,
      `//127.0.0.1:${port}/:_authToken=host`,
    ]);
    await install(team);
    expect(lastRequest()?.auth).toBe("Bearer team");

    const host = make([`//127.0.0.1:${port}/:_authToken=host`]);
    await install(host);
    expect(lastRequest()?.auth).toBe("Bearer host");
  });

  test("bunfig and env tokens beat a //host/ line", async () => {
    const port = startRegistry();
    const context = project({
      ...missingPackage(),
      ".npmrc": [
        `registry=http://127.0.0.1:${port}/`,
        `//127.0.0.1:${port}/:_authToken=npmrc-token`,
        "",
      ].join("\n"),
    });
    writeFileSync(
      join(context.proj, "bunfig.toml"),
      `[install]\nregistry = { url = "http://127.0.0.1:${port}/", token = "bunfig-token" }\n`,
    );
    await install(context);
    expect(lastRequest()?.auth).toBe("Bearer bunfig-token");

    await install(context, [], { NPM_CONFIG_TOKEN: "env-token" });
    expect(lastRequest()?.auth).toBe("Bearer env-token");
  });

  test("scoped registry and an empty scope registry", async () => {
    const first = startRegistry();
    const second = startRegistry();
    const context = project({
      "package.json": JSON.stringify({
        name: "scope-probe",
        version: "1.0.0",
        dependencies: { "@test/missing-pkg": "1.0.0" },
      }),
      ".npmrc": [
        `registry=http://127.0.0.1:${first}/`,
        `@test:registry=http://127.0.0.1:${second}/`,
        "",
      ].join("\n"),
    });
    await install(context);
    expect(lastRequest()?.port).toBe(second);

    writeFileSync(
      join(context.proj, ".npmrc"),
      `registry=http://127.0.0.1:${first}/\n@test:registry=\n`,
    );
    await install(context);
    expect(lastRequest()?.port).toBe(first);
  });
});

describe(".npmrc option translation", () => {
  function fileDeps(): Record<string, string> {
    const root = mkdtempSync(join(tmpdir(), "bun-npmrc-deps-"));
    roots.push(root);
    const depA = join(root, "depA");
    const depB = join(root, "depB");
    mkdirSync(depA, { recursive: true });
    mkdirSync(depB, { recursive: true });
    writeFileSync(
      join(depA, "package.json"),
      JSON.stringify({ name: "depa", version: "1.0.0" }),
    );
    writeFileSync(
      join(depB, "package.json"),
      JSON.stringify({ name: "depb", version: "1.0.0" }),
    );
    return {
      "package.json": JSON.stringify({
        name: "options-probe",
        version: "1.0.0",
        dependencies: { depa: `file:${depA}` },
        devDependencies: { depb: `file:${depB}` },
      }),
    };
  }

  test("omit/include, dry-run and the isolated linker", async () => {
    const context = project(fileDeps());
    const has = (name: string) =>
      existsSync(join(context.proj, "node_modules", name));

    writeFileSync(
      join(context.proj, ".npmrc"),
      "omit=dev\ninclude=dev\nnode-linker=isolated\n",
    );
    await install(context);
    expect(has("depa")).toBe(true);
    expect(has("depb")).toBe(true);
    expect(
      lstatSync(join(context.proj, "node_modules", "depa")).isSymbolicLink(),
    ).toBe(true);
    expect(existsSync(join(context.proj, "node_modules", ".bun"))).toBe(true);

    const dryRun = project(fileDeps());
    writeFileSync(join(dryRun.proj, ".npmrc"), "dry-run=true\n");
    await install(dryRun);
    expect(existsSync(join(dryRun.proj, "node_modules"))).toBe(false);
    expect(existsSync(join(dryRun.proj, "bun.lock"))).toBe(false);
  });

  test("cache is relative to the .npmrc that declares it", async () => {
    const context = project(fileDeps());
    writeFileSync(join(context.proj, ".npmrc"), "cache=./relcache\n");
    await install(context, [], {}, false);
    expect(existsSync(join(context.proj, "relcache"))).toBe(true);
    expect(existsSync(join(context.proj, "node_modules", "depa"))).toBe(true);
  });

  test("node-linker and install-strategy aliases map to isolated/hoisted", async () => {
    const cases: Array<[string, boolean]> = [
      ["node-linker=pnpm", true],
      ["install-strategy=linked", true],
      ["node-linker=node-modules", false],
      ["install-strategy=hoisted", false],
    ];
    for (const [config, isolated] of cases) {
      const context = project(fileDeps());
      writeFileSync(join(context.proj, ".npmrc"), `${config}\n`);
      await install(context);
      expect(
        lstatSync(join(context.proj, "node_modules", "depa")).isSymbolicLink(),
      ).toBe(isolated);
      expect(existsSync(join(context.proj, "node_modules", ".bun"))).toBe(
        isolated,
      );
    }
  });
});

describe("bunfig scopes and registries", () => {
  function scopedContext(bunfig: string, npmrc = "") {
    const port = startRegistry();
    const context = project({
      "package.json": JSON.stringify({
        name: "scope-probe",
        version: "1.0.0",
        dependencies: { "@test/missing-pkg": "1.0.0" },
      }),
      "bunfig.toml": bunfig.replaceAll("$PORT", String(port)),
      ".npmrc": npmrc.replaceAll("$PORT", String(port)),
    });
    return { context, port };
  }

  test("scope URL credentials are percent-decoded", async () => {
    const { context } = scopedContext(
      '[install.scopes]\n"@test" = "http://u:p%40ss@127.0.0.1:$PORT/"\n',
    );
    await install(context);
    // base64("u:p@ss")
    expect(lastRequest()?.auth).toBe("Basic dTpwQHNz");
  });

  test("scope username/password fields are sent as written", async () => {
    const { context } = scopedContext(
      '[install.scopes]\n"@test" = { username = "u", password = "p@ss", url = "http://127.0.0.1:$PORT/" }\n',
    );
    await install(context);
    expect(lastRequest()?.auth).toBe("Basic dTpwQHNz");
  });

  test("scope URL credentials decode and env refs are sent as written", async () => {
    const port = startRegistry();
    const pkg = JSON.stringify({
      name: "scope-probe",
      version: "1.0.0",
      dependencies: { "@test/missing-pkg": "1.0.0" },
    });

    const plain = project({
      "package.json": pkg,
      "bunfig.toml": `[install.scopes]\n"@test" = "http://u:p@127.0.0.1:${port}/"\n`,
    });
    await install(plain);
    expect(lastRequest()?.auth).toBe("Basic dTpw");

    const encoded = project({
      "package.json": pkg,
      "bunfig.toml": `[install.scopes]\n"@test" = "http://u%40x:p@127.0.0.1:${port}/"\n`,
    });
    await install(encoded);
    expect(lastRequest()?.auth).toBe("Basic dUB4OnA=");

    const envRefs = project({
      "package.json": pkg,
      "bunfig.toml": `[install.scopes]\n"@test" = { username = "$SUSER", password = "$SPASS", url = "http://127.0.0.1:${port}/" }\n`,
    });
    await install(envRefs, [], { SUSER: "u2", SPASS: "p2" });
    expect(lastRequest()?.auth).toBe("Basic dTI6cDI=");
  });

  test("a missing scope password falls back to .npmrc basic credentials", async () => {
    const port = startRegistry();
    const context = project({
      "package.json": JSON.stringify({
        name: "scope-probe",
        version: "1.0.0",
        dependencies: { "@test/missing-pkg": "1.0.0" },
      }),
      "bunfig.toml": `[install.scopes]\n"@test" = { username = "u", password = "$MISSING_PASS", url = "http://127.0.0.1:${port}/" }\n`,
      ".npmrc": `//127.0.0.1:${port}/:username=nu\n//127.0.0.1:${port}/:_password=bnA=\n`,
    });
    const result = await install(context);
    expect(result.stderr).toContain(
      "registry password references unset variable $MISSING_PASS",
    );
    expect(lastRequest()?.auth).toBe("Basic bnU6bnA=");
  });

  test("multiple scopes route to their own registries", async () => {
    const first = startRegistry();
    const second = startRegistry();
    const context = project({
      "package.json": JSON.stringify({
        name: "scope-probe",
        version: "1.0.0",
        dependencies: {
          "@test/missing-pkg": "1.0.0",
          "@other/other-pkg": "1.0.0",
        },
      }),
      "bunfig.toml": `[install.scopes]\n"@test" = "http://127.0.0.1:${first}/"\n"@other" = "http://127.0.0.1:${second}/"\n`,
    });
    await install(context);
    expect(requests.map((row) => row.port).sort()).toEqual(
      [first, second].sort(),
    );
  });

  test("unset scope token warns and falls back to .npmrc credentials", async () => {
    const { context } = scopedContext(
      '[install.scopes]\n"@test" = { token = "$MISSING_TOKEN", url = "http://127.0.0.1:$PORT/" }\n',
      "//127.0.0.1:$PORT/:_authToken=npmrc-fallback\n",
    );
    const result = await install(context);
    expect(result.stderr).toContain(
      "registry token references unset variable $MISSING_TOKEN, ignoring credential",
    );
    expect(lastRequest()?.auth).toBe("Bearer npmrc-fallback");
  });

  test("unset scope token without .npmrc sends no credential", async () => {
    const { context } = scopedContext(
      '[install.scopes]\n"@test" = { token = "$MISSING_TOKEN", url = "http://127.0.0.1:$PORT/" }\n',
    );
    const result = await install(context);
    expect(result.stderr).toContain("registry token references unset variable");
    expect(lastRequest()?.auth).toBeNull();
  });

  test("a set environment token is sent", async () => {
    const { context } = scopedContext(
      '[install.scopes]\n"@test" = { token = "$MISSING_TOKEN", url = "http://127.0.0.1:$PORT/" }\n',
    );
    const result = await install(context, [], { MISSING_TOKEN: "env-token" });
    expect(result.stderr).not.toContain("references unset variable");
    expect(lastRequest()?.auth).toBe("Bearer env-token");
  });

  describe("registry-dependent npmrc options", () => {
    function dependency(context: Context, name: string): string | undefined {
      const pkg = JSON.parse(
        readFileSync(join(context.proj, "package.json"), "utf8"),
      ) as { dependencies?: Record<string, string> };
      return pkg.dependencies?.[name];
    }

    test("save-exact controls the prefix written by bun add", async () => {
      const port = await startPackageRegistry("savepkg");
      const base = {
        "package.json": JSON.stringify({
          name: "save-probe",
          version: "1.0.0",
        }),
      };
      const caret = project({
        ...base,
        ".npmrc": `registry=http://127.0.0.1:${port}/\n`,
      });
      await runBun(caret, ["add", "savepkg"]);
      expect(dependency(caret, "savepkg")).toBe("^1.0.0");

      const exact = project({
        ...base,
        ".npmrc": `registry=http://127.0.0.1:${port}/\nsave-exact=true\n`,
      });
      await runBun(exact, ["add", "savepkg"]);
      expect(dependency(exact, "savepkg")).toBe("1.0.0");
    });

    test("link-workspace-packages=false takes the registry copy", async () => {
      const port = await startPackageRegistry("wsdep");
      const files = {
        "package.json": JSON.stringify({
          name: "workspace-probe",
          version: "1.0.0",
          private: true,
          workspaces: ["packages/*"],
          dependencies: { wsdep: "1.0.0" },
        }),
        "packages/wsdep/package.json": JSON.stringify({
          name: "wsdep",
          version: "1.0.0",
          main: "index.js",
        }),
        "packages/wsdep/index.js": 'module.exports = "workspace";\n',
      };

      const linked = project({
        ...files,
        ".npmrc": `registry=http://127.0.0.1:${port}/\n`,
      });
      await install(linked);
      expect(readlinkSync(join(linked.proj, "node_modules", "wsdep"))).toBe(
        "../packages/wsdep",
      );

      const fetched = project({
        ...files,
        ".npmrc": `registry=http://127.0.0.1:${port}/\nlink-workspace-packages=false\n`,
      });
      await install(fetched);
      expect(
        readlinkSync(join(fetched.proj, "node_modules", "wsdep")),
      ).toContain(".bun/wsdep@1.0.0");
    });

    test("public-hoist-pattern exposes a transitive package at the root", async () => {
      const files = {
        "package.json": JSON.stringify({
          name: "hoist-probe",
          version: "1.0.0",
          dependencies: { depa: "file:./depA" },
        }),
        "depA/package.json": JSON.stringify({
          name: "depa",
          version: "1.0.0",
          main: "index.js",
          dependencies: { depb: "file:../depB" },
        }),
        "depA/index.js": 'module.exports = require("depb");\n',
        "depB/package.json": JSON.stringify({
          name: "depb",
          version: "1.0.0",
          main: "index.js",
        }),
        "depB/index.js": 'module.exports = "depb";\n',
      };

      const context = project({
        ...files,
        ".npmrc": "node-linker=isolated\n",
      });
      await install(context);
      expect(existsSync(join(context.proj, "node_modules", "depb"))).toBe(
        false,
      );

      writeFileSync(
        join(context.proj, ".npmrc"),
        "node-linker=isolated\npublic-hoist-pattern=*depb*\n",
      );
      await install(context);
      expect(
        lstatSync(join(context.proj, "node_modules", "depb")).isSymbolicLink(),
      ).toBe(true);
    });
  });
});
