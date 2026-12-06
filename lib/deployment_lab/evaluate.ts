/**
 * @file lib/deployment_lab/evaluate.ts
 * @description Pure evaluator: raw evidence -> signals -> tiers -> decisions.
 * Missing, conflicting or stale evidence can never produce OK or a YES deploy answer.
 */

import { z } from "zod";

import { DEPLOYMENT_LAB_THRESHOLDS } from "../../design/domain-branded-types.ts";

import {
  DECISION_CATALOG,
  EVALUATOR_VERSION,
  FRESHNESS_SLO_MS,
  REQUIRED_SIGNALS,
  TIER_IDS,
  isoTimestamp,
  type Decision,
  type DecisionAnswer,
  type DecisionId,
  type Evaluation,
  type EvidenceProvenance,
  type RawEvidence,
  type Signal,
  type SignalId,
  type StateName,
  type TierId,
  type TierState,
  type TierTransition,
} from "./contracts.ts";
import { sha256Hex, stableStringify, verifyEvidence } from "./evidence.ts";

export interface PreviousTierState {
  readonly state: StateName;
  readonly okStreak: number;
  readonly lastSampleAt?: string | null;
  readonly lastSampleHash?: string | null;
  readonly transitions?: readonly TierTransition[];
}

export interface EvaluateOptions {
  readonly now: Date;
  readonly previous?: Partial<Record<TierId, PreviousTierState>>;
  readonly recoveryConfirmations?: number;
  readonly recoveryMinSpacingMs?: number;
  readonly flapWindowMs?: number;
  readonly flapLimit?: number;
  readonly quarantineClearMs?: number;
}

const recomputePayload = z
  .object({
    status: z.number().int().min(0),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
    redirectedTo: z.string().optional(),
  })
  .passthrough();

const statusPayload = z.object({ raw: z.string() }).passthrough();

const rexPayload = z
  .object({
    endpoint: z.string().optional(),
    socketExists: z.boolean(),
    whoami: z.unknown().optional(),
    clients: z.unknown().optional(),
    actionsOk: z.boolean(),
    webClientStatus: z.number().int().nullable().optional(),
    webClientLocation: z.string().nullable().optional(),
  })
  .passthrough();

const gitPayload = z.object({ gitSha: z.string() }).passthrough();

const journalPayload = z
  .object({
    sshReachable: z.boolean(),
    lines: z.array(z.string()).optional(),
    error: z.string().nullable().optional(),
  })
  .passthrough();

const deploymentPayload = z
  .object({
    gitSha: z.string(),
    artifactHash: z.string(),
    source: z.string(),
    surfaces: z
      .array(
        z.object({
          surface: z.string(),
          gitSha: z.string(),
          artifactHash: z.string(),
          platformDeploymentId: z.string(),
          deployedAt: z.string(),
        }),
      )
      .optional(),
  })
  .passthrough();

const daemonPayload = z
  .object({
    status: z.string().optional(),
    operationalStatus: z.string().optional(),
    dataStatus: z.string().optional(),
    degradedReasons: z
      .array(
        z
          .object({
            message: z.string(),
            kind: z.string().optional(),
            severity: z.string().optional(),
            action: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
    checks: z
      .object({
        pipelines: z
          .object({
            r2Fresh: z.number().optional(),
            r2Total: z.number().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
    version: z
      .object({ gitSha: z.string().nullable().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const liveBetsPayload = z
  .object({
    dataSource: z.string().optional(),
    fallbackUsed: z.boolean().optional(),
    pendingCount: z.number().optional(),
    activeSlate: z.boolean().optional(),
    dataWindowMaxAt: isoTimestamp.optional(),
    unresolvedGapCents: z.union([z.string(), z.number()]).optional(),
    summary: z
      .object({
        totalGames: z.number().optional(),
        totalWagered: z.number().optional(),
        totalToWin: z.number().optional(),
      })
      .passthrough()
      .optional(),
    provenance: z
      .object({
        generatedAt: z.string().optional(),
        capturedAt: z.string().nullable().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const STATE_RANK: Readonly<Record<StateName, number>> = {
  OK: 0,
  DEGRADED: 1,
  STALE: 2,
  UNKNOWN: 3,
  QUARANTINED_FLAPPING: 4,
};

const CLOCK_SKEW_TOLERANCE_MS = DEPLOYMENT_LAB_THRESHOLDS.clockSkewToleranceMs;
const EDGE_CACHE_MAX_AGE_SECONDS =
  DEPLOYMENT_LAB_THRESHOLDS.edgeCacheMaxAgeSeconds;
const LIVE_WATERMARK_MAX_AGE_MS =
  DEPLOYMENT_LAB_THRESHOLDS.liveWatermarkMaxAgeMs;

function worstState(states: readonly StateName[]): StateName {
  let worst: StateName = "OK";
  for (const state of states) {
    if (STATE_RANK[state] > STATE_RANK[worst]) worst = state;
  }
  return worst;
}

function ageMs(observedAt: string, now: Date): number | null {
  const parsed = Date.parse(observedAt);
  if (Number.isNaN(parsed)) return null;
  return Math.max(0, now.getTime() - parsed);
}

interface SelectedEvidence {
  readonly evidence: RawEvidence;
  readonly ageMs: number | null;
  readonly stale: boolean;
  readonly futureSkewMs: number;
}

function selectLatest(
  evidence: readonly RawEvidence[],
  source: RawEvidence["source"],
  subject: string,
  now: Date,
): SelectedEvidence | null {
  const candidates = evidence
    .filter((row) => row.source === source && row.subject === subject)
    .sort((left, right) => {
      const time = Date.parse(right.observedAt) - Date.parse(left.observedAt);
      return time !== 0 ? time : left.id.localeCompare(right.id);
    });
  const latest = candidates[0];
  if (latest === undefined) return null;
  const age = ageMs(latest.observedAt, now);
  const slo = FRESHNESS_SLO_MS[source];
  const observed = Date.parse(latest.observedAt);
  const collected = Date.parse(latest.collectedAt);
  const futureSkewMs = Number.isNaN(observed)
    ? 0
    : Math.max(
        0,
        observed - now.getTime(),
        Number.isNaN(collected) ? 0 : collected - now.getTime(),
      );
  return {
    evidence: latest,
    ageMs: age,
    stale: age === null || age > slo,
    futureSkewMs,
  };
}

function signal(
  id: SignalId,
  tier: TierId,
  state: StateName,
  summary: string,
  value: string,
  selected: SelectedEvidence | null,
): Signal {
  const futureSkewed =
    selected !== null && selected.futureSkewMs > CLOCK_SKEW_TOLERANCE_MS;
  return {
    id,
    tier,
    state: futureSkewed ? "UNKNOWN" : state,
    summary: futureSkewed
      ? `clock skew ${selected.futureSkewMs}ms in the future; ${summary}`
      : summary,
    value: futureSkewed ? "clock-skew" : value,
    observedAt: selected?.evidence.observedAt ?? null,
    ageMs: selected?.ageMs ?? null,
    sloMs: selected === null ? 0 : FRESHNESS_SLO_MS[selected.evidence.source],
    upstreamHash:
      selected === null
        ? null
        : sha256Hex(stableStringify(selected.evidence.payload)),
    evidenceIds: selected === null ? [] : [selected.evidence.id],
  };
}

function missingSignal(id: SignalId, tier: TierId): Signal {
  return signal(id, tier, "UNKNOWN", "no raw evidence", "missing", null);
}

function staleIfNeeded(
  state: StateName,
  selected: SelectedEvidence,
): { state: StateName; note: string } {
  if (selected.stale && state !== "UNKNOWN") {
    const age =
      selected.ageMs === null ? "invalid timestamp" : `${selected.ageMs}ms old`;
    return { state: "STALE", note: `stale: ${age}` };
  }
  return { state, note: "" };
}

function httpSignal(
  id: SignalId,
  tier: TierId,
  selected: SelectedEvidence | null,
  expectedSubject: string,
): Signal {
  if (selected === null) return missingSignal(id, tier);
  const parsed = recomputePayload.safeParse(selected.evidence.payload);
  if (!parsed.success) {
    return signal(
      id,
      tier,
      "UNKNOWN",
      "HTTP evidence payload is malformed",
      "invalid",
      selected,
    );
  }
  const body = parsed.data.body ?? "";
  const headers = parsed.data.headers ?? {};
  const location = headers["location"] ?? parsed.data.redirectedTo ?? "";
  const haystack = `${location}\n${body}`.toLowerCase();
  const accessGated =
    haystack.includes("cloudflareaccess.com") ||
    haystack.includes("sign in with your account to access vercel") ||
    (haystack.includes("cloudflare access") &&
      (haystack.includes("login") || haystack.includes("sign in")));
  const status = parsed.data.status;
  const cacheStatus = (
    headers["cf-cache-status"] ??
    headers["CF-Cache-Status"] ??
    ""
  ).toUpperCase();
  const ageHeader = Number(headers["age"] ?? headers["Age"] ?? "0");
  let state: StateName = "OK";
  let summary = "HTTP 200";
  if (accessGated) {
    state = "DEGRADED";
    summary = "access-gated login response (HTTP 200 is not healthy)";
  } else if (status === 0) {
    state = "DEGRADED";
    summary = "unreachable or no HTTP response";
  } else if (status >= 300 && status < 400) {
    state = "DEGRADED";
    summary = `redirect HTTP ${status}${location === "" ? "" : ` -> ${location.slice(0, 80)}`}`;
  } else if (
    status === 200 &&
    cacheStatus === "HIT" &&
    Number.isFinite(ageHeader) &&
    ageHeader > EDGE_CACHE_MAX_AGE_SECONDS
  ) {
    state = "STALE";
    summary = `edge cache HIT age ${ageHeader}s (stale health response)`;
  } else if (status !== 200) {
    state = "DEGRADED";
    summary = `HTTP ${status}`;
  }
  const freshness = staleIfNeeded(state, selected);
  return signal(
    id,
    tier,
    freshness.state,
    freshness.note === "" ? summary : `${summary}; ${freshness.note}`,
    `${expectedSubject}:${status}`,
    selected,
  );
}

function combinedSignal(
  id: SignalId,
  tier: TierId,
  parts: readonly Signal[],
  fallbackSummary: string,
): Signal {
  if (parts.length === 0) return missingSignal(id, tier);
  const state = worstState(parts.map((part) => part.state));
  const summary =
    parts.map((part) => part.summary).join(" · ") || fallbackSummary;
  const freshest = parts.reduce<Signal | null>((best, part) => {
    if (part.observedAt === null) return best;
    if (best === null || best.observedAt === null) return part;
    return Date.parse(part.observedAt) > Date.parse(best.observedAt)
      ? part
      : best;
  }, null);
  return {
    ...signal(
      id,
      tier,
      state,
      summary,
      parts.map((part) => part.value).join(","),
      null,
    ),
    observedAt: freshest?.observedAt ?? null,
    ageMs: freshest?.ageMs ?? null,
    sloMs: freshest?.sloMs ?? 0,
    upstreamHash: sha256Hex(
      stableStringify(
        parts.map((part) => part.upstreamHash).filter((hash) => hash !== null),
      ),
    ),
    evidenceIds: parts.flatMap((part) => part.evidenceIds),
  };
}

function parseRex(selected: SelectedEvidence | null): {
  state: StateName;
  summary: string;
} {
  if (selected === null)
    return { state: "UNKNOWN", summary: "no Rex evidence" };
  const parsed = rexPayload.safeParse(selected.evidence.payload);
  if (!parsed.success)
    return { state: "UNKNOWN", summary: "malformed Rex evidence" };
  if (!parsed.data.socketExists) {
    return { state: "DEGRADED", summary: "Rex socket/server unreachable" };
  }
  if (!parsed.data.actionsOk) {
    return {
      state: "DEGRADED",
      summary: "Rex app control disabled or not answering",
    };
  }
  const freshness = staleIfNeeded("OK", selected);
  return {
    state: freshness.state,
    summary:
      freshness.state === "STALE"
        ? `Rex reachable; ${freshness.note}`
        : "Rex socket and app control reachable",
  };
}

function parseDaemon(selected: SelectedEvidence | null): {
  state: StateName;
  summary: string;
  status: string;
  dataStatus: string;
} {
  if (selected === null) {
    return {
      state: "UNKNOWN",
      summary: "no daemon evidence",
      status: "missing",
      dataStatus: "missing",
    };
  }
  const parsed = daemonPayload.safeParse(selected.evidence.payload);
  if (!parsed.success) {
    return {
      state: "UNKNOWN",
      summary: "daemon payload unparseable",
      status: "invalid",
      dataStatus: "invalid",
    };
  }
  const status =
    parsed.data.status ?? parsed.data.operationalStatus ?? "unknown";
  const dataStatus = parsed.data.dataStatus ?? "unknown";
  const reasons = parsed.data.degradedReasons ?? [];
  const cause = reasons[0]?.message ?? "no degraded reason reported";
  let state: StateName = "OK";
  if (
    parsed.data.status === undefined &&
    parsed.data.operationalStatus === undefined
  ) {
    state = "UNKNOWN";
  } else if (status !== "ok" || dataStatus === "stale" || reasons.length > 0) {
    state = "DEGRADED";
  }
  const freshness = staleIfNeeded(state, selected);
  return {
    state: freshness.state,
    summary:
      state === "OK"
        ? `daemon ${status}, data ${dataStatus}`
        : `daemon ${status}/${dataStatus}: ${cause}${freshness.note === "" ? "" : `; ${freshness.note}`}`,
    status,
    dataStatus,
  };
}

function parseLiveBets(
  selected: SelectedEvidence | null,
  now: Date,
): {
  state: StateName;
  summary: string;
  ageSec: number | null;
} {
  if (selected === null) {
    return { state: "UNKNOWN", summary: "no live-bets evidence", ageSec: null };
  }
  const parsed = liveBetsPayload.safeParse(selected.evidence.payload);
  if (!parsed.success) {
    return {
      state: "UNKNOWN",
      summary: "live-bets payload unparseable",
      ageSec: null,
    };
  }
  const data = parsed.data;
  const generatedAt = data.provenance?.generatedAt;
  const generatedMs =
    generatedAt === undefined ? Number.NaN : Date.parse(generatedAt);
  const dataAgeSec = Number.isNaN(generatedMs)
    ? null
    : Math.max(0, Math.round((now.getTime() - generatedMs) / 1000));
  const watermarkMs =
    data.dataWindowMaxAt === undefined
      ? Number.NaN
      : Date.parse(data.dataWindowMaxAt);
  const watermarkAgeMs = Number.isNaN(watermarkMs)
    ? null
    : Math.max(0, now.getTime() - watermarkMs);
  const gap = data.unresolvedGapCents;
  const gapNonZero =
    (typeof gap === "string" && !/^[+-]?0+$/.test(gap.trim())) ||
    (typeof gap === "number" && gap !== 0);
  let state: StateName = "OK";
  let summary = `source ${data.dataSource ?? "unknown"}, pending ${data.pendingCount ?? "?"}`;
  if (data.fallbackUsed === true) {
    state = "DEGRADED";
    summary = "fallback data is in use";
  } else if (data.dataSource === undefined || data.dataSource === "none") {
    state = "UNKNOWN";
    summary = "no data source";
  } else if (dataAgeSec === null) {
    state = "UNKNOWN";
    summary = "missing provenance timestamp";
  } else if (dataAgeSec > 120) {
    state = "STALE";
    summary = `live-bets generated ${dataAgeSec}s ago`;
  } else if (
    watermarkAgeMs !== null &&
    watermarkAgeMs > LIVE_WATERMARK_MAX_AGE_MS
  ) {
    state = "STALE";
    summary = `frozen data watermark ${Math.round(watermarkAgeMs / 60_000)}m old despite fresh response`;
  } else if (data.activeSlate === true && (data.pendingCount ?? 0) === 0) {
    state = "DEGRADED";
    summary = "active slate with zero live-bet rows (silent truncation)";
  } else if (gapNonZero) {
    state = "DEGRADED";
    summary = `unresolved reconciliation gap ${String(gap)}`;
  }
  const freshness = staleIfNeeded(state, selected);
  return {
    state: freshness.state,
    summary: freshness.note === "" ? summary : `${summary}; ${freshness.note}`,
    ageSec: dataAgeSec,
  };
}

function freshnessDecision(signals: readonly Signal[]): Decision {
  const stale = signals.filter((row) => row.state === "STALE");
  const unknown = signals.filter((row) => row.state === "UNKNOWN");
  let answer: DecisionAnswer = "YES";
  let detail = "all required evidence is fresh";
  if (unknown.length > 0) {
    answer = "UNKNOWN";
    detail = `unknown evidence: ${unknown.map((row) => row.id).join(", ")}`;
  } else if (stale.length > 0) {
    answer = "NO";
    detail = `stale evidence: ${stale.map((row) => row.id).join(", ")}`;
  }
  return {
    id: "evidence_fresh",
    question: "Is this reading fresh, stale, or unknown?",
    answer,
    detail,
    evidenceIds: [...new Set(signals.flatMap((row) => row.evidenceIds))],
  };
}

function precedenceAnswer(answers: readonly DecisionAnswer[]): DecisionAnswer {
  if (answers.includes("UNKNOWN")) return "UNKNOWN";
  if (answers.includes("NO") || answers.includes("DEGRADED")) return "NO";
  return "YES";
}

function applyHysteresis(
  tier: TierId,
  rawState: StateName,
  previous: Partial<Record<TierId, PreviousTierState>> | undefined,
  confirmations: number,
  reason: string,
  signals: readonly Signal[],
  now: Date,
  options: EvaluateOptions,
  sampleHash: string,
): TierState {
  const prior = previous?.[tier];
  const nowMs = now.getTime();
  const spacingMs = Math.max(
    0,
    options.recoveryMinSpacingMs ??
      DEPLOYMENT_LAB_THRESHOLDS.recoveryMinSpacingMs,
  );
  const flapWindowMs = Math.max(
    0,
    options.flapWindowMs ?? DEPLOYMENT_LAB_THRESHOLDS.flapWindowMs,
  );
  const flapLimit = Math.max(
    1,
    options.flapLimit ?? DEPLOYMENT_LAB_THRESHOLDS.flapLimit,
  );
  const quarantineClearMs = Math.max(
    flapWindowMs,
    options.quarantineClearMs ?? DEPLOYMENT_LAB_THRESHOLDS.flapWindowMs,
  );
  const priorTransitions = (prior?.transitions ?? [])
    .filter((transition) => nowMs - Date.parse(transition.at) <= flapWindowMs)
    .slice(-16);
  const lastSampleMs =
    prior?.lastSampleAt === null || prior?.lastSampleAt === undefined
      ? null
      : Date.parse(prior.lastSampleAt);
  const spaced = lastSampleMs === null || nowMs - lastSampleMs >= spacingMs;
  const distinct =
    prior?.lastSampleHash === null ||
    prior?.lastSampleHash === undefined ||
    prior.lastSampleHash !== sampleHash;

  if (prior?.state === "QUARANTINED_FLAPPING") {
    const lastTransitionAt = priorTransitions.at(-1)?.at;
    const lastTransitionMs =
      lastTransitionAt === undefined ? null : Date.parse(lastTransitionAt);
    if (
      lastTransitionMs !== null &&
      nowMs - lastTransitionMs < quarantineClearMs
    ) {
      return {
        tier,
        state: "QUARANTINED_FLAPPING",
        rawState,
        reason: `${reason}; quarantine soak ${Math.max(0, Math.round((quarantineClearMs - (nowMs - lastTransitionMs)) / 1000))}s remaining`,
        okStreak: 0,
        lastSampleAt: now.toISOString(),
        lastSampleHash: sampleHash,
        transitions: priorTransitions,
        signals,
      };
    }
  }

  let state: StateName = rawState;
  let okStreak = rawState === "OK" ? 1 : 0;
  let nextReason = reason;
  if (rawState === "OK" && prior !== undefined && prior.state !== "OK") {
    if (!spaced) {
      return {
        tier,
        state: prior.state,
        rawState,
        reason: `${reason}; recovery blocked: samples must be at least ${spacingMs}ms apart`,
        okStreak: prior.okStreak,
        lastSampleAt: now.toISOString(),
        lastSampleHash: sampleHash,
        transitions: priorTransitions,
        signals,
      };
    }
    if (!distinct) {
      return {
        tier,
        state: prior.state,
        rawState,
        reason: `${reason}; recovery blocked: no advancing evidence sample`,
        okStreak: prior.okStreak,
        lastSampleAt: now.toISOString(),
        lastSampleHash: sampleHash,
        transitions: priorTransitions,
        signals,
      };
    }
    okStreak = prior.okStreak + 1;
    if (okStreak < confirmations) {
      state = prior.state;
      nextReason = `${reason}; recovering (${okStreak}/${confirmations} clean samples)`;
    }
  } else if (rawState === "OK" && prior?.state === "OK") {
    okStreak = prior.okStreak + 1;
  }

  const transitions =
    prior?.state === state
      ? priorTransitions
      : [...priorTransitions, { at: now.toISOString(), state }].slice(-16);
  let flips = 0;
  for (let index = 1; index < transitions.length; index += 1) {
    const before = transitions[index - 1];
    const after = transitions[index];
    if (before === undefined || after === undefined) continue;
    if ((before.state === "OK") !== (after.state === "OK")) flips += 1;
  }
  if (flips > flapLimit) {
    return {
      tier,
      state: "QUARANTINED_FLAPPING",
      rawState,
      reason: `flap quarantine: ${flips} OK/non-OK transitions inside ${flapWindowMs}ms`,
      okStreak: 0,
      lastSampleAt: now.toISOString(),
      lastSampleHash: sampleHash,
      transitions,
      signals,
    };
  }

  return {
    tier,
    state,
    rawState,
    reason: nextReason,
    okStreak,
    lastSampleAt: now.toISOString(),
    lastSampleHash: sampleHash,
    transitions,
    signals,
  };
}

function tierSampleHash(tier: TierId, signals: readonly Signal[]): string {
  return sha256Hex(
    stableStringify(
      signals
        .filter((signal) => signal.tier === tier)
        .map((signal) => ({
          id: signal.id,
          state: signal.state,
          upstreamHash: signal.upstreamHash,
        })),
    ),
  );
}

export function evaluate(
  evidence: readonly RawEvidence[],
  options: EvaluateOptions,
): Evaluation {
  for (const row of evidence) verifyEvidence(row);
  const now = options.now;
  const clockSkewed = evidence.some((row) => {
    const observed = Date.parse(row.observedAt);
    const collected = Date.parse(row.collectedAt);
    return (
      (!Number.isNaN(observed) &&
        observed - now.getTime() > CLOCK_SKEW_TOLERANCE_MS) ||
      (!Number.isNaN(collected) &&
        collected - now.getTime() > CLOCK_SKEW_TOLERANCE_MS)
    );
  });
  const confirmations = Math.max(1, options.recoveryConfirmations ?? 2);
  const scalarSelected = selectLatest(evidence, "http", "scalar-docs", now);
  const docsHttpSelected = selectLatest(evidence, "http", "docs-domain", now);
  const docsDnsSelected = selectLatest(
    evidence,
    "dns",
    "docs.bookdeskops.com",
    now,
  );
  const r2GraphSelected = selectLatest(evidence, "http", "r2-graph", now);
  const r2SpecSelected = selectLatest(evidence, "http", "r2-openapi", now);
  const statusSelected = selectLatest(evidence, "status", "dx-status", now);
  const rexSelected = selectLatest(evidence, "rex", "control-plane", now);
  const daemonSelected = selectLatest(
    evidence,
    "daemon",
    "sportsdesk-daemon",
    now,
  );
  const liveSelected = selectLatest(evidence, "live_bets", "live-bets-v2", now);
  const gitSelected = selectLatest(evidence, "git", "repo-tip", now);
  const journalSelected = selectLatest(
    evidence,
    "journal",
    "sportsdesk-ops",
    now,
  );
  const deploymentSelected = selectLatest(
    evidence,
    "deployment",
    "deployment-manifest",
    now,
  );

  const signals: Signal[] = [];
  signals.push(
    (() => {
      const parsed = parseRex(rexSelected);
      return signal(
        "rex.control",
        "control",
        parsed.state,
        parsed.summary,
        parsed.summary,
        rexSelected,
      );
    })(),
  );

  const pagesSignal = (() => {
    if (statusSelected === null)
      return missingSignal("delivery.pagesToken", "delivery");
    const parsed = statusPayload.safeParse(statusSelected.evidence.payload);
    if (!parsed.success)
      return signal(
        "delivery.pagesToken",
        "delivery",
        "UNKNOWN",
        "status payload malformed",
        "invalid",
        statusSelected,
      );
    const raw = parsed.data.raw;
    const missing =
      /CLOUDFLARE_API_TOKEN\s+(?:is\s+)?unset|Pages token\s*:\s*.*unset/i.test(
        raw,
      );
    const freshness = staleIfNeeded(
      missing ? "DEGRADED" : "OK",
      statusSelected,
    );
    return signal(
      "delivery.pagesToken",
      "delivery",
      freshness.state,
      `${missing ? "Pages token missing" : "Pages credential present"}${freshness.note === "" ? "" : `; ${freshness.note}`}`,
      missing ? "missing" : "present",
      statusSelected,
    );
  })();
  signals.push(pagesSignal);
  signals.push(
    httpSignal("delivery.scalar", "delivery", scalarSelected, "scalar"),
  );
  const docsHttp = httpSignal(
    "delivery.docs",
    "delivery",
    docsHttpSelected,
    "docs",
  );
  const docsDns = (() => {
    if (docsDnsSelected === null)
      return missingSignal("delivery.docs", "delivery");
    const parsed = z
      .object({ host: z.string().optional(), addresses: z.array(z.string()) })
      .passthrough()
      .safeParse(docsDnsSelected.evidence.payload);
    if (!parsed.success) {
      return signal(
        "delivery.docs",
        "delivery",
        "UNKNOWN",
        "DNS payload malformed",
        "invalid",
        docsDnsSelected,
      );
    }
    const hasRecord = parsed.data.addresses.length > 0;
    const freshness = staleIfNeeded(
      hasRecord ? "OK" : "DEGRADED",
      docsDnsSelected,
    );
    return signal(
      "delivery.docs",
      "delivery",
      freshness.state,
      `${hasRecord ? `DNS ${parsed.data.addresses.join(",")}` : "docs DNS has no record"}${freshness.note === "" ? "" : `; ${freshness.note}`}`,
      hasRecord ? "present" : "missing",
      docsDnsSelected,
    );
  })();
  signals.push(
    combinedSignal(
      "delivery.docs",
      "delivery",
      [docsHttp, docsDns],
      "docs not measured",
    ),
  );
  const r2 = combinedSignal(
    "delivery.r2",
    "delivery",
    [
      httpSignal("delivery.r2", "delivery", r2GraphSelected, "r2-graph"),
      httpSignal("delivery.r2", "delivery", r2SpecSelected, "r2-spec"),
    ],
    "R2 not measured",
  );
  signals.push(r2);

  const daemon = parseDaemon(daemonSelected);
  signals.push(
    signal(
      "runtime.daemon",
      "runtime",
      daemon.state,
      daemon.summary,
      `${daemon.status}/${daemon.dataStatus}`,
      daemonSelected,
    ),
  );
  const vps = (() => {
    if (journalSelected === null)
      return missingSignal("runtime.vps", "runtime");
    const parsed = journalPayload.safeParse(journalSelected.evidence.payload);
    if (!parsed.success)
      return signal(
        "runtime.vps",
        "runtime",
        "UNKNOWN",
        "journal payload malformed",
        "invalid",
        journalSelected,
      );
    const reachable = parsed.data.sshReachable;
    const freshness = staleIfNeeded(
      reachable ? "OK" : "DEGRADED",
      journalSelected,
    );
    return signal(
      "runtime.vps",
      "runtime",
      freshness.state,
      `${reachable ? "VPS SSH reachable" : "VPS SSH unreachable"}${freshness.note === "" ? "" : `; ${freshness.note}`}`,
      reachable ? "reachable" : "unreachable",
      journalSelected,
    );
  })();
  signals.push(vps);
  const gitSha =
    gitSelected === null
      ? null
      : gitPayload.safeParse(gitSelected.evidence.payload).success
        ? gitPayload.parse(gitSelected.evidence.payload).gitSha
        : null;
  const daemonGit =
    daemonSelected === null
      ? null
      : daemonPayload.safeParse(daemonSelected.evidence.payload).success
        ? (daemonPayload.parse(daemonSelected.evidence.payload).version
            ?.gitSha ?? null)
        : null;
  const deployment =
    deploymentSelected === null
      ? null
      : deploymentPayload.safeParse(deploymentSelected.evidence.payload).success
        ? deploymentPayload.parse(deploymentSelected.evidence.payload)
        : null;
  const buildSelected = deploymentSelected ?? gitSelected ?? daemonSelected;
  const build = (() => {
    if (gitSha === null || daemonGit === null) {
      return signal(
        "runtime.build",
        "runtime",
        "UNKNOWN",
        "git or daemon build SHA missing",
        "unknown",
        buildSelected,
      );
    }
    if (deployment === null || deploymentSelected === null) {
      return signal(
        "runtime.build",
        "runtime",
        "UNKNOWN",
        `daemon SHA ${daemonGit} is self-reported; no independent deployment artifact`,
        "self-report-only",
        buildSelected,
      );
    }
    const surfaces = deployment.surfaces ?? [];
    const surfaceSkew =
      surfaces.length === 0
        ? null
        : (surfaces.find(
            (surface) =>
              surface.gitSha !== deployment.gitSha ||
              surface.platformDeploymentId.trim() === "",
          ) ?? null);
    const daemonSurface = surfaces.find(
      (surface) => surface.surface === "daemon",
    );
    let state: StateName = "OK";
    let summary = `build verified: local ${gitSha} = deployment ${deployment.gitSha} = daemon ${daemonGit}`;
    if (surfaceSkew !== null) {
      state = "DEGRADED";
      summary = `surface provenance skew: ${surfaceSkew.surface} is ${surfaceSkew.gitSha}, manifest is ${deployment.gitSha}`;
    } else if (
      surfaces.length > 0 &&
      daemonSurface !== undefined &&
      daemonSurface.gitSha !== daemonGit
    ) {
      state = "DEGRADED";
      summary = `daemon surface skew: manifest daemon ${daemonSurface.gitSha}, daemon reports ${daemonGit}`;
    } else if (deployment.gitSha !== gitSha) {
      state = "DEGRADED";
      summary = `deployment artifact drift: local ${gitSha}, deployment ${deployment.gitSha}, daemon ${daemonGit}`;
    } else if (daemonGit !== deployment.gitSha) {
      state = "DEGRADED";
      summary = `daemon artifact drift: deployment ${deployment.gitSha}, daemon ${daemonGit}, local ${gitSha}`;
    }
    if (
      state === "OK" &&
      (gitSelected?.stale === true || deploymentSelected.stale)
    ) {
      state = "STALE";
      summary = `${summary}; stale build evidence`;
    }
    return {
      ...signal(
        "runtime.build",
        "runtime",
        state,
        summary,
        state === "OK" ? "verified" : state.toLowerCase(),
        buildSelected,
      ),
      evidenceIds: [
        ...(gitSelected === null ? [] : [gitSelected.evidence.id]),
        deploymentSelected.evidence.id,
        ...(daemonSelected === null ? [] : [daemonSelected.evidence.id]),
      ],
    };
  })();
  signals.push(build);

  const live = parseLiveBets(liveSelected, now);
  signals.push(
    signal(
      "data.liveBets",
      "data",
      live.state,
      live.summary,
      live.ageSec === null ? "unknown" : `${live.ageSec}s`,
      liveSelected,
    ),
  );

  const tiers: Record<TierId, TierState> = {
    control: applyHysteresis(
      "control",
      worstState(
        signals.filter((row) => row.tier === "control").map((row) => row.state),
      ),
      options.previous,
      confirmations,
      signals.find((row) => row.tier === "control")?.summary ??
        "no control signals",
      signals.filter((row) => row.tier === "control"),
      now,
      options,
      tierSampleHash("control", signals),
    ),
    delivery: applyHysteresis(
      "delivery",
      worstState(
        signals
          .filter((row) => row.tier === "delivery")
          .map((row) => row.state),
      ),
      options.previous,
      confirmations,
      signals
        .filter((row) => row.tier === "delivery")
        .map((row) => row.summary)
        .join("; "),
      signals.filter((row) => row.tier === "delivery"),
      now,
      options,
      tierSampleHash("delivery", signals),
    ),
    runtime: applyHysteresis(
      "runtime",
      worstState(
        signals.filter((row) => row.tier === "runtime").map((row) => row.state),
      ),
      options.previous,
      confirmations,
      signals
        .filter((row) => row.tier === "runtime")
        .map((row) => row.summary)
        .join("; "),
      signals.filter((row) => row.tier === "runtime"),
      now,
      options,
      tierSampleHash("runtime", signals),
    ),
    data: applyHysteresis(
      "data",
      worstState(
        signals.filter((row) => row.tier === "data").map((row) => row.state),
      ),
      options.previous,
      confirmations,
      signals
        .filter((row) => row.tier === "data")
        .map((row) => row.summary)
        .join("; "),
      signals.filter((row) => row.tier === "data"),
      now,
      options,
      tierSampleHash("data", signals),
    ),
  };

  const allTierStates = Object.values(tiers).map((row) => row.state);
  const failures = signals
    .filter((row) => row.state !== "OK")
    .map((row) => row.id);
  const requiredMissing = REQUIRED_SIGNALS.filter(
    (id) => !signals.some((row) => row.id === id),
  );
  const knownFailure = allTierStates.some(
    (state) =>
      state === "DEGRADED" ||
      state === "STALE" ||
      state === "QUARANTINED_FLAPPING",
  );
  const hasUnknown = allTierStates.includes("UNKNOWN");
  const deployAnswer: DecisionAnswer = clockSkewed
    ? "NO"
    : knownFailure
      ? "NO"
      : hasUnknown || requiredMissing.length > 0
        ? "UNKNOWN"
        : allTierStates.every((state) => state === "OK")
          ? "YES"
          : "NO";
  const deployDetail =
    deployAnswer === "YES"
      ? "all tiers OK and evidence fresh"
      : clockSkewed
        ? "clock skew: a timestamp is more than 30s in the future"
        : knownFailure
          ? `known blocking failure; ${hasUnknown ? "additional evidence is unknown" : "no unknown evidence"}`
          : requiredMissing.length > 0
            ? `missing signals: ${requiredMissing.join(", ")}`
            : "at least one tier is UNKNOWN";

  const quarantinedTiers = TIER_IDS.filter(
    (tier) => tiers[tier].state === "QUARANTINED_FLAPPING",
  );
  const healthAnswer: DecisionAnswer =
    quarantinedTiers.length > 0
      ? "DEGRADED"
      : daemonSelected?.evidence.provenance.httpStatus === 0
        ? "UNREACHABLE"
        : daemonSelected === null
          ? "UNKNOWN"
          : daemon.state === "UNKNOWN" || daemon.state === "STALE"
            ? "UNKNOWN"
            : daemon.state === "OK" &&
                tiers.data.state === "OK" &&
                tiers.delivery.state === "OK"
              ? "HEALTHY"
              : "DEGRADED";
  const buildAnswer: DecisionAnswer =
    build.state === "OK"
      ? "YES"
      : build.state === "UNKNOWN" || build.state === "STALE"
        ? "UNKNOWN"
        : "NO";
  const freshness = freshnessDecision(signals);
  const knownFailureSignals = signals.filter(
    (row) => row.state === "DEGRADED" || row.state === "STALE",
  );
  const unknownSignals = signals.filter((row) => row.state === "UNKNOWN");
  const failureAnswer: DecisionAnswer =
    knownFailureSignals.length > 0 || quarantinedTiers.length > 0
      ? "DEGRADED"
      : unknownSignals.length > 0
        ? "UNKNOWN"
        : "HEALTHY";
  const nextAnswer: DecisionAnswer =
    deployAnswer === "YES"
      ? "PROCEED"
      : deployAnswer === "UNKNOWN"
        ? "COLLECT_EVIDENCE"
        : "HOLD_AND_RESOLVE";

  const decisions: Decision[] = [
    {
      id: "deploy_now",
      question: "Can we deploy now?",
      answer: deployAnswer,
      detail: deployDetail,
      evidenceIds: [...new Set(signals.flatMap((row) => row.evidenceIds))],
    },
    {
      id: "production_health",
      question: "Is production healthy, merely reachable, or unreachable?",
      answer: healthAnswer,
      detail:
        quarantinedTiers.length > 0
          ? `quarantined flapping: ${quarantinedTiers.join(", ")}`
          : daemonSelected === null
            ? "daemon did not respond"
            : daemon.state === "STALE"
              ? "daemon reading is stale; cannot call production healthy"
              : tiers.delivery.state !== "OK"
                ? `delivery ${tiers.delivery.state}; daemon ${daemon.status}/${daemon.dataStatus}`
                : `daemon ${daemon.status}/${daemon.dataStatus}; ${daemon.summary}`,
      evidenceIds: daemonSelected === null ? [] : [daemonSelected.evidence.id],
    },
    {
      id: "active_failure_domains",
      question: "Which failure domains are active?",
      answer: failureAnswer,
      detail:
        failures.length > 0
          ? failures.join(", ")
          : quarantinedTiers.length > 0
            ? `quarantined: ${quarantinedTiers.join(", ")}`
            : "none",
      evidenceIds: [...new Set(signals.flatMap((row) => row.evidenceIds))],
    },
    {
      id: "build_matches",
      question: "Is the running build the build we think it is?",
      answer: buildAnswer,
      detail: build.summary,
      evidenceIds: build.evidenceIds,
    },
    {
      id: "evidence_fresh",
      question: "Is this reading fresh, stale, or unknown?",
      answer: freshness.answer,
      detail: freshness.detail,
      evidenceIds: freshness.evidenceIds,
    },
    {
      id: "next_action",
      question: "What is the next safe action?",
      answer: nextAnswer,
      detail:
        nextAnswer === "PROCEED"
          ? "Proceed; keep observing."
          : nextAnswer === "COLLECT_EVIDENCE"
            ? "Collect the missing evidence before acting."
            : quarantinedTiers.length > 0
              ? `Do not deploy. Inspect flapping tiers: ${quarantinedTiers.join(", ")}.`
              : build.state === "UNKNOWN"
                ? `Do not deploy. Provide an independent deployment manifest and resolve: ${failures.join(", ")}.`
                : `Do not deploy. Resolve: ${failures.join(", ")}.`,
      evidenceIds: decisionsEvidence(failures, signals),
    },
  ];

  const provenance: EvidenceProvenance[] = evidence
    .map((row) => ({
      id: row.id,
      source: row.source,
      subject: row.subject,
      observedAt: row.observedAt,
      contentHash: row.contentHash,
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  const evaluationHash = sha256Hex(
    stableStringify({
      engine: EVALUATOR_VERSION,
      now: now.toISOString(),
      signals,
      tiers,
      decisions,
      provenance,
    }),
  );

  return {
    schemaVersion: 1,
    engineVersion: EVALUATOR_VERSION,
    evaluatedAt: now.toISOString(),
    evidenceCount: evidence.length,
    signals,
    tiers,
    decisions,
    failureDomains: failures,
    provenance,
    evaluationHash,
  };
}

function decisionsEvidence(
  failures: readonly SignalId[],
  signals: readonly Signal[],
): string[] {
  return [
    ...new Set(
      signals
        .filter((row) => failures.includes(row.id))
        .flatMap((row) => row.evidenceIds),
    ),
  ];
}
