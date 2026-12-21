import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  ALLOWED_LICENSES,
  auditLicenses,
  formatViolation,
  normalizeEntries,
  PACKAGE_LICENSE_EXCEPTIONS,
  runCli,
} from "../scripts/verify_prod_licenses.ts";

function writePackage(
  dir: string,
  pkg: {
    readonly name: string;
    readonly version: string;
    readonly license: string;
  },
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
}

function withInstallRoot(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "license-disk-"));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function auditReported(pkg: {
  readonly name: string;
  readonly versions: readonly string[];
  readonly license: string;
  readonly paths: readonly string[];
}) {
  return auditLicenses(
    { [pkg.license]: [pkg] },
    new Set([pkg.license]),
    new Map(),
  );
}

function makeFullValidProdSnapshot() {
  return [
    { name: "react", version: "18.3.1", license: "MIT" },
    { name: "which", version: "4.0.0", license: "ISC" },
    { name: "long", version: "4.0.0", license: "Apache-2.0" },
    { name: "http-cache-semantics", version: "4.3.0", license: "BSD-2-Clause" },
    { name: "fast-uri", version: "3.1.9", license: "BSD-3-Clause" },
    { name: "elkjs", version: "0.9.3", license: "EPL-2.0" },
    {
      name: "elkjs",
      version: "0.12.1",
      license: "EPL-2.0 OR GPL-3.0-or-later",
    },
    { name: "diffusion", version: "6.4.4", license: "LGPL-3.0+" },
    {
      name: "@ganchrowsci/gs-sdk",
      version: "1.0.27",
      license: "SEE LICENSE IN LICENSE",
    },
  ];
}

describe("normalizeEntries", () => {
  test("parses array of package records", () => {
    const out = normalizeEntries([
      { name: "zod", version: "4.6.7", license: " MIT " },
    ]);
    expect(out).toEqual([{ name: "zod", version: "4.6.7", license: "MIT" }]);
  });

  test("parses { packages: [...] } wrapper shape", () => {
    const out = normalizeEntries({
      packages: [{ name: "hono", version: "4.0.0", license: "MIT" }],
    });
    expect(out).toEqual([{ name: "hono", version: "4.0.0", license: "MIT" }]);
  });

  test("audits each version string in a grouped package object", () => {
    const out = normalizeEntries({
      MIT: [
        { name: "content-type", versions: ["1.0.5", "2.1.0"], license: "MIT" },
      ],
    });
    expect(out).toEqual([
      { name: "content-type", version: "1.0.5", license: "MIT" },
      { name: "content-type", version: "2.1.0", license: "MIT" },
    ]);
  });

  test("parses Bun 1.4.4 license-grouped object map", () => {
    const out = normalizeEntries({
      MIT: [{ name: "zod", versions: ["4.6.7"], license: "MIT" }],
      "SEE LICENSE IN LICENSE": [
        { name: "@ganchrowsci/gs-sdk", versions: ["1.0.27"] },
      ],
    });
    expect(out).toEqual([
      { name: "zod", version: "4.6.7", license: "MIT" },
      {
        name: "@ganchrowsci/gs-sdk",
        version: "1.0.27",
        license: "SEE LICENSE IN LICENSE",
      },
    ]);
  });

  test("parses keyed object map including scoped packages", () => {
    const out = normalizeEntries({
      "@ganchrowsci/gs-sdk@1.0.27": "SEE LICENSE IN LICENSE",
      "zod@4.6.7": { license: "MIT" },
    });
    expect(out).toEqual([
      {
        name: "@ganchrowsci/gs-sdk",
        version: "1.0.27",
        license: "SEE LICENSE IN LICENSE",
      },
      { name: "zod", version: "4.6.7", license: "MIT" },
    ]);
  });

  test("returns empty array for primitives and null", () => {
    expect(normalizeEntries(null)).toEqual([]);
    expect(normalizeEntries(undefined)).toEqual([]);
    expect(normalizeEntries("MIT")).toEqual([]);
  });
});

describe("auditLicenses — allowed licenses & pinned exceptions", () => {
  test("passes when all packages match ALLOWED_LICENSES or PACKAGE_LICENSE_EXCEPTIONS", () => {
    const result = auditLicenses(makeFullValidProdSnapshot());
    expect(result.ok).toBe(true);
    expect(result.errorCode).toBeNull();
    expect(result.totalPackages).toBe(9);
    expect(result.activeExceptionPackages).toBe(
      PACKAGE_LICENSE_EXCEPTIONS.size,
    );
    expect(result.violations).toEqual([]);
    expect(result.staleExceptions).toEqual([]);
  });

  test("fails when a transitive package introduces an unapproved license", () => {
    const snapshot = [
      ...makeFullValidProdSnapshot(),
      { name: "gpl-rogue-dep", version: "1.2.3", license: "AGPL-3.0-only" },
    ];
    const result = auditLicenses(snapshot);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("ERR_OPS_LICENSE_DISALLOWED");
    expect(result.violations).toEqual([
      { name: "gpl-rogue-dep", version: "1.2.3", license: "AGPL-3.0-only" },
    ]);
    expect(result.staleExceptions).toEqual([]);
  });

  test("rejects an excepted license when used by a different package", () => {
    const snapshot = [
      ...makeFullValidProdSnapshot(),
      { name: "other-pkg", version: "2.0.0", license: "LGPL-3.0+" },
    ];
    const result = auditLicenses(snapshot);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("ERR_OPS_LICENSE_DISALLOWED");
    expect(result.violations).toEqual([
      { name: "other-pkg", version: "2.0.0", license: "LGPL-3.0+" },
    ]);
  });

  test("rejects a license field that disagrees with its group", () => {
    const result = auditLicenses({
      "GPL-3.0-only": [{ name: "sneaky", versions: ["1.0.0"], license: "MIT" }],
    });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("ERR_OPS_LICENSE_DISALLOWED");
    expect(result.violations.map(formatViolation)).toEqual([
      "sneaky@1.0.0: MIT (GPL-3.0-only != MIT)",
    ]);
  });

  test("accepts install paths whose package.json matches the report", () => {
    withInstallRoot((root) => {
      const v1 = join(root, "v1");
      const v2 = join(root, "v2");
      writePackage(v1, {
        name: "content-type",
        version: "1.0.5",
        license: "MIT",
      });
      writePackage(v2, {
        name: "content-type",
        version: "2.1.0",
        license: "MIT",
      });
      const result = auditReported({
        name: "content-type",
        versions: ["1.0.5", "2.1.0"],
        license: "MIT",
        paths: [v1, v2],
      });
      expect(result.ok).toBe(true);
      expect(result.diskMismatches).toEqual([]);
      expect(result.totalPackages).toBe(2);
    });
  });

  test("rejects a path whose package.json license disagrees with the report", () => {
    withInstallRoot((root) => {
      const installed = join(root, "installed");
      writePackage(installed, {
        name: "zod",
        version: "1.0.0",
        license: "GPL-3.0-only",
      });
      const result = auditReported({
        name: "zod",
        versions: ["1.0.0"],
        license: "MIT",
        paths: [installed],
      });
      expect(result.errorCode).toBe("ERR_OPS_LICENSE_DISK");
      expect(result.diskMismatches).toEqual([
        {
          kind: "license",
          name: "zod",
          path: installed,
          expected: "MIT",
          found: "GPL-3.0-only",
        },
      ]);
    });
  });

  test("rejects an install whose package.json name disagrees", () => {
    withInstallRoot((root) => {
      const installed = join(root, "installed");
      writePackage(installed, {
        name: "left-pad",
        version: "1.0.0",
        license: "MIT",
      });
      const result = auditReported({
        name: "zod",
        versions: ["1.0.0"],
        license: "MIT",
        paths: [installed],
      });
      expect(result.diskMismatches).toEqual([
        { kind: "name", name: "zod", path: installed, found: "left-pad" },
      ]);
    });
  });

  test("rejects a reported version that has no matching install", () => {
    withInstallRoot((root) => {
      const installed = join(root, "installed");
      writePackage(installed, {
        name: "zod",
        version: "1.0.0",
        license: "MIT",
      });
      const result = auditReported({
        name: "zod",
        versions: ["1.0.0", "2.0.0"],
        license: "MIT",
        paths: [installed, join(root, "gone")],
      });
      expect(result.errorCode).toBe("ERR_OPS_LICENSE_DISK");
      expect(result.diskMismatches).toEqual([
        { kind: "missing", name: "zod", path: join(root, "gone") },
        { kind: "uninstalled", name: "zod", version: "2.0.0" },
      ]);
    });
  });

  test("rejects missing license field as UNKNOWN", () => {
    const result = auditLicenses(
      [{ name: "unlicensed-pkg", version: "0.1.0" }],
      ALLOWED_LICENSES,
      new Map(),
    );
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("ERR_OPS_LICENSE_DISALLOWED");
    expect(result.violations[0]?.license).toBe("UNKNOWN");
  });
});

describe("auditLicenses — stale exception detection", () => {
  test("flags stale exception when an excepted package is removed", () => {
    const snapshot = makeFullValidProdSnapshot().filter(
      (p) => p.name !== "diffusion",
    );
    const result = auditLicenses(snapshot);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("ERR_OPS_LICENSE_STALE_EXCEPTION");
    expect(result.violations).toEqual([]);
    expect(result.staleExceptions).toEqual([
      { name: "diffusion", license: "LGPL-3.0+" },
    ]);
  });

  test("flags stale license variant when duplicate elkjs@0.9.3 is collapsed", () => {
    const snapshot = makeFullValidProdSnapshot().filter(
      (p) => !(p.name === "elkjs" && p.version === "0.9.3"),
    );
    const result = auditLicenses(snapshot);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("ERR_OPS_LICENSE_STALE_EXCEPTION");
    expect(result.staleExceptions).toEqual([
      { name: "elkjs", license: "EPL-2.0" },
    ]);
  });

  test("reports both violations and stale exceptions in a single pass", () => {
    const snapshot = [
      ...makeFullValidProdSnapshot().filter((p) => p.name !== "diffusion"),
      { name: "rogue-pkg", version: "0.0.1", license: "GPL-3.0-only" },
    ];
    const result = auditLicenses(snapshot);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(1);
    expect(result.staleExceptions).toEqual([
      { name: "diffusion", license: "LGPL-3.0+" },
    ]);
  });
});

describe("fail-closed error paths", () => {
  test("fails closed on empty package list", () => {
    const result = auditLicenses([]);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("ERR_OPS_LICENSE_EMPTY_RESULT");
  });

  test("runCli returns 1 when bun pm licenses exits non-zero", () => {
    const fakeSpawn = (() => ({
      exitCode: 1,
      stdout: Buffer.from(""),
      stderr: Buffer.from("lockfile missing"),
    })) as unknown as typeof Bun.spawnSync;

    expect(runCli(fakeSpawn)).toBe(1);
  });

  test("runCli returns 1 on malformed JSON stdout", () => {
    const fakeSpawn = (() => ({
      exitCode: 0,
      stdout: Buffer.from("{not-valid-json"),
      stderr: Buffer.from(""),
    })) as unknown as typeof Bun.spawnSync;

    expect(runCli(fakeSpawn)).toBe(1);
  });

  test("runCli returns 1 when the command skipped uninstalled lockfile packages", () => {
    const fakeSpawn = (() => ({
      exitCode: 0,
      stdout: Buffer.from(JSON.stringify(makeFullValidProdSnapshot())),
      stderr: Buffer.from(
        "warn: 1 package in bun.lock is not installed and was skipped\n",
      ),
    })) as unknown as typeof Bun.spawnSync;

    expect(runCli(fakeSpawn)).toBe(1);
  });

  test("runCli returns 0 on valid snapshot", () => {
    const fakeSpawn = (() => ({
      exitCode: 0,
      stdout: Buffer.from(JSON.stringify(makeFullValidProdSnapshot())),
      stderr: Buffer.from(""),
    })) as unknown as typeof Bun.spawnSync;

    expect(runCli(fakeSpawn)).toBe(0);
  });
});

const RUN_LIVE_WORKSPACE_GATE = process.env.VERIFY_LICENSES_LIVE === "1";
const REPO_ROOT = resolve(import.meta.dir, "..");
const SCRIPT_PATH = resolve(REPO_ROOT, "scripts/verify_prod_licenses.ts");

describe.if(RUN_LIVE_WORKSPACE_GATE)("live workspace integration", () => {
  test("bun run scripts/verify_prod_licenses.ts exits 0 against the real lockfile", () => {
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "--no-env-file", "run", SCRIPT_PATH],
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });

    const stdout = proc.stdout.toString().trim();
    const stderr = proc.stderr.toString().trim();

    expect(stderr).toBe("");
    expect(proc.exitCode).toBe(0);
    expect(stdout).toMatch(
      /^OK: \d+ production package\(s\) verified against license allowlist \(\d+ active package exception\(s\), 0 stale\)\.$/,
    );
  });
});
