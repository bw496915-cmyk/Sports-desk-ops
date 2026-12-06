/**
 * @file lib/deployment_lab/replay.ts
 * @description Replay, state persistence and audit. The replay path reads only raw
 * evidence; the audit row is derived from the same evidence hashes and evaluation.
 */

import {
  appendFile,
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";

import { z } from "zod";

import {
  STATE_NAMES,
  TIER_IDS,
  isoTimestamp,
  type Decision,
  type Evaluation,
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

const tierStateSchema = z
  .object({
    state: z.enum(STATE_NAMES),
    okStreak: z.number().int().min(0),
  })
  .strict();

const evaluationStateSchema = z
  .object({
    schemaVersion: z.literal(1),
    updatedAt: isoTimestamp,
    tiers: z
      .object({
        control: tierStateSchema,
        delivery: tierStateSchema,
        runtime: tierStateSchema,
        data: tierStateSchema,
      })
      .strict(),
  })
  .strict();

export type EvaluationState = z.infer<typeof evaluationStateSchema>;

export async function loadEvaluationState(
  path: string,
): Promise<EvaluationState | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  return evaluationStateSchema.parse(JSON.parse(text));
}

export function previousFromState(
  state: EvaluationState | undefined,
): Partial<Record<TierId, PreviousTierState>> | undefined {
  return state?.tiers;
}

export async function persistEvaluationState(
  path: string,
  evaluation: Evaluation,
): Promise<EvaluationState> {
  const tiers = {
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
  } satisfies Record<TierId, PreviousTierState>;
  const state: EvaluationState = {
    schemaVersion: 1,
    updatedAt: evaluation.evaluatedAt,
    tiers,
  };
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
  return state;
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

export async function appendAudit(
  path: string,
  evaluation: Evaluation,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(auditRow(evaluation))}\n`, {
    mode: 0o600,
  });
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
    `TIERS  ${TIER_IDS.map((tier) => `${tier}=${evaluation.tiers[tier].state}`).join("  ")}`,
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
  return STATE_NAMES.find((candidate) => candidate === value) ?? null;
}

export function evidenceJsonl(rows: readonly RawEvidence[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}
