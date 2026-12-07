/**
 * @file lib/deployment_lab/replay.ts
 * @description Deterministic fixture replay, live state/audit adapters over the R2 store,
 * and result formatting. Local files are only for tests/fixtures; live persistence is R2.
 */

import { readFile } from "node:fs/promises";

import {
  STATE_NAMES,
  type Decision,
  type DecisionAnswer,
  type Evaluation,
  type EvaluationState,
  type RawEvidence,
  type StateName,
  type TierId,
} from "./contracts.ts";
import { loadEvidenceJsonl } from "./evidence.ts";
import {
  evaluate,
  type EvaluateOptions,
  type PreviousTierState,
} from "./evaluate.ts";
import type { DeploymentLabR2Store } from "./r2_store.ts";

function previousTier(
  tier: EvaluationState["tiers"][TierId],
): PreviousTierState {
  return {
    state: tier.state,
    okStreak: tier.okStreak,
    ...(tier.lastSampleAt === undefined
      ? {}
      : { lastSampleAt: tier.lastSampleAt }),
    ...(tier.lastSampleHash === undefined
      ? {}
      : { lastSampleHash: tier.lastSampleHash }),
    ...(tier.transitions === undefined
      ? {}
      : { transitions: tier.transitions }),
  };
}

export function previousFromState(
  state: EvaluationState | undefined,
): Partial<Record<TierId, PreviousTierState>> | undefined {
  if (state === undefined) return undefined;
  return {
    control: previousTier(state.tiers.control),
    delivery: previousTier(state.tiers.delivery),
    runtime: previousTier(state.tiers.runtime),
    data: previousTier(state.tiers.data),
  };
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

function persistedTier(
  tier: Evaluation["tiers"][TierId],
): EvaluationState["tiers"][TierId] {
  return {
    state: tier.state,
    okStreak: tier.okStreak,
    lastSampleAt: tier.lastSampleAt,
    lastSampleHash: tier.lastSampleHash,
    transitions: [...tier.transitions],
  };
}

export function stateFromEvaluation(
  evaluation: Evaluation,
  alerts?: EvaluationState["alerts"],
): EvaluationState {
  return {
    schemaVersion: 1,
    updatedAt: evaluation.evaluatedAt,
    tiers: {
      control: persistedTier(evaluation.tiers.control),
      delivery: persistedTier(evaluation.tiers.delivery),
      runtime: persistedTier(evaluation.tiers.runtime),
      data: persistedTier(evaluation.tiers.data),
    },
    ...(alerts === undefined ? {} : { alerts }),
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

export function formatProofTrace(evaluation: Evaluation): string {
  const hashes = new Map(
    evaluation.provenance.map((row) => [row.id, row.contentHash]),
  );
  const decisions = new Map(
    evaluation.decisions.map((row) => [row.id, row.answer]),
  );
  const lines: string[] = [];
  lines.push(
    `VERDICT: deploy_now=${decisions.get("deploy_now") ?? "UNKNOWN"} | production=${decisions.get("production_health") ?? "UNKNOWN"} | next_action=${decisions.get("next_action") ?? "COLLECT_EVIDENCE"}`,
  );
  const failing = evaluation.signals.filter((signal) => signal.state !== "OK");
  lines.push("FAILING PREDICATES:");
  if (failing.length === 0) {
    lines.push("  none");
  } else {
    failing.forEach((signal, index) => {
      lines.push(
        `  ${index + 1}. [${signal.tier}] ${signal.id}.${signal.state.toLowerCase()}`,
      );
      lines.push(`     rule: ${signal.summary}`);
      const evidence = signal.evidenceIds
        .map((id) => `sha256:${hashes.get(id) ?? "unknown"} (${id})`)
        .join(", ");
      lines.push(`     evidence: ${evidence || "(missing)"}`);
    });
  }
  lines.push("PASSING GATES:");
  const passingAnswers = new Set<DecisionAnswer>(["YES", "HEALTHY", "PROCEED"]);
  for (const decision of evaluation.decisions) {
    if (!passingAnswers.has(decision.answer)) continue;
    lines.push(`  - ${decision.id}=${decision.answer} — ${decision.detail}`);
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
