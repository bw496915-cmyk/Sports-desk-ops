/**
 * Peer-resolution probe for the express case.
 *
 * Bun 1.4.4 resolves a peer to the version the project declares, even when it
 * is outside the dependent's range, and leaves a dependent's own dependency
 * alone (that is the normal two-copy layout). A frozen install never
 * re-resolves peers, so `bun install --frozen-lockfile --verbose` is not a
 * gate: the static `collectPeerProblems` walk is.
 *
 * The fixture is hermetic: `express4`/`express5` are local `file:` packages, so
 * the test does not depend on registry versions or network access.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectPeerProblems,
  formatPeerProblem,
} from "../lib/peer_satisfaction.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly main?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
}

function writePackage(
  root: string,
  dir: string,
  manifest: PackageManifest,
): void {
  const packageDir = join(root, dir);
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ main: "index.js", ...manifest }, null, 2),
  );
  writeFileSync(join(packageDir, "index.js"), "module.exports = {};\n");
}

/**
 * Root express 4 satisfies peer4's `^4.20.0`; root express 5 does not.
 * `sdk` always depends on express 5, so root express 4 must leave a nested
 * express 5 under `sdk` instead of replacing it.
 */
function fixture(rootExpress: "4" | "5"): string {
  const root = mkdtempSync(join(tmpdir(), "peer-resolution-"));
  roots.push(root);
  mkdirSync(join(root, ".home"), { recursive: true });
  mkdirSync(join(root, ".xdg"), { recursive: true });
  writeFileSync(join(root, ".npmrc"), "");

  writePackage(root, "express4", { name: "express", version: "4.20.0" });
  writePackage(root, "express5", { name: "express", version: "5.3.0" });
  writePackage(root, "peer4", {
    name: "peer4",
    version: "1.0.0",
    peerDependencies: { express: "^4.20.0" },
  });
  writePackage(root, "sdk", {
    name: "sdk",
    version: "1.0.0",
    dependencies: { express: "file:../express5" },
  });

  writeFileSync(
    join(root, "package.json"),
    JSON.stringify(
      {
        name: "peer-resolution-fixture",
        version: "1.0.0",
        private: true,
        dependencies: {
          peer4: "file:./peer4",
          sdk: "file:./sdk",
          express: `file:./express${rootExpress}`,
        },
      },
      null,
      2,
    ),
  );
  return root;
}

function bunInstall(root: string, args: readonly string[]) {
  return Bun.spawnSync([process.execPath, "install", ...args], {
    cwd: root,
    env: {
      ...process.env,
      // Isolate the machine bunfig (frozenLockfile, linker, release age) and
      // any user-level registry config; the fixture is file: packages only.
      HOME: join(root, ".home"),
      XDG_CONFIG_HOME: join(root, ".xdg"),
      BUN_INSTALL: join(root, ".bun"),
      BUN_INSTALL_CACHE_DIR: join(root, ".cache"),
      BUN_INSTALL_GLOBAL_STORE: "false",
      NPM_CONFIG_USERCONFIG: join(root, ".npmrc"),
      BUN_OPTIONS: "",
      NODE_OPTIONS: "",
      NO_PROXY: "*",
      no_proxy: "*",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

function installOrThrow(root: string): void {
  const result = bunInstall(root, ["--linker=hoisted", "--ignore-scripts"]);
  if (result.exitCode !== 0) {
    throw new Error(
      `bun install failed (${result.exitCode}): ${result.stderr.toString()}`,
    );
  }
}

function readVersion(dir: string): string | undefined {
  const manifest = JSON.parse(
    readFileSync(join(dir, "package.json"), "utf8"),
  ) as { readonly version?: string };
  return manifest.version;
}

describe("Bun express peer resolution", () => {
  test("root express 4 satisfies the peer without replacing sdk's express 5", () => {
    const root = fixture("4");
    installOrThrow(root);

    expect(readVersion(join(root, "node_modules", "express"))).toBe("4.20.0");
    expect(
      readVersion(join(root, "node_modules", "sdk", "node_modules", "express")),
    ).toBe("5.3.0");
    expect(collectPeerProblems(root).map(formatPeerProblem)).toEqual([]);
  });

  test("root express 5 puts peer4 out of range; the static probe catches it", () => {
    const root = fixture("5");
    installOrThrow(root);

    expect(readVersion(join(root, "node_modules", "express"))).toBe("5.3.0");
    expect(collectPeerProblems(root).map(formatPeerProblem)).toEqual([
      'peer4@1.0.0 -> express@5.3.0 outside "^4.20.0"',
    ]);
  });

  test("a frozen install does not re-resolve peers, so the static probe is the gate", () => {
    const root = fixture("5");
    installOrThrow(root);

    const frozen = bunInstall(root, [
      "--frozen-lockfile",
      "--linker=hoisted",
      "--ignore-scripts",
      "--verbose",
    ]);
    expect(frozen.exitCode).toBe(0);
    const output = `${frozen.stdout.toString()}\n${frozen.stderr.toString()}`;
    expect(output).not.toContain("incorrect peer dependency");

    // The installed tree still has the problem; the frozen install just stays quiet.
    expect(collectPeerProblems(root).map(formatPeerProblem)).toEqual([
      'peer4@1.0.0 -> express@5.3.0 outside "^4.20.0"',
    ]);
  });
});
