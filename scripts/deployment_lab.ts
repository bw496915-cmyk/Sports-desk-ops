#!/usr/bin/env bun
/**
 * @file scripts/deployment_lab.ts
 * @description CLI for the deployment decision system. It evaluates raw evidence only;
 * no command deploys, rotates a credential, or follows an access redirect.
 *
 * Usage:
 *   bun scripts/deployment_lab.ts matrix [--json]
 *   bun scripts/deployment_lab.ts questions
 *   bun scripts/deployment_lab.ts evaluate --evidence FILE [--at ISO] [--state FILE] [--audit FILE] [--json] [--fail-on-blocked]
 *   bun scripts/deployment_lab.ts replay --evidence FILE --at ISO [--expect HASH]
 *   bun scripts/deployment_lab.ts record --out FILE [--repo DIR] [--daemon ORIGIN] [--rex-endpoint ENDPOINT]
 *   bun scripts/deployment_lab.ts red-team
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  DECISION_CATALOG,
  FRESHNESS_SLO_MS,
  RED_TEAM_FAILURE,
  REQUIRED_SIGNALS,
  SIGNAL_IDS,
  TIER_IDS,
} from "../lib/deployment_lab/contracts.ts";
import { collectLiveEvidence } from "../lib/deployment_lab/evidence.ts";
import { evaluate } from "../lib/deployment_lab/evaluate.ts";
import {
  appendAudit,
  decisionAnswers,
  evidenceJsonl,
  formatEvaluation,
  loadEvaluationState,
  persistEvaluationState,
  previousFromState,
  replayEvidenceFile,
} from "../lib/deployment_lab/replay.ts";
import { loadEvidenceJsonl } from "../lib/deployment_lab/evidence.ts";

const USAGE = `deployment-lab: evidence-first deployment decisions

Usage:
  bun scripts/deployment_lab.ts matrix [--json]
  bun scripts/deployment_lab.ts questions [--json]
  bun scripts/deployment_lab.ts evaluate --evidence FILE [--at ISO] [--state FILE] [--audit FILE] [--json] [--fail-on-blocked]
  bun scripts/deployment_lab.ts replay --evidence FILE --at ISO [--expect HASH]
  bun scripts/deployment_lab.ts record --out FILE [--repo DIR] [--daemon ORIGIN] [--rex-endpoint ENDPOINT]
  bun scripts/deployment_lab.ts red-team [--json]

Examples:
  bun scripts/deployment_lab.ts evaluate --evidence tests/fixtures/deployment-lab/baseline.evidence.jsonl --at 2026-12-06T22:00:00Z
  bun scripts/deployment_lab.ts replay --evidence tests/fixtures/deployment-lab/red-team-access-200.evidence.jsonl --at 2026-12-06T22:00:00Z
  bun scripts/deployment_lab.ts record --out /tmp/deployment-evidence.jsonl --repo .

Exit codes:
  0  command completed; decisions are in the output
  1  --fail-on-blocked was set and deploy_now is not YES
  2  invalid command line
`;

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} needs a value`);
  }
  return value;
}

function has(args: readonly string[], name: string): boolean {
  return args.includes(name);
}

function atInstant(args: readonly string[]): Date {
  const value = flag(args, "--at") ?? new Date().toISOString();
  const date = new Date(value);
  if (Number.isNaN(date.getTime()))
    throw new Error(`--at is not an ISO timestamp: ${value}`);
  return date;
}

function printMatrix(json: boolean): void {
  const payload = {
    schemaVersion: 1,
    decisions: DECISION_CATALOG,
    signals: SIGNAL_IDS,
    tiers: TIER_IDS,
    freshnessSlaMs: FRESHNESS_SLO_MS,
    requiredSignals: REQUIRED_SIGNALS,
    redTeam: RED_TEAM_FAILURE,
  };
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log("DECISION INVENTORY");
  for (const row of DECISION_CATALOG) {
    console.log(`  ${row.id}: ${row.question}`);
    console.log(`    cost: ${row.cost}`);
  }
  console.log("\nSIGNALS");
  for (const id of SIGNAL_IDS) console.log(`  ${id}`);
  console.log("\nFRESHNESS SLOs (ms)");
  for (const [source, ms] of Object.entries(FRESHNESS_SLO_MS)) {
    console.log(`  ${source.padEnd(12)} ${ms}`);
  }
  console.log(`\nRED TEAM: ${RED_TEAM_FAILURE.id}`);
  console.log(`  ${RED_TEAM_FAILURE.scenario}`);
  console.log(`  guard: ${RED_TEAM_FAILURE.guard}`);
}

function printQuestions(json: boolean): void {
  if (json) {
    console.log(JSON.stringify(DECISION_CATALOG, null, 2));
    return;
  }
  for (const row of DECISION_CATALOG) console.log(`${row.id}\t${row.question}`);
}

async function evaluateCommand(args: readonly string[]): Promise<number> {
  const evidencePath = flag(args, "--evidence");
  if (evidencePath === undefined) throw new Error("--evidence is required");
  const text = await Bun.file(evidencePath).text();
  const evidence = loadEvidenceJsonl(text);
  const statePath = flag(args, "--state");
  const previous =
    statePath === undefined
      ? undefined
      : previousFromState(await loadEvaluationState(statePath));
  const evaluation = evaluate(evidence, {
    now: atInstant(args),
    ...(previous === undefined ? {} : { previous }),
  });
  if (statePath !== undefined)
    await persistEvaluationState(statePath, evaluation);
  const auditPath = flag(args, "--audit");
  if (auditPath !== undefined) await appendAudit(auditPath, evaluation);
  if (has(args, "--json")) {
    console.log(JSON.stringify(evaluation, null, 2));
  } else {
    process.stdout.write(formatEvaluation(evaluation));
  }
  if (
    has(args, "--fail-on-blocked") &&
    decisionAnswers(evaluation)["deploy_now"] !== "YES"
  ) {
    return 1;
  }
  return 0;
}

async function replayCommand(args: readonly string[]): Promise<number> {
  const evidencePath = flag(args, "--evidence");
  if (evidencePath === undefined) throw new Error("--evidence is required");
  const now = atInstant(args);
  const evaluation = await replayEvidenceFile(evidencePath, { now });
  const second = await replayEvidenceFile(evidencePath, { now });
  if (evaluation.evaluationHash !== second.evaluationHash) {
    throw new Error(
      "replay is not deterministic: two evaluations produced different hashes",
    );
  }
  const expected = flag(args, "--expect");
  if (expected !== undefined && expected !== evaluation.evaluationHash) {
    throw new Error(
      `evaluation hash mismatch: expected ${expected}, got ${evaluation.evaluationHash}`,
    );
  }
  console.log(
    JSON.stringify(
      {
        evidence: evidencePath,
        at: now.toISOString(),
        evaluationHash: evaluation.evaluationHash,
        deployNow: decisionAnswers(evaluation)["deploy_now"],
        tiers: Object.fromEntries(
          TIER_IDS.map((tier) => [tier, evaluation.tiers[tier].state]),
        ),
      },
      null,
      2,
    ),
  );
  return 0;
}

async function recordCommand(args: readonly string[]): Promise<number> {
  const out = flag(args, "--out");
  if (out === undefined) throw new Error("--out is required");
  const repo = flag(args, "--repo") ?? process.cwd();
  const daemon = flag(args, "--daemon") ?? "http://127.0.0.1:4020";
  const rexEndpoint = flag(args, "--rex-endpoint");
  const evidence = await collectLiveEvidence({
    repo,
    daemonOrigin: daemon,
    ...(rexEndpoint === undefined ? {} : { rexEndpoint }),
  });
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, evidenceJsonl(evidence), { mode: 0o600 });
  console.log(`recorded ${evidence.length} raw evidence rows -> ${out}`);
  return 0;
}

function redTeamCommand(json: boolean): number {
  if (json) {
    console.log(JSON.stringify(RED_TEAM_FAILURE, null, 2));
    return 0;
  }
  console.log(`RED TEAM: ${RED_TEAM_FAILURE.id}`);
  console.log(`  scenario: ${RED_TEAM_FAILURE.scenario}`);
  console.log(`  false conclusion: ${RED_TEAM_FAILURE.falseConclusion}`);
  console.log(`  guard: ${RED_TEAM_FAILURE.guard}`);
  console.log(`  fixture: ${RED_TEAM_FAILURE.fixture}`);
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return 0;
  }
  const command = argv[0];
  switch (command) {
    case "matrix":
      printMatrix(argv.includes("--json"));
      return 0;
    case "questions":
      printQuestions(argv.includes("--json"));
      return 0;
    case "evaluate":
      return evaluateCommand(argv.slice(1));
    case "replay":
      return replayCommand(argv.slice(1));
    case "record":
      return recordCommand(argv.slice(1));
    case "red-team":
      return redTeamCommand(argv.includes("--json"));
    default:
      throw new Error(`unknown command: ${command ?? ""}`);
  }
}

try {
  process.exit(await main(Bun.argv.slice(2)));
} catch (error) {
  console.error(
    `deployment-lab: ${error instanceof Error ? error.message : String(error)}`,
  );
  console.error(USAGE);
  process.exit(2);
}
