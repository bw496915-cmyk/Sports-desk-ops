#!/usr/bin/env bun
/**
 * @description Fail-closed gate for `dx deploy` / `dx ship`. Reads a signed DeployLease
 * from R2, or persists an immutable override audit record before allowing the deploy.
 *
 * Usage:
 *   bun scripts/deploy/deploy_lease_gate.ts --command deploy [--lease-id ID]
 *   bun scripts/deploy/deploy_lease_gate.ts --command ship --override-reason "OPS-123"
 */

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import {
  assertCleanWorktree,
  enforceDeployGate,
} from "../../lib/deployment_lab/deploy_gate.ts";
import { DeploymentLabFault } from "../../lib/deployment_lab/errors.ts";
import { DeploymentLabR2Store } from "../../lib/deployment_lab/r2_store.ts";

const USAGE =
  'Usage: deploy_lease_gate.ts --command deploy|ship [--lease-id ID] [--override-reason "ticket"]';

function arg(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_INVALID",
      `${name} requires a value`,
    );
  }
  return value;
}

function currentHeadSha(root: string): string {
  const result = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_INVALID",
      "could not resolve current HEAD",
    );
  }
  const sha = result.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_INVALID",
      "current HEAD is not a full git SHA",
    );
  }
  return sha;
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const root = resolve(import.meta.dir, "..", "..");
  if (argv.includes("--check-clean-only")) {
    assertCleanWorktree(root);
    console.log("deploy_lease_gate: clean");
    return 0;
  }
  const command = arg(argv, "--command");
  if (command !== "deploy" && command !== "ship") {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_INVALID",
      "--command must be deploy or ship",
    );
  }
  assertCleanWorktree(root);
  const store = (() => {
    try {
      return DeploymentLabR2Store.fromEnv();
    } catch (cause) {
      throw new DeploymentLabFault(
        "ERR_DEPLOY_LEASE_R2_READ",
        "could not construct the R2 lease store",
        cause,
      );
    }
  })();
  const leaseId = arg(argv, "--lease-id");
  const overrideReason = arg(argv, "--override-reason");
  const result = await enforceDeployGate({
    store,
    secret: Bun.env.SPORTSDESK_DEPLOY_LEASE_SECRET ?? "",
    currentHeadSha: currentHeadSha(root),
    actor: Bun.env.SPORTSDESK_DEPLOY_ACTOR?.trim() || Bun.env.USER || "unknown",
    env: Bun.env,
    ...(leaseId === undefined ? {} : { leaseId }),
    ...(overrideReason === undefined ? {} : { overrideReason }),
  });
  if (result.mode === "lease") {
    console.log(
      JSON.stringify({
        mode: "lease",
        command,
        leaseId: result.lease.leaseId,
        targetGitSha: result.lease.targetGitSha,
        expiresAtEpochMs: result.lease.expiresAtEpochMs,
      }),
    );
  } else {
    if (result.alertError !== undefined) {
      console.error(
        `deploy_lease_gate: ${result.alertError.code ?? "ERR_TELEGRAM_NETWORK"}: override alert was not delivered`,
      );
    }
    console.log(
      JSON.stringify({
        mode: "override",
        command,
        actor: result.record.actor,
        targetGitSha: result.record.targetGitSha,
        overriddenAtEpochMs: result.record.overriddenAtEpochMs,
      }),
    );
  }
  return 0;
}

try {
  process.exit(await main(Bun.argv.slice(2)));
} catch (error) {
  if (error instanceof DeploymentLabFault) {
    console.error(`deploy_lease_gate: ${error.code}: ${error.message}`);
    process.exit(error.exitCode);
  }
  console.error(
    `deploy_lease_gate: ERR_DEPLOY_LEASE_INVALID: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exit(65);
}
