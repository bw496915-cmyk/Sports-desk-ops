/**
 * @file tree_snapshot.ts
 * @description Deterministic content snapshot of a directory tree:
 * relative path → sha256 hex (files), "dir", "link:<target>" (symlinks,
 * never followed), or "large:<bytes>" (over the size cap — recorded but
 * not hashed). Excluded directory names are skipped entirely (default:
 * .git, node_modules) so hashing a checkout stays fast and reproducible
 * regardless of scan order (entries are sorted before hashing).
 */
import { Glob } from "bun";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

export interface TreeSnapshotOptions {
  /** Directory names to skip at any depth (default: .git, node_modules). */
  readonly excludeDirs?: readonly string[] | undefined;
  /** Files larger than this are recorded as `large:<size>` instead of hashed. */
  readonly maxFileBytes?: number | undefined;
  /** Hard cap on recorded entries; beyond it the snapshot is truncated in sorted order. */
  readonly maxEntries?: number | undefined;
}

const DEFAULT_EXCLUDES: ReadonlySet<string> = new Set([".git", "node_modules"]);

export function snapshotTree(
  root: string,
  options: TreeSnapshotOptions = {},
): Record<string, string> {
  const excludes = new Set(options.excludeDirs ?? DEFAULT_EXCLUDES);
  const maxFileBytes = options.maxFileBytes ?? 16 * 1024 * 1024;
  const maxEntries = options.maxEntries ?? 20_000;
  const out: Record<string, string> = {};
  const rels: string[] = [];
  for (const rel of new Glob("**/*").scanSync({
    cwd: root,
    dot: true,
    onlyFiles: false,
  })) {
    const firstSegment = rel.split("/")[0] ?? "";
    if (excludes.has(firstSegment)) continue;
    rels.push(rel);
  }
  rels.sort();
  for (const rel of rels.slice(0, maxEntries)) {
    const abs = join(root, rel);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      out[rel] = `link:${readlinkSync(abs)}`;
    } else if (st.isDirectory()) {
      out[rel] = "dir";
    } else if (st.size > maxFileBytes) {
      out[rel] = `large:${st.size}`;
    } else {
      out[rel] = Bun.CryptoHasher.hash("sha256", readFileSync(abs), "hex");
    }
  }
  return out;
}

/** Single sha256 over the sorted `rel:hash` lines — stable across runs/platforms. */
export function fingerprintTree(
  snapshot: Readonly<Record<string, string>>,
): string {
  const lines = Object.keys(snapshot)
    .sort()
    .map((rel) => `${rel}:${snapshot[rel]}`)
    .join("\n");
  return Bun.CryptoHasher.hash(
    "sha256",
    new TextEncoder().encode(lines),
    "hex",
  );
}
