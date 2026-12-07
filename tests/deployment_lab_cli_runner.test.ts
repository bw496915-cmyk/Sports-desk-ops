/**
 * @file tests/deployment_lab_cli_runner.test.ts
 * @description Seam 2: both deployment-lab CLI entrypoints share one shadow runner.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  HttpNonceLedgerClient,
  UNAVAILABLE_NONCE_LEDGER,
} from "../lib/deployment_lab/proof_nonce_ledger.ts";
import {
  resolveShadowNonceLedger,
  runShadowProofCli,
} from "../lib/deployment_lab/cli_runner.ts";
import { replayEvidenceFile } from "../lib/deployment_lab/replay.ts";

const ROOT = resolve(import.meta.dir, "..");
const SCRIPT_CLI = join(ROOT, "scripts", "deployment_lab.ts");
const PACKAGE_CLI = join(
  ROOT,
  "packages",
  "sportsdesk-ops",
  "bin",
  "sportsdesk-deployment-lab.ts",
);
const DX = join(ROOT, "bin", "dx");

describe("shared CLI runner", () => {
  test("scripts CLI delegates shadow mode to cli_runner", () => {
    const source = readFileSync(SCRIPT_CLI, "utf8");
    expect(source).toContain(
      'import { runShadowProofCli } from "../lib/deployment_lab/cli_runner.ts"',
    );
    expect(source).toContain("await runShadowProofCli(");
    expect(source).not.toContain("runShadowParity(");
    expect(source).not.toContain("resolveNonceLedgerConfig(");
    expect(source).not.toContain("new HttpNonceLedgerClient(");
  });

  test("package CLI is the same symlinked entrypoint, not a duplicate", () => {
    const target = readlinkSync(PACKAGE_CLI);
    expect(resolve(dirname(PACKAGE_CLI), target)).toBe(
      realpathSync(SCRIPT_CLI),
    );
    expect(realpathSync(PACKAGE_CLI)).toBe(realpathSync(SCRIPT_CLI));
  });

  test("dx passes shadow mode to the script CLI and holds no ledger logic", () => {
    const source = readFileSync(DX, "utf8");
    expect(source).toContain("scripts/deployment_lab.ts");
    expect(source).toContain("--use-proof");
    expect(source).not.toContain("PROOF_NONCE_LEDGER_URL");
    expect(source).not.toContain("HttpNonceLedgerClient");
  });
});

describe("shared ledger fail-closed behavior", () => {
  test("LOCAL_ONLY is undefined and MISCONFIGURED is UNAVAILABLE", async () => {
    expect(resolveShadowNonceLedger({})).toBeUndefined();
    const misconfigured = resolveShadowNonceLedger({
      PROOF_NONCE_LEDGER_URL: "https://nonce.example/_nonce/consume",
    });
    expect(misconfigured).toBe(UNAVAILABLE_NONCE_LEDGER);
    expect(
      await misconfigured?.consume({
        nonce: "a".repeat(32),
        surface: "daemon",
        issuedAtMs: 1,
        expiresAtMs: 2,
      }),
    ).toBe("UNAVAILABLE");

    const atomic = resolveShadowNonceLedger({
      PROOF_NONCE_LEDGER_URL: "https://nonce.example/_nonce/consume",
      PROOF_NONCE_AUTH_TOKEN: "token",
    });
    expect(atomic).toBeInstanceOf(HttpNonceLedgerClient);
  });

  test("missing shadow config emits one diagnostic and never throws", async () => {
    const evaluation = await replayEvidenceFile(
      join(
        ROOT,
        "tests",
        "fixtures",
        "deployment-lab",
        "baseline.evidence.jsonl",
      ),
      { now: new Date("2026-12-06T22:00:00Z") },
    );
    const lines: string[] = [];
    const result = await runShadowProofCli({
      evaluation,
      evidenceRows: [],
      nowMs: Date.parse("2026-12-06T22:00:00Z"),
      env: {},
      stderr: (line) => lines.push(line),
    });
    expect(result).toBeNull();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      event: "shadow_probe_error",
    });
  });
});
