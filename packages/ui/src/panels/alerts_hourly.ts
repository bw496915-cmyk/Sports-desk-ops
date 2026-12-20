/**
 * Pure hourly alert aggregation and hash-filter helpers.
 * Browser-safe: no DOM access, no charting dependency.
 */

import type { DashboardAlertRecord } from "../types.ts";

export const HOUR_MS = 3_600_000;
export const ALERT_HOURS = 24;

export type AlertSeverity = "critical" | "warning" | "info" | "ok";
export type AlertSeverityFilter = "ALL" | AlertSeverity;

export interface AlertSeverityCounts {
  readonly critical: number;
  readonly warning: number;
  readonly info: number;
  readonly ok: number;
}

export interface AlertHourlyBucket {
  readonly startMs: number;
  readonly endMs: number;
  readonly label: string;
  readonly total: number;
  readonly risk: number;
  readonly triggerRatePct: number;
  readonly severity: AlertSeverityCounts;
  readonly dominantSeverity: AlertSeverity;
  readonly topCodes: readonly string[];
}

export interface AlertHashFilter {
  readonly severity: AlertSeverityFilter;
  readonly hourStartMs: number | null;
}

const SEVERITY_ORDER: readonly AlertSeverity[] = [
  "critical",
  "warning",
  "info",
  "ok",
];

export function alertSeverity(alert: DashboardAlertRecord): AlertSeverity {
  switch (alert.status) {
    case "dead":
      return "critical";
    case "queued":
      return "warning";
    case "acknowledged":
      return "info";
    case "delivered":
      return "ok";
    case "shadow":
      // Intentionally suppressed (no-send evidence): handled, no action needed.
      return "ok";
  }
}

function anomalyCode(alert: DashboardAlertRecord): string | null {
  const error = alert.finalError?.trim();
  if (error) return error.replace(/\s+/g, " ").slice(0, 48);
  const directive = alert.payload.directive?.trim();
  if (directive) return directive.replace(/\s+/g, " ").slice(0, 48);
  return alert.tier || null;
}

function hourLabel(startMs: number): string {
  const start = new Date(startMs);
  const end = new Date(startMs + HOUR_MS);
  const format = (date: Date): string =>
    String(date.getHours()).padStart(2, "0") + ":00";
  return format(start) + "-" + format(end);
}

function dominantSeverity(counts: AlertSeverityCounts): AlertSeverity {
  let winner: AlertSeverity = "ok";
  let best = -1;
  for (const severity of SEVERITY_ORDER) {
    if (counts[severity] > best) {
      winner = severity;
      best = counts[severity];
    }
  }
  return winner;
}

/** Build contiguous hourly buckets ending at the current hour. */
export function buildAlertHourlyBuckets(
  alerts: readonly DashboardAlertRecord[],
  nowMs = Date.now(),
  hours = ALERT_HOURS,
): readonly AlertHourlyBucket[] {
  const count = Math.max(1, Math.trunc(hours));
  const currentHour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const start = currentHour - (count - 1) * HOUR_MS;
  const buckets = Array.from({ length: count }, (_, index) => {
    const startMs = start + index * HOUR_MS;
    return {
      startMs,
      endMs: startMs + HOUR_MS,
      label: hourLabel(startMs),
      total: 0,
      risk: 0,
      triggerRatePct: 0,
      severity: { critical: 0, warning: 0, info: 0, ok: 0 },
      dominantSeverity: "ok" as AlertSeverity,
      codes: new Map<string, number>(),
    };
  });

  for (const alert of alerts) {
    const created = Date.parse(alert.createdAt);
    if (!Number.isFinite(created)) continue;
    const index = Math.floor((created - start) / HOUR_MS);
    if (index < 0 || index >= count) continue;
    const bucket = buckets[index];
    if (bucket === undefined) continue;
    bucket.total += 1;
    const severity = alertSeverity(alert);
    bucket.severity[severity] += 1;
    if (severity === "critical" || severity === "warning") bucket.risk += 1;
    const code = anomalyCode(alert);
    if (code !== null)
      bucket.codes.set(code, (bucket.codes.get(code) ?? 0) + 1);
  }

  return buckets.map((bucket) => {
    const triggerRatePct =
      bucket.total === 0 ? 0 : (bucket.risk / bucket.total) * 100;
    const topCodes = [...bucket.codes.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([code]) => code);
    return {
      startMs: bucket.startMs,
      endMs: bucket.endMs,
      label: bucket.label,
      total: bucket.total,
      risk: bucket.risk,
      triggerRatePct,
      severity: bucket.severity,
      dominantSeverity: dominantSeverity(bucket.severity),
      topCodes,
    };
  });
}

const SEVERITY_SET = new Set<string>(SEVERITY_ORDER);

export function parseAlertHash(hash: string): AlertHashFilter {
  const normalized = hash.replace(/^#?\/?/, "");
  if (!normalized.toLowerCase().startsWith("alerts")) {
    return { severity: "ALL", hourStartMs: null };
  }
  const severityMatch = /(?:^|\/)sev:([a-z]+)/i.exec(normalized);
  const hourMatch = /(?:^|\/)hour:(\d+)/i.exec(normalized);
  const rawSeverity = severityMatch?.[1]?.toLowerCase() ?? "";
  const severity =
    rawSeverity === "all" || rawSeverity === ""
      ? "ALL"
      : SEVERITY_SET.has(rawSeverity)
        ? (rawSeverity as AlertSeverity)
        : "ALL";
  const hour = hourMatch === null ? Number.NaN : Number(hourMatch[1]);
  return {
    severity,
    hourStartMs: Number.isFinite(hour) ? hour * HOUR_MS : null,
  };
}

export function alertFilterHash(
  severity: AlertSeverityFilter,
  hourStartMs: number | null,
): string {
  const parts = ["alerts"];
  if (severity !== "ALL") parts.push("sev:" + severity);
  if (hourStartMs !== null)
    parts.push("hour:" + Math.floor(hourStartMs / HOUR_MS));
  return "#/" + parts.join("/");
}

export function alertMatchesHourlyFilter(
  alert: DashboardAlertRecord,
  severity: AlertSeverityFilter,
  hourStartMs: number | null,
): boolean {
  if (severity !== "ALL" && alertSeverity(alert) !== severity) return false;
  if (hourStartMs === null) return true;
  const created = Date.parse(alert.createdAt);
  return (
    Number.isFinite(created) &&
    created >= hourStartMs &&
    created < hourStartMs + HOUR_MS
  );
}
