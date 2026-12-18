import { describe, expect, test } from "bun:test";
import {
  evaluateWagerCaps,
  capPolicyFromSurveillance,
  type WagerCapCandidate,
} from "../lib/wager_cap_enforcement.ts";

const base = {
  customerId: "C1",
  eventKey: "EVT-1",
  venue: "FANTASY_402" as const,
  occurredAtEpochMs: 1797543000000,
};
const policy = capPolicyFromSurveillance({
  capEnforcementMode: "ALERT_AND_AUDIT_ONLY",
  maxWagerPerTicketUsd: 25000,
  maxWagerPerMinuteUsd: 50000,
  cumulativeCustomerSoftAlertUsd: 100000,
  cumulativeEventSoftAlertUsd: 250000,
  perMinuteCombinedView: true,
});

describe("wager cap enforcement — ALERT_AND_AUDIT_ONLY", () => {
  test("uses integer cents and reports no block", () => {
    expect(policy.maxWagerPerTicketCents).toBe(2_500_000);
    expect(policy.maxWagerPerMinuteCents).toBe(5_000_000);
    const r = evaluateWagerCaps(
      [{ ...base, ticketId: "T1", riskCents: 2_500_001 }],
      policy,
    );
    expect(r.blocked).toBe(false);
    expect(r.mode).toBe("ALERT_AND_AUDIT_ONLY");
    expect(
      r.violations.some(
        (v) =>
          v.kind === "ticket_cap_exceeded" &&
          v.action === "ALERT_AND_AUDIT_ONLY",
      ),
    ).toBe(true);
  });
  test("dedupes parlay leg rows to one ticket risk", () => {
    const r = evaluateWagerCaps(
      [
        { ...base, ticketId: "PARLAY1", riskCents: 1_000_000 },
        { ...base, ticketId: "PARLAY1", riskCents: 1_000_000 },
      ],
      policy,
    );
    expect(r.countedTicketCount).toBe(1);
    expect(r.duplicateLegRowsDropped).toBe(1);
    expect(
      r.violations.filter((v) => v.kind === "ticket_cap_exceeded"),
    ).toHaveLength(0);
  });
  test("excludes ALERT/BLOCKED sentinels and FreePlay losses", () => {
    const r = evaluateWagerCaps(
      [
        {
          ...base,
          ticketId: "SENTINEL",
          riskCents: 99_000_000,
          isSentinel: true,
        },
        {
          ...base,
          ticketId: "FP-LOSS",
          riskCents: 99_000_000,
          isFreePlay: true,
          outcome: "lost",
        },
        { ...base, ticketId: "NORMAL", riskCents: 100_000 },
      ],
      policy,
    );
    expect(r.countedTicketCount).toBe(1);
    expect(r.excludedSentinelCount).toBe(1);
    expect(r.excludedFreePlayLossCount).toBe(1);
    expect(
      r.perMinute.FANTASY_402[
        String(Math.floor(base.occurredAtEpochMs / 60000) * 60000)
      ],
    ).toBe(100_000);
  });
  test("separates per-minute FANTASY_402 and PARTNER_118 counters and exposes combined view", () => {
    const candidates: WagerCapCandidate[] = [
      { ...base, ticketId: "T1", riskCents: 3_000_000 },
      { ...base, ticketId: "T2", riskCents: 3_000_000 },
      { ...base, ticketId: "T3", venue: "PARTNER_118", riskCents: 3_000_000 },
    ];
    const r = evaluateWagerCaps(candidates, policy);
    const key = String(Math.floor(base.occurredAtEpochMs / 60000) * 60000);
    expect(r.perMinute.FANTASY_402[key]).toBe(6_000_000);
    expect(r.perMinute.PARTNER_118[key]).toBe(3_000_000);
    expect(r.perMinute.combined?.[key]).toBe(9_000_000);
    expect(
      r.violations.some(
        (v) => v.kind === "minute_cap_exceeded" && v.venue === "FANTASY_402",
      ),
    ).toBe(true);
    expect(
      r.violations.some(
        (v) => v.kind === "minute_cap_exceeded" && v.venue === "PARTNER_118",
      ),
    ).toBe(false);
    expect(
      r.violations.some((v) => v.kind === "minute_cap_exceeded_combined"),
    ).toBe(true);
  });
  test("cumulative customer/event thresholds are soft alerts only", () => {
    const r = evaluateWagerCaps(
      [
        { ...base, ticketId: "T1", riskCents: 6_000_000 },
        { ...base, ticketId: "T2", riskCents: 6_000_000 },
      ],
      capPolicyFromSurveillance({
        capEnforcementMode: "ALERT_AND_AUDIT_ONLY",
        maxWagerPerTicketUsd: 25000,
        maxWagerPerMinuteUsd: 50000,
        cumulativeCustomerSoftAlertUsd: 100,
        cumulativeEventSoftAlertUsd: 100,
        perMinuteCombinedView: false,
      }),
    );
    expect(
      r.violations
        .filter((v) => v.severity === "soft_alert")
        .map((v) => v.kind)
        .sort(),
    ).toEqual([
      "customer_cumulative_soft_alert",
      "event_cumulative_soft_alert",
    ]);
    expect(r.blocked).toBe(false);
  });
  test("rejects non-integer cents", () => {
    expect(() =>
      evaluateWagerCaps([{ ...base, ticketId: "BAD", riskCents: 1.5 }], policy),
    ).toThrow();
  });
});
