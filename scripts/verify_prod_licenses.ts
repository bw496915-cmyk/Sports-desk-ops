#!/usr/bin/env bun
/**
 * @file scripts/verify_prod_licenses.ts
 * @description Fail-closed CI gate for `bun pm licenses --json --prod`.
 *
 * The command exits 0 when `node_modules` exists but a lockfile package is
 * missing, and only warns on stderr. That incomplete list fails this gate.
 * Each string in `versions[]` is audited as its own row. When the report
 * includes install paths, each path's package.json name, version, and license
 * must match that row. The command always runs at the repo root, so a
 * workspace directory cannot shrink the audit.
 *
 * Run: bun run scripts/verify_prod_licenses.ts
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { absurd } from "../lib/exhaustive.ts";

const REPO_ROOT = join(import.meta.dir, "..");

/** Measured stderr when a lockfile package is not installed. */
export const LOCKFILE_PACKAGE_SKIPPED = "not installed and was skipped";

export const ALLOWED_LICENSES: ReadonlySet<string> = new Set([
  "MIT",
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
]);

// Pin non-permissive / custom licenses to specific audited packages
// rather than globally allowlisting copyleft or custom license strings.
export const PACKAGE_LICENSE_EXCEPTIONS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map([
  ["elkjs", new Set(["EPL-2.0", "EPL-2.0 OR GPL-3.0-or-later"])],
  ["diffusion", new Set(["LGPL-3.0+"])],
  ["@ganchrowsci/gs-sdk", new Set(["SEE LICENSE IN LICENSE"])],
]);

export interface LicenseEntry {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  /** Set when the JSON group key and the package `license` field disagree. */
  readonly licenseConflict?: string;
  /** Install paths from `bun pm licenses --json`. Absent on older snapshots. */
  readonly paths?: readonly string[];
}

/** package.json at one reported install path. */
export type PackageRead =
  | {
      readonly ok: true;
      readonly name: string;
      readonly version: string;
      readonly license: string;
    }
  | {
      readonly ok: false;
      readonly reason: "missing" | "unreadable" | "invalid";
    };

/** The installed package.json does not match the license report. */
export type DiskMismatch =
  | {
      readonly kind: "missing" | "unreadable" | "invalid";
      readonly name: string;
      readonly path: string;
    }
  | {
      readonly kind: "name";
      readonly name: string;
      readonly path: string;
      readonly found: string;
    }
  | {
      readonly kind: "license";
      readonly name: string;
      readonly path: string;
      readonly expected: string;
      readonly found: string;
    }
  | {
      readonly kind: "version";
      readonly name: string;
      readonly path: string;
      readonly found: string;
    }
  | {
      readonly kind: "uninstalled";
      readonly name: string;
      readonly version: string;
    };

export interface StaleException {
  readonly name: string;
  readonly license: string;
}

export interface AuditResult {
  readonly ok: boolean;
  readonly errorCode:
    | null
    | "ERR_OPS_LICENSE_EMPTY_RESULT"
    | "ERR_OPS_LICENSE_DISALLOWED"
    | "ERR_OPS_LICENSE_INCOMPLETE"
    | "ERR_OPS_LICENSE_DISK"
    | "ERR_OPS_LICENSE_STALE_EXCEPTION";
  readonly totalPackages: number;
  readonly activeExceptionPackages: number;
  readonly violations: LicenseEntry[];
  readonly staleExceptions: StaleException[];
  readonly diskMismatches: readonly DiskMismatch[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface ReportedPackage {
  readonly name: string;
  readonly license: string;
  readonly versions: readonly string[];
  readonly paths?: readonly string[];
  readonly licenseConflict?: string;
}

/** Read the installed package.json. A missing file is not a matching install. */
export function readInstalledPackage(path: string): PackageRead {
  const file = join(path, "package.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    const code = isRecord(err) && typeof err.code === "string" ? err.code : "";
    return { ok: false, reason: code === "ENOENT" ? "missing" : "unreadable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (!isRecord(parsed)) return { ok: false, reason: "invalid" };
  const name = parsed.name;
  const version = parsed.version;
  const license = parsed.license;
  if (
    typeof name !== "string" ||
    typeof version !== "string" ||
    typeof license !== "string"
  ) {
    return { ok: false, reason: "invalid" };
  }
  const trimmedLicense = license.trim();
  if (name === "" || version === "" || trimmedLicense === "") {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, name, version, license: trimmedLicense };
}

function readPaths(
  rec: Record<string, unknown>,
): readonly string[] | undefined {
  if (!Object.hasOwn(rec, "paths")) return undefined;
  if (!Array.isArray(rec.paths)) return undefined;
  return rec.paths.map(String);
}

/** An empty version list still yields one row. */
function versionList(versions: unknown): readonly string[] {
  const list = Array.isArray(versions)
    ? versions.map(String).filter((version) => version !== "")
    : versions === undefined || versions === null
      ? []
      : [String(versions)];
  return list.length === 0 ? [""] : list;
}

function reportedPackage(
  rec: Record<string, unknown>,
  license: string,
  licenseConflict?: string,
): ReportedPackage {
  const paths = readPaths(rec);
  return {
    name: String(rec.name ?? ""),
    license,
    versions: versionList(rec.versions ?? rec.version),
    ...(licenseConflict === undefined ? {} : { licenseConflict }),
    ...(paths === undefined ? {} : { paths }),
  };
}

function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function parseReport(raw: unknown): ReportedPackage[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => {
      const rec = recordOf(item);
      return reportedPackage(rec, String(rec.license ?? "UNKNOWN").trim());
    });
  }

  if (!isRecord(raw)) return [];
  if (Array.isArray(raw.packages)) return parseReport(raw.packages);

  const packages: ReportedPackage[] = [];
  for (const [key, value] of Object.entries(raw)) {
    // `bun pm licenses --json` groups packages by license key.
    if (Array.isArray(value)) {
      const group = key.trim();
      for (const item of value) {
        const rec = recordOf(item);
        const field = typeof rec.license === "string" ? rec.license.trim() : "";
        const license = field || group || "UNKNOWN";
        const licenseConflict =
          field !== "" && group !== "" && field !== group
            ? `${group} != ${field}`
            : undefined;
        packages.push(reportedPackage(rec, license, licenseConflict));
      }
      continue;
    }

    const rec = recordOf(value);
    const atIdx = key.lastIndexOf("@");
    const name = String(rec.name ?? (atIdx > 0 ? key.slice(0, atIdx) : key));
    const version = String(
      rec.version ?? (atIdx > 0 ? key.slice(atIdx + 1) : ""),
    );
    const license = String(
      typeof value === "string" ? value : (rec.license ?? "UNKNOWN"),
    ).trim();
    packages.push({ name, versions: [version], license });
  }
  return packages;
}

function entriesFrom(packages: readonly ReportedPackage[]): LicenseEntry[] {
  return packages.flatMap((pkg) =>
    pkg.versions.map((version) => ({
      name: pkg.name,
      version,
      license: pkg.license,
      ...(pkg.licenseConflict === undefined
        ? {}
        : { licenseConflict: pkg.licenseConflict }),
      ...(pkg.paths === undefined ? {} : { paths: pkg.paths }),
    })),
  );
}

export function normalizeEntries(raw: unknown): LicenseEntry[] {
  return entriesFrom(parseReport(raw));
}

function diskMismatchesFor(
  packages: readonly ReportedPackage[],
  readPackage: (path: string) => PackageRead,
): DiskMismatch[] {
  const mismatches: DiskMismatch[] = [];
  for (const pkg of packages) {
    if (pkg.paths === undefined) continue;
    const seen = new Set<string>();
    for (const path of pkg.paths) {
      if (path === "") {
        mismatches.push({ kind: "missing", name: pkg.name, path });
        continue;
      }
      const installed = readPackage(path);
      if (!installed.ok) {
        mismatches.push({ kind: installed.reason, name: pkg.name, path });
        continue;
      }
      if (installed.name !== pkg.name) {
        mismatches.push({
          kind: "name",
          name: pkg.name,
          path,
          found: installed.name,
        });
      }
      if (installed.license !== pkg.license) {
        mismatches.push({
          kind: "license",
          name: pkg.name,
          path,
          expected: pkg.license,
          found: installed.license,
        });
      }
      if (!pkg.versions.includes(installed.version)) {
        mismatches.push({
          kind: "version",
          name: pkg.name,
          path,
          found: installed.version,
        });
      } else {
        seen.add(installed.version);
      }
    }
    for (const version of pkg.versions) {
      if (version !== "" && !seen.has(version)) {
        mismatches.push({ kind: "uninstalled", name: pkg.name, version });
      }
    }
  }
  return mismatches;
}

export function formatDiskMismatch(mismatch: DiskMismatch): string {
  switch (mismatch.kind) {
    case "missing":
      return `${mismatch.name}: no package.json at ${mismatch.path === "" ? "(no path)" : mismatch.path}`;
    case "unreadable":
      return `${mismatch.name}: unreadable package.json at ${mismatch.path}`;
    case "invalid":
      return `${mismatch.name}: package.json needs string name, version, and license at ${mismatch.path}`;
    case "name":
      return `${mismatch.name}: package.json name is ${mismatch.found} at ${mismatch.path}`;
    case "license":
      return `${mismatch.name}: package.json license ${mismatch.found} != reported ${mismatch.expected} at ${mismatch.path}`;
    case "version":
      return `${mismatch.name}: package.json version ${mismatch.found} is not in the report at ${mismatch.path}`;
    case "uninstalled":
      return `${mismatch.name}@${mismatch.version}: reported version has no install path`;
    default:
      return absurd(mismatch);
  }
}

export function formatViolation(entry: LicenseEntry): string {
  const license =
    entry.licenseConflict === undefined
      ? entry.license
      : `${entry.license} (${entry.licenseConflict})`;
  return `${entry.name}@${entry.version}: ${license}`;
}

export function auditLicenses(
  raw: unknown,
  allowedLicenses: ReadonlySet<string> = ALLOWED_LICENSES,
  exceptions: ReadonlyMap<
    string,
    ReadonlySet<string>
  > = PACKAGE_LICENSE_EXCEPTIONS,
  readPackage: (path: string) => PackageRead = readInstalledPackage,
): AuditResult {
  const packages = parseReport(raw);
  const entries = entriesFrom(packages);
  if (entries.length === 0) {
    return {
      ok: false,
      errorCode: "ERR_OPS_LICENSE_EMPTY_RESULT",
      totalPackages: 0,
      activeExceptionPackages: 0,
      violations: [],
      staleExceptions: [],
      diskMismatches: [],
    };
  }

  const violations: LicenseEntry[] = [];
  const diskMismatches = diskMismatchesFor(packages, readPackage);
  // Track matched (package, license) exception pairs so unused pins are flagged.
  const usedExceptions = new Map<string, Set<string>>();

  for (const entry of entries) {
    if (entry.licenseConflict !== undefined) {
      violations.push(entry);
      continue;
    }
    if (allowedLicenses.has(entry.license)) continue;

    const pkgAllowed = exceptions.get(entry.name);
    if (pkgAllowed?.has(entry.license)) {
      let matched = usedExceptions.get(entry.name);
      if (!matched) {
        matched = new Set<string>();
        usedExceptions.set(entry.name, matched);
      }
      matched.add(entry.license);
      continue;
    }

    violations.push(entry);
  }

  const staleExceptions: StaleException[] = [];
  for (const [pkgName, allowedSet] of exceptions) {
    const matched = usedExceptions.get(pkgName);
    for (const license of allowedSet) {
      if (!matched?.has(license)) {
        staleExceptions.push({ name: pkgName, license });
      }
    }
  }

  const ok =
    violations.length === 0 &&
    staleExceptions.length === 0 &&
    diskMismatches.length === 0;
  const errorCode =
    violations.length > 0
      ? "ERR_OPS_LICENSE_DISALLOWED"
      : diskMismatches.length > 0
        ? "ERR_OPS_LICENSE_DISK"
        : staleExceptions.length > 0
          ? "ERR_OPS_LICENSE_STALE_EXCEPTION"
          : null;

  return {
    ok,
    errorCode,
    totalPackages: entries.length,
    activeExceptionPackages: usedExceptions.size,
    violations,
    staleExceptions,
    diskMismatches,
  };
}

export function runCli(spawnFn: typeof Bun.spawnSync = Bun.spawnSync): number {
  const proc = spawnFn({
    cmd: [process.execPath, "pm", "licenses", "--json", "--prod"],
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });

  const stderr = proc.stderr.toString().trim();
  if (proc.exitCode !== 0) {
    console.error(
      `ERR_OPS_LICENSE_CMD_FAILED: bun pm licenses exited with code ${proc.exitCode}`,
    );
    if (stderr) console.error(stderr);
    return 1;
  }
  if (stderr.includes(LOCKFILE_PACKAGE_SKIPPED)) {
    console.error(
      "ERR_OPS_LICENSE_INCOMPLETE: bun pm licenses skipped lockfile packages that are not installed.",
    );
    console.error(stderr);
    return 1;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(proc.stdout.toString());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`ERR_OPS_LICENSE_JSON_INVALID: ${message}`);
    return 1;
  }

  const result = auditLicenses(parsed);

  if (result.errorCode === "ERR_OPS_LICENSE_EMPTY_RESULT") {
    console.error(
      "ERR_OPS_LICENSE_EMPTY_RESULT: 0 production packages parsed (fail-closed).",
    );
    return 1;
  }

  if (result.violations.length > 0) {
    console.error(
      `ERR_OPS_LICENSE_DISALLOWED: ${result.violations.length} production package(s) outside allowlist:`,
    );
    for (const violation of result.violations) {
      console.error(`  - ${formatViolation(violation)}`);
    }
  }

  if (result.diskMismatches.length > 0) {
    console.error(
      `ERR_OPS_LICENSE_DISK: ${result.diskMismatches.length} installed package(s) do not match the license report:`,
    );
    for (const mismatch of result.diskMismatches) {
      console.error(`  - ${formatDiskMismatch(mismatch)}`);
    }
  }

  if (result.staleExceptions.length > 0) {
    console.error(
      `ERR_OPS_LICENSE_STALE_EXCEPTION: ${result.staleExceptions.length} pinned exception(s) no longer present in --prod:`,
    );
    for (const s of result.staleExceptions) {
      console.error(`  - ${s.name}: ${s.license}`);
    }
  }

  if (!result.ok) return 1;

  console.log(
    `OK: ${result.totalPackages} production package(s) verified against license allowlist (${result.activeExceptionPackages} active package exception(s), 0 stale).`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(runCli());
}
