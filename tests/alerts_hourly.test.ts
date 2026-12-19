import { describe, expect, test } from "bun:test";

import {
  alertFilterHash,
  alertMatchesHourlyFilter,
  alertSeverity,
  buildAlertHourlyBuckets,
  HOUR_MS,
  parseAlertHash,
} from "../packages/ui/src/panels/alerts_hourly.ts";
import type { DashboardAlertRecord } from "../packages/ui/src/types.ts";

const NOW = Date.UTC(2026, 10, 24, 18, 30, 0);
const HOUR = Math.floor(NOW / HOUR_MS) * HOUR_MS;

function record(
  index: number,
  status: DashboardAlertRecord["status"],
  createdAt: number,
  finalError?: string,
): DashboardAlertRecord {
  return {
    deliveryId: "delivery-" + index,
    wagerId: "W-" + index,
    tier: "CRITICAL",
    status,
    payload: { customerId: "GP" + index, directive: "Review exposure" },
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: new Date(createdAt).toISOString(),
    finalError,
  };
}

describe("alert hourly aggregation", () => {
  test("builds 24 contiguous buckets with severity, risk, and top codes", () => {
    const buckets = buildAlertHourlyBuckets(
      [
        record(1, "dead", HOUR + 1_000, "429 Too Many Requests"),
        record(2, "queued", HOUR + 2_000, "429 Too Many Requests"),
        record(3, "delivered", HOUR + 3_000),
        record(4, "acknowledged", HOUR - HOUR_MS + 1_000),
      ],
      NOW,
    );
    expect(buckets).toHaveLength(24);
    for (let index = 1; index < buckets.length; index++) {
      expect(buckets[index]!.startMs - buckets[index - 1]!.startMs).toBe(
        HOUR_MS,
      );
    }
    const current = buckets[23]!;
    expect(current.total).toBe(3);
    expect(current.severity).toEqual({
      critical: 1,
      warning: 1,
      info: 0,
      ok: 1,
    });
    expect(current.risk).toBe(2);
    expect(current.triggerRatePct).toBeCloseTo(66.666, 2);
    expect(current.dominantSeverity).toBe("critical");
    expect(current.topCodes).toContain("429 Too Many Requests");

    const previous = buckets[22]!;
    expect(previous.severity.info).toBe(1);
    expect(previous.risk).toBe(0);
  });

  test("classifies status and filters by severity/hour", () => {
    const critical = record(1, "dead", HOUR + 5_000);
    const warning = record(2, "queued", HOUR + 5_000);
    const delivered = record(3, "delivered", HOUR + 5_000);
    expect(alertSeverity(critical)).toBe("critical");
    expect(alertSeverity(warning)).toBe("warning");
    expect(alertSeverity(delivered)).toBe("ok");
    expect(alertMatchesHourlyFilter(critical, "critical", HOUR)).toBe(true);
    expect(alertMatchesHourlyFilter(warning, "critical", HOUR)).toBe(false);
    expect(alertMatchesHourlyFilter(delivered, "ALL", HOUR + HOUR_MS)).toBe(
      false,
    );
  });

  test("round-trips severity/hour hash state", () => {
    for (const severity of [
      "ALL",
      "critical",
      "warning",
      "info",
      "ok",
    ] as const) {
      const hash = alertFilterHash(severity, severity === "ALL" ? null : HOUR);
      const parsed = parseAlertHash(hash);
      expect(parsed.severity).toBe(severity);
      expect(parsed.hourStartMs).toBe(severity === "ALL" ? null : HOUR);
    }
    expect(parseAlertHash("#/alerts/sev:bogus")).toEqual({
      severity: "ALL",
      hourStartMs: null,
    });
    expect(parseAlertHash("#risk-overview")).toEqual({
      severity: "ALL",
      hourStartMs: null,
    });
  });

  test("hash parser accepts a severity filter without an hour", () => {
    expect(parseAlertHash("#/alerts/sev:warning")).toEqual({
      severity: "warning",
      hourStartMs: null,
    });
  });
});
