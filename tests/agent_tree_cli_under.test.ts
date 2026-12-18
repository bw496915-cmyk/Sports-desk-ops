import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

function runCli(script: string, args: string[]) {
  return Bun.spawnSync(["bun", "run", script, ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("agent tree CLI --under blank guard", () => {
  test.each([
    ["scripts/agent_tree_cli.ts", ["--under="]],
    ["scripts/agent_tree_cli.ts", ["--under", " "]],
    ["scripts/agent-tree.ts", ["--under="]],
    ["scripts/agent-tree.ts", ["--under", " "]],
  ] as const)(
    "rejects blank --under in %s with exit 2 and no stack trace",
    (script, args) => {
      const proc = runCli(script, [...args]);
      const stderr = proc.stderr.toString();
      expect(proc.exitCode).toBe(2);
      expect(stderr).toContain("--under needs a non-blank agent");
      expect(stderr).not.toContain("TypeError");
    },
  );
});
