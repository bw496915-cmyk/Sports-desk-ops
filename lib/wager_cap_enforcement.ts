/**
 * @file wager_cap_enforcement.ts
 * @description Integer-cent runtime cap evaluator (ALERT_AND_AUDIT_ONLY mode).
 *
 * Scope is canonical, risk-bearing tickets: one ticket counts once even when the parlay
 * repeats its leg rows. ALERT/BLOCKED sentinels and FreePlay losses are excluded. Per-minute
 * limits are tracked separately for FANTASY_402 and PARTNER_118 plus an optional combined
 * view. Cumulative customer/event limits are soft alerts only.
 */

export type WagerCapVenue = "FANTASY_402" | "PARTNER_118";
export type WagerCapMode = "ALERT_AND_AUDIT_ONLY";
export type WagerCapOutcome =
  "won" | "lost" | "pending" | "void" | "push" | "unknown";

export interface WagerCapCandidate {
  readonly ticketId: string;
  readonly customerId: string;
  readonly eventKey: string;
  readonly venue: WagerCapVenue;
  /** Whole-ticket risk in integer cents; never a per-leg amount. */
  readonly riskCents: number;
  readonly occurredAtEpochMs: number;
  readonly isSentinel?: boolean;
  readonly isFreePlay?: boolean;
  readonly outcome?: WagerCapOutcome;
}

export interface WagerCapPolicy {
  readonly mode: WagerCapMode;
  readonly maxWagerPerTicketCents: number;
  readonly maxWagerPerMinuteCents: number;
  readonly cumulativeCustomerSoftAlertCents?: number;
  readonly cumulativeEventSoftAlertCents?: number;
  readonly includeCombinedMinuteView?: boolean;
}

export type WagerCapViolationKind =
  | "ticket_cap_exceeded"
  | "minute_cap_exceeded"
  | "minute_cap_exceeded_combined"
  | "customer_cumulative_soft_alert"
  | "event_cumulative_soft_alert";

export interface WagerCapViolation {
  readonly kind: WagerCapViolationKind;
  readonly severity: "hard_cap" | "soft_alert";
  readonly amountCents: number;
  readonly limitCents: number;
  readonly ticketId?: string;
  readonly venue?: WagerCapVenue;
  readonly minuteEpochMs?: number;
  readonly customerId?: string;
  readonly eventKey?: string;
  readonly action: "ALERT_AND_AUDIT_ONLY";
}

export interface WagerCapEvaluation {
  readonly mode: WagerCapMode;
  readonly blocked: false;
  readonly countedTicketCount: number;
  readonly excludedSentinelCount: number;
  readonly excludedFreePlayLossCount: number;
  readonly duplicateLegRowsDropped: number;
  readonly violations: readonly WagerCapViolation[];
  readonly perMinute: {
    readonly FANTASY_402: Readonly<Record<string, number>>;
    readonly PARTNER_118: Readonly<Record<string, number>>;
    readonly combined: Readonly<Record<string, number>> | null;
  };
  readonly cumulative: {
    readonly byCustomer: Readonly<Record<string, number>>;
    readonly byEvent: Readonly<Record<string, number>>;
  };
}

function assertCents(n: number, label: string): void {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(
      `${label} must be a non-negative safe integer of cents`,
    );
  }
}

/**
 * Evaluate all cap rules. ALERT_AND_AUDIT_ONLY never blocks: it returns the audit findings.
 * (HARD_BLOCK on controlled outbound paths is intentionally not enabled in this first mode.)
 */
export function evaluateWagerCaps(
  candidates: readonly WagerCapCandidate[],
  policy: WagerCapPolicy,
): WagerCapEvaluation {
  assertCents(policy.maxWagerPerTicketCents, "maxWagerPerTicketCents");
  assertCents(policy.maxWagerPerMinuteCents, "maxWagerPerMinuteCents");
  if (policy.cumulativeCustomerSoftAlertCents !== undefined)
    assertCents(
      policy.cumulativeCustomerSoftAlertCents,
      "cumulativeCustomerSoftAlertCents",
    );
  if (policy.cumulativeEventSoftAlertCents !== undefined)
    assertCents(
      policy.cumulativeEventSoftAlertCents,
      "cumulativeEventSoftAlertCents",
    );

  const seen = new Set<string>();
  const kept: WagerCapCandidate[] = [];
  let excludedSentinelCount = 0;
  let excludedFreePlayLossCount = 0;
  let duplicateLegRowsDropped = 0;
  for (const wager of candidates) {
    if (seen.has(wager.ticketId)) {
      duplicateLegRowsDropped += 1;
      continue;
    }
    seen.add(wager.ticketId);
    assertCents(wager.riskCents, `riskCents[${wager.ticketId}]`);
    if (wager.isSentinel === true) {
      excludedSentinelCount += 1;
      continue;
    }
    if (wager.isFreePlay === true && wager.outcome === "lost") {
      excludedFreePlayLossCount += 1;
      continue;
    }
    kept.push(wager);
  }

  const violations: WagerCapViolation[] = [];
  const minute: Record<WagerCapVenue, Record<string, number>> = {
    FANTASY_402: {},
    PARTNER_118: {},
  };
  const minuteCombined: Record<string, number> = {};
  const byCustomer: Record<string, number> = {};
  const byEvent: Record<string, number> = {};

  for (const w of kept) {
    if (w.riskCents > policy.maxWagerPerTicketCents) {
      violations.push({
        kind: "ticket_cap_exceeded",
        severity: "hard_cap",
        amountCents: w.riskCents,
        limitCents: policy.maxWagerPerTicketCents,
        ticketId: w.ticketId,
        venue: w.venue,
        action: "ALERT_AND_AUDIT_ONLY",
      });
    }
    const minuteEpochMs = Math.floor(w.occurredAtEpochMs / 60_000) * 60_000;
    const key = String(minuteEpochMs);
    minute[w.venue][key] = (minute[w.venue][key] ?? 0) + w.riskCents;
    minuteCombined[key] = (minuteCombined[key] ?? 0) + w.riskCents;
    byCustomer[w.customerId] = (byCustomer[w.customerId] ?? 0) + w.riskCents;
    byEvent[w.eventKey] = (byEvent[w.eventKey] ?? 0) + w.riskCents;
  }

  for (const venue of ["FANTASY_402", "PARTNER_118"] as const) {
    for (const [minuteKey, amount] of Object.entries(minute[venue])) {
      if (amount > policy.maxWagerPerMinuteCents) {
        violations.push({
          kind: "minute_cap_exceeded",
          severity: "hard_cap",
          amountCents: amount,
          limitCents: policy.maxWagerPerMinuteCents,
          venue,
          minuteEpochMs: Number(minuteKey),
          action: "ALERT_AND_AUDIT_ONLY",
        });
      }
    }
  }
  const includeCombined = policy.includeCombinedMinuteView !== false;
  if (includeCombined) {
    for (const [minuteKey, amount] of Object.entries(minuteCombined)) {
      if (amount > policy.maxWagerPerMinuteCents) {
        violations.push({
          kind: "minute_cap_exceeded_combined",
          severity: "hard_cap",
          amountCents: amount,
          limitCents: policy.maxWagerPerMinuteCents,
          minuteEpochMs: Number(minuteKey),
          action: "ALERT_AND_AUDIT_ONLY",
        });
      }
    }
  }

  if (policy.cumulativeCustomerSoftAlertCents !== undefined) {
    for (const [customerId, amount] of Object.entries(byCustomer)) {
      if (amount > policy.cumulativeCustomerSoftAlertCents) {
        violations.push({
          kind: "customer_cumulative_soft_alert",
          severity: "soft_alert",
          amountCents: amount,
          limitCents: policy.cumulativeCustomerSoftAlertCents,
          customerId,
          action: "ALERT_AND_AUDIT_ONLY",
        });
      }
    }
  }
  if (policy.cumulativeEventSoftAlertCents !== undefined) {
    for (const [eventKey, amount] of Object.entries(byEvent)) {
      if (amount > policy.cumulativeEventSoftAlertCents) {
        violations.push({
          kind: "event_cumulative_soft_alert",
          severity: "soft_alert",
          amountCents: amount,
          limitCents: policy.cumulativeEventSoftAlertCents,
          eventKey,
          action: "ALERT_AND_AUDIT_ONLY",
        });
      }
    }
  }

  return {
    mode: policy.mode,
    blocked: false,
    countedTicketCount: kept.length,
    excludedSentinelCount,
    excludedFreePlayLossCount,
    duplicateLegRowsDropped,
    violations,
    perMinute: {
      FANTASY_402: minute.FANTASY_402,
      PARTNER_118: minute.PARTNER_118,
      combined: includeCombined ? minuteCombined : null,
    },
    cumulative: { byCustomer, byEvent },
  };
}

export function usdToWholeCents(usd: number): number {
  if (!Number.isFinite(usd) || usd < 0)
    throw new RangeError("usd must be finite and non-negative");
  return Math.round(usd * 100);
}

export function capPolicyFromSurveillance(config: {
  readonly capEnforcementMode?: string | undefined;
  readonly maxWagerPerTicketUsd?: number | undefined;
  readonly maxWagerPerMinuteUsd?: number | undefined;
  readonly cumulativeCustomerSoftAlertUsd?: number | undefined;
  readonly cumulativeEventSoftAlertUsd?: number | undefined;
  readonly perMinuteCombinedView?: boolean | undefined;
}): WagerCapPolicy {
  if (
    (config.capEnforcementMode ?? "ALERT_AND_AUDIT_ONLY") !==
    "ALERT_AND_AUDIT_ONLY"
  ) {
    throw new Error(
      "ERR_WAGER_CAP_MODE_UNSUPPORTED: only ALERT_AND_AUDIT_ONLY is enabled",
    );
  }
  return {
    mode: "ALERT_AND_AUDIT_ONLY",
    maxWagerPerTicketCents: usdToWholeCents(
      config.maxWagerPerTicketUsd ?? 25000,
    ),
    maxWagerPerMinuteCents: usdToWholeCents(
      config.maxWagerPerMinuteUsd ?? 50000,
    ),
    ...(config.cumulativeCustomerSoftAlertUsd === undefined
      ? {}
      : {
          cumulativeCustomerSoftAlertCents: usdToWholeCents(
            config.cumulativeCustomerSoftAlertUsd,
          ),
        }),
    ...(config.cumulativeEventSoftAlertUsd === undefined
      ? {}
      : {
          cumulativeEventSoftAlertCents: usdToWholeCents(
            config.cumulativeEventSoftAlertUsd,
          ),
        }),
    includeCombinedMinuteView: config.perMinuteCombinedView !== false,
  };
}
