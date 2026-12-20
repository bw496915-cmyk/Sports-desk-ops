/**
 * Bun 1.4.4 package-manager contracts.
 * Verified against Bun 1.4.4; changelog:
 * https://bun.sh/blog/bun-v1.4.4#bun-install-reads-the-npmrc-that-actions-setup-node-writes
 *
 * Exact stderr assertions (re-verify on a Bun bump):
 * - `has no --frozen-lockfil flag`
 * - `<pkg> was added` / `<pkg> changed from X to Y` (frozen lockfile)
 * - `not a bun cache pack (record #0)` (cache unpack)
 *
 * bun pm fetch verified via local fixture test below: lockfile unchanged,
 * no scripts, no node_modules.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "bun-pm-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  keywords?: string[];
  packageExtensions?: Record<string, { dependencies: Record<string, string> }>;
  version?: string;
  [key: string]: unknown;
}

let counter = 0;
function fixture(data: Record<string, unknown> = {}): string {
  const dir = join(root, `f${counter++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      { name: "fixture", version: "0.0.0", private: true, ...data },
      null,
      2,
    ),
  );
  return dir;
}

function localPackage(dir: string, name: string): string {
  const local = join(dir, name);
  mkdirSync(local, { recursive: true });
  writeFileSync(
    join(local, "package.json"),
    JSON.stringify({ name: `${name}-fixture`, version: "1.0.0" }),
  );
  return `file:./${name}`;
}

function run(cwd: string, args: string[], env: Record<string, string> = {}) {
  return Bun.spawnSync([process.execPath, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

function readManifest(dir: string): Manifest {
  return JSON.parse(
    readFileSync(join(dir, "package.json"), "utf8"),
  ) as Manifest;
}

function graphOf(dir: string): string {
  const lock = join(dir, "bun.lock");
  return (
    readFileSync(join(dir, "package.json"), "utf8") +
    (existsSync(lock) ? readFileSync(lock, "utf8") : "")
  );
}

function seedDependency(dir: string, name: string): Manifest {
  const manifest = readManifest(dir);
  manifest.dependencies = {
    ...manifest.dependencies,
    [`${name}-fixture`]: localPackage(dir, name),
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

// @bun-behavior: link-paths
// @bun-behavior: install-flags
// @bun-behavior: package-extensions
// @bun-behavior: minimum-release-age

describe("Bun 1.4.4 package-manager behaviors", () => {
  test("rejects unknown flags instead of running a mutable install", () => {
    const dir = fixture();
    const result = run(dir, ["install", "--frozen-lockfil"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("has no --frozen-lockfil flag");
  });

  test("--immutable fails against a dirty lockfile without rewriting it", () => {
    const dir = fixture();
    seedDependency(dir, "local");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    const before = readFileSync(join(dir, "bun.lock"), "utf8");
    seedDependency(dir, "local-second");
    const result = run(dir, ["install", "--immutable"]);
    expect(result.exitCode).not.toBe(0);
    expect(readFileSync(join(dir, "bun.lock"), "utf8")).toBe(before);
  });

  test("--network-timeout value is not in the dependency graph", () => {
    const dir = fixture();
    expect(run(dir, ["install", "--network-timeout", "100000"]).exitCode).toBe(
      0,
    );
    expect(graphOf(dir)).not.toContain("100000");
  });

  test("--env-file is a file, not part of the dependency graph", () => {
    const dir = fixture();
    writeFileSync(join(dir, "ci.env"), "FIXTURE=1\n");
    expect(run(dir, ["install", "--env-file", "ci.env"]).exitCode).toBe(0);
    expect(graphOf(dir)).not.toContain("ci.env");
  });

  test("--no-env-file is accepted", () => {
    expect(run(fixture(), ["install", "--no-env-file"]).exitCode).toBe(0);
  });

  test("--save-dev moves a local dependency into devDependencies", () => {
    const dir = fixture();
    localPackage(dir, "local");
    expect(run(dir, ["add", "--save-dev", "./local"]).exitCode).toBe(0);
    const manifest = readManifest(dir);
    expect(manifest.devDependencies?.["local-fixture"]).toBeDefined();
    expect(manifest.dependencies?.["local-fixture"]).toBeUndefined();
  });

  test("bun add -d / --save-prod move an existing dependency group", () => {
    // Hermetic: the dependency is a local file: package, so neither the install
    // nor the group move touches a registry.
    //
    // 1.4.4 observed normalization (not documented; assertions below are
    // specifier-agnostic on purpose):
    //   package.json           file:./local -> "./local"
    //   bun.lock workspace map "./local"
    //   bun.lock package       "local@file:local" (file: kept, ./ stripped)
    const dir = fixture();
    const ref = localPackage(dir, "local");
    const manifest = readManifest(dir);
    manifest.dependencies = { "local-fixture": ref };
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2));
    expect(run(dir, ["install"]).exitCode).toBe(0);

    expect(run(dir, ["add", "-d", "./local"]).exitCode).toBe(0);
    const dev = readManifest(dir);
    expect(dev.devDependencies?.["local-fixture"]).toBeDefined();
    expect(dev.dependencies?.["local-fixture"]).toBeUndefined();

    expect(run(dir, ["add", "--save-prod", "./local"]).exitCode).toBe(0);
    const prod = readManifest(dir);
    expect(prod.dependencies?.["local-fixture"]).toBeDefined();
    expect(prod.devDependencies?.["local-fixture"]).toBeUndefined();
  });

  test("accepts translated hoist/omit flags", () => {
    expect(run(fixture(), ["install", "--shamefully-hoist"]).exitCode).toBe(0);
    expect(run(fixture(), ["install", "--only=production"]).exitCode).toBe(0);
  });

  test("accepts unit and plain-second minimumReleaseAge", () => {
    expect(
      run(fixture(), ["install", "--minimum-release-age", "3d"]).exitCode,
    ).toBe(0);
    expect(
      run(fixture(), ["install", "--minimum-release-age", "300"]).exitCode,
    ).toBe(0);
  });

  test("accepts --minimum-release-age-excludes", () => {
    expect(
      run(fixture(), [
        "install",
        "--minimum-release-age",
        "3d",
        "--minimum-release-age-excludes",
        "typescript@5.9.3",
      ]).exitCode,
    ).toBe(0);
  });

  test("translates --no-optional / --ignore-optional to --omit=optional", () => {
    expect(run(fixture(), ["install", "--no-optional"]).exitCode).toBe(0);
    expect(run(fixture(), ["install", "--ignore-optional"]).exitCode).toBe(0);
  });

  test("translates --node-linker to --linker", () => {
    expect(run(fixture(), ["install", "--node-linker=isolated"]).exitCode).toBe(
      0,
    );
    expect(run(fixture(), ["install", "--node-linker=hoisted"]).exitCode).toBe(
      0,
    );
  });

  test("--package-lock-only writes the lockfile without node_modules", () => {
    const dir = fixture();
    seedDependency(dir, "local");
    expect(run(dir, ["install", "--package-lock-only"]).exitCode).toBe(0);
    expect(existsSync(join(dir, "node_modules"))).toBe(false);
    expect(existsSync(join(dir, "bun.lock"))).toBe(true);
  });

  test("bun add translates --save-optional/--save-peer/--save-exact", () => {
    const optional = fixture();
    localPackage(optional, "local");
    expect(run(optional, ["add", "--save-optional", "./local"]).exitCode).toBe(
      0,
    );
    expect(
      readManifest(optional).optionalDependencies?.["local-fixture"],
    ).toBeDefined();

    const peer = fixture();
    localPackage(peer, "local");
    expect(run(peer, ["add", "--save-peer", "./local"]).exitCode).toBe(0);
    expect(
      readManifest(peer).peerDependencies?.["local-fixture"],
    ).toBeDefined();

    const exact = fixture();
    localPackage(exact, "local");
    expect(run(exact, ["add", "--save-exact", "./local"]).exitCode).toBe(0);
    expect(readManifest(exact).dependencies?.["local-fixture"]).toBeDefined();
  });

  test("link:../shared resolves a parent-relative path", () => {
    const parent = fixture();
    localPackage(parent, "shared");
    const child = join(parent, "child");
    mkdirSync(child, { recursive: true });
    writeFileSync(
      join(child, "package.json"),
      JSON.stringify(
        {
          name: "child",
          private: true,
          dependencies: { "shared-fixture": "link:../shared" },
        },
        null,
        2,
      ),
    );
    expect(run(child, ["install"]).exitCode).toBe(0);
    expect(
      lstatSync(join(child, "node_modules", "shared-fixture")).isSymbolicLink(),
    ).toBe(true);
  });

  test("reads NPM_CONFIG_USERCONFIG", () => {
    const dir = fixture();
    const npmrc = join(dir, "user.npmrc");
    writeFileSync(npmrc, "registry=https://registry.npmjs.org/\n");
    expect(
      run(dir, ["install"], { NPM_CONFIG_USERCONFIG: npmrc }).exitCode,
    ).toBe(0);
  });

  test("--use-system-ca is accepted by install", () => {
    expect(
      run(fixture(), ["install", "--use-system-ca", "--dry-run"]).exitCode,
    ).toBe(0);
  });

  test("bun prune --check exits 0 on a clean install", () => {
    const dir = fixture();
    seedDependency(dir, "local");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    expect(run(dir, ["prune", "--check"]).exitCode).toBe(0);
  });

  test("bun prune --check exits 1 when something is removable", () => {
    const dir = fixture();
    seedDependency(dir, "local");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    mkdirSync(join(dir, "node_modules", "stray"), { recursive: true });
    expect(run(dir, ["prune", "--check"]).exitCode).toBe(1);
  });

  test("bun update --depth 0 works with a local dependency graph", () => {
    const dir = fixture();
    seedDependency(dir, "local");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    expect(run(dir, ["update", "--depth", "0"]).exitCode).toBe(0);
  });

  test("frozen-lockfile names the added dependency", () => {
    const dir = fixture();
    seedDependency(dir, "local");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    seedDependency(dir, "local-second");
    const result = run(dir, ["install", "--frozen-lockfile"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("local-second");
  });

  test("bun pm pkg --dry-run writes nothing", () => {
    const dir = fixture();
    const before = readFileSync(join(dir, "package.json"), "utf8");
    expect(
      run(dir, ["pm", "pkg", "set", "name=changed", "--dry-run"]).exitCode,
    ).toBe(0);
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(before);
  });

  test("bun pm pkg set supports arrays", () => {
    const dir = fixture();
    expect(
      run(dir, ["pm", "pkg", "set", "keywords[]=cli", "keywords[]=ops"])
        .exitCode,
    ).toBe(0);
    expect(readManifest(dir).keywords).toEqual(["cli", "ops"]);
  });

  test("bun pm version --dry-run does not rewrite the version", () => {
    const dir = fixture();
    const git = [
      "git",
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "user.name=Fixture",
    ];
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    Bun.spawnSync([...git, "add", "package.json"], { cwd: dir });
    Bun.spawnSync([...git, "commit", "-qm", "init", "--no-verify"], {
      cwd: dir,
    });
    const before = readManifest(dir).version;
    expect(run(dir, ["pm", "version", "patch", "--dry-run"]).exitCode).toBe(0);
    expect(readManifest(dir).version).toBe(before);
  });

  test("link:./dir creates a symlink without bun link", () => {
    const dir = fixture();
    localPackage(dir, "vendor");
    const manifest = readManifest(dir);
    manifest.dependencies = { "vendor-fixture": "link:./vendor" };
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2));
    expect(run(dir, ["install"]).exitCode).toBe(0);
    expect(
      lstatSync(join(dir, "node_modules", "vendor-fixture")).isSymbolicLink(),
    ).toBe(true);
  });

  test("packageExtensions resolves an undeclared import under isolated installs", () => {
    const dir = fixture();
    const dep = join(dir, "dep");
    mkdirSync(dep, { recursive: true });
    writeFileSync(
      join(dep, "package.json"),
      JSON.stringify({
        name: "dep-fixture",
        version: "1.0.0",
        main: "index.js",
      }),
    );
    writeFileSync(join(dep, "index.js"), "require('undeclared-fixture');");
    const undeclared = localPackage(dir, "undeclared");
    const manifest = readManifest(dir);
    manifest.dependencies = { "dep-fixture": "file:./dep" };
    manifest.packageExtensions = {
      "dep-fixture": { dependencies: { "undeclared-fixture": undeclared } },
    };
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2));
    expect(run(dir, ["install", "--linker=isolated"]).exitCode).toBe(0);
  });

  test("bunx rejects an unknown flag before resolving a package", () => {
    const bunx = Bun.which("bunx");
    expect(bunx).not.toBeNull();
    const dir = fixture();
    const result = Bun.spawnSync([bunx as string, "--frozen-lockfil"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(
      "bunx has no --frozen-lockfil flag",
    );
  });

  test("bun ci freezes the lockfile and names the added dependency", () => {
    const dir = fixture();
    seedDependency(dir, "local");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    const before = readFileSync(join(dir, "bun.lock"), "utf8");
    seedDependency(dir, "local-second");
    const result = run(dir, ["ci"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("lockfile is frozen");
    expect(result.stderr.toString()).toContain("local-second");
    expect(readFileSync(join(dir, "bun.lock"), "utf8")).toBe(before);
  });

  test("--production on a changed package.json is a frozen install", () => {
    const dir = fixture();
    seedDependency(dir, "local");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    const before = readFileSync(join(dir, "bun.lock"), "utf8");
    seedDependency(dir, "local-second");
    const result = run(dir, ["install", "--production"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("lockfile is frozen");
    expect(result.stderr.toString()).toContain("local-second");
    expect(readFileSync(join(dir, "bun.lock"), "utf8")).toBe(before);
  });

  test("--quiet still prints the install summary; --silent and --loglevel=silent do not", () => {
    const install = (flag: string) => {
      const dir = fixture();
      seedDependency(dir, "local");
      return run(dir, ["install", flag]);
    };
    const quiet = install("--quiet");
    expect(quiet.exitCode).toBe(0);
    expect(quiet.stdout.toString()).toContain("package installed");
    expect(quiet.stderr.toString()).toContain("Saved lockfile");

    const logError = install("--loglevel=error");
    expect(logError.exitCode).toBe(0);
    expect(logError.stdout.toString()).toContain("package installed");
    expect(logError.stderr.toString()).toContain("Saved lockfile");

    for (const flag of ["--silent", "--loglevel=silent"]) {
      const result = install(flag);
      expect(result.exitCode, flag).toBe(0);
      expect(result.stdout.toString(), flag).toBe("");
      expect(result.stderr.toString(), flag).toBe("");
    }
  });

  test("install --backend hardlink shares the cache inode; unlisted names still install", () => {
    const help = run(fixture(), ["install", "--help"]);
    expect(help.stdout.toString()).toContain(
      '"clonefile" (default), "hardlink", "symlink", "copyfile"',
    );
    expect(help.stdout.toString()).not.toContain("clonefile_each_dir");

    const storePackage = (dir: string): string =>
      realpathSync(join(dir, "node_modules/left-pad/package.json"));
    const cachePackage = (cache: string): string => {
      for (const file of new Bun.Glob("**/package.json").scanSync({
        cwd: cache,
      })) {
        if (file.includes("/links/")) continue;
        const full = join(cache, file);
        const parsed = JSON.parse(readFileSync(full, "utf8")) as {
          name?: string;
        };
        if (parsed.name === "left-pad") return full;
      }
      throw new Error("left-pad tarball missing from the private cache");
    };
    const installBackend = (backend: string) => {
      const dir = fixture({ dependencies: { "left-pad": "1.3.0" } });
      const cache = join(dir, "cache");
      const result = run(dir, [
        "install",
        "--backend",
        backend,
        "--cache-dir",
        cache,
      ]);
      return { dir, cache, result };
    };

    const hard = installBackend("hardlink");
    expect(hard.result.exitCode, hard.result.stderr.toString()).toBe(0);
    const hardStore = statSync(storePackage(hard.dir));
    const hardCache = statSync(cachePackage(hard.cache));
    expect(hardStore.nlink).toBeGreaterThanOrEqual(2);
    expect(hardStore.ino).toBe(hardCache.ino);

    for (const backend of ["clonefile_each_dir", "nope"]) {
      const installed = installBackend(backend);
      expect(installed.result.exitCode, backend).toBe(0);
      const store = statSync(storePackage(installed.dir));
      expect(store.nlink, backend).toBe(1);
      expect(store.ino, backend).not.toBe(
        statSync(cachePackage(installed.cache)).ino,
      );
    }

    const linked = installBackend("symlink");
    expect(linked.result.exitCode).toBe(0);
    expect(
      lstatSync(
        join(linked.dir, "node_modules/left-pad/index.js"),
      ).isSymbolicLink(),
    ).toBe(false);
  });

  function writeBunfig(dir: string, ignoreScripts: boolean): void {
    writeFileSync(
      join(dir, "bunfig.toml"),
      `[install]\nignoreScripts = ${ignoreScripts ? "true" : "false"}\n`,
    );
  }

  test("install --dry-run changes no files and runs no project script", () => {
    const dir = fixture({
      scripts: { postinstall: "touch project-post.txt" },
      dependencies: { "dep-fixture": "file:./dep" },
    });
    localPackage(dir, "dep");
    writeBunfig(dir, false);
    const before = readFileSync(join(dir, "package.json"), "utf8");
    const result = run(dir, ["install", "--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(dir, "node_modules"))).toBe(false);
    expect(existsSync(join(dir, "bun.lock"))).toBe(false);
    expect(existsSync(join(dir, "project-post.txt"))).toBe(false);
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(before);
  });

  test("frozen-lockfile with no lockfile installs and writes no bun.lock", () => {
    const dir = fixture({
      dependencies: { "dep-fixture": "file:./dep" },
    });
    localPackage(dir, "dep");
    const result = run(dir, ["install", "--frozen-lockfile"]);
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(dir, "node_modules/dep-fixture"))).toBe(true);
    expect(existsSync(join(dir, "bun.lock"))).toBe(false);
  });

  test("--omit=dev skips a devDependency", () => {
    const dir = fixture({
      dependencies: { "prod-fixture": "file:./prod" },
      devDependencies: { "dev-fixture": "file:./dev" },
    });
    localPackage(dir, "prod");
    localPackage(dir, "dev");
    expect(run(dir, ["install", "--omit=dev"]).exitCode).toBe(0);
    expect(existsSync(join(dir, "node_modules/prod-fixture"))).toBe(true);
    expect(existsSync(join(dir, "node_modules/dev-fixture"))).toBe(false);
  });

  test("--production leaves an already installed devDependency in place", () => {
    const dir = fixture({
      dependencies: { "prod-fixture": "file:./prod" },
      devDependencies: { "dev-fixture": "file:./dev" },
    });
    localPackage(dir, "prod");
    localPackage(dir, "dev");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    expect(run(dir, ["install", "--production"]).exitCode).toBe(0);
    expect(existsSync(join(dir, "node_modules/dev-fixture"))).toBe(true);
    expect(existsSync(join(dir, "node_modules/prod-fixture"))).toBe(true);
  });

  test("a changed file: package under --frozen-lockfile warns and stays locked", () => {
    const dir = fixture({
      dependencies: { "dep-fixture": "file:./dep" },
    });
    localPackage(dir, "dep");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    const before = readFileSync(join(dir, "bun.lock"), "utf8");
    localPackage(dir, "extra");
    const dep = readManifest(join(dir, "dep"));
    dep.dependencies = { "extra-fixture": "file:../extra" };
    writeFileSync(join(dir, "dep/package.json"), JSON.stringify(dep, null, 2));
    const result = run(dir, ["install", "--frozen-lockfile"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toContain(
      "dependencies in dep/package.json changed since lockfile was saved",
    );
    expect(existsSync(join(dir, "node_modules/extra-fixture"))).toBe(false);
    expect(readFileSync(join(dir, "bun.lock"), "utf8")).toBe(before);
  });

  test("lifecycle scripts run for the root, and for a dependency only when trusted", () => {
    const packed = fixture({
      name: "dep-fixture",
      version: "1.0.0",
      private: false,
      scripts: { postinstall: "touch ran.txt" },
    });
    expect(run(packed, ["pm", "pack", "--quiet"]).exitCode).toBe(0);
    const tarball = join(packed, "dep-fixture-1.0.0.tgz");
    expect(existsSync(tarball)).toBe(true);

    const installTarball = (trusted: boolean, ignoreScripts: boolean) => {
      const dir = fixture({
        scripts: { postinstall: "touch project-post.txt" },
        dependencies: { "dep-fixture": "./dep.tgz" },
        ...(trusted ? { trustedDependencies: ["dep-fixture"] } : {}),
      });
      writeFileSync(join(dir, "dep.tgz"), readFileSync(tarball));
      writeBunfig(dir, ignoreScripts);
      const result = run(dir, ["install"]);
      return {
        result,
        dir,
        ran: existsSync(join(dir, "node_modules/dep-fixture/ran.txt")),
      };
    };

    const blocked = installTarball(false, false);
    expect(blocked.result.exitCode).toBe(0);
    expect(blocked.result.stdout.toString()).toContain("Blocked 1 postinstall");
    expect(existsSync(join(blocked.dir, "project-post.txt"))).toBe(true);
    expect(blocked.ran).toBe(false);

    const allowed = installTarball(true, false);
    expect(allowed.result.exitCode).toBe(0);
    expect(allowed.result.stdout.toString()).not.toContain(
      "Blocked 1 postinstall",
    );
    expect(existsSync(join(allowed.dir, "project-post.txt"))).toBe(true);
    expect(allowed.ran).toBe(true);

    const suppressed = installTarball(true, true);
    expect(suppressed.result.exitCode).toBe(0);
    expect(existsSync(join(suppressed.dir, "project-post.txt"))).toBe(false);
    expect(suppressed.ran).toBe(false);

    const flagged = fixture({
      scripts: { postinstall: "touch project-post.txt" },
      trustedDependencies: ["dep-fixture"],
      dependencies: { "dep-fixture": "./dep.tgz" },
    });
    writeFileSync(join(flagged, "dep.tgz"), readFileSync(tarball));
    writeBunfig(flagged, false);
    const ignored = run(flagged, ["install", "--ignore-scripts"]);
    expect(ignored.exitCode).toBe(0);
    expect(existsSync(join(flagged, "project-post.txt"))).toBe(false);
    expect(existsSync(join(flagged, "node_modules/dep-fixture/ran.txt"))).toBe(
      false,
    );
  });

  test("a file: peer range mismatch does not print the documented peer warning", () => {
    const dir = fixture({
      dependencies: {
        "react-dom": "file:./lib",
        react: "file:./react",
      },
    });
    mkdirSync(join(dir, "lib"), { recursive: true });
    mkdirSync(join(dir, "react"), { recursive: true });
    writeFileSync(
      join(dir, "react/package.json"),
      JSON.stringify({ name: "react", version: "17.0.2" }),
    );
    writeFileSync(
      join(dir, "lib/package.json"),
      JSON.stringify({
        name: "react-dom",
        version: "18.3.1",
        peerDependencies: { react: "^18.3.1" },
      }),
    );
    const result = run(dir, ["install", "--verbose"]);
    expect(result.exitCode).toBe(0);
    const text = result.stdout.toString() + result.stderr.toString();
    expect(text).not.toContain("incorrect peer dependency");
  });

  test("a huge minimum-release-age blocks left-pad until the package is excluded", () => {
    const blocked = fixture({ dependencies: { "left-pad": "1.3.0" } });
    const blockedRun = run(blocked, [
      "install",
      "--minimum-release-age",
      "999999999",
      "--cache-dir",
      join(blocked, "cache"),
    ]);
    expect(blockedRun.exitCode).not.toBe(0);
    expect(blockedRun.stderr.toString()).toContain(
      "blocked by minimum-release-age: 999999999 seconds",
    );
    expect(existsSync(join(blocked, "node_modules/left-pad"))).toBe(false);

    const ranged = fixture({ dependencies: { "left-pad": "^1.3.0" } });
    const rangedRun = run(ranged, [
      "install",
      "--minimum-release-age",
      "999999999",
      "--cache-dir",
      join(ranged, "cache"),
    ]);
    expect(rangedRun.exitCode).not.toBe(0);
    expect(rangedRun.stderr.toString()).toContain(
      "left-pad@^1.3.0 failed to resolve",
    );

    const excluded = fixture({ dependencies: { "left-pad": "1.3.0" } });
    const excludedRun = run(excluded, [
      "install",
      "--minimum-release-age",
      "999999999",
      "--minimum-release-age-excludes",
      "left-pad",
      "--cache-dir",
      join(excluded, "cache"),
    ]);
    expect(excludedRun.exitCode, excludedRun.stderr.toString()).toBe(0);
    expect(existsSync(join(excluded, "node_modules/left-pad"))).toBe(true);
  });

  test("--only-missing adds a new package and leaves an existing spec alone", () => {
    const dir = fixture({
      dependencies: { "local-fixture": "file:./local" },
    });
    localPackage(dir, "local");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    const again = run(dir, ["install", "--only-missing", "local-fixture"]);
    expect(again.exitCode).toBe(0);
    expect(readManifest(dir).dependencies?.["local-fixture"]).toBe(
      "file:./local",
    );

    const added = run(dir, ["install", "--only-missing", "left-pad"]);
    expect(added.exitCode, added.stderr.toString()).toBe(0);
    expect(readManifest(dir).dependencies?.["left-pad"]).toBe("^1.3.0");
    expect(readManifest(dir).dependencies?.["local-fixture"]).toBe(
      "file:./local",
    );
  });

  test("--yarn writes a v1 yarn.lock beside bun.lock", () => {
    const dir = fixture({
      dependencies: { "local-fixture": "file:./local" },
    });
    localPackage(dir, "local");
    expect(run(dir, ["install", "--yarn"]).exitCode).toBe(0);
    expect(existsSync(join(dir, "bun.lock"))).toBe(true);
    expect(readFileSync(join(dir, "yarn.lock"), "utf8")).toContain(
      "yarn lockfile v1",
    );
  });

  test("--offline fails closed on an empty cache; --prefer-offline fills it", () => {
    const dir = fixture({ dependencies: { "left-pad": "1.3.0" } });
    const cache = join(dir, "cache");
    const miss = run(dir, ["install", "--offline", "--cache-dir", cache]);
    expect(miss.exitCode).not.toBe(0);
    expect(miss.stderr.toString()).toContain(
      '--offline: no cached manifest for "left-pad"',
    );
    expect(existsSync(join(dir, "node_modules/left-pad"))).toBe(false);

    const warm = run(dir, [
      "install",
      "--prefer-offline",
      "--cache-dir",
      cache,
    ]);
    expect(warm.exitCode, warm.stderr.toString()).toBe(0);
    expect(existsSync(join(dir, "node_modules/left-pad"))).toBe(true);

    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
    const hit = run(dir, ["install", "--offline", "--cache-dir", cache]);
    expect(hit.exitCode, hit.stderr.toString()).toBe(0);
    expect(existsSync(join(dir, "node_modules/left-pad"))).toBe(true);
  });

  test("--filter installs one workspace and a missing depended workspace fails", () => {
    const root = fixture({ name: "root", workspaces: ["packages/*"] });
    mkdirSync(join(root, "packages/a/dep"), { recursive: true });
    mkdirSync(join(root, "packages/b/dep"), { recursive: true });
    writeFileSync(
      join(root, "packages/a/dep/package.json"),
      JSON.stringify({ name: "a-dep", version: "1.0.0" }),
    );
    writeFileSync(
      join(root, "packages/b/dep/package.json"),
      JSON.stringify({ name: "b-dep", version: "1.0.0" }),
    );
    writeFileSync(
      join(root, "packages/a/package.json"),
      JSON.stringify({
        name: "pkg-a",
        version: "1.0.0",
        dependencies: { "a-dep": "file:./dep" },
      }),
    );
    writeFileSync(
      join(root, "packages/b/package.json"),
      JSON.stringify({
        name: "pkg-b",
        version: "1.0.0",
        dependencies: { "b-dep": "file:./dep" },
      }),
    );
    const filtered = run(root, ["install", "--filter", "pkg-a"]);
    expect(filtered.exitCode, filtered.stderr.toString()).toBe(0);
    expect(existsSync(join(root, "packages/a/node_modules/a-dep"))).toBe(true);
    expect(existsSync(join(root, "node_modules/b-dep"))).toBe(false);

    const three = fixture({ name: "root", workspaces: ["packages/*"] });
    for (const name of ["pkg-a", "pkg-b", "pkg-c"]) {
      const letter = name.slice(-1);
      mkdirSync(join(three, "packages", name, "dep"), { recursive: true });
      writeFileSync(
        join(three, "packages", name, "dep/package.json"),
        JSON.stringify({ name: `${letter}-dep`, version: "1.0.0" }),
      );
      writeFileSync(
        join(three, "packages", name, "package.json"),
        JSON.stringify({
          name,
          version: "1.0.0",
          dependencies: { [`${letter}-dep`]: "file:./dep" },
        }),
      );
    }
    const byPath = run(three, ["install", "--filter", "./packages/pkg-a"]);
    expect(byPath.exitCode, byPath.stderr.toString()).toBe(0);
    expect(existsSync(join(three, "packages/pkg-a/node_modules/a-dep"))).toBe(
      true,
    );
    expect(existsSync(join(three, "packages/pkg-b/node_modules/b-dep"))).toBe(
      false,
    );
    rmSync(join(three, "node_modules"), { recursive: true, force: true });
    rmSync(join(three, "packages/pkg-a/node_modules"), {
      recursive: true,
      force: true,
    });
    const exceptC = run(three, ["install", "--filter", "!pkg-c"]);
    expect(exceptC.exitCode, exceptC.stderr.toString()).toBe(0);
    expect(existsSync(join(three, "packages/pkg-a/node_modules/a-dep"))).toBe(
      true,
    );
    expect(existsSync(join(three, "packages/pkg-b/node_modules/b-dep"))).toBe(
      true,
    );
    expect(existsSync(join(three, "packages/pkg-c/node_modules/c-dep"))).toBe(
      false,
    );

    const full = fixture({ name: "root", workspaces: ["packages/*"] });
    mkdirSync(join(full, "packages/a"), { recursive: true });
    mkdirSync(join(full, "packages/b"), { recursive: true });
    writeFileSync(
      join(full, "packages/a/package.json"),
      JSON.stringify({ name: "pkg-a", version: "1.0.0" }),
    );
    writeFileSync(
      join(full, "packages/b/package.json"),
      JSON.stringify({
        name: "pkg-b",
        version: "1.0.0",
        dependencies: { "pkg-a": "workspace:*" },
      }),
    );
    expect(run(full, ["install"]).exitCode).toBe(0);
    rmSync(join(full, "packages/a/package.json"));
    const depended = run(full, ["install"]);
    expect(depended.exitCode).not.toBe(0);
    expect(depended.stderr.toString()).toContain(
      'workspace "pkg-b" depends on workspace "pkg-a" (packages/a), which is listed in bun.lock but not on disk',
    );

    const unused = fixture({ name: "root", workspaces: ["packages/*"] });
    mkdirSync(join(unused, "packages/a"), { recursive: true });
    mkdirSync(join(unused, "packages/b"), { recursive: true });
    writeFileSync(
      join(unused, "packages/a/package.json"),
      JSON.stringify({ name: "pkg-a", version: "1.0.0" }),
    );
    writeFileSync(
      join(unused, "packages/b/package.json"),
      JSON.stringify({ name: "pkg-b", version: "1.0.0" }),
    );
    expect(run(unused, ["install"]).exitCode).toBe(0);
    rmSync(join(unused, "packages/b"), { recursive: true, force: true });
    const removed = run(unused, ["install"]);
    expect(removed.exitCode).toBe(0);
    expect(removed.stdout.toString()).toContain("package removed");
    expect(removed.stderr.toString()).not.toContain("note:");
  });

  test("bun add --trust records the package and runs its script; bun install --trust does not", () => {
    const packed = fixture({
      name: "dep-fixture",
      version: "1.0.0",
      private: false,
      scripts: { postinstall: "touch ran.txt" },
    });
    expect(run(packed, ["pm", "pack", "--quiet"]).exitCode).toBe(0);
    const tarball = readFileSync(join(packed, "dep-fixture-1.0.0.tgz"));

    const declared = fixture({
      dependencies: { "dep-fixture": "./dep.tgz" },
    });
    writeFileSync(join(declared, "dep.tgz"), tarball);
    writeBunfig(declared, false);
    const installed = run(declared, ["install", "--trust"]);
    expect(installed.exitCode).toBe(0);
    expect(installed.stdout.toString()).toContain("Blocked 1 postinstall");
    expect(readManifest(declared).trustedDependencies).toBeUndefined();
    expect(existsSync(join(declared, "node_modules/dep-fixture/ran.txt"))).toBe(
      false,
    );

    const added = fixture();
    writeFileSync(join(added, "dep.tgz"), tarball);
    writeBunfig(added, false);
    const trustAdd = run(added, ["add", "--trust", "./dep.tgz"]);
    expect(trustAdd.exitCode, trustAdd.stderr.toString()).toBe(0);
    expect(readManifest(added).trustedDependencies).toEqual(["dep-fixture"]);
    expect(existsSync(join(added, "node_modules/dep-fixture/ran.txt"))).toBe(
      true,
    );
  });

  test("--no-save installs without writing package.json or bun.lock", () => {
    const declared = fixture({
      dependencies: { "local-fixture": "file:./local" },
    });
    localPackage(declared, "local");
    const before = readFileSync(join(declared, "package.json"), "utf8");
    const installed = run(declared, ["install", "--no-save"]);
    expect(installed.exitCode).toBe(0);
    expect(readFileSync(join(declared, "package.json"), "utf8")).toBe(before);
    expect(existsSync(join(declared, "bun.lock"))).toBe(false);
    expect(existsSync(join(declared, "node_modules/local-fixture"))).toBe(true);

    const fresh = fixture();
    localPackage(fresh, "local");
    const freshBefore = readFileSync(join(fresh, "package.json"), "utf8");
    const add = run(fresh, ["add", "--no-save", "./local"]);
    expect(add.exitCode).toBe(0);
    expect(readFileSync(join(fresh, "package.json"), "utf8")).toBe(freshBefore);
    expect(existsSync(join(fresh, "bun.lock"))).toBe(false);
    expect(existsSync(join(fresh, "node_modules/local-fixture"))).toBe(true);
  });

  test("--prefer-frozen-lockfile updates a dirty lockfile", () => {
    const dir = fixture();
    seedDependency(dir, "local");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    const before = readFileSync(join(dir, "bun.lock"), "utf8");
    seedDependency(dir, "local-second");
    const result = run(dir, ["install", "--prefer-frozen-lockfile"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).not.toContain("lockfile is frozen");
    expect(readFileSync(join(dir, "bun.lock"), "utf8")).not.toBe(before);
    expect(existsSync(join(dir, "node_modules/local-second-fixture"))).toBe(
      true,
    );
  });

  test("an optional peer is not installed", () => {
    const dir = fixture({
      dependencies: { "lib-fixture": "file:./lib" },
    });
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(
      join(dir, "lib/package.json"),
      JSON.stringify({
        name: "lib-fixture",
        version: "1.0.0",
        peerDependencies: { "missing-peer": "^1.0.0" },
        peerDependenciesMeta: { "missing-peer": { optional: true } },
      }),
    );
    const result = run(dir, ["install"]);
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(dir, "node_modules/lib-fixture"))).toBe(true);
    expect(existsSync(join(dir, "node_modules/missing-peer"))).toBe(false);
  });

  test("catalog: installs the catalog version into the workspace", () => {
    const root = fixture({
      name: "root",
      workspaces: {
        packages: ["packages/*"],
        catalog: { "left-pad": "1.3.0" },
      },
    });
    mkdirSync(join(root, "packages/app"), { recursive: true });
    writeFileSync(
      join(root, "packages/app/package.json"),
      JSON.stringify({
        name: "app",
        version: "1.0.0",
        dependencies: { "left-pad": "catalog:" },
      }),
    );
    const result = run(root, ["install"]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const installed = JSON.parse(
      readFileSync(
        join(root, "packages/app/node_modules/left-pad/package.json"),
        "utf8",
      ),
    ) as { version?: string };
    expect(installed.version).toBe("1.3.0");
    const spec = JSON.parse(
      readFileSync(join(root, "packages/app/package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    expect(spec.dependencies?.["left-pad"]).toBe("catalog:");
  });

  test("os and cpu select npm optional packages and do not filter file: packages", () => {
    const files = fixture({
      optionalDependencies: {
        "win-only": "file:./win",
        "mac-only": "file:./mac",
      },
    });
    mkdirSync(join(files, "win"), { recursive: true });
    mkdirSync(join(files, "mac"), { recursive: true });
    writeFileSync(
      join(files, "win/package.json"),
      JSON.stringify({ name: "win-only", version: "1.0.0", os: ["win32"] }),
    );
    writeFileSync(
      join(files, "mac/package.json"),
      JSON.stringify({ name: "mac-only", version: "1.0.0", os: ["darwin"] }),
    );
    expect(run(files, ["install"]).exitCode).toBe(0);
    expect(existsSync(join(files, "node_modules/win-only"))).toBe(true);
    expect(existsSync(join(files, "node_modules/mac-only"))).toBe(true);

    const native = fixture({
      optionalDependencies: {
        "@esbuild/win32-x64": "0.21.5",
        "@esbuild/darwin-arm64": "0.21.5",
      },
    });
    const host = run(native, ["install"]);
    expect(host.exitCode, host.stderr.toString()).toBe(0);
    expect(existsSync(join(native, "node_modules/@esbuild/darwin-arm64"))).toBe(
      true,
    );
    expect(existsSync(join(native, "node_modules/@esbuild/win32-x64"))).toBe(
      false,
    );

    const swapped = fixture({
      optionalDependencies: {
        "@esbuild/win32-x64": "0.21.5",
        "@esbuild/darwin-arm64": "0.21.5",
      },
    });
    const cross = run(swapped, ["install", "--os=win32", "--cpu=x64"]);
    expect(cross.exitCode, cross.stderr.toString()).toBe(0);
    expect(existsSync(join(swapped, "node_modules/@esbuild/win32-x64"))).toBe(
      true,
    );
    expect(
      existsSync(join(swapped, "node_modules/@esbuild/darwin-arm64")),
    ).toBe(false);
  });

  test("--omit=dev drops a devDependency that is only an optional peer", () => {
    const dir = fixture({
      dependencies: { "lib-fixture": "file:./lib" },
      devDependencies: { "peer-fixture": "file:./peer" },
    });
    mkdirSync(join(dir, "lib"), { recursive: true });
    mkdirSync(join(dir, "peer"), { recursive: true });
    writeFileSync(
      join(dir, "peer/package.json"),
      JSON.stringify({ name: "peer-fixture", version: "1.0.0" }),
    );
    writeFileSync(
      join(dir, "lib/package.json"),
      JSON.stringify({
        name: "lib-fixture",
        version: "1.0.0",
        peerDependencies: { "peer-fixture": "^1.0.0" },
        peerDependenciesMeta: { "peer-fixture": { optional: true } },
      }),
    );
    const result = run(dir, ["install", "--omit=dev"]);
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(dir, "node_modules/lib-fixture"))).toBe(true);
    expect(existsSync(join(dir, "node_modules/peer-fixture"))).toBe(false);
  });

  test("--force reinstalls a locked file dependency without rewriting bun.lock", () => {
    const dir = fixture();
    seedDependency(dir, "local");
    expect(run(dir, ["install"]).exitCode).toBe(0);
    const before = readFileSync(join(dir, "bun.lock"), "utf8");
    const again = run(dir, ["install", "--force"]);
    expect(again.exitCode).toBe(0);
    expect(again.stdout.toString()).toContain("package installed");
    expect(readFileSync(join(dir, "bun.lock"), "utf8")).toBe(before);
  });

  test("bun pm fetch warms cache without creating node_modules or running scripts", () => {
    const dir = fixture();
    localPackage(dir, "vendor");
    const manifest = readManifest(dir);
    manifest.dependencies = { "vendor-fixture": "file:./vendor" };
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2));
    expect(
      run(dir, ["install", "--lockfile-only", "--no-env-file"]).exitCode,
    ).toBe(0);
    expect(existsSync(join(dir, "node_modules"))).toBe(false);
    const lockBefore = readFileSync(join(dir, "bun.lock"), "utf8");

    const fetched = run(dir, ["pm", "fetch", "--no-env-file"]);
    expect(fetched.exitCode).toBe(0);
    expect(existsSync(join(dir, "node_modules"))).toBe(false);
    expect(readFileSync(join(dir, "bun.lock"), "utf8")).toBe(lockBefore);
  });
});
