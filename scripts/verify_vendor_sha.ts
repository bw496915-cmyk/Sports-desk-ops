#!/usr/bin/env bun
/**
 * @file scripts/verify_vendor_sha.ts
 * @description Fails when the vendored upstream Bun `resolve/` tree differs from
 * the manifest pinned to oven-sh/bun@9749a871ac9f4fec0bc51eea60116890314e5e37.
 * The manifest is the byte-identity claim made enforceable: any edit, addition,
 * or deletion under the vendored roots that did not go through
 * `scripts/revendor_bun_resolve.sh <sha>` shows up here as drift.
 *
 * Usage:
 *   bun scripts/verify_vendor_sha.ts           # check (CI)
 *   bun scripts/verify_vendor_sha.ts --write   # regenerate manifest (post-revendor only)
 *
 * Exit codes: 0 match, 1 drift/mismatch, 2 usage/git error.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const PINNED_SHA = "9749a871ac9f4fec0bc51eea60116890314e5e37";
const UPSTREAM_REF = "oven-sh/bun";
const VENDOR_ROOT = "tests/fixtures/bun-resolve-upstream";
const MANIFEST_PATH = path.join(VENDOR_ROOT, ".vendor-manifest.json");
const ROOTS = [VENDOR_ROOT, "tests/aot"] as const;

interface ManifestEntry {
  readonly path: string;
  readonly sha256: string;
}

interface Manifest {
  readonly upstreamSha: string;
  readonly upstreamRef: string;
  readonly files: readonly ManifestEntry[];
}

/** Repo-authored files inside otherwise-vendored trees (see UPSTREAM.md/HARNESS.md). */
function isRepoAuthored(rel: string): boolean {
  return (
    rel.includes("node_modules/harness/") ||
    rel.endsWith("/.vendor-manifest.json") ||
    rel === `${VENDOR_ROOT}/UPSTREAM.md`
  );
}

function sha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function listVendored(): string[] {
  const listed = spawnSyncBounded(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe", timeout: 30_000 },
  );
  if (listed.exitCode !== 0) {
    console.error(
      `ERR_VENDOR_SHA: git ls-files failed: ${listed.stderr.toString().trim()}`,
    );
    process.exit(2);
  }
  return listed.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.replaceAll("\\", "/"))
    .filter(
      (rel) =>
        ROOTS.some((root) => rel.startsWith(`${root}/`)) &&
        !isRepoAuthored(rel),
    )
    .sort();
}

function computeManifest(): Manifest {
  // Tracked-but-deleted worktree files are excluded from `files` so the diff
  // reports them structurally as `- path` instead of a raw ENOENT crash.
  const files = listVendored()
    .filter((rel) => existsSync(path.join(ROOT, rel)))
    .map((rel) => ({
      path: rel,
      sha256: sha256(readFileSync(path.join(ROOT, rel))),
    }));
  return { upstreamSha: PINNED_SHA, upstreamRef: UPSTREAM_REF, files };
}

const WRITE = Bun.argv.includes("--write");

if (WRITE) {
  const missing = listVendored().filter(
    (rel) => !existsSync(path.join(ROOT, rel)),
  );
  if (missing.length > 0) {
    console.error(
      `vendor-sha: warning: ${missing.length} tracked vendored file(s) missing from worktree, excluded from manifest: ${missing.join(", ")}`,
    );
  }
  const manifest = computeManifest();
  writeFileSync(
    path.join(ROOT, MANIFEST_PATH),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  console.log(
    `vendor-sha: wrote ${MANIFEST_PATH} — ${manifest.files.length} files pinned to ${UPSTREAM_REF}@${PINNED_SHA.slice(0, 7)}`,
  );
  process.exit(0);
}

let stored: Manifest;
try {
  const parsed: unknown = JSON.parse(
    readFileSync(path.join(ROOT, MANIFEST_PATH), "utf8"),
  );
  const files = (parsed as Manifest).files;
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Manifest).upstreamSha !== "string" ||
    !Array.isArray(files) ||
    files.some(
      (f) => typeof f?.path !== "string" || typeof f?.sha256 !== "string",
    )
  ) {
    throw new Error("malformed manifest shape");
  }
  stored = parsed as Manifest;
} catch {
  console.error(
    `ERR_VENDOR_SHA: cannot read ${MANIFEST_PATH}; generate it with: bun scripts/verify_vendor_sha.ts --write`,
  );
  process.exit(2);
}

if (stored.upstreamSha !== PINNED_SHA) {
  console.error(
    `ERR_VENDOR_SHA: manifest pins ${stored.upstreamSha}, script pins ${PINNED_SHA}`,
  );
  process.exit(1);
}

const current = computeManifest();
const storedMap = new Map(stored.files.map((f) => [f.path, f.sha256]));
const currentMap = new Map(current.files.map((f) => [f.path, f.sha256]));
const diffs: string[] = [];
for (const [p, h] of currentMap) {
  if (!storedMap.has(p)) diffs.push(`+ ${p}`);
  else if (storedMap.get(p) !== h) diffs.push(`~ ${p}`);
}
for (const [p] of storedMap) {
  if (!currentMap.has(p)) diffs.push(`- ${p}`);
}

if (diffs.length > 0) {
  console.error("ERR_VENDOR_DRIFT: vendored tree differs from pinned upstream");
  for (const d of diffs) console.error(`  ${d}`);
  console.error(
    "If this is intentional, re-run scripts/revendor_bun_resolve.sh <sha> and commit the regenerated manifest.",
  );
  process.exit(1);
}

console.log(
  `vendor-sha: OK — ${current.files.length} files match ${UPSTREAM_REF}@${PINNED_SHA.slice(0, 7)}`,
);
