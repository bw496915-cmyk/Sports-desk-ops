/**
 * @file lib/deployment_lab/evaluator.ts
 * @description Step 4 shadow evaluation: legacy verdict stays authoritative while a
 * ProbeProof witness is computed in parallel and compared into ShadowParityDiff.
 */

import { z } from "zod";

import { DEPLOYMENT_LAB_THRESHOLDS } from "../../design/domain-branded-types.ts";
import type { Evaluation, RawEvidence } from "./contracts.ts";
import type { DeploymentLabTraceId } from "./ids.ts";
import {
  NonceReplayCache,
  createProbeNonceHex,
  verifyProbeProof,
  type BuildAttestation,
  type KeyringDocument,
  type ProbeSurface,
  type RowScope,
  type SignedProbeProof,
} from "./probe_proof.ts";
import type { NonceLedgerConsumer } from "./proof_nonce_ledger.ts";
import {
  actionFromWitness,
  deployAllowedWitness,
  pruneNonTrue,
  type Witness,
} from "./witness.ts";

export type LegacyVerdict = "PROCEED" | "HOLD";
export type LegacySeverity = "PROCEED" | "FALSE" | "UNKNOWN";
export type ShadowWitnessAction =
  "PROCEED" | "HOLD_AND_RESOLVE" | "INVESTIGATE_VISIBILITY";

export type ParityMismatchClass =
  | "AGREE"
  | "SHADOW_STRICTER_FALSE"
  | "SHADOW_STRICTER_UNKNOWN"
  | "SHADOW_LOOSER"
  | "SEVERITY_SPLIT";

export const shadowParityDiffSchema = z
  .object({
    traceId: z.string().min(1),
    surface: z.enum(["worker", "durable-object", "daemon", "pages"]),
    legacyVerdict: z.enum(["PROCEED", "HOLD"]),
    k3Root: z.union([z.literal(1), z.literal(0), z.literal(-1)]),
    witnessAction: z.enum([
      "PROCEED",
      "HOLD_AND_RESOLVE",
      "INVESTIGATE_VISIBILITY",
    ]),
    mismatchClass: z.enum([
      "AGREE",
      "SHADOW_STRICTER_FALSE",
      "SHADOW_STRICTER_UNKNOWN",
      "SHADOW_LOOSER",
      "SEVERITY_SPLIT",
    ]),
    failingLeaves: z.array(z.string().min(1)).max(256),
    probeLatencyMs: z.number().int().min(0),
  })
  .strict();

export type ShadowParityDiff = z.infer<typeof shadowParityDiffSchema>;

function decisionAnswer(
  evaluation: Evaluation,
  id: "deploy_now" | "next_action",
): string | undefined {
  return evaluation.decisions.find((row) => row.id === id)?.answer;
}

export function legacyVerdictFromEvaluation(
  evaluation: Evaluation,
): LegacyVerdict {
  return decisionAnswer(evaluation, "deploy_now") === "YES"
    ? "PROCEED"
    : "HOLD";
}

export function legacySeverityFromEvaluation(
  evaluation: Evaluation,
): LegacySeverity {
  if (legacyVerdictFromEvaluation(evaluation) === "PROCEED") return "PROCEED";
  return decisionAnswer(evaluation, "next_action") === "COLLECT_EVIDENCE"
    ? "UNKNOWN"
    : "FALSE";
}

export function classifyParity(
  legacyVerdict: LegacyVerdict,
  legacySeverity: LegacySeverity,
  witnessAction: ShadowWitnessAction,
): ParityMismatchClass {
  if (legacyVerdict === "PROCEED") {
    if (witnessAction === "PROCEED") return "AGREE";
    return witnessAction === "HOLD_AND_RESOLVE"
      ? "SHADOW_STRICTER_FALSE"
      : "SHADOW_STRICTER_UNKNOWN";
  }
  if (witnessAction === "PROCEED") return "SHADOW_LOOSER";
  const witnessSeverity: LegacySeverity =
    witnessAction === "HOLD_AND_RESOLVE" ? "FALSE" : "UNKNOWN";
  return witnessSeverity === legacySeverity ? "AGREE" : "SEVERITY_SPLIT";
}

function witnessActionOf(witness: Witness): ShadowWitnessAction {
  const action = actionFromWitness(witness, false);
  return action === "QUARANTINED_FLAPPING" ? "HOLD_AND_RESOLVE" : action;
}

function collectFailingLeaves(witness: Witness): string[] {
  const pruned = pruneNonTrue(witness);
  if (pruned === null) return [];
  const leaves: string[] = [];
  const visit = (node: Witness): void => {
    if (node.children === undefined || node.children.length === 0) {
      leaves.push(
        `${node.id}:${node.reason}${node.verification === undefined ? "" : `:${node.verification.signatureResult}`}`,
      );
      return;
    }
    for (const child of node.children) visit(child);
  };
  visit(pruned);
  return [...new Set(leaves)].slice(0, 256);
}

export function buildShadowParityDiff(input: {
  readonly traceId: DeploymentLabTraceId;
  readonly surface: ProbeSurface;
  readonly evaluation: Evaluation;
  readonly witness: Witness;
  readonly probeLatencyMs: number;
}): ShadowParityDiff {
  const legacyVerdict = legacyVerdictFromEvaluation(input.evaluation);
  const legacySeverity = legacySeverityFromEvaluation(input.evaluation);
  const witnessAction = witnessActionOf(input.witness);
  return {
    traceId: input.traceId,
    surface: input.surface,
    legacyVerdict,
    k3Root: input.witness.value,
    witnessAction,
    mismatchClass: classifyParity(legacyVerdict, legacySeverity, witnessAction),
    failingLeaves: collectFailingLeaves(input.witness),
    probeLatencyMs: Math.max(0, Math.trunc(input.probeLatencyMs)),
  };
}

export interface ExpectedActiveSlateSnapshot {
  readonly activeSlate: boolean;
  readonly observedAtMs: number;
}

export type ExpectedActiveSlateProvider =
  () => Promise<ExpectedActiveSlateSnapshot | null>;

/**
 * Resolve the verifier-side active-slate expectation. Missing, future or stale
 * snapshots intentionally return undefined so the verifier does not invent one.
 */
export async function resolveExpectedActiveSlate(
  provider: ExpectedActiveSlateProvider,
  nowMs: number,
  maxAgeMs: number = DEPLOYMENT_LAB_THRESHOLDS.probeWatermarkMaxAgeMs,
): Promise<boolean | undefined> {
  const snapshot = await provider();
  if (snapshot === null) return undefined;
  if (!Number.isFinite(snapshot.observedAtMs)) return undefined;
  if (snapshot.observedAtMs > nowMs) return undefined;
  if (nowMs - snapshot.observedAtMs > maxAgeMs) return undefined;
  return snapshot.activeSlate;
}

function unavailableWitness(surface: ProbeSurface, reason: string): Witness {
  return deployAllowedWitness([
    {
      id: `surface.${surface}.proof`,
      value: 0,
      reason,
      verification: { surface, signatureResult: "UNAVAILABLE" },
    },
  ]);
}

export interface ShadowProbeOptions {
  readonly endpoint: string;
  readonly surface: ProbeSurface;
  readonly scope: RowScope;
  readonly keyring: KeyringDocument;
  readonly attestation: BuildAttestation | null;
  readonly replayCache: NonceReplayCache;
  readonly expectedActiveSlate?: boolean;
  readonly nonceLedger?: NonceLedgerConsumer;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ShadowProbeResult {
  readonly witness: Witness;
  readonly latencyMs: number;
  readonly httpStatus: number | null;
}

export async function probeShadowWitness(
  options: ShadowProbeOptions,
): Promise<ShadowProbeResult> {
  const nonce = createProbeNonceHex();
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? DEPLOYMENT_LAB_THRESHOLDS.probeProofTimeoutMs,
  );
  const startedMs = Date.now();
  try {
    const response = await (options.fetchImpl ?? fetch)(options.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...options.headers,
      },
      body: JSON.stringify({ nonce, expectedScope: options.scope }),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedMs;
    const status = response.status;
    if (status !== 200) {
      return {
        witness: unavailableWitness(options.surface, `endpoint_${status}`),
        latencyMs,
        httpStatus: status,
      };
    }
    let envelope: unknown;
    try {
      envelope = await response.json();
    } catch {
      // ignore: invalid JSON proof body maps to explicit FALSE malformed_probe_response witness
      return {
        witness: deployAllowedWitness([
          {
            id: `surface.${options.surface}.proof`,
            value: -1,
            reason: "malformed_probe_response",
            verification: {
              surface: options.surface,
              signatureResult: "INVALID",
            },
          },
        ]),
        latencyMs,
        httpStatus: status,
      };
    }
    const verified = await verifyProbeProof({
      proof: envelope as SignedProbeProof,
      expectedNonceHex: nonce,
      keyring: options.keyring,
      attestation: options.attestation,
      replayCache: options.replayCache,
      ...(options.expectedActiveSlate === undefined
        ? {}
        : { expectedActiveSlate: options.expectedActiveSlate }),
      ...(options.nonceLedger === undefined
        ? {}
        : { nonceLedger: options.nonceLedger }),
      nowMs: Date.now(),
    });
    const witness = deployAllowedWitness([
      {
        id: `surface.${options.surface}.proof`,
        value: verified.value,
        reason: verified.reason,
        verification: verified.verification,
      },
    ]);
    return { witness, latencyMs, httpStatus: status };
  } catch {
    // ignore: network/timeout error maps to explicit UNKNOWN endpoint_unavailable witness
    return {
      witness: unavailableWitness(options.surface, "endpoint_unavailable"),
      latencyMs: Date.now() - startedMs,
      httpStatus: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function expectedActiveSlateFromEvidence(
  evidence: readonly RawEvidence[],
): ExpectedActiveSlateSnapshot | null {
  const rows = evidence
    .filter((row) => row.source === "live_bets")
    .sort((left, right) => left.observedAt.localeCompare(right.observedAt));
  const latest = rows[rows.length - 1];
  if (latest === undefined) return null;
  const payload =
    typeof latest.payload === "object" &&
    latest.payload !== null &&
    !Array.isArray(latest.payload)
      ? (latest.payload as Record<string, unknown>)
      : null;
  if (payload === null || typeof payload["activeSlate"] !== "boolean") {
    return null;
  }
  const observedAtMs = Date.parse(latest.observedAt);
  if (!Number.isFinite(observedAtMs)) return null;
  return {
    activeSlate: payload["activeSlate"],
    observedAtMs,
  };
}

export async function runShadowParity(input: {
  readonly traceId: DeploymentLabTraceId;
  readonly evaluation: Evaluation;
  readonly probe: ShadowProbeOptions;
}): Promise<ShadowParityDiff> {
  const result = await probeShadowWitness(input.probe);
  return buildShadowParityDiff({
    traceId: input.traceId,
    surface: input.probe.surface,
    evaluation: input.evaluation,
    witness: result.witness,
    probeLatencyMs: result.latencyMs,
  });
}
