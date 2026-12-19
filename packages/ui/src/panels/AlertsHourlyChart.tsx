/**
 * Zero-dependency 24-hour alert trigger-rate chart.
 * SVG columns, stepped area, threshold line, and keyboard/touch hit targets.
 */

import React, { useMemo, useState } from "react";

import type { DashboardAlertRecord } from "../types.ts";
import {
  buildAlertHourlyBuckets,
  type AlertHourlyBucket,
  type AlertSeverity,
  type AlertSeverityFilter,
} from "./alerts_hourly.ts";

export interface AlertsHourlyChartProps {
  readonly records: readonly DashboardAlertRecord[];
  readonly nowMs: number;
  readonly thresholdPct: number;
  readonly selectedSeverity: AlertSeverityFilter;
  readonly selectedHourStart: number | null;
  readonly onSelect: (severity: AlertSeverity, hourStartMs: number) => void;
  readonly onClear: () => void;
}

const WIDTH = 720;
const HEIGHT = 220;
const PAD_L = 38;
const PAD_R = 10;
const PAD_T = 18;
const PAD_B = 30;
const PLOT_W = WIDTH - PAD_L - PAD_R;
const PLOT_H = HEIGHT - PAD_T - PAD_B;
const COL_W = PLOT_W / 24;

const SEVERITY_COLOR: Readonly<Record<AlertSeverity, string>> = {
  critical: "var(--sd-tier-alert)",
  warning: "var(--sd-tier-steam)",
  info: "var(--sd-tier-rec-bias)",
  ok: "var(--sd-tier-gateway)",
};

function rate(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function yOf(value: number): number {
  return PAD_T + PLOT_H - (rate(value) / 100) * PLOT_H;
}

function xOf(index: number): number {
  return PAD_L + index * COL_W;
}

function popoverLeft(index: number): string {
  const center = ((xOf(index) + COL_W / 2) / WIDTH) * 100;
  return Math.max(8, Math.min(92, center)) + "%";
}

function description(bucket: AlertHourlyBucket): string {
  return (
    bucket.label +
    ": " +
    bucket.total +
    " alerts, " +
    bucket.triggerRatePct.toFixed(1) +
    "% risk trigger rate"
  );
}

export function AlertsHourlyChart({
  records,
  nowMs,
  thresholdPct,
  selectedSeverity,
  selectedHourStart,
  onSelect,
  onClear,
}: AlertsHourlyChartProps): React.ReactElement {
  const buckets = useMemo(
    () => buildAlertHourlyBuckets(records, nowMs),
    [records, nowMs],
  );
  const [active, setActive] = useState<number | null>(null);
  const activeBucket = active === null ? null : (buckets[active] ?? null);

  let area = "M " + PAD_L + " " + (PAD_T + PLOT_H);
  for (let index = 0; index < buckets.length; index++) {
    const bucket = buckets[index];
    if (bucket === undefined) continue;
    const left = xOf(index);
    const right = left + COL_W;
    const y = yOf(bucket.triggerRatePct);
    area += " L " + left.toFixed(2) + " " + y.toFixed(2);
    area += " L " + right.toFixed(2) + " " + y.toFixed(2);
  }
  area += " L " + (PAD_L + PLOT_W) + " " + (PAD_T + PLOT_H) + " Z";

  const threshold = rate(thresholdPct);
  const thresholdY = yOf(threshold);
  const filterActive = selectedSeverity !== "ALL" || selectedHourStart !== null;

  return (
    <section
      data-alert-hourly-chart="true"
      style={{
        position: "relative",
        minWidth: 0,
        width: "100%",
        padding: "14px 16px 10px",
        borderRadius: "10px",
        border: "1px solid var(--sd-surface-border)",
        background: "var(--sd-surface-card)",
        color: "var(--sd-text-primary)",
        overflow: "hidden",
      }}
    >
      <style>{`
        .alert-hour-hit { outline: none; }
        .alert-hour-hit:focus { stroke: var(--sd-focus-ring); stroke-width: 2; }
      `}</style>
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          gap: "10px",
          flexWrap: "wrap",
        }}
      >
        <strong style={{ fontSize: "13px" }}>Alert trigger rate</strong>
        <span style={{ fontSize: "11px", color: "var(--sd-text-muted)" }}>
          last 24 hours | dashed line = configured {threshold.toFixed(1)}%
          threshold
        </span>
        {filterActive ? (
          <button
            type="button"
            data-alert-hourly-clear="true"
            onClick={() => {
              setActive(null);
              onClear();
            }}
            style={{
              marginLeft: "auto",
              padding: "3px 8px",
              borderRadius: "999px",
              border: "1px solid var(--sd-surface-border)",
              background: "var(--sd-surface-elevated)",
              color: "var(--sd-text-secondary)",
              fontSize: "11px",
              cursor: "pointer",
            }}
          >
            Clear filter
          </button>
        ) : null}
      </div>

      <svg
        viewBox={"0 0 " + WIDTH + " " + HEIGHT}
        preserveAspectRatio="none"
        role="img"
        aria-label="Alert trigger rate over the last 24 hours"
        style={{
          width: "100%",
          height: "auto",
          aspectRatio: "720 / 220",
          display: "block",
        }}
      >
        {[0, 25, 50, 75, 100].map((tick) => (
          <g key={tick}>
            <line
              x1={PAD_L}
              y1={yOf(tick)}
              x2={PAD_L + PLOT_W}
              y2={yOf(tick)}
              stroke="var(--sd-surface-border)"
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
            />
            <text
              x={PAD_L - 6}
              y={yOf(tick) + 3}
              textAnchor="end"
              fill="var(--sd-text-muted)"
              fontSize="9"
            >
              {tick}%
            </text>
          </g>
        ))}

        <path
          d={area}
          fill="var(--sd-surface-hover)"
          opacity="0.55"
          stroke="var(--sd-tier-rec-bias)"
          strokeWidth="1.4"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />

        <g>
          <line
            x1={PAD_L}
            y1={thresholdY}
            x2={PAD_L + PLOT_W}
            y2={thresholdY}
            stroke="var(--sd-tier-steam)"
            strokeWidth="1"
            strokeDasharray="4 4"
            vectorEffect="non-scaling-stroke"
          />
          <text
            x={PAD_L + PLOT_W - 2}
            y={thresholdY - 4}
            textAnchor="end"
            fill="var(--sd-tier-steam)"
            fontSize="9"
          >
            config {threshold.toFixed(1)}%
          </text>
        </g>

        {buckets.map((bucket, index) => {
          const y = yOf(bucket.triggerRatePct);
          const height = Math.max(0, PAD_T + PLOT_H - y);
          return (
            <rect
              key={bucket.startMs}
              x={xOf(index) + 1}
              y={y}
              width={Math.max(1, COL_W - 2)}
              height={height}
              fill={SEVERITY_COLOR[bucket.dominantSeverity]}
              opacity={bucket.total === 0 ? 0 : 0.82}
              rx="1"
            />
          );
        })}

        {buckets.map((bucket, index) => (
          <rect
            key={"hit-" + bucket.startMs}
            className="alert-hour-hit"
            x={xOf(index)}
            y={PAD_T}
            width={COL_W}
            height={PLOT_H}
            fill="transparent"
            tabIndex={0}
            role="button"
            aria-label={description(bucket)}
            aria-pressed={selectedHourStart === bucket.startMs}
            onMouseEnter={() => setActive(index)}
            onMouseLeave={() => setActive(null)}
            onFocus={() => setActive(index)}
            onBlur={() => setActive(null)}
            onClick={() => {
              if (bucket.total > 0)
                onSelect(bucket.dominantSeverity, bucket.startMs);
            }}
            onKeyDown={(event) => {
              if (
                (event.key === "Enter" || event.key === " ") &&
                bucket.total > 0
              ) {
                event.preventDefault();
                onSelect(bucket.dominantSeverity, bucket.startMs);
              }
            }}
            stroke={
              selectedHourStart === bucket.startMs
                ? "var(--sd-focus-ring)"
                : "transparent"
            }
            strokeWidth={selectedHourStart === bucket.startMs ? 1.5 : 0}
            vectorEffect="non-scaling-stroke"
          />
        ))}

        {buckets.map((bucket, index) =>
          index % 4 === 0 ? (
            <text
              key={"tick-" + bucket.startMs}
              x={xOf(index) + COL_W / 2}
              y={HEIGHT - 8}
              textAnchor="middle"
              fill="var(--sd-text-muted)"
              fontSize="9"
            >
              {bucket.label.slice(0, 2)}
            </text>
          ) : null,
        )}
      </svg>

      {activeBucket !== null ? (
        <div
          role="status"
          style={{
            position: "absolute",
            left: popoverLeft(active ?? 0),
            top: "40px",
            transform: "translateX(-50%)",
            width: "min(250px, calc(100vw - 40px))",
            padding: "8px 10px",
            borderRadius: "8px",
            border: "1px solid var(--sd-surface-border)",
            background: "var(--sd-surface-elevated)",
            color: "var(--sd-text-primary)",
            boxShadow: "0 8px 24px var(--sd-surface-bg)",
            fontSize: "11px",
            pointerEvents: "none",
          }}
        >
          <div style={{ fontWeight: 700 }}>{activeBucket.label}</div>
          <div style={{ color: "var(--sd-text-muted)", marginTop: "2px" }}>
            {activeBucket.total} alerts |{" "}
            {activeBucket.triggerRatePct.toFixed(1)}% risk
          </div>
          <div style={{ marginTop: "4px" }}>
            critical {activeBucket.severity.critical} | warning{" "}
            {activeBucket.severity.warning} | info {activeBucket.severity.info}{" "}
            | ok {activeBucket.severity.ok}
          </div>
          {activeBucket.topCodes.length > 0 ? (
            <div style={{ marginTop: "4px", color: "var(--sd-tier-alert)" }}>
              {activeBucket.topCodes.join(" | ")}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
