import { resolveDaemon4020State } from "@sportsdesk-ops/contracts";
import { copyText } from "../clipboard.ts";
import type React from "react";
import { useState } from "react";
import { styles } from "../dashboard_styles.ts";
import type {
  R2PipelineApiResponse,
  R2PipelineHistoryApiResponse,
  R2SinkDetail,
  R2SinkHistory,
  R2SinkHistorySample,
} from "../types.ts";
import { formatBytesDecimal } from "../format_bytes.ts";
import {
  alignText,
  flexColumn,
  flexRow,
  hairline,
  monoText,
  plainLink,
  scrollX,
  surface,
  textTone,
  tint,
  toggleChip,
} from "../style_primitives.ts";

type SinkStateFilter = "all" | "fresh" | "stale" | "issue";
type SinkSortMode = "breach" | "newest" | "oldest" | "largest" | "key";
type SinkViewMode = "cards" | "table";

function getSinkGroup(sink: R2SinkDetail): string | null {
  const metric = sink.metrics.find(
    (m) => m.label.trim().toLowerCase() === "group",
  );
  const value = metric?.value?.trim();
  return value && value.length > 0 ? value : null;
}

function isIssueState(state: R2SinkDetail["state"]): boolean {
  return state === "missing" || state === "error";
}

function compareSinks(
  a: R2SinkDetail,
  b: R2SinkDetail,
  sortMode: SinkSortMode,
): number {
  if (sortMode === "key") return a.key.localeCompare(b.key);
  if (sortMode === "largest") {
    return (b.contentLength ?? -1) - (a.contentLength ?? -1);
  }
  if (sortMode === "newest") {
    return (a.ageSeconds ?? Number.POSITIVE_INFINITY) -
      (b.ageSeconds ?? Number.POSITIVE_INFINITY);
  }
  if (sortMode === "oldest") {
    return (b.ageSeconds ?? -1) - (a.ageSeconds ?? -1);
  }
  const breachDiff = (b.sla?.breachSeconds ?? 0) - (a.sla?.breachSeconds ?? 0);
  if (breachDiff !== 0) return breachDiff;
  return (b.ageSeconds ?? -1) - (a.ageSeconds ?? -1);
}

interface SinkGroupRollup {
  readonly group: string;
  readonly fresh: number;
  readonly total: number;
}

function collectGroupRollups(
  sinks: readonly R2SinkDetail[],
): readonly SinkGroupRollup[] {
  const counts = new Map<string, { fresh: number; total: number }>();
  for (const sink of sinks) {
    const group = getSinkGroup(sink);
    if (!group) continue;
    const prev = counts.get(group) ?? { fresh: 0, total: 0 };
    prev.total += 1;
    if (sink.state === "fresh") prev.fresh += 1;
    counts.set(group, prev);
  }
  return [...counts.entries()]
    .map(([group, stat]) => ({ group, fresh: stat.fresh, total: stat.total }))
    .sort((a, b) => a.group.localeCompare(b.group));
}

export interface R2PipelineTabPanelProps {
  readonly data: R2PipelineApiResponse | null;
  /**
   * Process-local freshness series from `/api/r2/pipeline/history`. Optional:
   * without it the cards render their SLA math but no trend block.
   */
  readonly history?: R2PipelineHistoryApiResponse | null;
  readonly historyError?: string | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRefresh: (force?: boolean) => void;
  readonly onVerifyTickets?: (dryRun?: boolean) => void;
  readonly verifyingTickets?: boolean;
  readonly verifyTicketsError?: string | null;
}

function formatAge(ageSeconds: number | null): string {
  if (ageSeconds === null || !Number.isFinite(ageSeconds)) return "—";
  if (ageSeconds < 60) return `${ageSeconds}s`;
  if (ageSeconds < 3600) return `${Math.floor(ageSeconds / 60)}m`;
  if (ageSeconds < 86400) return `${(ageSeconds / 3600).toFixed(1)}h`;
  return `${(ageSeconds / 86400).toFixed(1)}d`;
}

function formatSla(slaSeconds: number): string {
  if (slaSeconds < 3600) return `${Math.round(slaSeconds / 60)}m`;
  return `${(slaSeconds / 3600).toFixed(0)}h`;
}

/**
 * One line under the publish age: when the breach began, or how long the sink has
 * left. Text only — no numbers are derived here that the payload does not carry.
 */
function slaTimingLine(sink: R2SinkDetail): string {
  const sla = sink.sla;
  if (!sla || typeof sla.utilizationPct !== "number") return "SLA n/a";
  const pct = `${sla.utilizationPct.toLocaleString()}% of SLA`;
  if ((sla.breachSeconds ?? 0) > 0) {
    const since = sla.breachStartedAt
      ? `${sla.breachStartedAt.slice(11, 16)}Z`
      : "unknown";
    return `overdue since ${since} · ${pct}`;
  }
  if (typeof sla.remainingSeconds === "number") {
    return `renews in ${formatAge(sla.remainingSeconds)} · ${pct}`;
  }
  return pct;
}

function formatUsdCents(cents: number): string {
  const usd = cents / 100;
  return usd.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: Math.abs(usd) >= 100 ? 0 : 2,
  });
}

const SPARK_WIDTH = 150;
const SPARK_HEIGHT = 30;

/**
 * Publish-age sparkline for one sink. The dashed rule is the SLA; the solid line
 * is the recorded age on the same scale, so "above the line" is overdue. Fewer
 * than two numeric samples render nothing (a single dot is not a trend).
 */
function SlaSparkline({
  samples,
  slaSeconds,
}: {
  readonly samples: readonly R2SinkHistorySample[];
  readonly slaSeconds: number;
}): React.ReactElement | null {
  const points = samples.filter(
    (sample): sample is R2SinkHistorySample & { ageSeconds: number } =>
      sample.ageSeconds !== null && Number.isFinite(sample.ageSeconds),
  );
  if (points.length < 2) return null;
  const maxAge = Math.max(1, slaSeconds, ...points.map((p) => p.ageSeconds));
  const x = (index: number): number =>
    (index / (points.length - 1)) * SPARK_WIDTH;
  const y = (ageSeconds: number): number =>
    SPARK_HEIGHT - Math.min(1, ageSeconds / maxAge) * SPARK_HEIGHT;
  const last = points[points.length - 1]!;
  const tone =
    last.ageSeconds > slaSeconds
      ? "var(--sd-palette-red-400)"
      : "var(--sd-state-ok)";
  const polyline = points
    .map((p, i) => `${x(i).toFixed(1)},${y(p.ageSeconds).toFixed(1)}`)
    .join(" ");
  return (
    <svg
      width={SPARK_WIDTH}
      height={SPARK_HEIGHT}
      role="img"
      aria-label={`Publish age trend over ${points.length} samples, SLA ${formatSla(slaSeconds)}`}
      style={{ display: "block", overflow: "visible" }}
    >
      <line
        x1={0}
        y1={y(slaSeconds).toFixed(1)}
        x2={SPARK_WIDTH}
        y2={y(slaSeconds).toFixed(1)}
        stroke="var(--sd-state-warn)"
        strokeDasharray="3 3"
        strokeWidth={1}
      />
      <polyline points={polyline} fill="none" stroke={tone} strokeWidth={1.5} />
      <circle
        cx={x(points.length - 1)}
        cy={y(last.ageSeconds)}
        r={2.2}
        fill={tone}
      />
    </svg>
  );
}

/** Age direction between the first and last numeric sample. */
function describeSlaTrend(
  samples: readonly R2SinkHistorySample[],
): "rising" | "falling" | "steady" | null {
  const ages = samples
    .map((sample) => sample.ageSeconds)
    .filter((age): age is number => age !== null && Number.isFinite(age));
  if (ages.length < 2) return null;
  const delta = ages[ages.length - 1]! - ages[0]!;
  if (delta > 60) return "rising";
  if (delta < -60) return "falling";
  return "steady";
}

interface BlockerGroup {
  readonly key: string;
  readonly headline: string;
  readonly detail: string;
  readonly suggestedCommand: string;
  readonly sinkIds: string[];
  readonly urgentAuth: boolean;
}

function collectBlockerGroups(
  sinks: readonly R2SinkDetail[],
): readonly BlockerGroup[] {
  const groups: BlockerGroup[] = [];
  const indexByKey: Record<string, number> = Object.create(null);

  for (const sink of sinks) {
    const diag = sink.diagnostic;
    if (!diag) continue;
    const key = `${diag.blockerClass}::${diag.suggestedCommand}`;
    const existingIdx = indexByKey[key];
    if (existingIdx !== undefined) {
      groups[existingIdx]!.sinkIds.push(sink.id);
      continue;
    }
    const urgentAuth =
      diag.blockerClass === "f402_auth_expired" ||
      diag.blockerClass === "gslive_auth_expired" ||
      diag.blockerClass === "sanitization_guard";
    indexByKey[key] = groups.length;
    groups.push({
      key,
      headline: diag.headline,
      detail: diag.detail,
      suggestedCommand: diag.suggestedCommand,
      sinkIds: [sink.id],
      urgentAuth,
    });
  }
  return groups;
}

const SECTION_CARD_STYLE: React.CSSProperties = {
  borderRadius: "8px",
  padding: "14px 16px",
  backgroundColor: tint("--sd-surface-chip", 90),
  border: "1px solid var(--sd-palette-slate-700)",
  display: "flex",
  flexDirection: "column",
  gap: "12px",
};

const METRIC_BOX_STYLE: React.CSSProperties = {
  padding: "6px 8px",
  borderRadius: "5px",
  backgroundColor: tint("--sd-border-subtle", 55),
  border: `1px solid ${tint("--sd-border-emphasis", 70)}`,
};

const DAEMON_LINK_PILL_STYLE: React.CSSProperties = {
  ...styles.actionBtn,
  padding: "4px 10px",
  fontSize: "11px",
  textDecoration: "none",
  backgroundColor: tint("--sd-state-accent", 12),
  border: `1px solid ${tint("--sd-state-accent", 35)}`,
  color: "var(--sd-state-accent)",
};

function stateBadgeColors(state: R2SinkDetail["state"]): {
  readonly fg: string;
  readonly bg: string;
  readonly border: string;
  readonly label: string;
} {
  if (state === "fresh") {
    return {
      fg: "var(--sd-state-ok)",
      bg: tint("--sd-palette-green-500", 16),
      border: "var(--sd-palette-green-500)",
      label: "🟢 FRESH",
    };
  }
  if (state === "stale") {
    return {
      fg: "var(--sd-palette-amber-400)",
      bg: tint("--sd-state-warn", 16),
      border: "var(--sd-state-warn)",
      label: "🟠 STALE",
    };
  }
  if (state === "missing") {
    return {
      fg: "var(--sd-palette-red-400)",
      bg: tint("--sd-palette-red-500", 16),
      border: "var(--sd-palette-red-500)",
      label: "🔴 MISSING (404)",
    };
  }
  return {
    fg: "var(--sd-palette-red-400)",
    bg: tint("--sd-palette-red-500", 16),
    border: "var(--sd-palette-red-500)",
    label: "🔴 ERROR",
  };
}

const DANGER_PILL: React.CSSProperties = {
  padding: "3px 7px",
  borderRadius: "999px",
  fontSize: "10px",
  fontWeight: 700,
  color: "var(--sd-palette-red-300)",
  backgroundColor: tint("--sd-palette-red-500", 16),
  border: "1px solid var(--sd-palette-red-500)",
  whiteSpace: "nowrap",
};

const MONO_WRAP: React.CSSProperties = {
  color: "var(--sd-palette-slate-200)",
  fontFamily: "var(--sd-font-mono)",
  wordBreak: "break-word",
};

export function R2PipelineTabPanel({
  data,
  history = null,
  historyError = null,
  loading,
  error,
  onRefresh,
  onVerifyTickets,
  verifyingTickets = false,
  verifyTicketsError = null,
}: R2PipelineTabPanelProps): React.ReactElement {
  const [copiedCmdId, setCopiedCmdId] = useState<string | null>(null);
  const [stateFilter, setStateFilter] = useState<SinkStateFilter>("all");
  const [groupFilter, setGroupFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [sortMode, setSortMode] = useState<SinkSortMode>("breach");
  const [viewMode, setViewMode] = useState<SinkViewMode>("cards");
  const automations = data?.automations;
  const edgeInventory = data?.edgeInventory;
  const ticketVerify = automations?.ticketVerification ?? null;

  const daemon = data?.daemon4020;
  const allSinks = data?.sinks ?? [];
  const blockerGroups = collectBlockerGroups(allSinks);
  const historySeriesById = new Map<string, R2SinkHistory>();
  for (const series of history?.sinks ?? []) {
    historySeriesById.set(series.id, series);
  }
  // Worst breach first by default; the backend keeps target order for machine consumers.
  const orderedSinks = [...allSinks].sort((a, b) =>
    compareSinks(a, b, sortMode),
  );
  const breachedSinks = [...allSinks]
    .filter((sink) => (sink.sla?.breachSeconds ?? 0) > 0)
    .sort((a, b) => (b.sla?.breachSeconds ?? 0) - (a.sla?.breachSeconds ?? 0));
  const worstBreachSink = breachedSinks[0] ?? null;
  const freshSinkCount = allSinks.filter((s) => s.state === "fresh").length;
  const staleSinkCount = allSinks.filter((s) => s.state === "stale").length;
  const issueSinkCount = allSinks.filter((s) => isIssueState(s.state)).length;
  const totalBytesKnown = allSinks.reduce(
    (sum, s) =>
      typeof s.contentLength === "number" && Number.isFinite(s.contentLength)
        ? sum + s.contentLength
        : sum,
    0,
  );
  const groupRollups = collectGroupRollups(allSinks);
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleSinks = orderedSinks.filter((sink) => {
    if (stateFilter === "fresh" && sink.state !== "fresh") return false;
    if (stateFilter === "stale" && sink.state !== "stale") return false;
    if (stateFilter === "issue" && !isIssueState(sink.state)) return false;
    if (groupFilter !== "all" && getSinkGroup(sink) !== groupFilter) {
      return false;
    }
    if (normalizedQuery) {
      const grp = getSinkGroup(sink) ?? "";
      const hay = `${sink.id} ${sink.key} ${sink.label} ${grp}`.toLowerCase();
      if (!hay.includes(normalizedQuery)) return false;
    }
    return true;
  });
  const hasActiveFilter =
    stateFilter !== "all" ||
    groupFilter !== "all" ||
    normalizedQuery.length > 0 ||
    sortMode !== "breach";
  const isPrivateBucket =
    Boolean(data?.bucketPublicBase?.startsWith("r2://")) ||
    (allSinks.length > 0 && allSinks.every((s) => !s.publicUrl));
  const authWarnings: string[] = [];
  if (daemon?.auth?.f402 && daemon.auth.f402.status !== "ok") {
    authWarnings.push(`F402 auth ${daemon.auth.f402.status}`);
  }
  if (daemon?.auth?.gslive && daemon.auth.gslive.status !== "ok") {
    authWarnings.push(`GSLive auth ${daemon.auth.gslive.status}`);
  }
  const failedBridgeJobs = (automations?.bridgeJobs ?? []).filter((j) => !j.ok);
  const daemonState = resolveDaemon4020State(daemon);
  const daemonBannerColor =
    daemonState === "online"
      ? "var(--sd-state-ok)"
      : daemonState === "degraded"
        ? "var(--sd-palette-amber-400)"
        : "var(--sd-palette-amber-400)";
  const daemonBannerBorder =
    daemonState === "online"
      ? "var(--sd-palette-green-500)"
      : "var(--sd-state-warn)";
  const daemonBannerLabel =
    daemonState === "online"
      ? `● SportsDesk Daemon :4020 Online (${daemon?.latencyMs ?? 1}ms)`
      : daemonState === "degraded"
        ? `◐ SportsDesk Daemon :4020 Reachable — ${daemon?.operationalStatus === "down" ? "Auth Down" : "Degraded"} (${daemon?.latencyMs ?? 1}ms)`
        : "○ SportsDesk Daemon :4020 Offline (Standalone :4022 fallback active)";

  return (
    <div style={flexColumn("18px")}>
      {/* Top R2 Overview & Signal Honesty Note */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          padding: "12px 16px",
          borderRadius: "8px",
          backgroundColor: tint("--sd-border-subtle", 85),
          border: "1px solid var(--sd-palette-slate-700)",
        }}
      >
        <div style={flexColumn("4px")}>
          <div style={flexRow("10px", { wrap: true, center: true })}>
            <span style={textTone("--sd-palette-slate-50", "14px", 700)}>
              {isPrivateBucket
                ? "☁️ Cloudflare R2 Private Metadata Pipeline"
                : "☁️ Cloudflare R2 Public Pipeline & Rollup Dereferencer"}
            </span>
            {data && (
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: "999px",
                  fontSize: "11px",
                  fontWeight: 700,
                  color:
                    data.overallStatus === "fresh"
                      ? "var(--sd-state-ok)"
                      : data.overallStatus === "stale"
                        ? "var(--sd-palette-amber-400)"
                        : "var(--sd-palette-red-400)",
                  backgroundColor:
                    data.overallStatus === "fresh"
                      ? tint("--sd-palette-green-500", 15)
                      : tint("--sd-state-warn", 15),
                  border: `1px solid ${
                    data.overallStatus === "fresh"
                      ? "var(--sd-palette-green-500)"
                      : "var(--sd-state-warn)"
                  }`,
                }}
              >
                {data.freshCount}/{data.totalCount} Sinks Within SLA (
                {data.overallStatus.toUpperCase()})
              </span>
            )}
            {data && breachedSinks.length > 0 && (
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: "999px",
                  fontSize: "11px",
                  fontWeight: 700,
                  color: "var(--sd-palette-red-300)",
                  backgroundColor: tint("--sd-palette-red-500", 14),
                  border: "1px solid var(--sd-palette-red-500)",
                }}
              >
                ⏱ {breachedSinks.length} Overdue · Worst{" "}
                {formatAge(worstBreachSink?.sla?.breachSeconds ?? null)}
                {worstBreachSink ? ` (${worstBreachSink.label})` : ""}
              </span>
            )}
            {data && data.dataStaleKeys.length > 0 && (
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: "999px",
                  fontSize: "11px",
                  fontWeight: 700,
                  color: "var(--sd-palette-red-400)",
                  backgroundColor: tint("--sd-palette-red-500", 14),
                  border: "1px solid var(--sd-palette-red-500)",
                }}
              >
                ⚠️ {data.dataStaleKeys.length}/{data.totalCount} Data Windows
                &gt;24h
              </span>
            )}
          </div>
          <div style={textTone("--sd-text-muted", "11px")}>
            ADR #78 Signal Honesty: <b>Publish Age</b> (`Last-Modified` on{" "}
            <code>latest.json</code>) is tracked separately from{" "}
            <b>Data-Window Age</b> (covered event timestamps inside each
            rollup). Bucket:{" "}
            <code>{data?.bucketPublicBase || "unconfigured"}</code>
          </div>
        </div>
        <button
          type="button"
          style={styles.actionBtn}
          onClick={() => onRefresh(true)}
          disabled={loading}
          title={
            isPrivateBucket
              ? "Recompute publish ages against the current clock from the loaded metadata snapshot"
              : "Force a fresh R2 pipeline probe"
          }
        >
          {loading
            ? "Probing R2..."
            : isPrivateBucket
              ? "🔄 Refresh Ages"
              : "🔄 Force R2 Probe"}
        </button>
      </div>

      {error && (
        <div
          style={{
            padding: "10px 14px",
            borderRadius: "8px",
            border: "1px solid var(--sd-palette-red-500)",
            backgroundColor: tint("--sd-palette-red-500", 14),
            color: "var(--sd-palette-red-300)",
            fontSize: "12px",
          }}
        >
          ⚠️ R2 Pipeline probe error: {error}
        </div>
      )}

      {historyError && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: "8px",
            border: "1px solid var(--sd-state-warn)",
            backgroundColor: tint("--sd-state-warn", 12),
            color: "var(--sd-palette-amber-300)",
            fontSize: "11px",
          }}
        >
          ⏱ Freshness history unavailable: {historyError} — SLA breach badges
          below still come from the live probe.
        </div>
      )}

      {/* :4020 Companion Daemon Health & Quick Links */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          padding: "10px 14px",
          borderRadius: "8px",
          backgroundColor: tint("--sd-surface-chip", 90),
          border: `1px solid ${daemonBannerBorder}`,
          fontSize: "12px",
        }}
      >
        <div style={flexRow("10px", { wrap: true, center: true })}>
          <span
            style={{
              fontWeight: 700,
              color: daemonBannerColor,
            }}
          >
            {daemonBannerLabel}
          </span>
          {daemon?.reason && daemonState !== "online" && (
            <span style={textTone("--sd-text-muted")}>({daemon.reason})</span>
          )}
          {authWarnings.map((warning) => (
            <span
              key={warning}
              style={{
                padding: "1px 7px",
                borderRadius: "999px",
                fontSize: "10px",
                fontWeight: 700,
                color: "var(--sd-palette-red-300)",
                backgroundColor: tint("--sd-palette-red-500", 14),
                border: "1px solid var(--sd-palette-red-500)",
                whiteSpace: "nowrap",
              }}
            >
              {warning}
            </span>
          ))}
        </div>
        <div style={flexRow("8px", { wrap: true })}>
          <a
            href="/live-bets"
            target="_blank"
            rel="noreferrer"
            style={DAEMON_LINK_PILL_STYLE}
          >
            📈 Live Bets / Scoreboard ↗
          </a>
          <a
            href="/graph"
            target="_blank"
            rel="noreferrer"
            style={DAEMON_LINK_PILL_STYLE}
          >
            🕸️ Hierarchy Graph ↗
          </a>
          <a
            href="/status"
            target="_blank"
            rel="noreferrer"
            style={DAEMON_LINK_PILL_STYLE}
          >
            🩺 Ops Status ↗
          </a>
        </div>
      </div>

      {blockerGroups.length > 0 && (
        <div
          style={{
            ...SECTION_CARD_STYLE,
            borderColor: "var(--sd-state-warn)",
            backgroundColor: tint("--sd-palette-amber-950", 28),
          }}
        >
          <div
            style={flexRow("8px", { wrap: true, center: true, between: true })}
          >
            <span style={textTone("--sd-palette-amber-400", "13px", 700)}>
              🛠️ Pipeline Root-Cause &amp; Auth Remediation Triage (
              {blockerGroups.length} active{" "}
              {blockerGroups.length === 1 ? "blocker" : "blockers"})
            </span>
          </div>
          <div style={flexColumn("8px")}>
            {blockerGroups.map((group) => (
              <div
                key={group.key}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  flexWrap: "wrap",
                  gap: "10px",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  backgroundColor: tint("--sd-surface-chip", 78),
                  border: `1px solid ${group.urgentAuth ? "var(--sd-palette-red-500)" : "var(--sd-state-warn)"}`,
                  fontSize: "11px",
                }}
              >
                <div style={{ flex: "1 1 340px", minWidth: 0 }}>
                  <div
                    style={{
                      fontWeight: 700,
                      color: group.urgentAuth
                        ? "var(--sd-palette-red-300)"
                        : "var(--sd-palette-amber-200)",
                    }}
                  >
                    {group.headline} · Sinks: {group.sinkIds.join(", ")}
                  </div>
                  <div
                    style={{
                      color: "var(--sd-text-secondary)",
                      marginTop: "3px",
                      fontFamily: "var(--sd-font-mono)",
                      wordBreak: "break-word",
                    }}
                  >
                    {group.detail}
                  </div>
                </div>
                <button
                  type="button"
                  style={{
                    ...styles.actionBtn,
                    padding: "4px 8px",
                    fontSize: "11px",
                    fontFamily: "var(--sd-font-mono)",
                    maxWidth: "100%",
                  }}
                  onClick={() => {
                    void copyText(group.suggestedCommand);
                    setCopiedCmdId(`blocker:${group.key}`);
                    setTimeout(() => setCopiedCmdId(null), 1800);
                  }}
                >
                  {copiedCmdId === `blocker:${group.key}`
                    ? "✓ Copied Fix CLI"
                    : `📋 ${group.suggestedCommand}`}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* SLA Composition & Filter Toolbar (shown when multiple sinks exist) */}
      {allSinks.length >= 2 && (
        <div style={SECTION_CARD_STYLE}>
          <div style={flexRow("10px", { wrap: true, center: true, between: true })}>
            <div style={flexRow("8px", { wrap: true, center: true })}>
              <span style={textTone("--sd-palette-slate-50", "12px", 700)}>
                SLA Composition
              </span>
              <span style={textTone("--sd-text-muted", "11px")}>
                {visibleSinks.length}/{allSinks.length} shown
                {totalBytesKnown > 0
                  ? ` · ${formatBytesDecimal(totalBytesKnown)} total`
                  : ""}
              </span>
            </div>
            <div style={flexRow("8px", { wrap: true, center: true })}>
              <div style={flexRow("4px", { center: true })}>
                {(
                  [
                    { id: "cards", label: "▦ Cards" },
                    { id: "table", label: "☰ Table" },
                  ] as const
                ).map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    aria-pressed={viewMode === mode.id}
                    onClick={() => setViewMode(mode.id)}
                    style={{
                      ...toggleChip(viewMode === mode.id),
                      borderRadius: "6px",
                      padding: "3px 8px",
                      fontSize: "11px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                style={{
                  ...styles.actionBtn,
                  padding: "3px 8px",
                  fontSize: "11px",
                  fontFamily: "var(--sd-font-mono)",
                }}
                onClick={() => {
                  const lines = visibleSinks.map(
                    (s) =>
                      `[${s.state.toUpperCase()}] ${s.key} age=${formatAge(s.ageSeconds)} sla=${formatSla(s.slaSeconds)}${s.contentLength !== null ? ` size=${formatBytesDecimal(s.contentLength)}` : ""}`,
                  );
                  void copyText(lines.join("\n"));
                  setCopiedCmdId("summary");
                  setTimeout(() => setCopiedCmdId(null), 1800);
                }}
                title="Copy visible sink statuses to clipboard"
              >
                {copiedCmdId === "summary"
                  ? "✓ Copied Summary"
                  : `📋 Copy View (${visibleSinks.length})`}
              </button>
              <button
                type="button"
                style={{
                  ...styles.actionBtn,
                  padding: "3px 8px",
                  fontSize: "11px",
                  fontFamily: "var(--sd-font-mono)",
                }}
                onClick={() => {
                  const json = visibleSinks.map((s) => ({
                    id: s.id,
                    key: s.key,
                    group: getSinkGroup(s),
                    state: s.state,
                    ageSeconds: s.ageSeconds,
                    slaSeconds: s.slaSeconds,
                    breachSeconds: s.sla?.breachSeconds ?? null,
                    contentLength: s.contentLength,
                    lastModified: s.lastModified,
                  }));
                  void copyText(JSON.stringify(json, null, 2));
                  setCopiedCmdId("json");
                  setTimeout(() => setCopiedCmdId(null), 1800);
                }}
                title="Copy visible sink metadata as JSON"
              >
                {copiedCmdId === "json" ? "✓ Copied JSON" : "{ } Copy JSON"}
              </button>
              {hasActiveFilter && (
                <button
                  type="button"
                  style={{
                    ...styles.actionBtn,
                    padding: "3px 8px",
                    fontSize: "11px",
                  }}
                  onClick={() => {
                    setStateFilter("all");
                    setGroupFilter("all");
                    setSearchQuery("");
                    setSortMode("breach");
                  }}
                >
                  ↺ Reset
                </button>
              )}
            </div>
          </div>

          <div
            role="img"
            aria-label={`SLA breakdown: ${freshSinkCount} fresh, ${staleSinkCount} stale, ${issueSinkCount} missing or error`}
            style={{
              display: "flex",
              height: "8px",
              width: "100%",
              overflow: "hidden",
              borderRadius: "999px",
              backgroundColor: tint("--sd-palette-slate-800", 85),
              border: hairline("--sd-palette-slate-700"),
            }}
          >
            {freshSinkCount > 0 && (
              <div
                style={{
                  width: `${(freshSinkCount / allSinks.length) * 100}%`,
                  backgroundColor: "var(--sd-state-ok)",
                }}
                title={`${freshSinkCount} fresh`}
              />
            )}
            {staleSinkCount > 0 && (
              <div
                style={{
                  width: `${(staleSinkCount / allSinks.length) * 100}%`,
                  backgroundColor: "var(--sd-state-warn)",
                }}
                title={`${staleSinkCount} stale`}
              />
            )}
            {issueSinkCount > 0 && (
              <div
                style={{
                  width: `${(issueSinkCount / allSinks.length) * 100}%`,
                  backgroundColor: "var(--sd-palette-red-500)",
                }}
                title={`${issueSinkCount} missing/error`}
              />
            )}
          </div>

          <div style={flexRow("8px", { wrap: true, center: true, between: true })}>
            <div style={flexRow("6px", { wrap: true, center: true })}>
              {(
                [
                  { id: "all", label: `All (${allSinks.length})` },
                  { id: "stale", label: `Overdue (${staleSinkCount})` },
                  { id: "fresh", label: `Fresh (${freshSinkCount})` },
                  ...(issueSinkCount > 0
                    ? [
                        {
                          id: "issue" as const,
                          label: `Missing/Err (${issueSinkCount})`,
                        },
                      ]
                    : []),
                ] as const
              ).map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  aria-pressed={stateFilter === pill.id}
                  onClick={() => setStateFilter(pill.id)}
                  style={{
                    ...toggleChip(stateFilter === pill.id),
                    borderRadius: "999px",
                    padding: "3px 9px",
                    fontSize: "11px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {pill.label}
                </button>
              ))}
              {groupRollups.length >= 2 && (
                <>
                  <span style={textTone("--sd-palette-slate-600", "11px")}>
                    |
                  </span>
                  {groupRollups.map((g) => {
                    const active = groupFilter === g.group;
                    return (
                      <button
                        key={g.group}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          setGroupFilter(active ? "all" : g.group)
                        }
                        style={{
                          ...toggleChip(active),
                          borderRadius: "999px",
                          padding: "3px 9px",
                          fontSize: "11px",
                          fontWeight: 600,
                          cursor: "pointer",
                          fontFamily: "var(--sd-font-mono)",
                        }}
                        title={`Filter to ${g.group} group (${g.fresh}/${g.total} fresh)`}
                      >
                        {g.group} {g.fresh}/{g.total}
                      </button>
                    );
                  })}
                </>
              )}
            </div>

            <div style={flexRow("8px", { wrap: true, center: true })}>
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter key or label…"
                aria-label="Filter R2 sinks"
                style={{
                  ...surface("field"),
                  color: "var(--sd-text-primary)",
                  padding: "4px 8px",
                  fontSize: "11px",
                  minWidth: "170px",
                }}
              />
              <select
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SinkSortMode)}
                aria-label="Sort R2 sinks"
                style={{
                  ...surface("field"),
                  color: "var(--sd-text-primary)",
                  padding: "4px 8px",
                  fontSize: "11px",
                  cursor: "pointer",
                }}
              >
                <option value="breach">Sort: Worst SLA</option>
                <option value="newest">Sort: Newest</option>
                <option value="oldest">Sort: Oldest</option>
                <option value="largest">Sort: Largest</option>
                <option value="key">Sort: Key A–Z</option>
              </select>
            </div>
          </div>
        </div>
      )}

      {/* R2 Sink Cards */}
      {visibleSinks.length === 0 && allSinks.length > 0 ? (
        <div style={SECTION_CARD_STYLE}>
          <div style={flexRow("10px", { wrap: true, center: true, between: true })}>
            <span style={textTone("--sd-text-muted", "12px")}>
              No R2 sinks match the active filter or search query.
            </span>
            <button
              type="button"
              style={styles.actionBtn}
              onClick={() => {
                setStateFilter("all");
                setGroupFilter("all");
                setSearchQuery("");
                setSortMode("breach");
              }}
            >
              Clear filters
            </button>
          </div>
        </div>
      ) : null}
      {viewMode === "table" ? (
        <div style={{ ...styles.tableCard, ...scrollX() }}>
          <table
            style={{
              width: "100%",
              borderCollapse: "collapse",
              fontSize: "12px",
            }}
          >
            <thead>
              <tr
                style={{
                  borderBottom: hairline("--sd-palette-slate-700"),
                  backgroundColor: tint("--sd-surface-chip", 80),
                }}
              >
                <th style={{ ...styles.th, ...alignText("left") }}>State</th>
                <th style={{ ...styles.th, ...alignText("left") }}>
                  <button
                    type="button"
                    onClick={() => setSortMode("key")}
                    style={{
                      ...textTone(
                        sortMode === "key"
                          ? "--sd-state-accent"
                          : "--sd-text-muted",
                        "11px",
                        700,
                      ),
                      background: "transparent",
                      border: "none",
                      padding: 0,
                      cursor: "pointer",
                      textTransform: "uppercase",
                      letterSpacing: "0.04em",
                      fontFamily: "inherit",
                    }}
                  >
                    Sink / Key{sortMode === "key" ? " ↑" : ""}
                  </button>
                </th>
                <th style={{ ...styles.th, ...alignText("left") }}>Group</th>
                <th style={{ ...styles.th, ...alignText("right") }}>
                  <button
                    type="button"
                    onClick={() => setSortMode("largest")}
                    style={{
                      ...textTone(
                        sortMode === "largest"
                          ? "--sd-state-accent"
                          : "--sd-text-muted",
                        "11px",
                        700,
                      ),
                      background: "transparent",
                      border: "none",
                      padding: 0,
                      cursor: "pointer",
                      textTransform: "uppercase",
                      letterSpacing: "0.04em",
                      fontFamily: "inherit",
                    }}
                  >
                    Size{sortMode === "largest" ? " ↓" : ""}
                  </button>
                </th>
                <th style={{ ...styles.th, ...alignText("right") }}>
                  <button
                    type="button"
                    onClick={() =>
                      setSortMode(sortMode === "breach" ? "newest" : "breach")
                    }
                    style={{
                      ...textTone(
                        sortMode === "breach" || sortMode === "newest"
                          ? "--sd-state-accent"
                          : "--sd-text-muted",
                        "11px",
                        700,
                      ),
                      background: "transparent",
                      border: "none",
                      padding: 0,
                      cursor: "pointer",
                      textTransform: "uppercase",
                      letterSpacing: "0.04em",
                      fontFamily: "inherit",
                    }}
                  >
                    Age / SLA
                    {sortMode === "breach"
                      ? " ↓"
                      : sortMode === "newest"
                        ? " ↑"
                        : ""}
                  </button>
                </th>
                <th style={{ ...styles.th, ...alignText("left") }}>Trend</th>
                <th style={{ ...styles.th, ...alignText("left") }}>
                  Last-Modified
                </th>
                <th style={{ ...styles.th, ...alignText("right") }}>CLI</th>
              </tr>
            </thead>
            <tbody>
              {visibleSinks.map((sink) => {
                const badge = stateBadgeColors(sink.state);
                const groupName = getSinkGroup(sink);
                const series = historySeriesById.get(sink.id);
                const trend = series ? describeSlaTrend(series.samples) : null;
                return (
                  <tr
                    key={sink.id}
                    style={{
                      borderBottom: hairline("--sd-border-subtle", 70),
                    }}
                  >
                    <td style={styles.td}>
                      <span
                        style={{
                          padding: "2px 7px",
                          borderRadius: "999px",
                          fontSize: "10px",
                          fontWeight: 700,
                          color: badge.fg,
                          backgroundColor: badge.bg,
                          border: `1px solid ${badge.border}`,
                          whiteSpace: "nowrap",
                        }}
                      >
                        {badge.label}
                      </span>
                    </td>
                    <td style={styles.td}>
                      <div style={flexColumn("2px")}>
                        <span
                          style={textTone(
                            "--sd-palette-slate-50",
                            "12px",
                            600,
                          )}
                        >
                          {sink.label}
                        </span>
                        {sink.publicUrl ? (
                          <a
                            href={sink.publicUrl}
                            target="_blank"
                            rel="noreferrer"
                            style={plainLink("--sd-state-accent", "11px", 500)}
                          >
                            {sink.key} ↗
                          </a>
                        ) : (
                          <span
                            style={monoText("--sd-text-muted", "11px")}
                            title="Private bucket (r2.dev disabled)"
                          >
                            🔒 {sink.key}
                          </span>
                        )}
                      </div>
                    </td>
                    <td style={styles.td}>
                      {groupName ? (
                        <button
                          type="button"
                          onClick={() =>
                            setGroupFilter(
                              groupFilter === groupName ? "all" : groupName,
                            )
                          }
                          style={{
                            ...toggleChip(groupFilter === groupName),
                            borderRadius: "999px",
                            padding: "1px 7px",
                            fontSize: "10px",
                            fontWeight: 600,
                            fontFamily: "var(--sd-font-mono)",
                            cursor: "pointer",
                          }}
                        >
                          {groupName}
                        </button>
                      ) : (
                        <span style={textTone("--sd-text-muted", "11px")}>
                          —
                        </span>
                      )}
                    </td>
                    <td
                      style={{
                        ...styles.td,
                        ...alignText("right"),
                        ...monoText("--sd-text-primary", "11px"),
                      }}
                    >
                      {sink.contentLength !== null
                        ? formatBytesDecimal(sink.contentLength)
                        : "—"}
                    </td>
                    <td style={{ ...styles.td, ...alignText("right") }}>
                      <div style={flexColumn("2px")}>
                        <span
                          style={textTone(
                            sink.stale
                              ? "--sd-palette-amber-400"
                              : "--sd-state-ok",
                            "11px",
                            700,
                          )}
                        >
                          {formatAge(sink.ageSeconds)} /{" "}
                          {formatSla(sink.slaSeconds)}
                        </span>
                        <span style={textTone("--sd-palette-slate-500", "10px")}>
                          {slaTimingLine(sink)}
                        </span>
                      </div>
                    </td>
                    <td style={styles.td}>
                      <span style={textTone("--sd-text-muted", "11px")}>
                        {series && series.samples.length >= 2
                          ? `${trend ?? "steady"} (${series.samples.length})`
                          : series && series.samples.length === 1
                            ? "1pt"
                            : "—"}
                      </span>
                    </td>
                    <td
                      style={{
                        ...styles.td,
                        ...monoText("--sd-text-secondary", "11px"),
                        whiteSpace: "nowrap",
                      }}
                    >
                      {sink.lastModified
                        ? `${sink.lastModified.slice(0, 16)}Z`
                        : "—"}
                    </td>
                    <td style={{ ...styles.td, ...alignText("right") }}>
                      <button
                        type="button"
                        style={{
                          ...styles.actionBtn,
                          padding: "2px 7px",
                          fontSize: "10px",
                          fontFamily: "var(--sd-font-mono)",
                          whiteSpace: "nowrap",
                        }}
                        onClick={() => {
                          void copyText(sink.remediationCommand);
                          setCopiedCmdId(sink.id);
                          setTimeout(() => setCopiedCmdId(null), 1800);
                        }}
                      >
                        {copiedCmdId === sink.id
                          ? "✓ Copied"
                          : sink.remediationCommand}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(420px, 1fr))",
            gap: "16px",
          }}
        >
        {visibleSinks.map((sink) => {
          const badge = stateBadgeColors(sink.state);
          const groupName = getSinkGroup(sink);
          const series = historySeriesById.get(sink.id);
          const trend = series ? describeSlaTrend(series.samples) : null;
          return (
            <div
              key={sink.id}
              style={{
                ...styles.tableCard,
                padding: "16px",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: "10px",
                }}
              >
                <div>
                  <div style={flexRow("8px", { wrap: true, center: true })}>
                    <span style={textTone("--sd-palette-slate-50", "15px", 700)}>
                      {sink.label}
                    </span>
                    {groupName && (
                      <span
                        style={{
                          padding: "1px 6px",
                          borderRadius: "999px",
                          fontSize: "10px",
                          fontWeight: 600,
                          fontFamily: "var(--sd-font-mono)",
                          color: "var(--sd-text-secondary)",
                          backgroundColor: tint("--sd-palette-slate-700", 50),
                          border: hairline("--sd-palette-slate-600"),
                        }}
                      >
                        {groupName}
                      </span>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: "11px",
                      color: "var(--sd-text-muted)",
                      marginTop: "2px",
                    }}
                  >
                    {sink.description}
                  </div>
                </div>
                <div style={flexRow("6px", { wrap: true, center: true })}>
                  {sink.dataStale && (
                    <span style={DANGER_PILL}>⚠️ DATA &gt;24H</span>
                  )}
                  {(sink.sla?.breachSeconds ?? 0) > 0 && (
                    <span
                      style={DANGER_PILL}
                      title={`Published ${formatAge(sink.sla?.breachSeconds ?? null)} past its ${formatSla(sink.slaSeconds)} SLA`}
                    >
                      ⏱ OVERDUE {formatAge(sink.sla?.breachSeconds ?? null)}
                    </span>
                  )}
                  <span
                    style={{
                      padding: "3px 8px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 700,
                      color: badge.fg,
                      backgroundColor: badge.bg,
                      border: `1px solid ${badge.border}`,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {badge.label}
                  </span>
                </div>
              </div>

              {/* Publish Age vs Data Window Age */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                  gap: "8px",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  backgroundColor: tint("--sd-surface-chip", 70),
                  fontSize: "11px",
                }}
              >
                <div>
                  <div style={textTone("--sd-palette-slate-500")}>
                    Publish Age (SLA {formatSla(sink.slaSeconds)})
                  </div>
                  <div
                    style={{
                      fontWeight: 700,
                      color: sink.stale
                        ? "var(--sd-palette-amber-400)"
                        : "var(--sd-state-ok)",
                    }}
                  >
                    {formatAge(sink.ageSeconds)}
                  </div>
                  <div style={textTone("--sd-palette-slate-500", "10px")}>
                    {slaTimingLine(sink)}
                  </div>
                </div>
                <div>
                  <div style={textTone("--sd-palette-slate-500")}>
                    Data Window Age (#78)
                  </div>
                  <div
                    style={{
                      fontWeight: 700,
                      color: sink.dataStale
                        ? "var(--sd-palette-red-400)"
                        : "var(--sd-palette-slate-200)",
                    }}
                  >
                    {formatAge(sink.dataAgeSeconds)}
                    {sink.dataStale ? " · ⚠️ >24H" : ""}
                  </div>
                </div>
                <div>
                  <div style={textTone("--sd-palette-slate-500")}>
                    Last-Modified
                  </div>
                  <div style={textTone("--sd-text-secondary", undefined, 600)}>
                    {sink.lastModified
                      ? new Date(sink.lastModified).toISOString().slice(0, 16) +
                        "Z"
                      : "—"}
                  </div>
                </div>
              </div>

              {history &&
                series &&
                (series.samples.length >= 2 ? (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                      padding: "8px 10px",
                      borderRadius: "6px",
                      backgroundColor: tint("--sd-surface-chip", 70),
                      border: `1px solid ${tint("--sd-border-emphasis", 70)}`,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: "6px",
                        fontSize: "11px",
                      }}
                    >
                      <span style={textTone("--sd-text-muted")}>
                        Freshness Trend · process-local
                      </span>
                      <span
                        style={textTone("--sd-text-secondary", undefined, 600)}
                      >
                        {`${trend ?? "steady"} · ${series.samples.length} samples`}
                      </span>
                    </div>
                    <SlaSparkline
                      samples={series.samples}
                      slaSeconds={sink.slaSeconds}
                    />
                    <div style={textTone("--sd-palette-slate-500", "10px")}>
                      dashed line = {formatSla(sink.slaSeconds)} publish SLA
                      (above it = overdue) · oldest sample{" "}
                      {history.sampledSince
                        ? `${history.sampledSince.slice(11, 16)}Z`
                        : "—"}{" "}
                      · resets when the dashboard server restarts
                    </div>
                  </div>
                ) : (
                  <div
                    style={flexRow("8px", {
                      wrap: true,
                      center: true,
                      between: true,
                    })}
                  >
                    <span style={textTone("--sd-palette-slate-500", "10px")}>
                      Trend:{" "}
                      {series.samples.length === 1
                        ? "1 sample · awaiting 2nd probe"
                        : "no samples yet"}
                      {history.sampledSince
                        ? ` (since ${history.sampledSince.slice(11, 16)}Z)`
                        : ""}
                    </span>
                  </div>
                ))}

              {(sink.reason || sink.sha256 || sink.contentLength !== null) && (
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: "6px",
                    fontSize: "11px",
                    color: "var(--sd-text-muted)",
                  }}
                >
                  <span>{sink.reason ?? ""}</span>
                  <span style={{ fontFamily: "var(--sd-font-mono)" }}>
                    {sink.contentLength !== null
                      ? formatBytesDecimal(sink.contentLength)
                      : ""}
                    {sink.contentLength !== null && sink.sha256 ? " · " : ""}
                    {sink.sha256 ? `sha256:${sink.sha256.slice(0, 12)}` : ""}
                  </span>
                </div>
              )}

              {sink.diagnostic && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    backgroundColor: tint("--sd-palette-red-900", 22),
                    border: `1px solid ${tint("--sd-palette-red-500", 65)}`,
                    fontSize: "11px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                  }}
                >
                  <div style={textTone("--sd-palette-red-300", undefined, 700)}>
                    {sink.diagnostic.headline}
                    {sink.diagnostic.failedJobIds.length > 0
                      ? ` (${sink.diagnostic.failedJobIds.join(", ")})`
                      : ""}
                  </div>
                  <div style={MONO_WRAP}>{sink.diagnostic.detail}</div>
                </div>
              )}

              {/* Dereferenced Rollup Metrics */}
              {sink.metrics.length > 0 && (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                    gap: "8px",
                    fontSize: "12px",
                  }}
                >
                  {sink.metrics.map((m) => (
                    <div
                      key={m.label}
                      style={{
                        padding: "6px 8px",
                        borderRadius: "5px",
                        backgroundColor: tint("--sd-border-subtle", 55),
                        border: `1px solid ${tint("--sd-border-emphasis", 70)}`,
                      }}
                    >
                      <div style={textTone("--sd-text-muted", "10px")}>
                        {m.label}
                      </div>
                      <div
                        style={{
                          fontWeight: 600,
                          color: "var(--sd-text-primary)",
                          wordBreak: "break-word",
                        }}
                      >
                        {m.value}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Direct Links + CLI Remediation */}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "8px",
                  borderTop: "1px solid var(--sd-palette-slate-700)",
                  paddingTop: "10px",
                  fontSize: "11px",
                }}
              >
                <div style={flexRow("10px", { wrap: true })}>
                  {sink.publicUrl ? (
                    <a
                      href={sink.publicUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={plainLink("--sd-state-accent", undefined, 600)}
                    >
                      {sink.key} ↗
                    </a>
                  ) : (
                    <span
                      style={monoText("--sd-text-secondary", "11px")}
                      title="Private bucket (r2.dev disabled — no public object URL)"
                    >
                      🔒 {sink.key}
                    </span>
                  )}
                  {sink.resolvedRollupUrl && (
                    <a
                      href={sink.resolvedRollupUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={plainLink("--sd-state-ok", undefined, 600)}
                    >
                      {sink.resolvedRollupKey} ↗
                    </a>
                  )}
                </div>
                <button
                  type="button"
                  style={{
                    ...styles.actionBtn,
                    padding: "3px 8px",
                    fontSize: "11px",
                    fontFamily: "var(--sd-font-mono)",
                  }}
                  onClick={() => {
                    void copyText(sink.remediationCommand);
                    setCopiedCmdId(sink.id);
                    setTimeout(() => setCopiedCmdId(null), 1800);
                  }}
                  title="Copy refresh command to clipboard"
                >
                  {copiedCmdId === sink.id
                    ? "✓ Copied CLI"
                    : `📋 ${sink.remediationCommand}`}
                </button>
              </div>
            </div>
          );
        })}
        </div>
      )}

      {/* Optional Edge & Storage Inventory (non-secret metadata only) */}
      {edgeInventory && (
        <div style={SECTION_CARD_STYLE}>
          <div
            style={flexRow("10px", { wrap: true, center: true, between: true })}
          >
            <div style={flexRow("8px", { wrap: true, center: true })}>
              <span style={textTone("--sd-palette-slate-50", "13px", 700)}>
                🌐 Edge &amp; Storage Inventory
              </span>
              <span style={textTone("--sd-text-muted", "11px")}>
                {edgeInventory.buckets?.length ?? 0} buckets ·{" "}
                {edgeInventory.workers?.length ?? 0} workers ·{" "}
                {edgeInventory.pages?.length ?? 0} pages ·{" "}
                {edgeInventory.databases?.length ?? 0} D1 ·{" "}
                {edgeInventory.kvNamespaces?.length ?? 0} KV ·{" "}
                {edgeInventory.zones?.length ?? 0} zones
              </span>
            </div>
            <span style={monoText("--sd-text-muted", "10px")}>
              captured {edgeInventory.capturedAt.slice(0, 19)}Z · names &amp;
              status only
            </span>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
              gap: "10px",
            }}
          >
            {(edgeInventory.buckets?.length ?? 0) > 0 && (
              <div style={METRIC_BOX_STYLE}>
                <div style={textTone("--sd-text-muted", "10px", 700)}>
                  R2 BUCKETS ({edgeInventory.buckets!.length})
                </div>
                <div style={flexColumn("5px")}>
                  {edgeInventory.buckets!.map((b) => (
                    <div key={b.name} style={flexColumn("1px")}>
                      <div
                        style={flexRow("6px", {
                          wrap: true,
                          center: true,
                          between: true,
                        })}
                      >
                        <span style={monoText("--sd-text-primary", "11px")}>
                          {b.name}
                        </span>
                        <span style={textTone("--sd-text-muted", "10px")}>
                          {b.access === "private" ? "🔒 private" : b.access ?? "—"}
                        </span>
                      </div>
                      {(b.topPrefixes?.length ?? 0) > 0 && (
                        <div style={textTone("--sd-palette-slate-500", "10px")}>
                          {b.topPrefixes!.slice(0, 6).join(", ")}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {(edgeInventory.workers?.length ?? 0) > 0 && (
              <div style={METRIC_BOX_STYLE}>
                <div style={textTone("--sd-text-muted", "10px", 700)}>
                  WORKERS ({edgeInventory.workers!.length})
                </div>
                <div style={flexColumn("5px")}>
                  {edgeInventory.workers!.map((w) => (
                    <div
                      key={w.name}
                      style={flexRow("6px", {
                        wrap: true,
                        center: true,
                        between: true,
                      })}
                    >
                      <span style={monoText("--sd-text-primary", "11px")}>
                        {w.name}
                        {w.hasCron ? " ⏱" : ""}
                      </span>
                      <span style={textTone("--sd-text-muted", "10px")}>
                        {w.modifiedOn ? w.modifiedOn.slice(0, 10) : "—"}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {((edgeInventory.pages?.length ?? 0) > 0 ||
              (edgeInventory.databases?.length ?? 0) > 0 ||
              (edgeInventory.kvNamespaces?.length ?? 0) > 0) && (
              <div style={METRIC_BOX_STYLE}>
                <div style={textTone("--sd-text-muted", "10px", 700)}>
                  PAGES · D1 · KV
                </div>
                <div style={flexColumn("5px")}>
                  {(edgeInventory.pages ?? []).map((p) => (
                    <div
                      key={p.name}
                      style={flexRow("6px", {
                        wrap: true,
                        center: true,
                        between: true,
                      })}
                    >
                      <span style={monoText("--sd-text-primary", "11px")}>
                        {p.name}
                      </span>
                      <span
                        style={textTone(
                          p.latestDeployStatus === "success"
                            ? "--sd-state-ok"
                            : "--sd-text-muted",
                          "10px",
                        )}
                      >
                        {p.latestDeployStatus ?? "—"} ·{" "}
                        {p.latestDeployAt ? p.latestDeployAt.slice(0, 10) : "—"}
                      </span>
                    </div>
                  ))}
                  {(edgeInventory.databases ?? []).map((d) => (
                    <div
                      key={d.name}
                      style={flexRow("6px", {
                        wrap: true,
                        center: true,
                        between: true,
                      })}
                    >
                      <span style={monoText("--sd-text-primary", "11px")}>
                        D1:{d.name}
                      </span>
                      <span style={textTone("--sd-text-muted", "10px")}>
                        {d.numTables} tables
                        {typeof d.fileSize === "number"
                          ? ` · ${formatBytesDecimal(d.fileSize)}`
                          : ""}
                      </span>
                    </div>
                  ))}
                  {(edgeInventory.kvNamespaces ?? []).map((k) => (
                    <div key={k.title} style={monoText("--sd-text-secondary", "10px")}>
                      KV:{k.title}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {(edgeInventory.zones?.length ?? 0) > 0 && (
              <div style={METRIC_BOX_STYLE}>
                <div style={textTone("--sd-text-muted", "10px", 700)}>
                  ZONES ({edgeInventory.zones!.length})
                </div>
                <div style={flexColumn("5px")}>
                  {edgeInventory.zones!.map((z) => (
                    <div
                      key={z.name}
                      style={flexRow("6px", {
                        wrap: true,
                        center: true,
                        between: true,
                      })}
                    >
                      <span style={monoText("--sd-text-primary", "11px")}>
                        {z.name}
                      </span>
                      <span
                        style={textTone(
                          z.status === "active"
                            ? "--sd-state-ok"
                            : "--sd-palette-amber-400",
                          "10px",
                        )}
                      >
                        {z.status}
                        {z.plan ? ` · ${z.plan}` : ""}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* GSLive Ticket Verification & Secret Redaction Canary */}
      {(automations !== undefined || onVerifyTickets !== undefined) && (
        <div style={SECTION_CARD_STYLE}>
          <div
            style={flexRow("10px", { wrap: true, center: true, between: true })}
          >
            <div style={flexRow("8px", { wrap: true, center: true })}>
              <span style={textTone("--sd-palette-slate-50", "13px", 700)}>
                🎫 GSLive Ticket Verification &amp; #private Redaction Canary
              </span>
              {ticketVerify && (
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 700,
                    color:
                      ticketVerify.canaryPassed && ticketVerify.clientSealed
                        ? "var(--sd-state-ok)"
                        : "var(--sd-palette-red-400)",
                    backgroundColor:
                      ticketVerify.canaryPassed && ticketVerify.clientSealed
                        ? tint("--sd-palette-green-500", 14)
                        : tint("--sd-palette-red-500", 14),
                    border: `1px solid ${
                      ticketVerify.canaryPassed && ticketVerify.clientSealed
                        ? "var(--sd-palette-green-500)"
                        : "var(--sd-palette-red-500)"
                    }`,
                  }}
                >
                  {ticketVerify.canaryPassed && ticketVerify.clientSealed
                    ? `CANARY PASS · ${ticketVerify.mode.toUpperCase()}`
                    : "CANARY FAIL"}
                </span>
              )}
            </div>
            <div style={flexRow("8px", { wrap: true, center: true })}>
              {onVerifyTickets && (
                <button
                  type="button"
                  style={{
                    ...styles.actionBtn,
                    padding: "4px 10px",
                    fontSize: "11px",
                    cursor: verifyingTickets ? "wait" : "pointer",
                  }}
                  disabled={verifyingTickets}
                  onClick={() => onVerifyTickets(true)}
                >
                  {verifyingTickets ? "Verifying…" : "▶ Run Dry-Run Verify"}
                </button>
              )}
              <button
                type="button"
                style={{
                  ...styles.actionBtn,
                  padding: "4px 8px",
                  fontSize: "11px",
                  fontFamily: "var(--sd-font-mono)",
                }}
                onClick={() => {
                  void copyText("bun run verify:gslive-tickets -- --dry-run");
                  setCopiedCmdId("verify-gslive-tickets");
                  setTimeout(() => setCopiedCmdId(null), 1800);
                }}
              >
                {copiedCmdId === "verify-gslive-tickets"
                  ? "✓ Copied CLI"
                  : "📋 bun run verify:gslive-tickets -- --dry-run"}
              </button>
            </div>
          </div>

          {verifyTicketsError && (
            <div style={textTone("--sd-palette-red-400", "12px")}>
              {verifyTicketsError}
            </div>
          )}

          {ticketVerify ? (
            <>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                  gap: "8px",
                  fontSize: "12px",
                }}
              >
                <div style={METRIC_BOX_STYLE}>
                  <div style={textTone("--sd-text-muted", "10px")}>
                    Actionable / Rows
                  </div>
                  <div style={textTone("--sd-text-primary", undefined, 700)}>
                    {ticketVerify.actionableTickets} / {ticketVerify.totalRows}
                  </div>
                </div>
                <div style={METRIC_BOX_STYLE}>
                  <div style={textTone("--sd-text-muted", "10px")}>
                    Wagered / Volume
                  </div>
                  <div style={textTone("--sd-text-primary", undefined, 700)}>
                    {formatUsdCents(ticketVerify.totalWageredCents)} /{" "}
                    {formatUsdCents(ticketVerify.totalVolumeCents)}
                  </div>
                </div>
                <div style={METRIC_BOX_STYLE}>
                  <div style={textTone("--sd-text-muted", "10px")}>
                    Sentinel Noise / ΔVol
                  </div>
                  <div style={textTone("--sd-text-primary", undefined, 700)}>
                    {ticketVerify.sentinelNoiseCount} noise ·{" "}
                    {ticketVerify.volumeMismatchCount} Δ
                  </div>
                </div>
                <div style={METRIC_BOX_STYLE}>
                  <div style={textTone("--sd-text-muted", "10px")}>
                    F402 / R2 Status
                  </div>
                  <div style={textTone("--sd-text-primary", undefined, 700)}>
                    {ticketVerify.f402Status} / {ticketVerify.r2Status}
                  </div>
                </div>
                <div style={METRIC_BOX_STYLE}>
                  <div style={textTone("--sd-text-muted", "10px")}>
                    Verified At
                  </div>
                  <div style={textTone("--sd-text-secondary", undefined, 600)}>
                    {ticketVerify.verifiedAt
                      ? `${ticketVerify.verifiedAt.slice(0, 16)}Z`
                      : "—"}
                  </div>
                </div>
              </div>
              {(ticketVerify.sourcePath || ticketVerify.r2PublishedKey) && (
                <div style={monoText("--sd-text-muted", "11px")}>
                  {ticketVerify.sourcePath
                    ? `source=${ticketVerify.sourcePath}`
                    : ""}
                  {ticketVerify.sourcePath && ticketVerify.r2PublishedKey
                    ? " · "
                    : ""}
                  {ticketVerify.r2PublishedKey
                    ? `r2=${ticketVerify.r2PublishedKey}`
                    : ""}
                </div>
              )}
            </>
          ) : (
            <div style={textTone("--sd-text-muted", "12px")}>
              No verification receipt recorded yet. Run Dry-Run Verify or{" "}
              <code>bun run verify:gslive-tickets -- --dry-run</code>.
            </div>
          )}

          {ticketVerify?.error && (
            <div style={textTone("--sd-palette-amber-400", "11px")}>
              {ticketVerify.error}
              {ticketVerify.remediation ? ` — ${ticketVerify.remediation}` : ""}
            </div>
          )}
        </div>
      )}

      {/* Automations & Scheduled Jobs */}
      {automations && (
        <div style={SECTION_CARD_STYLE}>
          <div
            style={flexRow("8px", { wrap: true, center: true, between: true })}
          >
            <span style={textTone("--sd-palette-slate-50", "13px", 700)}>
              ⏱️ Scheduled Automations &amp; Bridge Rollups (
              {automations.schedules.filter((s) => s.gateReady).length}/
              {automations.schedules.length} gate-ready)
            </span>
            <span style={textTone("--sd-text-muted", "11px")}>
              Last bridge cycle:{" "}
              {automations.bridgeRollupUpdatedAt
                ? `${automations.bridgeRollupUpdatedAt.slice(0, 16)}Z`
                : "unrecorded"}
            </span>
          </div>

          {automations.bridgeJobs.length > 0 && (
            <div style={flexRow("8px", { wrap: true })}>
              {automations.bridgeJobs.map((job) => (
                <span
                  key={job.id}
                  style={{
                    padding: "3px 8px",
                    borderRadius: "6px",
                    fontSize: "11px",
                    fontWeight: 600,
                    color: job.ok
                      ? "var(--sd-state-ok)"
                      : "var(--sd-palette-red-400)",
                    backgroundColor: job.ok
                      ? tint("--sd-palette-green-500", 12)
                      : tint("--sd-palette-red-500", 12),
                    border: `1px solid ${job.ok ? "var(--sd-palette-green-500)" : "var(--sd-palette-red-500)"}`,
                  }}
                  title={job.error ?? `${job.durationMs}ms`}
                >
                  {job.ok ? "✓" : "✗"} {job.id} ({job.durationMs}ms)
                </span>
              ))}
            </div>
          )}

          {failedBridgeJobs.length > 0 && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "6px",
                padding: "8px 10px",
                borderRadius: "6px",
                backgroundColor: tint("--sd-palette-red-900", 18),
                border: `1px solid ${tint("--sd-palette-red-500", 45)}`,
                fontSize: "11px",
              }}
            >
              <div style={textTone("--sd-palette-red-300", undefined, 700)}>
                Failing Bridge Jobs ({failedBridgeJobs.length})
              </div>
              {failedBridgeJobs.map((job) => (
                <div key={job.id} style={MONO_WRAP}>
                  <span
                    style={textTone("--sd-palette-red-400", undefined, 700)}
                  >
                    ✗ {job.id}
                  </span>{" "}
                  <span style={textTone("--sd-text-muted")}>({job.label})</span>
                  : {job.error ?? `exited with failure (${job.durationMs}ms)`}
                </div>
              ))}
            </div>
          )}

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
              gap: "8px",
            }}
          >
            {automations.schedules.map((sched) => (
              <div
                key={sched.id}
                style={{
                  ...METRIC_BOX_STYLE,
                  padding: "8px 10px",
                  borderRadius: "6px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                  fontSize: "11px",
                }}
              >
                <div style={flexRow("6px", { center: true, between: true })}>
                  <span style={textTone("--sd-text-primary", undefined, 700)}>
                    {sched.name}
                  </span>
                  <span
                    style={{
                      padding: "1px 6px",
                      borderRadius: "999px",
                      fontSize: "10px",
                      fontWeight: 700,
                      color: sched.gateReady
                        ? "var(--sd-state-ok)"
                        : "var(--sd-palette-amber-400)",
                      backgroundColor: sched.gateReady
                        ? tint("--sd-palette-green-500", 12)
                        : tint("--sd-state-warn", 12),
                      border: `1px solid ${sched.gateReady ? "var(--sd-palette-green-500)" : "var(--sd-state-warn)"}`,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {sched.gateReady ? "READY" : "GATED"}
                  </span>
                </div>
                <div style={monoText("--sd-text-muted")}>
                  {sched.scheduleTime} · {sched.tz} · {sched.owner}
                </div>
                {sched.lastTriggeredAt && (
                  <div style={textTone("--sd-text-secondary")}>
                    Last run: {sched.lastTriggeredAt.slice(0, 16)}Z
                  </div>
                )}
                {sched.missingRequirements.length > 0 && (
                  <div style={textTone("--sd-palette-amber-400")}>
                    Missing: {sched.missingRequirements.join(", ")}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
