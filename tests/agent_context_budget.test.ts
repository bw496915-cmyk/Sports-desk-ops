/**
 * @file agent_context_budget.test.ts
 * @description Keep the always-loaded repo contract small, and keep its two irreversible rules.
 *
 * AGENTS.md is paid for on every session. The 2026-12-04 audit cut it from 28,796 B to 11,855 B by
 * deleting generic Bun/GitHub prose that the global config, scripts, or git history already hold.
 * This test pins the result: growth needs a deliberate budget decision, not an append.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const AGENTS_PATH = join(ROOT, "AGENTS.md");
const MAX_BYTES = 12_000;

const agents = readFileSync(AGENTS_PATH, "utf8");

describe("agent context budget", () => {
  test(`AGENTS.md stays within ${MAX_BYTES} bytes`, () => {
    const bytes = Buffer.byteLength(agents, "utf8");
    expect(bytes).toBeLessThanOrEqual(MAX_BYTES);
  });

  test("keeps the rules that no gate can recover from prose loss", () => {
    expect(agents).toContain("F402 session and weblog");
    expect(agents).toContain("SECURITY WARNING (Fantasy402 session)");
    expect(agents).toContain("createF402ReplayTransport()");
  });
});
