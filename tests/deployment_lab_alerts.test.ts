/**
 * @file tests/deployment_lab_alerts.test.ts
 * @description Transition-only Telegram alerts: detection, dedup key, redaction and timeout.
 */

import { describe, expect, test } from "bun:test";

import {
  detectTransition,
  mergeAlertState,
  notifyOverride,
  notifyTransition,
  sendTelegramMessage,
} from "../lib/deployment_lab/alerts.ts";
import { evaluate } from "../lib/deployment_lab/evaluate.ts";
import { stateFromEvaluation } from "../lib/deployment_lab/replay.ts";
import {
  FIXTURE_NOW,
  baselineEvidence,
  degradedEvidence,
} from "./support/deployment_lab_fixtures.ts";

const NOW = new Date(FIXTURE_NOW);
const EVIDENCE_HASH = "a".repeat(64);
const ENV = {
  TELEGRAM_BOT_TOKEN: "test-bot-token-secret",
  TELEGRAM_CHAT_ID: "12345",
};

function okFetch(): typeof fetch {
  return Object.assign(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response('{"ok":true}', { status: 200 }),
    { preconnect: fetch.preconnect },
  );
}

function slowFetch(): typeof fetch {
  return Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      }),
    { preconnect: fetch.preconnect },
  );
}

describe("transition detection", () => {
  test("reports OK/non-OK and quarantine changes only", () => {
    const degraded = evaluate(degradedEvidence(), { now: NOW });
    const healthy = evaluate(baselineEvidence(), { now: NOW });
    const transition = detectTransition(
      stateFromEvaluation(degraded),
      healthy,
      EVIDENCE_HASH,
      7,
    );
    expect(transition?.key).toBeTruthy();
    expect(transition?.message).toContain("deploy_now=YES");
    expect(transition?.message).toContain("manifest generation: 7");
    expect(
      detectTransition(stateFromEvaluation(healthy), healthy, EVIDENCE_HASH, 8),
    ).toBeNull();
    expect(
      detectTransition(
        stateFromEvaluation(degraded),
        degraded,
        EVIDENCE_HASH,
        9,
      ),
    ).toBeNull();
  });

  test("dedup key suppresses a repeated transition retry", async () => {
    const degraded = evaluate(degradedEvidence(), { now: NOW });
    const healthy = evaluate(baselineEvidence(), { now: NOW });
    const transition = detectTransition(
      stateFromEvaluation(degraded),
      healthy,
      EVIDENCE_HASH,
      1,
    );
    if (transition === null) throw new Error("expected transition");
    const result = await notifyTransition({
      previous: stateFromEvaluation(degraded),
      evaluation: healthy,
      evidenceManifestHash: EVIDENCE_HASH,
      generation: 1,
      priorKey: transition.key,
      env: ENV,
      fetchImpl: okFetch(),
    });
    expect(result.skipped).toBe(true);
  });
});

describe("alert dedup persistence", () => {
  test("stateFromEvaluation preserves the alert transition key", () => {
    const evaluation = evaluate(degradedEvidence(), { now: NOW });
    const state = stateFromEvaluation(evaluation, {
      lastKey: "transition-key",
      lastSentAt: FIXTURE_NOW,
    });
    expect(state.alerts?.lastKey).toBe("transition-key");
    expect(state.alerts?.lastSentAt).toBe(FIXTURE_NOW);
  });
});

describe("alert dedup state", () => {
  test("advances only after a successful Telegram delivery", () => {
    const previous = { lastKey: "old", lastSentAt: FIXTURE_NOW };
    expect(
      mergeAlertState(
        previous,
        { ok: false, code: "ERR_TELEGRAM_TIMEOUT" },
        "later",
      ),
    ).toEqual(previous);
    expect(
      mergeAlertState(previous, { ok: true, key: "new" }, "later"),
    ).toEqual({ lastKey: "new", lastSentAt: "later" });
  });
});

describe("Telegram delivery", () => {
  test("sends a concise transition and never serializes the bot token", async () => {
    const degraded = evaluate(degradedEvidence(), { now: NOW });
    const healthy = evaluate(baselineEvidence(), { now: NOW });
    const result = await notifyTransition({
      previous: stateFromEvaluation(degraded),
      evaluation: healthy,
      evidenceManifestHash: EVIDENCE_HASH,
      generation: 4,
      env: ENV,
      fetchImpl: okFetch(),
    });
    expect(result.ok).toBe(true);
    expect(result.key).toBeTruthy();
    expect(JSON.stringify(result)).not.toContain(ENV.TELEGRAM_BOT_TOKEN);
  });

  test("missing credentials are structured and do not throw", async () => {
    const result = await sendTelegramMessage({ message: "x", env: {} });
    expect(result).toEqual({
      ok: false,
      code: "ERR_TELEGRAM_CREDENTIALS_MISSING",
    });
  });

  test("timeout is a structured error and never blocks indefinitely", async () => {
    const result = await sendTelegramMessage({
      message: "x",
      env: ENV,
      fetchImpl: slowFetch(),
      timeoutMs: 5,
    });
    expect(result).toEqual({ ok: false, code: "ERR_TELEGRAM_TIMEOUT" });
    expect(JSON.stringify(result)).not.toContain("api.telegram.org");
    expect(JSON.stringify(result)).not.toContain(ENV.TELEGRAM_BOT_TOKEN);
  });

  test("network failures never expose the bot URL or token", async () => {
    const result = await sendTelegramMessage({
      message: "x",
      env: ENV,
      fetchImpl: Object.assign(
        async () => {
          throw new Error("socket closed");
        },
        { preconnect: fetch.preconnect },
      ),
    });
    expect(result).toEqual({ ok: false, code: "ERR_TELEGRAM_NETWORK" });
    expect(JSON.stringify(result)).not.toContain("api.telegram.org");
    expect(JSON.stringify(result)).not.toContain(ENV.TELEGRAM_BOT_TOKEN);
  });

  test("HTTP failures are structured", async () => {
    const result = await sendTelegramMessage({
      message: "x",
      env: ENV,
      fetchImpl: Object.assign(
        async () => new Response("nope", { status: 503 }),
        { preconnect: fetch.preconnect },
      ),
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("ERR_TELEGRAM_HTTP");
    expect(JSON.stringify(result)).not.toContain("api.telegram.org");
    expect(JSON.stringify(result)).not.toContain(ENV.TELEGRAM_BOT_TOKEN);
  });

  test("override alert includes actor/reason and redacts the token", async () => {
    let body = "";
    const fetchImpl = Object.assign(
      async (_input: string | URL | Request, init?: RequestInit) => {
        body = String(init?.body ?? "");
        return new Response('{"ok":true}', { status: 200 });
      },
      { preconnect: fetch.preconnect },
    );
    const result = await notifyOverride({
      overrideId: "override-1",
      actor: "operator",
      reason: "OPS-123",
      targetGitSha: "a".repeat(40),
      overriddenAtEpochMs: NOW.getTime(),
      env: ENV,
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(body).toContain("OPS-123");
    expect(body).toContain("operator");
    expect(body).not.toContain(ENV.TELEGRAM_BOT_TOKEN);
  });
});
