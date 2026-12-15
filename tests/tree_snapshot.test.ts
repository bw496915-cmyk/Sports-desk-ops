import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fingerprintTree, snapshotTree } from "../lib/tree_snapshot.ts";

function tempTree(): { root: string; external: string } {
  const root = mkdtempSync(join(tmpdir(), "tree-snapshot-"));
  const externalDir = mkdtempSync(join(tmpdir(), "tree-snapshot-ext-"));
  const external = join(externalDir, "outside.txt");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(
    join(root, "node_modules", "pkg", "index.js"),
    "module.exports = 1;\n",
  );
  writeFileSync(external, "outside v1\n");
  symlinkSync(external, join(root, "link-to-outside"));
  return { root, external };
}

describe("snapshotTree + fingerprintTree", () => {
  test("records files/dirs, excludes node_modules, does not follow symlinks", () => {
    const { root, external } = tempTree();
    try {
      const snap = snapshotTree(root);
      expect(snap["src/a.ts"]).toMatch(/^[0-9a-f]{64}$/u);
      expect(snap["src"]).toBe("dir");
      expect(Object.keys(snap).some((k) => k.startsWith("node_modules"))).toBe(
        false,
      );
      expect(snap["link-to-outside"]).toBe(`link:${external}`);

      // Deterministic across runs.
      expect(fingerprintTree(snapshotTree(root))).toBe(fingerprintTree(snap));

      // Symlink target CONTENT change does not change the fingerprint
      // (link recorded by target path, never followed).
      writeFileSync(external, "outside v2 changed\n");
      expect(fingerprintTree(snapshotTree(root))).toBe(fingerprintTree(snap));

      // Real content change does.
      writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
      expect(fingerprintTree(snapshotTree(root))).not.toBe(
        fingerprintTree(snap),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(join(external, ".."), { recursive: true, force: true });
    }
  });

  test("oversized files are recorded by size, not hashed", () => {
    const { root, external } = tempTree();
    try {
      const snap = snapshotTree(root, { maxFileBytes: 4 });
      expect(snap["src/a.ts"]).toMatch(/^large:\d+$/u);
      expect(snap["link-to-outside"]).toBe(`link:${external}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(join(external, ".."), { recursive: true, force: true });
    }
  });
});
