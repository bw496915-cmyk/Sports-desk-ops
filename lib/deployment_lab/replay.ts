/**
 * @file lib/deployment_lab/replay.ts
 * @description Deterministic fixture replay, live state/audit adapters over the R2 store,
 * and result formatting. Local files are only for tests/fixtures; live persistence is R2.
 */

import { readFile } from "node:fs/promises";

import type {
  Decision,
  Evaluation,
  EvaluationState,
  RawEvidence,
  StateName,
  TierId,
} from "./contracts.ts";
import { loadEvidenceJsonl } from "./evidence.ts";
import {
  evaluate,
  type EvaluateOptions,
  type PreviousTierState,
} from "./evaluate.ts";
import type { DeploymentLabR2Store } from "./r2_store.ts";

export function previousFromState(
  state: EvaluationState | undefined,
): Partial<Record<TierId, PreviousTierState>> | undefined {
  return state?.tiers;
}

export interface AuditRow {
  readonly schemaVersion: 1;
  readonly engineVersion: string;
  readonly evaluatedAt: string;
  readonly evaluationHash: string;
  readonly evidence: Evaluation["provenance"];
  readonly decisions: readonly Decision[];
}

export function auditRow(evaluation: Evaluation): AuditRow {
  return {
    schemaVersion: 1,
    engineVersion: evaluation.engineVersion,
    evaluatedAt: evaluation.evaluatedAt,
    evaluationHash: evaluation.evaluationHash,
    evidence: evaluation.provenance,
    decisions: evaluation.decisions,
  };
}

export function stateFromEvaluation(evaluation: Evaluation): EvaluationState {
  return {
    schemaVersion: 1,
    updatedAt: evaluation.evaluatedAt,
    tiers: {
      control: {
        state: evaluation.tiers.control.state,
        okStreak: evaluation.tiers.control.okStreak,
      },
      delivery: {
        state: evaluation.tiers.delivery.state,
        okStreak: evaluation.tiers.delivery.okStreak,
      },
      runtime: {
        state: evaluation.tiers.runtime.state,
        okStreak: evaluation.tiers.runtime.okStreak,
      },
      data: {
        state: evaluation.tiers.data.state,
        okStreak: evaluation.tiers.data.okStreak,
      },
    },
  };
}

export async function loadLiveState(
  store: DeploymentLabR2Store,
): Promise<{ readonly state: EvaluationState; readonly etag: string } | null> {
  const loaded = await store.loadState();
  return loaded === null ? null : { state: loaded.state, etag: loaded.etag };
}

export async function persistLiveState(
  store: DeploymentLabR2Store,
  state: EvaluationState,
  expectedEtag: string | null,
): Promise<void> {
  await store.persistState(state, expectedEtag);
}

export async function appendLiveAudit(
  store: DeploymentLabR2Store,
  evaluation: Evaluation,
): Promise<void> {
  await store.appendAudit(auditRow(evaluation), evaluation.evaluationHash);
}

export interface ReplayOptions extends EvaluateOptions {}

export async function replayEvidenceFile(
  path: string,
  options: ReplayOptions,
): Promise<Evaluation> {
  const text = await readFile(path, "utf8");
  const evidence = loadEvidenceJsonl(text);
  return evaluate(evidence, options);
}

export function formatEvaluation(evaluation: Evaluation): string {
  const lines: string[] = [];
  lines.push(
    `DEPLOYMENT DECISION  ${evaluation.evaluatedAt}  engine=${evaluation.engineVersion}`,
  );
  for (const decision of evaluation.decisions) {
    lines.push(`  ${decision.id}: ${decision.answer} — ${decision.detail}`);
  }
  lines.push("");
  lines.push(
    `TIERS  ${(["control", "delivery", "runtime", "data"] as const)
      .map((tier) => `${tier}=${evaluation.tiers[tier].state}`)
      .join("  ")}`,
  );
  lines.push(
    `FAILURE DOMAINS  ${evaluation.failureDomains.length === 0 ? "none" : evaluation.failureDomains.join(", ")}`,
  );
  lines.push(
    `EVIDENCE  ${evaluation.evidenceCount} rows; digest=${evaluation.evaluationHash.slice(0, 16)}`,
  );
  lines.push("");
  for (const signal of evaluation.signals) {
    const age = signal.ageMs === null ? "no age" : `${signal.ageMs}ms`;
    lines.push(
      `  ${signal.id.padEnd(22)} ${signal.state.padEnd(8)} ${age.padEnd(9)} ${signal.summary}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function decisionAnswers(
  evaluation: Evaluation,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    evaluation.decisions.map((row) => [row.id, row.answer]),
  );
}

export function stateName(value: string): StateName | null {
  return (
    (["OK", "DEGRADED", "STALE", "UNKNOWN"] as const).find(
      (candidate) => candidate === value,
    ) ?? null
  );
}

export function evidenceJsonl(rows: readonly RawEvidence[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}
