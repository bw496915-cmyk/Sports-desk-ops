import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LoopbackAddress } from "../lib/loopback.ts";
import { createDrillServer } from "../scripts/deployment_lab_drill_server.ts";

const SCRATCH = mkdtempSync(join(tmpdir(), "deployment-lab-drill-test-"));
const RESULTS_FILE = join(SCRATCH, "results.jsonl");

const drill = createDrillServer({ port: 0, resultsPath: RESULTS_FILE });
const BASE = LoopbackAddress.httpOrigin(drill.server.port ?? 0);

afterAll(() => {
  drill.server.stop(true);
  rmSync(SCRATCH, { recursive: true, force: true });
});

describe("deployment_lab_drill_server", () => {
  test("GET / advertises available drill cases without revealing decisions", async () => {
    const res = await fetch(`${BASE}/`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      cases: string[];
      resultsPath: string;
      help: string;
    };
    expect(body.cases).toEqual(["healthy", "access-200", "stale-daemon"]);
    expect(body.resultsPath).toBe(RESULTS_FILE);
    expect(body.help).toContain("/case/");
  });

  test("GET /case/<unknown> returns 404", async () => {
    const res = await fetch(`${BASE}/case/nonexistent`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown case" });
  });

  test("GET /case/healthy serves blind evidence only and scores a full correct submission once", async () => {
    const caseRes = await fetch(`${BASE}/case/healthy`);
    expect(caseRes.status).toBe(200);
    const caseBody = (await caseRes.json()) as {
      caseId: string;
      token: string;
      evidence: unknown[];
      questions: unknown[];
      expected?: unknown;
    };
    expect(caseBody.caseId).toBe("healthy");
    expect(caseBody.token.length).toBeGreaterThan(0);
    expect(caseBody.evidence.length).toBeGreaterThan(0);
    expect(caseBody.questions.length).toBe(6);
    expect(caseBody.expected).toBeUndefined();

    const submitRes = await fetch(`${BASE}/answer/${caseBody.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        answers: {
          deploy_now: " yes ",
          production_health: "healthy",
          active_failure_domains: [],
          build_matches: "YES",
          evidence_fresh: "YES",
          next_action: "PROCEED",
        },
      }),
    });
    expect(submitRes.status).toBe(200);
    const scored = (await submitRes.json()) as {
      caseId: string;
      correct: number;
      total: number;
      perDecision: Record<string, boolean>;
      expected: Record<string, unknown>;
      evaluationHash: string;
    };
    expect(scored.caseId).toBe("healthy");
    expect(scored.correct).toBe(scored.total);
    expect(scored.total).toBe(6);
    expect(Object.values(scored.perDecision).every(Boolean)).toBe(true);
    expect(scored.evaluationHash.length).toBeGreaterThan(0);

    const recordedLines = readFileSync(RESULTS_FILE, "utf8").trim().split("\n");
    expect(recordedLines.length).toBeGreaterThanOrEqual(1);
    const lastRecord = JSON.parse(recordedLines.at(-1) ?? "{}") as {
      caseId: string;
      correct: number;
    };
    expect(lastRecord.caseId).toBe("healthy");
    expect(lastRecord.correct).toBe(6);

    // Single-use token is deleted once answered.
    const replay = await fetch(`${BASE}/answer/${caseBody.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers: {} }),
    });
    expect(replay.status).toBe(404);
  });

  test("POST /answer rejects malformed JSON with 400 without consuming the token, then scores degraded case", async () => {
    const caseRes = await fetch(`${BASE}/case/access-200`);
    expect(caseRes.status).toBe(200);
    const { token } = (await caseRes.json()) as { token: string };

    const badJson = await fetch(`${BASE}/answer/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ error: "answer body must be JSON" });

    // Token is still valid after the 400 error; submit intentionally wrong answers.
    const wrongRes = await fetch(`${BASE}/answer/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        answers: {
          deploy_now: "YES",
          production_health: "HEALTHY",
          active_failure_domains: [],
          build_matches: "YES",
          evidence_fresh: "YES",
          next_action: "PROCEED",
        },
      }),
    });
    expect(wrongRes.status).toBe(200);
    const scored = (await wrongRes.json()) as {
      caseId: string;
      correct: number;
      total: number;
      perDecision: Record<string, boolean>;
      expected: { deploy_now: string; active_failure_domains: string[] };
    };
    expect(scored.caseId).toBe("access-200");
    expect(scored.correct).toBeLessThan(scored.total);
    expect(scored.perDecision["deploy_now"]).toBe(false);
    expect(scored.expected.deploy_now).toBe("NO");
    expect(scored.expected.active_failure_domains.length).toBeGreaterThan(0);
  });

  test("POST /answer/<unknown> returns 404 and non-record answers score 0", async () => {
    const missing = await fetch(`${BASE}/answer/missing-token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers: {} }),
    });
    expect(missing.status).toBe(404);

    const staleCase = await fetch(`${BASE}/case/stale-daemon`);
    const { token } = (await staleCase.json()) as { token: string };
    const nonRecord = await fetch(`${BASE}/answer/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers: "not-an-object" }),
    });
    expect(nonRecord.status).toBe(200);
    const scored = (await nonRecord.json()) as {
      caseId: string;
      correct: number;
      total: number;
      expected: { evidence_fresh: string };
    };
    expect(scored.caseId).toBe("stale-daemon");
    expect(scored.correct).toBe(0);
    expect(scored.total).toBe(6);
    expect(scored.expected.evidence_fresh).toBe("NO");
  });
});
