/**
 * @file panels/ApiUsageCard.tsx
 * @description Session API usage meter rendered in the Risk Overview tab.
 *
 * Shows one row per normalized endpoint (method + path) with calls, outcomes,
 * average latency and the last status. Backed by `trackedFetch` in
 * `packages/ui/src/api_usage.ts`; reset only clears this browser session.
 */

import type React from "react";
import { useState } from "react";
import { resetApiUsage, useApiUsage } from "../api_usage.ts";
import { styles } from "../dashboard_styles.ts";
import { flexRow, scrollX, textTone } from "../style_primitives.ts";

const VISIBLE_ROWS = 14;

function formatMs(value: number | null): string {
  return value === null ? "—" : `${value} ms`;
}

function formatAge(lastAtMs: number | null): string {
  if (lastAtMs === null) return "—";
  const seconds = Math.max(0, Math.round((Date.now() - lastAtMs) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

function statusColor(status: number | null): string {
  if (status === null) return "var(--sd-palette-red-300)";
  if (status >= 500) return "var(--sd-palette-red-300)";
  if (status >= 400) return "var(--sd-palette-amber-400)";
  return "var(--sd-state-ok)";
}

function methodStyle(method: string): React.CSSProperties {
  const base: React.CSSProperties = {
    display: "inline-block",
    padding: "2px 6px",
    borderRadius: "4px",
    fontFamily: "var(--sd-font-mono)",
    fontSize: "10px",
    fontWeight: 700,
    letterSpacing: "0.04em",
    lineHeight: 1.2,
    border: "1px solid",
  };
  switch (method.toUpperCase()) {
    case "POST":
      return {
        ...base,
        color: "var(--sd-palette-green-300)",
        backgroundColor: "rgba(34, 197, 94, 0.12)",
        borderColor: "rgba(34, 197, 94, 0.35)",
      };
    case "PUT":
    case "PATCH":
      return {
        ...base,
        color: "var(--sd-palette-amber-400)",
        backgroundColor: "rgba(245, 158, 11, 0.12)",
        borderColor: "rgba(245, 158, 11, 0.35)",
      };
    case "DELETE":
      return {
        ...base,
        color: "var(--sd-palette-red-300)",
        backgroundColor: "rgba(239, 68, 68, 0.12)",
        borderColor: "rgba(239, 68, 68, 0.35)",
      };
    default:
      return {
        ...base,
        color: "var(--sd-palette-sky-300)",
        backgroundColor: "rgba(56, 189, 248, 0.12)",
        borderColor: "rgba(56, 189, 248, 0.35)",
      };
  }
}

function specificityLabel(spec: string): string {
  if (spec === "param") return ":param";
  if (spec === "catch-all") return "/*";
  return spec;
}

const PARAM_CHIP_STYLE: React.CSSProperties = {
  display: "inline-block",
  padding: "1px 5px",
  borderRadius: "4px",
  fontFamily: "var(--sd-font-mono)",
  fontSize: "10px",
  color: "var(--sd-palette-sky-300)",
  backgroundColor: "rgba(56, 189, 248, 0.1)",
  border: "1px solid rgba(56, 189, 248, 0.25)",
  marginRight: "4px",
  marginBottom: "2px",
};

const QUERY_CHIP_STYLE: React.CSSProperties = {
  ...PARAM_CHIP_STYLE,
  color: "var(--sd-palette-amber-300)",
  backgroundColor: "rgba(245, 158, 11, 0.1)",
  border: "1px solid rgba(245, 158, 11, 0.25)",
};

export function ApiUsageCard(): React.ReactElement {
  const usage = useApiUsage();
  const [showAll, setShowAll] = useState(false);
  const rows = showAll ? usage.rows : usage.rows.slice(0, VISIBLE_ROWS);
  const truncated = usage.rows.length > rows.length;

  return (
    <div style={styles.tableCard} data-api-usage-card="true">
      <div style={styles.tableHeader}>
        <h3 style={styles.tableTitle}>
          📡 API Usage (session)
          <span
            data-api-usage-summary="true"
            style={{
              marginLeft: "8px",
              fontSize: "11px",
              fontWeight: 400,
              color: "var(--sd-palette-slate-500)",
            }}
          >
            {usage.calls} calls
            {usage.coalesced > 0
              ? ` · ${usage.calls - usage.coalesced} network · ${usage.coalesced} coalesced`
              : ""}
            {" · "}
            {usage.ok} ok · {usage.failed} failed{" · "}
            avg {formatMs(usage.avgMs)}
            {usage.pending > 0 ? ` · ${usage.pending} pending` : ""}
          </span>
        </h3>
        <div style={flexRow("8px", { center: true })}>
          <span style={styles.kpiSub}>
            Bun.serve route order · param names only · no values or customer ids
          </span>
          <button
            type="button"
            data-api-usage-reset="true"
            onClick={() => {
              resetApiUsage();
              setShowAll(false);
            }}
            disabled={usage.calls === 0}
            style={{
              padding: "3px 9px",
              borderRadius: "6px",
              fontSize: "11px",
              fontWeight: 600,
              appearance: "none",
              backgroundColor: "var(--sd-palette-slate-800)",
              border: "1px solid var(--sd-palette-slate-700)",
              color:
                usage.calls === 0
                  ? "var(--sd-palette-slate-600)"
                  : "var(--sd-palette-slate-200)",
              cursor: usage.calls === 0 ? "default" : "pointer",
            }}
          >
            Reset meter
          </button>
        </div>
      </div>

      {usage.rows.length === 0 ? (
        <div
          data-api-usage-empty="true"
          style={{
            padding: "18px 14px",
            color: "var(--sd-text-muted)",
            fontSize: "12px",
          }}
        >
          No API calls recorded this session. Dashboard reads are tracked as
          they happen.
        </div>
      ) : (
        <>
          <div style={scrollX()}>
            <table style={styles.table}>
              <thead>
                <tr>
                  <th scope="col" style={styles.th}>
                    Method
                  </th>
                  <th scope="col" style={styles.th}>
                    Endpoint
                  </th>
                  <th scope="col" style={styles.th}>
                    Params
                  </th>
                  <th scope="col" style={styles.th}>
                    Calls
                  </th>
                  <th scope="col" style={styles.th}>
                    OK
                  </th>
                  <th scope="col" style={styles.th}>
                    Err
                  </th>
                  <th scope="col" style={styles.th}>
                    Avg
                  </th>
                  <th scope="col" style={styles.th}>
                    Last
                  </th>
                  <th scope="col" style={styles.th}>
                    Status
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const hasParams =
                    row.routeParams.length > 0 ||
                    row.queryParamNames.length > 0;
                  return (
                    <tr key={row.key} data-api-usage-row={row.key}>
                      <td style={styles.td}>
                        <span
                          data-api-usage-method={row.method}
                          style={methodStyle(row.method)}
                        >
                          {row.method}
                        </span>
                      </td>
                      <td style={styles.td}>
                        <code
                          data-api-usage-endpoint={row.path}
                          style={textTone("--sd-text-secondary", "11px")}
                        >
                          {row.path}
                        </code>
                        {row.specificity !== "static" ? (
                          <span
                            title={`Bun.serve route specificity: ${row.specificity}`}
                            style={{
                              marginLeft: "6px",
                              fontSize: "9px",
                              fontFamily: "var(--sd-font-mono)",
                              color: "var(--sd-text-muted)",
                              border: "1px solid var(--sd-palette-slate-700)",
                              borderRadius: "3px",
                              padding: "0 4px",
                            }}
                          >
                            {specificityLabel(row.specificity)}
                          </span>
                        ) : null}
                      </td>
                      <td style={styles.td} data-api-usage-params="true">
                        {hasParams ? (
                          <div style={{ display: "flex", flexWrap: "wrap" }}>
                            {row.routeParams.map((p) => (
                              <span
                                key={`r:${p}`}
                                title="Path parameter (value omitted)"
                                style={PARAM_CHIP_STYLE}
                              >
                                {p}
                              </span>
                            ))}
                            {row.queryParamNames.map((q) => (
                              <span
                                key={`q:${q}`}
                                title="Query parameter key (value omitted)"
                                style={QUERY_CHIP_STYLE}
                              >
                                ?{q}
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span style={textTone("--sd-text-muted", "11px")}>
                            —
                          </span>
                        )}
                      </td>
                      <td style={styles.td}>
                        {row.calls}
                        {row.coalesced > 0 ? (
                          <div style={styles.custSub}>
                            {row.coalesced} coalesced
                          </div>
                        ) : null}
                      </td>
                      <td
                        style={{
                          ...styles.td,
                          color: "var(--sd-palette-green-300)",
                        }}
                      >
                        {row.ok}
                      </td>
                      <td
                        style={{
                          ...styles.td,
                          color:
                            row.failed > 0
                              ? "var(--sd-palette-red-300)"
                              : "var(--sd-palette-slate-500)",
                        }}
                      >
                        {row.failed}
                      </td>
                      <td style={styles.td}>{formatMs(row.avgMs)}</td>
                      <td style={styles.td}>
                        {formatMs(row.lastMs)}
                        <div style={styles.custSub}>
                          {formatAge(row.lastAtMs)}
                        </div>
                      </td>
                      <td
                        style={{
                          ...styles.td,
                          fontFamily: "var(--sd-font-mono)",
                          fontWeight: 700,
                          color:
                            row.lastStatus !== null
                              ? statusColor(row.lastStatus)
                              : row.pending > 0
                                ? "var(--sd-text-muted)"
                                : "var(--sd-palette-red-300)",
                        }}
                      >
                        {row.lastStatus ?? (row.pending > 0 ? "…" : "ERR")}
                        {row.pending > 0 && row.lastStatus !== null
                          ? " · …"
                          : ""}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {truncated || showAll ? (
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "8px 14px",
                borderTop: "1px solid var(--sd-palette-slate-800)",
                fontSize: "11px",
                color: "var(--sd-text-muted)",
              }}
            >
              <span>
                Showing {rows.length} of {usage.rows.length} endpoints
              </span>
              <button
                type="button"
                data-api-usage-show-all={showAll ? "collapse" : "expand"}
                onClick={() => setShowAll((prev) => !prev)}
                style={{
                  ...styles.actionBtn,
                  padding: "3px 9px",
                  fontSize: "11px",
                }}
              >
                {showAll
                  ? `Show top ${VISIBLE_ROWS}`
                  : `Show all ${usage.rows.length}`}
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
