#!/usr/bin/env bun
/**
 * @description Evidence-first deployment decisions. Live evidence, replay state, audit rows
 * and the deployment manifest live in content-addressed R2; local JSONL is test fixtures only.
 *
 * Usage:
 *   bun scripts/deployment_lab.ts matrix [--json]
 *   bun scripts/deployment_lab.ts questions [--json]
 *   bun scripts/deployment_lab.ts record [--repo DIR] [--daemon ORIGIN] [--rex-endpoint ENDPOINT] [--json]
 *   bun scripts/deployment_lab.ts evaluate --manifest KEY --at ISO [--json] [--explain] [--issue-lease --target-sha SHA] [--fail-on-blocked] [--no-state] [--no-audit] [--no-alert] [--use-proof --proof-endpoint URL]
 *   bun scripts/deployment_lab.ts evaluate --fixture FILE --at ISO [--json] [--explain] [--fail-on-blocked]
 *   bun scripts/deployment_lab.ts replay --manifest KEY --at ISO [--expect HASH]
 *   bun scripts/deployment_lab.ts replay --fixture FILE --at ISO [--expect HASH]
 *   bun scripts/deployment_lab.ts red-team [--json]
 */

import { resolve, sep } from "node:path";

import { LoopbackAddress } from "../lib/loopback.ts";

import {
  DECISION_CATALOG,
  FRESHNESS_SLO_MS,
  RED_TEAM_FAILURE,
  REQUIRED_SIGNALS,
  SIGNAL_IDS,
  TIER_IDS,
} from "../lib/deployment_lab/contracts.ts";
import { issueDeployLease } from "../lib/deployment_lab/deploy_lease.ts";
import { DeploymentLabFault } from "../lib/deployment_lab/errors.ts";
import {
  mergeAlertState,
  notifyTransition,
} from "../lib/deployment_lab/alerts.ts";
import {
  collectLiveEvidence,
  loadEvidenceJsonl,
  sha256Hex,
  stableStringify,
} from "../lib/deployment_lab/evidence.ts";
import {
  expectedActiveSlateFromEvidence,
  resolveExpectedActiveSlate,
  runShadowParity,
} from "../lib/deployment_lab/evaluator.ts";
import {
  buildAttestationSchema,
  keyringDocumentSchema,
  NonceReplayCache,
  type ProbeSurface,
  type RowScope,
} from "../lib/deployment_lab/probe_proof.ts";
import {
  HttpNonceLedgerClient,
  resolveNonceLedgerConfig,
  UNAVAILABLE_NONCE_LEDGER,
} from "../lib/deployment_lab/proof_nonce_ledger.ts";
import { evaluate } from "../lib/deployment_lab/evaluate.ts";
import { DeploymentLabR2Store } from "../lib/deployment_lab/r2_store.ts";
import {
  appendLiveAudit,
  decisionAnswers,
  formatEvaluation,
  formatProofTrace,
  loadLiveState,
  persistLiveState,
  previousFromState,
  replayEvidenceFile,
  stateFromEvaluation,
} from "../lib/deployment_lab/replay.ts";

const USAGE = `deployment-lab: evidence-first deployment decisions

Usage:
  bun scripts/deployment_lab.ts matrix [--json]
  bun scripts/deployment_lab.ts questions [--json]
  bun scripts/deployment_lab.ts record [--repo DIR] [--daemon ORIGIN] [--rex-endpoint ENDPOINT] [--json]
  bun scripts/deployment_lab.ts evaluate --manifest KEY --at ISO [--json] [--explain] [--issue-lease --target-sha SHA] [--fail-on-blocked] [--no-state] [--no-audit] [--no-alert] [--use-proof --proof-endpoint URL]
  bun scripts/deployment_lab.ts evaluate --fixture FILE --at ISO [--json] [--explain] [--fail-on-blocked]
  bun scripts/deployment_lab.ts replay --manifest KEY --at ISO [--expect HASH]
  bun scripts/deployment_lab.ts replay --fixture FILE --at ISO [--expect HASH]
  bun scripts/deployment_lab.ts red-team [--json]

Live persistence:
  record writes evidence objects plus the evidence manifest to
  sportsdesk-ops-reports under deployment-lab/.
  evaluate --manifest loads the evidence manifest, CAS-updates the state manifest,
  and appends an audit row to the audit manifest. Both CAS writes use strict
  If-Match / If-None-Match and fail on HTTP 412 with zero rebases.
  --fixture is restricted to tests/fixtures and never writes R2.
  evaluate --issue-lease issues a signed 120s lease only for deploy_now=YES and
  persists it through the R2 lease CAS; the signing secret is never printed.

Examples:
  bun scripts/deployment_lab.ts evaluate --manifest manifests/deployment-lab-evidence/latest --at 2026-12-06T22:00:00Z
  bun scripts/deployment_lab.ts replay --fixture tests/fixtures/deployment-lab/red-team-access-200.evidence.jsonl --at 2026-12-06T22:00:00Z
  bun scripts/deployment_lab.ts record --json

Exit codes:
  0  command completed; decisions are in the output
  1  --fail-on-blocked was set and deploy_now is not YES
  2  invalid command line or a required R2/evidence operation failed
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
  if (Number.isNaN(date.getTime())) {
    throw new Error(`--at is not an ISO timestamp: ${value}`);
  }
  return date;
}

function fixturePath(args: readonly string[]): string | undefined {
  const value = flag(args, "--fixture");
  if (value === undefined) return undefined;
  const absolute = resolve(value);
  if (!absolute.includes(`${sep}tests${sep}fixtures${sep}`)) {
    throw new Error(
      "--fixture is restricted to tests/fixtures; live evidence must use --manifest",
    );
  }
  return absolute;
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
    console.log(`    answer: ${row.answerHint}`);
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

function printRecordResult(
  result: {
    readonly manifestKey: string;
    readonly etag: string | null;
    readonly generationU32: number;
    readonly r2GenerationKey: string;
    readonly rows: number;
  },
  json: boolean,
): void {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`evidence manifest: ${result.manifestKey}`);
  console.log(`rows: ${result.rows}`);
  console.log(
    `generation: ${result.generationU32} (${result.r2GenerationKey})`,
  );
  console.log(`etag: ${result.etag ?? "(none)"}`);
}

async function evaluateCommand(args: readonly string[]): Promise<number> {
  const now = atInstant(args);
  const manifestKey = flag(args, "--manifest");
  const evidencePath = fixturePath(args);
  if ((manifestKey === undefined) === (evidencePath === undefined)) {
    throw new Error("pass exactly one of --manifest or --fixture");
  }
  let evaluation;
  let liveStore: DeploymentLabR2Store | null = null;
  let liveEvidenceManifestHash: string | null = null;
  let liveGeneration = 0;
  let evidenceRows: readonly import("../lib/deployment_lab/contracts.ts").RawEvidence[] =
    [];
  if (manifestKey !== undefined) {
    const store = DeploymentLabR2Store.fromEnv();
    liveStore = store;
    const evidence = await store.loadEvidence(manifestKey);
    evidenceRows = evidence.rows;
    liveEvidenceManifestHash = sha256Hex(stableStringify(evidence.manifest));
    liveGeneration = evidence.manifest.generationU32;
    const loadedState = has(args, "--no-state")
      ? null
      : await loadLiveState(store);
    const previous =
      loadedState === null ? undefined : previousFromState(loadedState.state);
    evaluation = evaluate(evidence.rows, {
      now,
      ...(previous === undefined ? {} : { previous }),
    });
    let alerts = loadedState?.state.alerts;
    if (!has(args, "--no-alert")) {
      const alert = await notifyTransition({
        previous: loadedState?.state,
        evaluation,
        evidenceManifestHash: liveEvidenceManifestHash,
        generation: liveGeneration,
        ...(alerts?.lastKey === undefined ? {} : { priorKey: alerts.lastKey }),
        env: Bun.env,
      });
      alerts = mergeAlertState(
        alerts,
        alert,
        new Date(now.getTime()).toISOString(),
      );
      if (!alert.ok && alert.code !== undefined) {
        console.error(`deployment-lab alert: ${alert.code}`);
      }
    }
    if (!has(args, "--no-state")) {
      await persistLiveState(
        store,
        stateFromEvaluation(evaluation, alerts),
        loadedState?.etag ?? null,
      );
    }
    if (!has(args, "--no-audit")) {
      await appendLiveAudit(store, evaluation);
    }
  } else if (evidencePath !== undefined) {
    // Test/fixture path only. It never persists local state or audit rows.
    evidenceRows = loadEvidenceJsonl(await Bun.file(evidencePath).text());
    evaluation = await replayEvidenceFile(evidencePath, { now });
  } else {
    throw new Error("pass exactly one of --manifest or --fixture");
  }
  if (has(args, "--use-proof")) {
    try {
      const endpoint =
        flag(args, "--proof-endpoint") ?? Bun.env.DEPLOYMENT_LAB_PROOF_ENDPOINT;
      const keyringRaw = Bun.env.DEPLOYMENT_LAB_PROOF_KEYRING;
      const attestationRaw = Bun.env.DEPLOYMENT_LAB_PROOF_ATTESTATION;
      if (
        endpoint === undefined ||
        keyringRaw === undefined ||
        attestationRaw === undefined
      ) {
        throw new Error(
          "shadow proof needs DEPLOYMENT_LAB_PROOF_ENDPOINT, DEPLOYMENT_LAB_PROOF_KEYRING and DEPLOYMENT_LAB_PROOF_ATTESTATION",
        );
      }
      const keyring = keyringDocumentSchema.parse(JSON.parse(keyringRaw));
      const attestation = buildAttestationSchema.parse(
        JSON.parse(attestationRaw),
      );
      const rawSurface =
        Bun.env.DEPLOYMENT_LAB_PROOF_SURFACE?.trim() ?? "daemon";
      const surface: ProbeSurface =
        rawSurface === "worker" || rawSurface === "durable-object"
          ? rawSurface
          : "daemon";
      const rawScope =
        Bun.env.DEPLOYMENT_LAB_PROOF_SCOPE?.trim() ?? "live-bets";
      const scope: RowScope =
        rawScope === "open-wagers" || rawScope === "events"
          ? rawScope
          : "live-bets";
      const expectedActiveSlate = await resolveExpectedActiveSlate(
        async () => expectedActiveSlateFromEvidence(evidenceRows),
        now.getTime(),
      );
      const authToken = Bun.env.DEPLOYMENT_LAB_PROOF_AUTH_TOKEN?.trim();
      const ledgerConfig = resolveNonceLedgerConfig(Bun.env);
      const nonceLedger =
        ledgerConfig.kind === "ATOMIC_DO"
          ? new HttpNonceLedgerClient({
              endpoint: ledgerConfig.url,
              token: ledgerConfig.token,
            })
          : ledgerConfig.kind === "MISCONFIGURED"
            ? UNAVAILABLE_NONCE_LEDGER
            : undefined;
      const parity = await runShadowParity({
        traceId: crypto.randomUUID(),
        evaluation,
        probe: {
          endpoint,
          surface,
          scope,
          keyring,
          attestation,
          replayCache: new NonceReplayCache(),
          ...(nonceLedger === undefined ? {} : { nonceLedger }),
          ...(expectedActiveSlate === undefined ? {} : { expectedActiveSlate }),
          ...(authToken === undefined
            ? {}
            : { headers: { authorization: `Bearer ${authToken}` } }),
        },
      });
      process.stderr.write(`${JSON.stringify(parity)}\n`);
    } catch (error) {
      // Shadow faults are diagnostic only and never change the legacy exit code.
      process.stderr.write(
        `${JSON.stringify({
          event: "shadow_probe_error",
          error: error instanceof Error ? error.message : String(error),
        })}\n`,
      );
    }
  }
  if (has(args, "--issue-lease")) {
    if (liveStore === null || liveEvidenceManifestHash === null) {
      throw new DeploymentLabFault(
        "ERR_DEPLOY_LEASE_INVALID",
        "--issue-lease requires --manifest (R2 evidence), not --fixture",
      );
    }
    const target = flag(args, "--target-sha");
    if (target === undefined || target.trim() === "") {
      throw new DeploymentLabFault(
        "ERR_DEPLOY_LEASE_INVALID",
        "--target-sha is required with --issue-lease",
      );
    }
    const lease = issueDeployLease({
      evaluation,
      targetGitSha: target,
      evidenceManifestHash: liveEvidenceManifestHash,
      secret: Bun.env.SPORTSDESK_DEPLOY_LEASE_SECRET ?? "",
    });
    await liveStore.persistLease(lease);
    console.log(JSON.stringify(lease, null, 2));
    return 0;
  }
  if (has(args, "--explain")) {
    process.stdout.write(formatProofTrace(evaluation));
  } else if (has(args, "--json")) {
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
  const now = atInstant(args);
  const manifestKey = flag(args, "--manifest");
  const evidencePath = fixturePath(args);
  if ((manifestKey === undefined) === (evidencePath === undefined)) {
    throw new Error("pass exactly one of --manifest or --fixture");
  }
  let evaluation;
  if (manifestKey !== undefined) {
    const store = DeploymentLabR2Store.fromEnv();
    const evidence = await store.loadEvidence(manifestKey);
    evaluation = evaluate(evidence.rows, { now });
    const second = evaluate(evidence.rows, { now });
    if (evaluation.evaluationHash !== second.evaluationHash) {
      throw new Error("replay is not deterministic");
    }
  } else if (evidencePath !== undefined) {
    evaluation = await replayEvidenceFile(evidencePath, { now });
    const second = await replayEvidenceFile(evidencePath, { now });
    if (evaluation.evaluationHash !== second.evaluationHash) {
      throw new Error("replay is not deterministic");
    }
  } else {
    throw new Error("pass exactly one of --manifest or --fixture");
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
  const repo = flag(args, "--repo") ?? process.cwd();
  const daemon = flag(args, "--daemon") ?? LoopbackAddress.httpOrigin(4020);
  const rexEndpoint = flag(args, "--rex-endpoint");
  const store = DeploymentLabR2Store.fromEnv();
  const deploymentManifest = await store.readDeploymentManifest();
  const evidence = await collectLiveEvidence({
    repo,
    daemonOrigin: daemon,
    ...(rexEndpoint === undefined ? {} : { rexEndpoint }),
    deploymentManifest,
  });
  const result = await store.recordEvidence(evidence);
  printRecordResult(result, has(args, "--json"));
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
  if (error instanceof DeploymentLabFault) {
    process.exit(error.exitCode);
  }
  console.error(USAGE);
  process.exit(2);
}
