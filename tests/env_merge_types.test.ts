/**
 * @file tests/env_merge_types.test.ts
 * @description Verifies the documented `declare module "bun" { interface Env { … } }`
 * merging without adding the augmentation to this repository's global type graph.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform === "win32")(
  "Env interface merging adds a non-optional property to both env objects",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-env-merge-"));
    try {
      symlinkSync(
        join(import.meta.dir, "..", "node_modules"),
        join(dir, "node_modules"),
        "dir",
      );
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: ["bun"],
          },
          include: ["*.ts"],
        }),
      );
      writeFileSync(
        join(dir, "main.ts"),
        `declare module "bun" {
  interface Env {
    MERGED: string;
  }
}
const fromProcess: string = process.env.MERGED;
const fromBun: string = Bun.env.MERGED;
console.log(fromProcess, fromBun);
`,
      );

      const result = Bun.spawnSync([process.execPath, "check"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString() + result.stderr.toString()).toContain(
        "No type errors",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
