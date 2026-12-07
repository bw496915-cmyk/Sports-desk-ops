/**
 * @file lib/deployment_lab/contracts.ts
 * @description Contracts for the deployment decision system: raw evidence, signals,
 * tiers, decisions, freshness SLOs and the red-team case this design must catch.
 */

import { z } from "zod";

export const EVIDENCE_SOURCES = [
  "rex",
  "http",
  "dns",
  "daemon",
  "live_bets",
  "git",
  "status",
  "journal",
  "deployment",
] as const;
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];

export const STATE_NAMES = [
  "OK",
  "DEGRADED",
  "STALE",
  "UNKNOWN",
  "QUARANTINED_FLAPPING",
] as const;
export type StateName = (typeof STATE_NAMES)[number];

export const TIER_IDS = ["control", "delivery", "runtime", "data"] as const;
export type TierId = (typeof TIER_IDS)[number];

export const SIGNAL_IDS = [
  "rex.control",
  "delivery.pagesToken",
  "delivery.scalar",
  "delivery.docs",
  "delivery.r2",
  "runtime.daemon",
  "runtime.vps",
  "runtime.build",
  "data.liveBets",
] as const;
export type SignalId = (typeof SIGNAL_IDS)[number];

export const DECISION_IDS = [
  "deploy_now",
  "production_health",
  "active_failure_domains",
  "build_matches",
  "evidence_fresh",
  "next_action",
] as const;
export type DecisionId = (typeof DECISION_IDS)[number];

export type DecisionAnswer =
  | "YES"
  | "NO"
  | "UNKNOWN"
  | "HEALTHY"
  | "DEGRADED"
  | "UNREACHABLE"
  | "PROCEED"
  | "HOLD_AND_RESOLVE"
  | "COLLECT_EVIDENCE";

export const isoTimestamp = z
  .string()
  .refine(
    (value) => !Number.isNaN(Date.parse(value)),
    "expected an ISO-8601 timestamp",
  );

export const provenanceSchema = z
  .object({
    adapter: z.string().min(1),
    command: z.string().min(1).optional(),
    url: z.string().url().optional(),
    httpStatus: z.number().int().min(0).optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const rawEvidenceSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1),
    source: z.enum(EVIDENCE_SOURCES),
    subject: z.string().min(1),
    observedAt: isoTimestamp,
    collectedAt: isoTimestamp,
    provenance: provenanceSchema,
    payload: z.unknown(),
    rawText: z.string().optional(),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type RawEvidence = z.infer<typeof rawEvidenceSchema>;

export interface Signal {
  readonly id: SignalId;
  readonly tier: TierId;
  readonly state: StateName;
  readonly summary: string;
  readonly value: string;
  readonly observedAt: string | null;
  readonly ageMs: number | null;
  readonly sloMs: number;
  readonly upstreamHash: string | null;
  readonly evidenceIds: readonly string[];
}

export interface TierTransition {
  readonly at: string;
  readonly state: StateName;
}

export interface TierState {
  readonly tier: TierId;
  readonly state: StateName;
  readonly rawState: StateName;
  readonly reason: string;
  readonly okStreak: number;
  readonly lastSampleAt: string | null;
  readonly lastSampleHash: string | null;
  readonly transitions: readonly TierTransition[];
  readonly signals: readonly Signal[];
}

export const persistedTierStateSchema = z
  .object({
    state: z.enum(STATE_NAMES),
    okStreak: z.number().int().min(0),
    lastSampleAt: isoTimestamp.nullable().optional(),
    lastSampleHash: z.string().nullable().optional(),
    transitions: z
      .array(
        z.object({ at: isoTimestamp, state: z.enum(STATE_NAMES) }).strict(),
      )
      .max(16)
      .optional(),
  })
  .strict();

export const evaluationStateSchema = z
  .object({
    schemaVersion: z.literal(1),
    updatedAt: isoTimestamp,
    tiers: z
      .object({
        control: persistedTierStateSchema,
        delivery: persistedTierStateSchema,
        runtime: persistedTierStateSchema,
        data: persistedTierStateSchema,
      })
      .strict(),
    alerts: z
      .object({
        lastKey: z.string().nullable().optional(),
        lastSentAt: isoTimestamp.nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type EvaluationState = z.infer<typeof evaluationStateSchema>;
export type PersistedTierState = z.infer<typeof persistedTierStateSchema>;

export const SURFACE_NAMES = [
  "worker",
  "durable-object",
  "daemon",
  "pages",
] as const;
export type SurfaceName = (typeof SURFACE_NAMES)[number];

export const surfaceProvenanceSchema = z
  .object({
    surface: z.enum(SURFACE_NAMES),
    gitSha: z.string().min(1),
    artifactHash: z.string().min(1),
    platformDeploymentId: z.string().min(1),
    deployedAt: isoTimestamp,
  })
  .strict();

export type SurfaceProvenance = z.infer<typeof surfaceProvenanceSchema>;

export const deploymentManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    gitSha: z.string().min(1),
    artifactHash: z.string().min(1),
    source: z.string().min(1),
    deployedAt: isoTimestamp,
    r2GenerationKey: z.string().min(1),
    previousEtag: z.string().nullable(),
    generationU32: z.number().int().positive().optional(),
    surfaces: z.array(surfaceProvenanceSchema).optional(),
  })
  .strict();

export type DeploymentManifest = z.infer<typeof deploymentManifestSchema>;

export const deployLeaseSchema = z
  .object({
    schemaVersion: z.literal(1),
    leaseId: z.string().min(1),
    targetGitSha: z.string().min(1),
    evidenceManifestHash: z.string().regex(/^[a-f0-9]{64}$/),
    decision: z.literal("YES"),
    issuedAtEpochMs: z.number().int().positive(),
    expiresAtEpochMs: z.number().int().positive(),
    hmacSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type DeployLease = z.infer<typeof deployLeaseSchema>;

export interface Decision {
  readonly id: DecisionId;
  readonly question: string;
  readonly answer: DecisionAnswer;
  readonly detail: string;
  readonly evidenceIds: readonly string[];
}

export interface EvidenceProvenance {
  readonly id: string;
  readonly source: EvidenceSource;
  readonly subject: string;
  readonly observedAt: string;
  readonly contentHash: string;
}

export interface Evaluation {
  readonly schemaVersion: 1;
  readonly engineVersion: string;
  readonly evaluatedAt: string;
  readonly evidenceCount: number;
  readonly signals: readonly Signal[];
  readonly tiers: Readonly<Record<TierId, TierState>>;
  readonly decisions: readonly Decision[];
  readonly failureDomains: readonly SignalId[];
  readonly provenance: readonly EvidenceProvenance[];
  readonly evaluationHash: string;
}

/** How old a source may be before its reading is STALE. */
export const FRESHNESS_SLO_MS = {
  rex: 15_000,
  http: 30_000,
  dns: 60_000,
  daemon: 20_000,
  live_bets: 15_000,
  git: 60_000,
  status: 30_000,
  journal: 30_000,
  deployment: 7 * 24 * 60 * 60 * 1000,
} as const satisfies Record<EvidenceSource, number>;

export const FAILURE_DOMAIN_LEGEND = {
  control: "Rex socket / Remote Control",
  delivery: "Pages token / Scalar / docs / R2",
  runtime: "daemon / VPS / build",
  data: "live-bets",
} as const satisfies Record<TierId, string>;

export const REQUIRED_SIGNALS: readonly SignalId[] = SIGNAL_IDS;

export const DECISION_CATALOG = [
  {
    id: "deploy_now",
    question: "Can we deploy now?",
    cost: "A false YES ships a bad build; a false NO blocks a good release.",
    answerHint:
      "YES only when all tiers are OK, evidence is fresh and build is verified; NO on any known failure or stale tier; UNKNOWN when evidence is missing/unknown and no known failure exists.",
  },
  {
    id: "production_health",
    question: "Is production healthy, merely reachable, or unreachable?",
    cost: "Conflating HTTP 200 with health hides auth, staleness and degraded data.",
    answerHint:
      "HEALTHY only with fresh delivery, daemon and live data all OK; DEGRADED for fresh evidence of failure; UNREACHABLE when the daemon HTTP probe failed; UNKNOWN when the daemon reading is stale or missing.",
  },
  {
    id: "active_failure_domains",
    question: "Which failure domains are active?",
    cost: "Wrong domain sends the operator to the wrong runbook and lengthens MTTR.",
    answerHint:
      "Return categories control, delivery, runtime, data; an empty list means none. Include a domain when any signal in it is DEGRADED or STALE, even if another source is unknown.",
  },
  {
    id: "build_matches",
    question: "Is the running build the build we think it is?",
    cost: "A stale daemon makes every health and rollback judgement about the wrong code.",
    answerHint:
      "YES only when an independent deployment artifact matches local git and the daemon; NO on drift; UNKNOWN when the daemon SHA has no independent artifact.",
  },
  {
    id: "evidence_fresh",
    question: "Is this reading fresh, stale, or unknown?",
    cost: "A stale snapshot after an incident is worse than no snapshot.",
    answerHint:
      "YES when every signal is fresh; NO when any signal is older than its SLO; UNKNOWN when evidence is missing or unverified.",
  },
  {
    id: "next_action",
    question: "What is the next safe action?",
    cost: "Acting on the wrong signal can publish placeholder data or rotate a healthy credential.",
    answerHint:
      "PROCEED when deploy_now is YES; HOLD_AND_RESOLVE when deploy_now is NO; COLLECT_EVIDENCE when deploy_now is UNKNOWN.",
  },
] as const satisfies readonly {
  readonly id: DecisionId;
  readonly question: string;
  readonly cost: string;
  readonly answerHint: string;
}[];

export const RED_TEAM_FAILURE = {
  id: "200-but-not-healthy",
  scenario:
    "Cloudflare Access returns its login page with HTTP 200, and the daemon returns HTTP 200 with status=degraded and dataStatus=stale.",
  falseConclusion:
    "The console says production is healthy because both probes returned 200.",
  guard:
    "The evaluator parses the response body and headers: Access login markers force DEGRADED, daemon status/dataStatus force DEGRADED, and the build/freshness signals must also pass before deploy_now can be YES.",
  fixture: "tests/fixtures/deployment-lab/red-team-access-200.evidence.jsonl",
} as const;

export const EVALUATOR_VERSION = "deployment-lab/1";
