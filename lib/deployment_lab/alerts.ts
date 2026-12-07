/**
 * @file lib/deployment_lab/alerts.ts
 * @description Transition-only Telegram alerts for deployment state changes and audited
 * override deploys. The bot token is never placed in a message, error or cause.
 */

import { DEPLOYMENT_LAB_THRESHOLDS } from "../../design/domain-branded-types.ts";
import type {
  Evaluation,
  EvaluationState,
  StateName,
  TierId,
} from "./contracts.ts";
import { sha256Hex, stableStringify } from "./evidence.ts";
import type { DeploymentLabOverrideId } from "./ids.ts";
import { WallClock } from "./wall_clock.ts";

export type AlertCode =
  | "ERR_TELEGRAM_CREDENTIALS_MISSING"
  | "ERR_TELEGRAM_TIMEOUT"
  | "ERR_TELEGRAM_NETWORK"
  | "ERR_TELEGRAM_HTTP";

export interface AlertResult {
  readonly ok: boolean;
  readonly key?: string;
  readonly skipped?: boolean;
  readonly code?: AlertCode;
  readonly status?: number;
}

export interface TelegramEnv {
  readonly TELEGRAM_BOT_TOKEN?: string;
  readonly TELEGRAM_CHAT_ID?: string;
}

export interface Transition {
  readonly key: string;
  readonly message: string;
}

const TIER_ORDER: readonly TierId[] = [
  "control",
  "delivery",
  "runtime",
  "data",
];

function states(state: EvaluationState): Record<TierId, StateName> {
  return {
    control: state.tiers.control.state,
    delivery: state.tiers.delivery.state,
    runtime: state.tiers.runtime.state,
    data: state.tiers.data.state,
  };
}

function answer(evaluation: Evaluation, id: string): string {
  return evaluation.decisions.find((row) => row.id === id)?.answer ?? "UNKNOWN";
}

function evidenceHash(evaluation: Evaluation, id: string): string {
  return (
    evaluation.provenance.find((row) => row.id === id)?.contentHash ?? "unknown"
  );
}

export function formatAlertMessage(
  evaluation: Evaluation,
  generation: number,
  previous?: Readonly<Record<TierId, StateName>>,
): string {
  const lines: string[] = [];
  lines.push("DEPLOYMENT LAB TRANSITION");
  if (previous !== undefined) {
    lines.push(
      `states: ${TIER_ORDER.map((tier) => `${tier}:${previous[tier]}->${evaluation.tiers[tier].state}`).join(" ")}`,
    );
  }
  lines.push(
    `verdict: deploy_now=${answer(evaluation, "deploy_now")} | production=${answer(evaluation, "production_health")} | next_action=${answer(evaluation, "next_action")}`,
  );
  lines.push("failing predicates:");
  const failing = evaluation.signals.filter((signal) => signal.state !== "OK");
  if (failing.length === 0) lines.push("- none");
  for (const signal of failing) {
    const hashes = signal.evidenceIds
      .map((id) => `sha256:${evidenceHash(evaluation, id)}`)
      .join(",");
    lines.push(
      `- [${signal.tier}] ${signal.id}.${signal.state.toLowerCase()} ${hashes}`,
    );
  }
  lines.push(`manifest generation: ${generation}`);
  return lines.join("\n").slice(0, 3900);
}

export function detectTransition(
  previous: EvaluationState | undefined,
  evaluation: Evaluation,
  evidenceManifestHash: string,
  generation: number,
): Transition | null {
  if (previous === undefined) return null;
  const before = states(previous);
  const after = {
    control: evaluation.tiers.control.state,
    delivery: evaluation.tiers.delivery.state,
    runtime: evaluation.tiers.runtime.state,
    data: evaluation.tiers.data.state,
  };
  const changed = TIER_ORDER.filter((tier) => before[tier] !== after[tier]);
  const reportable = changed.some((tier) => {
    const from = before[tier];
    const to = after[tier];
    const okFlip = (from === "OK") !== (to === "OK");
    const quarantineFlip =
      from === "QUARANTINED_FLAPPING" || to === "QUARANTINED_FLAPPING";
    return okFlip || quarantineFlip;
  });
  if (!reportable) return null;
  const key = sha256Hex(
    stableStringify({
      from: before,
      to: after,
      evidenceManifestHash,
    }),
  );
  return {
    key,
    message: formatAlertMessage(evaluation, generation, before),
  };
}

export interface TelegramSendOptions {
  readonly message: string;
  readonly env: TelegramEnv;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export async function sendTelegramMessage(
  options: TelegramSendOptions,
): Promise<AlertResult> {
  const token = options.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = options.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) {
    return { ok: false, code: "ERR_TELEGRAM_CREDENTIALS_MISSING" };
  }
  const controller = new AbortController();
  const timeoutMs =
    options.timeoutMs ?? DEPLOYMENT_LAB_THRESHOLDS.telegramAlertTimeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await (options.fetchImpl ?? fetch)(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: options.message }),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      return { ok: false, code: "ERR_TELEGRAM_HTTP", status: response.status };
    }
    return { ok: true };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError")
    ) {
      return { ok: false, code: "ERR_TELEGRAM_TIMEOUT" };
    }
    return { ok: false, code: "ERR_TELEGRAM_NETWORK" };
  } finally {
    clearTimeout(timer);
  }
}

export function mergeAlertState(
  previous: EvaluationState["alerts"],
  result: AlertResult,
  sentAt: string,
): EvaluationState["alerts"] | undefined {
  if (!result.ok || result.key === undefined) return previous;
  return { lastKey: result.key, lastSentAt: sentAt };
}

export interface TransitionAlertOptions {
  readonly previous: EvaluationState | undefined;
  readonly evaluation: Evaluation;
  readonly evidenceManifestHash: string;
  readonly generation: number;
  readonly priorKey?: string | null;
  readonly env: TelegramEnv;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export async function notifyTransition(
  options: TransitionAlertOptions,
): Promise<AlertResult> {
  const transition = detectTransition(
    options.previous,
    options.evaluation,
    options.evidenceManifestHash,
    options.generation,
  );
  if (transition === null) return { ok: true, skipped: true };
  if (options.priorKey === transition.key) return { ok: true, skipped: true };
  const result = await sendTelegramMessage({
    message: transition.message,
    env: options.env,
    ...(options.fetchImpl === undefined
      ? {}
      : { fetchImpl: options.fetchImpl }),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  });
  return result.ok ? { ...result, key: transition.key } : result;
}

export interface OverrideAlertOptions {
  readonly overrideId: DeploymentLabOverrideId;
  readonly actor: string;
  readonly reason: string;
  readonly targetGitSha: string;
  readonly overriddenAtEpochMs: number;
  readonly env: TelegramEnv;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export async function notifyOverride(
  options: OverrideAlertOptions,
): Promise<AlertResult> {
  const message = [
    "DEPLOYMENT LAB OVERRIDE",
    `override: ${options.overrideId}`,
    `actor: ${options.actor}`,
    `target: ${options.targetGitSha}`,
    `reason: ${options.reason}`,
    `at: ${new Date(options.overriddenAtEpochMs).toISOString()}`,
  ]
    .join("\n")
    .slice(0, 3900);
  const result = await sendTelegramMessage({
    message,
    env: options.env,
    ...(options.fetchImpl === undefined
      ? {}
      : { fetchImpl: options.fetchImpl }),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  });
  return result.ok
    ? { ...result, key: `override:${options.overrideId}` }
    : result;
}

export function alertTimestamp(): string {
  return new Date(WallClock.nowMs()).toISOString();
}
