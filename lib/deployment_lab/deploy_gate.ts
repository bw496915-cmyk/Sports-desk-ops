/**
 * @file lib/deployment_lab/deploy_gate.ts
 * @description Fail-closed deploy gate: a valid R2 DeployLease is required, unless a
 * non-empty --override-reason is persisted as an immutable R2 audit record first.
 */

import { spawnSync } from "node:child_process";

import type { DeployLease } from "./contracts.ts";
import type { DeploymentLabLeaseId, DeploymentLabOverrideId } from "./ids.ts";
import {
  notifyOverride,
  type AlertResult,
  type TelegramEnv,
} from "./alerts.ts";
import { verifyDeployLease } from "./deploy_lease.ts";
import { DeploymentLabFault } from "./errors.ts";
import type { DeploymentLabR2Store } from "./r2_store.ts";
import { WallClock } from "./wall_clock.ts";

export function assertCleanGitStatus(status: string): void {
  if (status.trim() !== "") {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_DIRTY_TREE",
      "working tree is dirty; commit or stash before deploying a git-SHA-bound lease",
    );
  }
}

export function assertCleanWorktree(
  root: string,
  runGit: (root: string) => string = (repoRoot) => {
    const result = spawnSync("git", ["-C", repoRoot, "status", "--porcelain"], {
      encoding: "utf8",
    });
    if (result.status !== 0) {
      throw new DeploymentLabFault(
        "ERR_DEPLOY_DIRTY_TREE",
        "could not determine working-tree status",
      );
    }
    return result.stdout;
  },
): void {
  assertCleanGitStatus(runGit(root));
}

export interface OverrideRecord {
  readonly schemaVersion: 1;
  readonly actor: string;
  readonly reason: string;
  readonly targetGitSha: string;
  readonly evidenceManifestHash: string | null;
  readonly overriddenAtEpochMs: number;
}

export interface DeployGateOptions {
  readonly store: DeploymentLabR2Store;
  readonly secret: string;
  readonly currentHeadSha: string;
  readonly actor: string;
  readonly leaseId?: DeploymentLabLeaseId;
  readonly overrideReason?: string;
  readonly nowMs?: number;
  readonly env?: TelegramEnv;
  readonly overrideNotifier?: (options: {
    readonly overrideId: DeploymentLabOverrideId;
    readonly record: OverrideRecord;
  }) => Promise<AlertResult>;
}

export type DeployGateResult =
  | { readonly mode: "lease"; readonly lease: DeployLease }
  | {
      readonly mode: "override";
      readonly record: OverrideRecord;
      readonly overrideId: DeploymentLabOverrideId;
      readonly alertError?: AlertResult;
    };

export async function enforceDeployGate(
  options: DeployGateOptions,
): Promise<DeployGateResult> {
  const nowMs = options.nowMs ?? WallClock.nowMs();
  if (options.overrideReason !== undefined) {
    const reason = options.overrideReason.trim();
    if (reason === "") {
      throw new DeploymentLabFault(
        "ERR_DEPLOY_OVERRIDE_REASON_REQUIRED",
        "--override-reason must be a non-empty reason/ticket",
      );
    }
    const existingLease = await options.store
      .loadLease(options.leaseId)
      .catch(() => null);
    const record: OverrideRecord = {
      schemaVersion: 1,
      actor: options.actor,
      reason,
      targetGitSha: options.currentHeadSha,
      evidenceManifestHash: existingLease?.evidenceManifestHash ?? null,
      overriddenAtEpochMs: nowMs,
    };
    let overrideId: string;
    try {
      const appended = await options.store.appendOverride(record);
      overrideId = appended.overrideId;
    } catch (cause) {
      throw new DeploymentLabFault(
        "ERR_DEPLOY_OVERRIDE_AUDIT_FAILED",
        "could not persist the immutable override audit record; deploy aborted",
        cause,
      );
    }
    const notifier =
      options.overrideNotifier ??
      ((input: {
        readonly overrideId: DeploymentLabOverrideId;
        readonly record: OverrideRecord;
      }) =>
        notifyOverride({
          overrideId: input.overrideId,
          actor: input.record.actor,
          reason: input.record.reason,
          targetGitSha: input.record.targetGitSha,
          overriddenAtEpochMs: input.record.overriddenAtEpochMs,
          env: options.env ?? {},
        }));
    const alert = await notifier({ overrideId, record });
    return {
      mode: "override",
      record,
      overrideId,
      ...(alert.ok ? {} : { alertError: alert }),
    };
  }

  const lease = await options.store
    .loadLease(options.leaseId)
    .catch((cause) => {
      throw new DeploymentLabFault(
        "ERR_DEPLOY_LEASE_R2_READ",
        "could not read the DeployLease from R2",
        cause,
      );
    });
  if (lease === null) {
    throw new DeploymentLabFault(
      "ERR_DEPLOY_LEASE_REQUIRED",
      "no valid DeployLease in R2; run evaluate --issue-lease first",
    );
  }
  return {
    mode: "lease",
    lease: verifyDeployLease({
      lease,
      secret: options.secret,
      currentHeadSha: options.currentHeadSha,
      nowMs,
    }),
  };
}
