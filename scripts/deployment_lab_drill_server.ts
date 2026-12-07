#!/usr/bin/env bun
/**
 * @description Blind timed operator drill server. It serves raw evidence and questions only;
 * it never serves expected decisions. The elapsed time is measured from case fetch to answer.
 *
 * Usage: bun scripts/deployment_lab_drill_server.ts [--port 0]
 */

import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LoopbackAddress } from "../lib/loopback.ts";
import { isRecord } from "../lib/shared_primitives.ts";

import {
  DECISION_CATALOG,
  FAILURE_DOMAIN_LEGEND,
  type Evaluation,
  type RawEvidence,
} from "../lib/deployment_lab/contracts.ts";
import { evaluate } from "../lib/deployment_lab/evaluate.ts";
import {
  FIXTURE_NOW,
  baselineEvidence,
  redTeamAccessOnlyEvidence,
  staleDaemonEvidence,
} from "../tests/support/deployment_lab_fixtures.ts";

const CASES = {
  healthy: baselineEvidence(),
  "access-200": redTeamAccessOnlyEvidence(),
  "stale-daemon": staleDaemonEvidence(),
} as const;
type CaseId = keyof typeof CASES;

interface ActiveCase {
  readonly caseId: CaseId;
  readonly startedAtMs: number;
  readonly evidence: readonly RawEvidence[];
}

function expectedAnswers(evaluation: Evaluation): Record<string, unknown> {
  const rows: Record<string, unknown> = {};
  for (const decision of evaluation.decisions) {
    rows[decision.id] =
      decision.id === "active_failure_domains"
        ? domainCategories(evaluation)
        : decision.answer;
  }
  return rows;
}

function domainCategories(evaluation: Evaluation): string[] {
  return [
    ...new Set(evaluation.failureDomains.map((id) => id.split(".")[0] ?? id)),
  ].sort();
}

function score(
  expected: Evaluation,
  actual: unknown,
): {
  readonly correct: number;
  readonly total: number;
  readonly perDecision: Record<string, boolean>;
} {
  if (!isRecord(actual)) {
    return { correct: 0, total: expected.decisions.length, perDecision: {} };
  }
  const perDecision: Record<string, boolean> = {};
  let correct = 0;
  for (const decision of expected.decisions) {
    const actualValue = actual[decision.id];
    if (decision.id === "active_failure_domains") {
      const expectedDomains = domainCategories(expected);
      const actualDomains = Array.isArray(actualValue)
        ? actualValue
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim().toLowerCase())
            .sort()
        : [];
      const pass =
        expectedDomains.length === actualDomains.length &&
        expectedDomains.every((domain) => actualDomains.includes(domain));
      perDecision[decision.id] = pass;
      if (pass) correct += 1;
      continue;
    }
    const pass =
      typeof actualValue === "string" &&
      actualValue.trim().toUpperCase() === decision.answer;
    perDecision[decision.id] = pass;
    if (pass) correct += 1;
  }
  return { correct, total: expected.decisions.length, perDecision };
}

function isCaseId(value: string): value is CaseId {
  return value in CASES;
}

export function createDrillServer(options?: {
  readonly port?: number;
  readonly resultsPath?: string;
  readonly now?: Date;
}) {
  const active = new Map<string, ActiveCase>();
  const resultsPath =
    options?.resultsPath ??
    join(tmpdir(), "deployment-lab-drill-results.jsonl");
  const now = options?.now ?? new Date(FIXTURE_NOW);

  const server = Bun.serve({
    hostname: LoopbackAddress.IPV4_HOST,
    port: options?.port ?? Number.parseInt(Bun.env.DRILL_PORT ?? "0", 10),
    async fetch(request) {
      const url = new URL(request.url);
      const caseMatch = /^\/case\/([^/]+)$/.exec(url.pathname);
      if (caseMatch !== null && request.method === "GET") {
        const rawCaseId = caseMatch[1];
        if (rawCaseId === undefined || !isCaseId(rawCaseId)) {
          return Response.json({ error: "unknown case" }, { status: 404 });
        }
        const caseId = rawCaseId;
        const token = crypto.randomUUID();
        const evidence = CASES[caseId];
        active.set(token, { caseId, startedAtMs: Date.now(), evidence });
        return Response.json({
          caseId,
          token,
          questions: DECISION_CATALOG,
          failureDomainLegend: FAILURE_DOMAIN_LEGEND,
          answerChoices: {
            deploy_now: ["YES", "NO", "UNKNOWN"],
            production_health: [
              "HEALTHY",
              "DEGRADED",
              "UNREACHABLE",
              "UNKNOWN",
            ],
            active_failure_domains: ["control", "delivery", "runtime", "data"],
            build_matches: ["YES", "NO", "UNKNOWN"],
            evidence_fresh: ["YES", "NO", "UNKNOWN"],
            next_action: ["PROCEED", "HOLD_AND_RESOLVE", "COLLECT_EVIDENCE"],
          },
          evidence,
          instructions:
            "Answer with JSON object {answers:{deploy_now,production_health,active_failure_domains,build_matches,evidence_fresh,next_action}} at /answer/<token>. Use only this evidence.",
        });
      }
      const answerMatch = /^\/answer\/([^/]+)$/.exec(url.pathname);
      if (answerMatch !== null && request.method === "POST") {
        const token = answerMatch[1] ?? "";
        const entry = token === "" ? undefined : active.get(token);
        if (entry === undefined)
          return Response.json({ error: "unknown token" }, { status: 404 });
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return Response.json(
            { error: "answer body must be JSON" },
            { status: 400 },
          );
        }
        const answers = isRecord(body) ? body["answers"] : undefined;
        const evaluation = evaluate(entry.evidence, { now });
        const scored = score(evaluation, answers);
        const elapsedMs = Math.max(0, Date.now() - entry.startedAtMs);
        const result = {
          caseId: entry.caseId,
          label: entry.caseId,
          elapsedMs,
          correct: scored.correct,
          total: scored.total,
          perDecision: scored.perDecision,
          expected: expectedAnswers(evaluation),
          actual: answers,
          evaluationHash: evaluation.evaluationHash,
        };
        await appendFile(resultsPath, `${JSON.stringify(result)}\n`);
        active.delete(token);
        return Response.json(result);
      }
      return Response.json({
        cases: Object.keys(CASES),
        resultsPath,
        help: "GET /case/<healthy|access-200|stale-daemon>; POST /answer/<token>",
      });
    },
  });

  return {
    server,
    resultsPath,
    caseIds: Object.keys(CASES) as CaseId[],
  };
}

if (import.meta.main) {
  const { server, resultsPath, caseIds } = createDrillServer();
  console.log(`DRILL_READY ${server.port} ${resultsPath}`);
  for (const id of caseIds) {
    console.log(
      `DRILL_CASE ${id} ${LoopbackAddress.httpOrigin(server.port ?? 0)}/case/${id}`,
    );
  }
}
