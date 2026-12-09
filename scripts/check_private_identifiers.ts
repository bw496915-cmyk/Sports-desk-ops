#!/usr/bin/env bun
/**
 * @file scripts/check_private_identifiers.ts
 * @description Fails CI when a tracked file carries a private identifier that was moved out of the
 * repository (customer logins, office / master agent IDs, shared IPv4s, wallets), or a new
 * routable IPv4 literal or 0x-40-hex wallet address.
 *
 * Two checks over `git ls-files`:
 *
 * 1. **Removed values.** `config/private-identifier-hashes.json` stores only SHA-256 digests of the
 *    normalized values. Every token in every tracked file is normalized the same way and hashed;
 *    a digest match is a hit. The values themselves are never committed or printed.
 * 2. **Generic literals.** Public-routable IPv4 literals (anything outside RFC 5737 documentation
 *    and RFC 6890 special-use ranges) and `0x` + 40-hex addresses that are not zero-padded
 *    placeholders, outside the allowlisted paths.
 *
 * Both ratchet against `config/private-identifier-baseline.json` (path → count, no values): a new
 * path or a higher count fails; a lower count passes and is reported so the baseline can shrink.
 *
 * Usage:
 *   bun scripts/check_private_identifiers.ts [--root <dir>] [--json] [--verbose]
 *   bun scripts/check_private_identifiers.ts --write-baseline
 *   bun scripts/check_private_identifiers.ts --hashes-from-clusters <private registry.json>
 *
 * Exit codes: 0 ok, 1 violation, 2 usage / git error.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { OfficeClusterRegistry } from "../lib/office_cluster_registry.ts";
import { looksBinary } from "../lib/secret_scan.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
export const HASHES_RELPATH = "config/private-identifier-hashes.json";
export const BASELINE_RELPATH = "config/private-identifier-baseline.json";

export const REMOVED_CATEGORIES = [
  "login",
  "office",
  "master",
  "ipv4",
  "wallet",
] as const;
export type RemovedCategory = (typeof REMOVED_CATEGORIES)[number];
export type GenericCategory = "genericIpv4" | "genericWallet";

export interface IdentifierHashes {
  readonly version: 1;
  readonly algorithm: "sha256";
  readonly categories: Readonly<Record<RemovedCategory, readonly string[]>>;
}

/**
 * Keys are tracked paths, or `sha256:<digest of the path>` for a path whose name itself contains a
 * removed value, so the baseline never restates one.
 */
export interface IdentifierBaseline {
  readonly version: 1;
  /** Paths (exact, or prefix when ending in `/`) exempt from the generic literal checks. */
  readonly genericAllowlist: readonly string[];
  readonly removedValues: Readonly<
    Record<string, Partial<Record<RemovedCategory, number>>>
  >;
  readonly genericIpv4: Readonly<Record<string, number>>;
  readonly genericWallet: Readonly<Record<string, number>>;
}

export interface FileFindings {
  readonly removed: Partial<Record<RemovedCategory, number>>;
  readonly removedLines: readonly number[];
  /** The path itself contains a removed value; the baseline then keys it by digest. */
  readonly pathNameHit?: boolean;
  readonly genericIpv4: number;
  readonly genericWallet: number;
}

export interface Violation {
  readonly path: string;
  readonly category: RemovedCategory | GenericCategory;
  readonly count: number;
  readonly baseline: number;
  readonly lines: readonly number[];
}

export interface CheckReport {
  readonly ok: boolean;
  readonly scannedFiles: number;
  readonly violations: readonly Violation[];
  readonly shrinkable: number;
  readonly totals: {
    readonly removed: Readonly<Record<RemovedCategory, number>>;
    readonly removedFiles: number;
    readonly genericIpv4: number;
    readonly genericIpv4Files: number;
    readonly genericWallet: number;
    readonly genericWalletFiles: number;
  };
}

const IDENT_RE = /[A-Za-z0-9_]+/g;
const IPV4_RE = /(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w]|\.\d)/g;
const HEX_RE = /(?<![0-9A-Za-z])0x[0-9a-fA-F]+(?![0-9A-Za-z])/g;
const WALLET_RE = /(?<![0-9A-Za-z])0x[0-9a-fA-F]{40}(?![0-9A-Za-z])/g;
const PLACEHOLDER_WALLET_RE = /^0x0{20,}[0-9a-fA-F]*$/;
const SKIP_PATH_RE = /^(?:node_modules|dist|\.git|\.worktrees)\//;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** RFC 5737 documentation + RFC 6890 special-use (non-routable) IPv4 ranges, as [base, prefix]. */
const NON_PUBLIC_IPV4: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];
const STANDARD_RANGE_BASES: ReadonlySet<string> = new Set(
  NON_PUBLIC_IPV4.map(([base]) => base),
);

export class PrivateIdentifierScan {
  static sha256(value: string): string {
    return new Bun.CryptoHasher("sha256").update(value).digest("hex");
  }

  /** Baseline key for a path: the path, or `sha256:<digest>` when the path names a removed value. */
  static baselineKey(relPath: string, findings: FileFindings): string {
    return findings.pathNameHit === true
      ? `sha256:${PrivateIdentifierScan.sha256(relPath)}`
      : relPath;
  }

  static normalizeIdentifier(token: string): string {
    return token.toUpperCase();
  }

  static normalizeWallet(token: string): string {
    return token.toLowerCase();
  }

  static ipv4ToInt(ip: string): number | null {
    const parts = ip.split(".");
    if (parts.length !== 4) return null;
    let n = 0;
    for (const p of parts) {
      const o = Number(p);
      if (!Number.isInteger(o) || o < 0 || o > 255) return null;
      n = n * 256 + o;
    }
    return n;
  }

  /** True for a valid dotted quad in a documentation or special-use range. */
  static isNonPublicIpv4(ip: string): boolean {
    const n = PrivateIdentifierScan.ipv4ToInt(ip);
    if (n === null) return true;
    return NON_PUBLIC_IPV4.some(([base, prefix]) => {
      const b = PrivateIdentifierScan.ipv4ToInt(base)!;
      const size = 2 ** (32 - prefix);
      return n >= b && n < b + size;
    });
  }

  static isPlaceholderWallet(wallet: string): boolean {
    return PLACEHOLDER_WALLET_RE.test(wallet);
  }

  static isAllowlisted(relPath: string, allowlist: readonly string[]): boolean {
    return allowlist.some((entry) =>
      entry.endsWith("/") ? relPath.startsWith(entry) : relPath === entry,
    );
  }

  /** digest → category lookup built from the committed hash file. */
  static digestIndex(hashes: IdentifierHashes): Map<string, RemovedCategory> {
    const index = new Map<string, RemovedCategory>();
    for (const category of REMOVED_CATEGORIES) {
      for (const digest of hashes.categories[category] ?? []) {
        if (!SHA256_HEX_RE.test(digest)) {
          throw new Error(
            `ERR_PRIVATE_IDENTIFIER_HASHES_INVALID: ${category} entry is not a lowercase sha256 hex digest`,
          );
        }
        index.set(digest, category);
      }
    }
    return index;
  }

  /**
   * Scans one file's text. `memo` caches token → category across files so each distinct token is
   * hashed once per run.
   */
  static scanText(
    text: string,
    index: ReadonlyMap<string, RemovedCategory>,
    memo: Map<string, RemovedCategory | null>,
    options: { readonly generic: boolean },
  ): FileFindings {
    const removed: Partial<Record<RemovedCategory, number>> = {};
    const removedLines = new Set<number>();
    let genericIpv4 = 0;
    let genericWallet = 0;

    const lookup = (normalized: string): RemovedCategory | null => {
      const cached = memo.get(normalized);
      if (cached !== undefined) return cached;
      const hit = index.get(PrivateIdentifierScan.sha256(normalized)) ?? null;
      memo.set(normalized, hit);
      return hit;
    };
    const lineStarts: number[] = [0];
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
      lineStarts.push(i + 1);
    }
    const lineOf = (offset: number): number => {
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid]! <= offset) lo = mid;
        else hi = mid - 1;
      }
      return lo + 1;
    };
    const record = (category: RemovedCategory, offset: number): void => {
      removed[category] = (removed[category] ?? 0) + 1;
      removedLines.add(lineOf(offset));
    };

    for (const m of text.matchAll(IDENT_RE)) {
      const category = lookup(PrivateIdentifierScan.normalizeIdentifier(m[0]));
      if (category !== null && category !== "ipv4" && category !== "wallet") {
        record(category, m.index);
      }
    }
    for (const m of text.matchAll(IPV4_RE)) {
      if (lookup(m[0]) === "ipv4") record("ipv4", m.index);
      if (options.generic && !PrivateIdentifierScan.isNonPublicIpv4(m[0])) {
        genericIpv4 += 1;
      }
    }
    for (const m of text.matchAll(HEX_RE)) {
      if (lookup(PrivateIdentifierScan.normalizeWallet(m[0])) === "wallet") {
        record("wallet", m.index);
      }
    }
    if (options.generic) {
      for (const m of text.matchAll(WALLET_RE)) {
        if (!PrivateIdentifierScan.isPlaceholderWallet(m[0]))
          genericWallet += 1;
      }
    }
    return {
      removed,
      removedLines: [...removedLines].sort((a, b) => a - b),
      genericIpv4,
      genericWallet,
    };
  }

  static trackedFiles(root: string): string[] {
    const res = spawnSyncBounded(["git", "ls-files", "-z"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `git ls-files failed (${res.exitCode}): ${res.stderr.toString()}`,
      );
    }
    return res.stdout
      .toString()
      .split("\0")
      .filter((p) => p !== "" && !SKIP_PATH_RE.test(p));
  }

  static scanTree(
    root: string,
    hashes: IdentifierHashes,
    allowlist: readonly string[],
  ): Map<string, FileFindings> {
    const index = PrivateIdentifierScan.digestIndex(hashes);
    const memo = new Map<string, RemovedCategory | null>();
    const out = new Map<string, FileFindings>();
    const latin1 = new TextDecoder("latin1");
    const utf8 = new TextDecoder();
    for (const rel of PrivateIdentifierScan.trackedFiles(root)) {
      const abs = path.join(root, rel);
      // The baseline's keys are tracked paths, which are scanned as path names below.
      if (rel === BASELINE_RELPATH || !existsSync(abs)) continue;
      let bytes: Uint8Array;
      try {
        bytes = readFileSync(abs);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EISDIR") continue;
        throw error;
      }
      // Binary files are still searched for removed values (PNG/WebP text chunks, sqlite pages),
      // but not for the generic literal shapes, which are noise in compressed data.
      const binary = looksBinary(bytes);
      const text = binary ? latin1.decode(bytes) : utf8.decode(bytes);
      const content = PrivateIdentifierScan.scanText(text, index, memo, {
        generic:
          !binary && !PrivateIdentifierScan.isAllowlisted(rel, allowlist),
      });
      const name = PrivateIdentifierScan.scanText(rel, index, memo, {
        generic: false,
      });
      const removed = { ...content.removed };
      for (const c of REMOVED_CATEGORIES) {
        const n = name.removed[c] ?? 0;
        if (n > 0) removed[c] = (removed[c] ?? 0) + n;
      }
      out.set(rel, {
        ...content,
        removed,
        pathNameHit: Object.keys(name.removed).length > 0,
      });
    }
    return out;
  }

  /** Baseline keys that are not tracked paths must not smuggle a removed value. */
  static untrackedBaselineKeyHits(
    baseline: IdentifierBaseline,
    tracked: ReadonlyMap<string, FileFindings>,
    hashes: IdentifierHashes,
  ): number {
    const index = PrivateIdentifierScan.digestIndex(hashes);
    let hits = 0;
    for (const key of new Set([
      ...Object.keys(baseline.removedValues),
      ...Object.keys(baseline.genericIpv4),
      ...Object.keys(baseline.genericWallet),
      ...baseline.genericAllowlist,
    ])) {
      if (key.startsWith("sha256:") || tracked.has(key)) continue;
      const f = PrivateIdentifierScan.scanText(key, index, new Map(), {
        generic: false,
      });
      hits += Object.values(f.removed).reduce((a, n) => a + (n ?? 0), 0);
    }
    return hits;
  }

  static evaluate(
    findings: ReadonlyMap<string, FileFindings>,
    baseline: IdentifierBaseline,
  ): CheckReport {
    const violations: Violation[] = [];
    let shrinkable = 0;
    const removedTotals = Object.fromEntries(
      REMOVED_CATEGORIES.map((c) => [c, 0]),
    ) as Record<RemovedCategory, number>;
    let removedFiles = 0;
    let genericIpv4 = 0;
    let genericIpv4Files = 0;
    let genericWallet = 0;
    let genericWalletFiles = 0;

    const compare = (
      p: string,
      category: RemovedCategory | GenericCategory,
      count: number,
      allowed: number,
      lines: readonly number[],
    ): void => {
      if (count > allowed) {
        violations.push({ path: p, category, count, baseline: allowed, lines });
      } else if (count < allowed) {
        shrinkable += 1;
      }
    };

    const seenKeys = new Set<string>();
    for (const [p, f] of findings) {
      const key = PrivateIdentifierScan.baselineKey(p, f);
      seenKeys.add(key);
      const allowedRemoved = baseline.removedValues[key] ?? {};
      let fileHasRemoved = false;
      for (const c of REMOVED_CATEGORIES) {
        const n = f.removed[c] ?? 0;
        removedTotals[c] += n;
        if (n > 0) fileHasRemoved = true;
        compare(key, c, n, allowedRemoved[c] ?? 0, f.removedLines);
      }
      if (fileHasRemoved) removedFiles += 1;
      genericIpv4 += f.genericIpv4;
      if (f.genericIpv4 > 0) genericIpv4Files += 1;
      genericWallet += f.genericWallet;
      if (f.genericWallet > 0) genericWalletFiles += 1;
      compare(
        key,
        "genericIpv4",
        f.genericIpv4,
        baseline.genericIpv4[key] ?? 0,
        [],
      );
      compare(
        key,
        "genericWallet",
        f.genericWallet,
        baseline.genericWallet[key] ?? 0,
        [],
      );
    }
    for (const p of new Set([
      ...Object.keys(baseline.removedValues),
      ...Object.keys(baseline.genericIpv4),
      ...Object.keys(baseline.genericWallet),
    ])) {
      if (!seenKeys.has(p)) shrinkable += 1;
    }
    return {
      ok: violations.length === 0,
      scannedFiles: findings.size,
      violations,
      shrinkable,
      totals: {
        removed: removedTotals,
        removedFiles,
        genericIpv4,
        genericIpv4Files,
        genericWallet,
        genericWalletFiles,
      },
    };
  }

  static buildBaseline(
    findings: ReadonlyMap<string, FileFindings>,
    genericAllowlist: readonly string[],
  ): IdentifierBaseline {
    const removedValues: Record<
      string,
      Partial<Record<RemovedCategory, number>>
    > = {};
    const genericIpv4: Record<string, number> = {};
    const genericWallet: Record<string, number> = {};
    for (const p of [...findings.keys()].sort()) {
      const f = findings.get(p)!;
      const entry: Partial<Record<RemovedCategory, number>> = {};
      for (const c of REMOVED_CATEGORIES) {
        const n = f.removed[c] ?? 0;
        if (n > 0) entry[c] = n;
      }
      const key = PrivateIdentifierScan.baselineKey(p, f);
      if (Object.keys(entry).length > 0) removedValues[key] = entry;
      if (f.genericIpv4 > 0) genericIpv4[key] = f.genericIpv4;
      if (f.genericWallet > 0) genericWallet[key] = f.genericWallet;
    }
    return {
      version: 1,
      genericAllowlist,
      removedValues,
      genericIpv4,
      genericWallet,
    };
  }

  /**
   * Derives the digest list from a private office-cluster registry
   * (`lib/office_cluster_registry.ts` schema). Reads values, writes only digests.
   */
  static hashesFromClusters(doc: unknown): IdentifierHashes {
    const clusters = OfficeClusterRegistry.parse(doc, "hash source");
    const sets: Record<RemovedCategory, Set<string>> = {
      login: new Set(),
      office: new Set(),
      master: new Set(),
      ipv4: new Set(),
      wallet: new Set(),
    };
    const id = PrivateIdentifierScan.normalizeIdentifier;
    for (const c of clusters) {
      sets.master.add(id(c.masterAgentId));
      sets.office.add(id(c.officeAgentId));
      for (const x of c.crossOfficeLogins) {
        sets.office.add(id(x.officeAgentId));
        sets.login.add(id(x.loginId));
      }
      for (const l of c.matchedLoginsInOffice) sets.login.add(id(l));
      for (const m of c.sharedIpOrSubnet.matchAll(IPV4_RE)) {
        // A reserved range's own base address (e.g. 10.0.0.0) is a public constant, not an identifier.
        if (!STANDARD_RANGE_BASES.has(m[0])) sets.ipv4.add(m[0]);
      }
      for (const w of c.bridgedPolymarketWallets) {
        sets.wallet.add(PrivateIdentifierScan.normalizeWallet(w));
      }
    }
    // One category per value: master wins over office, office over login.
    for (const v of sets.master) {
      sets.office.delete(v);
      sets.login.delete(v);
    }
    for (const v of sets.office) sets.login.delete(v);
    const categories = Object.fromEntries(
      REMOVED_CATEGORIES.map((c) => [
        c,
        [...sets[c]].map(PrivateIdentifierScan.sha256).sort(),
      ]),
    ) as Record<RemovedCategory, string[]>;
    return { version: 1, algorithm: "sha256", categories };
  }
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function argValue(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

function main(argv: readonly string[]): number {
  const root = path.resolve(argValue(argv, "--root") ?? REPO_ROOT);
  const hashesPath = path.resolve(
    argValue(argv, "--hashes") ?? path.join(REPO_ROOT, HASHES_RELPATH),
  );
  const baselinePath = path.resolve(
    argValue(argv, "--baseline") ?? path.join(REPO_ROOT, BASELINE_RELPATH),
  );

  const fromClusters = argValue(argv, "--hashes-from-clusters");
  if (fromClusters !== undefined) {
    const hashes = PrivateIdentifierScan.hashesFromClusters(
      readJson(fromClusters),
    );
    writeFileSync(hashesPath, `${JSON.stringify(hashes, null, 2)}\n`);
    const counts = REMOVED_CATEGORIES.map(
      (c) => `${c}=${hashes.categories[c].length}`,
    ).join(" ");
    console.log(
      `check:private-identifiers: wrote ${path.relative(REPO_ROOT, hashesPath)} (${counts})`,
    );
    return 0;
  }

  if (!existsSync(hashesPath)) {
    console.error(`check:private-identifiers: missing ${hashesPath}`);
    return 2;
  }
  const hashes = readJson<IdentifierHashes>(hashesPath);
  const baseline: IdentifierBaseline = existsSync(baselinePath)
    ? readJson<IdentifierBaseline>(baselinePath)
    : {
        version: 1,
        genericAllowlist: [],
        removedValues: {},
        genericIpv4: {},
        genericWallet: {},
      };

  const findings = PrivateIdentifierScan.scanTree(
    root,
    hashes,
    baseline.genericAllowlist,
  );

  if (argv.includes("--write-baseline")) {
    const next = PrivateIdentifierScan.buildBaseline(
      findings,
      baseline.genericAllowlist,
    );
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    // Keep the committed file in `bun fmt` style so a regeneration never trips the format gate.
    const fmt = spawnSyncBounded(
      [process.execPath, "fmt", "--no-script", baselinePath],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    if (fmt.exitCode !== 0) {
      console.error(
        `check:private-identifiers: bun fmt failed on the baseline (${fmt.exitCode}): ${fmt.stderr.toString()}`,
      );
      return 2;
    }
    console.log(
      `check:private-identifiers: wrote ${path.relative(REPO_ROOT, baselinePath)} ` +
        `(removed-value files=${Object.keys(next.removedValues).length}, ` +
        `generic IPv4 files=${Object.keys(next.genericIpv4).length}, ` +
        `generic wallet files=${Object.keys(next.genericWallet).length})`,
    );
    return 0;
  }

  const keyHits = PrivateIdentifierScan.untrackedBaselineKeyHits(
    baseline,
    findings,
    hashes,
  );
  if (keyHits > 0) {
    console.error(
      `check:private-identifiers: ${BASELINE_RELPATH} has ${keyHits} removed value(s) in keys that are not tracked paths; regenerate it with --write-baseline`,
    );
    return 1;
  }
  const report = PrivateIdentifierScan.evaluate(findings, baseline);
  if (argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }
  const t = report.totals;
  const removedSummary = REMOVED_CATEGORIES.map(
    (c) => `${c}=${t.removed[c]}`,
  ).join(" ");
  const summary =
    `${report.scannedFiles} tracked file(s); removed-value hits ${removedSummary} in ${t.removedFiles} file(s); ` +
    `generic IPv4 ${t.genericIpv4} in ${t.genericIpv4Files} file(s); generic wallets ${t.genericWallet} in ${t.genericWalletFiles} file(s)`;
  if (report.ok) {
    console.log(
      `check:private-identifiers: ok — ${summary} (all within ${BASELINE_RELPATH})`,
    );
    if (report.shrinkable > 0) {
      console.log(
        `check:private-identifiers: ${report.shrinkable} baseline entr${report.shrinkable === 1 ? "y" : "ies"} can shrink; run with --write-baseline`,
      );
    }
    return 0;
  }
  console.error(
    `check:private-identifiers: ${report.violations.length} violation(s) — ${summary}`,
  );
  const verbose = argv.includes("--verbose");
  for (const v of report.violations) {
    const where =
      verbose && v.lines.length > 0 ? ` lines ${v.lines.join(",")}` : "";
    console.error(
      `  ${v.path} [${v.category}] ${v.count} > baseline ${v.baseline}${where}`,
    );
  }
  console.error(
    "\nRemove the value (load it from a gitignored private file, or use a fake: RFC 5737 IPs, " +
      "EXAMPLE logins, 0x000…NN wallets). Values are never printed; --verbose adds line numbers. " +
      "Removing a value does not purge git history: docs/security/office-cluster-history-scrub.md.",
  );
  return 1;
}

if (import.meta.main) {
  try {
    process.exit(main(Bun.argv.slice(2)));
  } catch (error) {
    console.error(
      `check:private-identifiers: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }
}
