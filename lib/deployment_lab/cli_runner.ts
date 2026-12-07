/**
 * @file lib/deployment_lab/cli_runner.ts
 * @description The single shadow --use-proof runner shared by every deployment-lab
 * CLI entrypoint. It owns ledger config resolution, proof config parsing, the
 * ShadowParityDiff emission, and diagnostic-only failure handling.
 */

import type { Evaluation, RawEvidence } from "./contracts.ts";
import type { DeploymentLabTraceId } from "./ids.ts";
import {
  expectedActiveSlateFromEvidence,
  resolveExpectedActiveSlate,
  runShadowParity,
  type ShadowParityDiff,
} from "./evaluator.ts";
import {
  buildAttestationSchema,
  keyringDocumentSchema,
  NonceReplayCache,
  type ProbeSurface,
  type RowScope,
} from "./probe_proof.ts";
import {
  HttpNonceLedgerClient,
  resolveNonceLedgerConfig,
  UNAVAILABLE_NONCE_LEDGER,
  type NonceLedgerConfig,
  type NonceLedgerConsumer,
} from "./proof_nonce_ledger.ts";

export type ShadowProofEnv = Readonly<Record<string, string | undefined>>;

export function nonceLedgerForConfig(
  config: NonceLedgerConfig,
): NonceLedgerConsumer | undefined {
  if (config.kind === "LOCAL_ONLY") return undefined;
  if (config.kind === "MISCONFIGURED") return UNAVAILABLE_NONCE_LEDGER;
  return new HttpNonceLedgerClient({
    endpoint: config.url,
    token: config.token,
  });
}

export function resolveShadowNonceLedger(
  env: ShadowProofEnv,
): NonceLedgerConsumer | undefined {
  return nonceLedgerForConfig(resolveNonceLedgerConfig(env));
}

export interface RunShadowProofCliInput {
  readonly evaluation: Evaluation;
  readonly evidenceRows: readonly RawEvidence[];
  readonly nowMs: number;
  readonly env: ShadowProofEnv;
  readonly endpointOverride?: string;
  readonly traceId?: DeploymentLabTraceId;
  readonly stderr?: (line: string) => void;
  readonly fetchImpl?: typeof fetch;
}

function parseSurface(raw: string | undefined): ProbeSurface {
  const value = raw?.trim() ?? "daemon";
  if (
    value === "worker" ||
    value === "durable-object" ||
    value === "pages" ||
    value === "daemon"
  ) {
    return value;
  }
  return "daemon";
}

function parseScope(raw: string | undefined): RowScope {
  const value = raw?.trim() ?? "live-bets";
  if (
    value === "open-wagers" ||
    value === "events" ||
    value === "pages-bundle"
  ) {
    return value;
  }
  return "live-bets";
}

function defaultStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

/**
 * Runs one shadow proof. Returns null after writing a structured diagnostic when
 * any config, transport or verification step fails; it never changes the legacy
 * command's exit code.
 */
export async function runShadowProofCli(
  input: RunShadowProofCliInput,
): Promise<ShadowParityDiff | null> {
  const stderr = input.stderr ?? defaultStderr;
  try {
    const endpoint =
      input.endpointOverride ?? input.env.DEPLOYMENT_LAB_PROOF_ENDPOINT;
    const keyringRaw = input.env.DEPLOYMENT_LAB_PROOF_KEYRING;
    const attestationRaw = input.env.DEPLOYMENT_LAB_PROOF_ATTESTATION;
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
    const expectedActiveSlate = await resolveExpectedActiveSlate(
      async () => expectedActiveSlateFromEvidence(input.evidenceRows),
      input.nowMs,
    );
    const authToken = input.env.DEPLOYMENT_LAB_PROOF_AUTH_TOKEN?.trim();
    const nonceLedger = resolveShadowNonceLedger(input.env);
    const parity = await runShadowParity({
      traceId: input.traceId ?? crypto.randomUUID(),
      evaluation: input.evaluation,
      probe: {
        endpoint,
        surface: parseSurface(input.env.DEPLOYMENT_LAB_PROOF_SURFACE),
        scope: parseScope(input.env.DEPLOYMENT_LAB_PROOF_SCOPE),
        keyring,
        attestation,
        replayCache: new NonceReplayCache(),
        ...(nonceLedger === undefined ? {} : { nonceLedger }),
        ...(expectedActiveSlate === undefined ? {} : { expectedActiveSlate }),
        ...(authToken === undefined || authToken === ""
          ? {}
          : { headers: { authorization: `Bearer ${authToken}` } }),
        ...(input.fetchImpl === undefined
          ? {}
          : { fetchImpl: input.fetchImpl }),
      },
    });
    stderr(JSON.stringify(parity));
    return parity;
  } catch (error) {
    stderr(
      JSON.stringify({
        event: "shadow_probe_error",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return null;
  }
}
