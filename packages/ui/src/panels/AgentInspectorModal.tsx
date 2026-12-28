import { AGENT_HIERARCHY_RATE_SPECS } from "@sportsdesk-ops/contracts";
import type React from "react";
import { Fragment, useEffect, useState } from "react";
import { styles } from "../dashboard_styles.ts";
import { getLocalAgentHref } from "../links.ts";
import type { AgentDetailApiResponse } from "../types.ts";
import { trackedFetch } from "../api_usage.ts";
import { flexRow, textSize, textTone, tint } from "../style_primitives.ts";

export interface AgentInspectorModalProps {
  readonly agentId: string;
  readonly onClose: () => void;
  readonly onSelectAgent: (agentId: string) => void;
  readonly onSelectCustomerById: (customerId: string) => void;
  readonly onInspectPty: (targetId: string) => void;
}

const SECTION_HEADING: React.CSSProperties = {
  margin: "0 0 8px 0",
  fontSize: "13px",
  color: "var(--sd-text-secondary)",
};

export function AgentInspectorModal({
  agentId,
  onClose,
  onSelectAgent,
  onSelectCustomerById,
  onInspectPty,
}: AgentInspectorModalProps): React.ReactElement {
  const [detail, setDetail] = useState<AgentDetailApiResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [showAllChildren, setShowAllChildren] = useState<boolean>(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setShowAllChildren(false);
    trackedFetch(`/api/agent/${encodeURIComponent(agentId)}`)
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return (await res.json()) as AgentDetailApiResponse;
      })
      .then((json) => {
        if (active) setDetail(json);
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [agentId]);

  const nonZeroRateEntries = detail?.rates
    ? AGENT_HIERARCHY_RATE_SPECS.filter(
        (spec) => (detail.rates?.[spec.key] ?? 0) > 0,
      )
    : [];

  const secondaryHeaderBtn: React.CSSProperties = {
    ...styles.actionBtn,
    padding: "5px 10px",
    fontSize: "12px",
    whiteSpace: "nowrap",
    backgroundColor: tint("--sd-palette-slate-800", 90),
    border: "1px solid var(--sd-palette-slate-600)",
    color: "var(--sd-text-primary)",
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1200,
        backgroundColor: tint("--sd-palette-slate-950", 78),
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "20px",
      }}
      onClick={onClose}
    >
      <div
        style={{
          width: "min(860px, 100%)",
          maxHeight: "88vh",
          overflowY: "auto",
          backgroundColor: "var(--sd-palette-slate-900)",
          border: "1px solid var(--sd-state-accent)",
          borderRadius: "10px",
          padding: "20px",
          color: "var(--sd-text-primary)",
          display: "flex",
          flexDirection: "column",
          gap: "16px",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexWrap: "wrap",
            borderBottom: "1px solid var(--sd-palette-slate-700)",
            paddingBottom: "12px",
          }}
        >
          <div>
            <div style={textTone("--sd-state-accent", "18px", 700)}>
              🏢 Sub-Agent Inspector: {agentId.toUpperCase()}
            </div>
            <div
              style={{
                fontSize: "12px",
                color: "var(--sd-text-muted)",
                marginTop: "2px",
              }}
            >
              Master Trunk:{" "}
              {detail?.masterAgent ? (
                <button
                  type="button"
                  onClick={() => onSelectAgent(detail.masterAgent!)}
                  style={{
                    background: "none",
                    border: "none",
                    padding: 0,
                    font: "inherit",
                    fontWeight: 700,
                    color: "var(--sd-state-accent)",
                    cursor: "pointer",
                  }}
                  title={`Inspect Master Trunk ${detail.masterAgent}`}
                >
                  {detail.masterAgent}
                </button>
              ) : (
                <b>—</b>
              )}{" "}
              · Level: <b>{detail?.level ?? "—"}</b> · Type:{" "}
              <b>
                {detail?.agentType
                  ? detail.agentTypeLabel &&
                    detail.agentTypeLabel !== detail.agentType
                    ? `${detail.agentType} (${detail.agentTypeLabel})`
                    : detail.agentType
                  : (detail?.agentTypeLabel ?? "—")}
              </b>
              {typeof detail?.seqNumber === "number" ? (
                <>
                  {" "}
                  · Seq: <b>#{detail.seqNumber}</b>
                </>
              ) : null}{" "}
              · autoExecute: false
              {detail?.provenance ? (
                <>
                  {" "}
                  ·{" "}
                  <span
                    style={{
                      color:
                        detail.provenance.kind === "live"
                          ? "var(--sd-state-ok)"
                          : "var(--sd-palette-amber-400)",
                      fontWeight: 600,
                    }}
                  >
                    [{detail.provenance.kind.toUpperCase()}]{" "}
                    {detail.provenance.label}
                  </span>
                </>
              ) : null}
            </div>
          </div>
          <div style={flexRow("8px", { center: true })}>
            <a
              href={getLocalAgentHref(agentId)}
              target="_blank"
              rel="noreferrer"
              style={{
                ...styles.actionBtn,
                padding: "5px 10px",
                fontSize: "12px",
                whiteSpace: "nowrap",
                textDecoration: "none",
                backgroundColor: tint("--sd-state-accent", 12),
                border: `1px solid ${tint("--sd-state-accent", 35)}`,
                color: "var(--sd-state-accent)",
              }}
            >
              Open Standalone /agent/{agentId.toUpperCase()} ↗
            </a>
            <button
              type="button"
              style={secondaryHeaderBtn}
              onClick={() => {
                onClose();
                onInspectPty(agentId.toUpperCase());
              }}
            >
              💻 Inspect in PTY
            </button>
            <button type="button" style={secondaryHeaderBtn} onClick={onClose}>
              ✕ Close
            </button>
          </div>
        </div>

        {loading ? (
          <div style={textTone("--sd-text-muted", "13px")}>
            Loading sub-agent hierarchy & recent activity...
          </div>
        ) : error ? (
          <div style={textTone("--sd-palette-red-300", "13px")}>
            ⚠️ Failed to load agent detail: {error}
          </div>
        ) : (
          <>
            {detail &&
              (detail.isAlias ||
                (detail.collisionAgentIds &&
                  detail.collisionAgentIds.length > 0)) && (
                <div
                  role="status"
                  style={{
                    padding: "10px 12px",
                    borderRadius: "8px",
                    backgroundColor: tint("--sd-palette-amber-500", 14),
                    border: `1px solid ${tint("--sd-palette-amber-500", 40)}`,
                    color: "var(--sd-palette-amber-400)",
                    fontSize: "12px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                  }}
                >
                  <div>
                    <b>Ambiguous Alias Node</b> — normalization merged multiple
                    raw IDs, so type/level remain intentionally untyped (
                    <code>null</code>).
                  </div>
                  {detail.collisionAgentIds &&
                  detail.collisionAgentIds.length > 0 ? (
                    <div>
                      Raw colliding IDs:{" "}
                      {detail.collisionAgentIds.map((rawId, idx) => (
                        <Fragment key={rawId}>
                          {idx > 0 ? ", " : ""}
                          <code
                            style={{
                              padding: "1px 5px",
                              borderRadius: "4px",
                              backgroundColor: tint(
                                "--sd-palette-slate-900",
                                70,
                              ),
                              color: "var(--sd-text-primary)",
                            }}
                          >
                            {rawId}
                          </code>
                        </Fragment>
                      ))}
                    </div>
                  ) : null}
                </div>
              )}

            {detail?.conduit30d && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                  gap: "10px",
                  padding: "12px",
                  borderRadius: "8px",
                  backgroundColor: tint("--sd-border-subtle", 85),
                  border: detail.conduit30d.isProxyConduit
                    ? "1px solid var(--sd-state-warn)"
                    : "1px solid var(--sd-palette-slate-700)",
                }}
              >
                <div>
                  <div style={styles.kpiLabel}>30d Handle</div>
                  <div style={textSize("16px", 700)}>
                    ${detail.conduit30d.handleUsd.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div style={styles.kpiLabel}>30d Wagers</div>
                  <div style={textSize("16px", 700)}>
                    {detail.conduit30d.wagers.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div style={styles.kpiLabel}>Top Customer Conc</div>
                  <div
                    style={{
                      fontWeight: 700,
                      fontSize: "16px",
                      color: detail.conduit30d.isProxyConduit
                        ? "var(--sd-palette-amber-400)"
                        : "var(--sd-state-ok)",
                    }}
                  >
                    {detail.conduit30d.concentrationPct.toFixed(1)}% (
                    {detail.conduit30d.topCustomer ?? "—"})
                  </div>
                </div>
              </div>
            )}

            {detail?.rates && (
              <div
                style={{
                  padding: "12px",
                  borderRadius: "8px",
                  backgroundColor: tint("--sd-border-subtle", 70),
                  border: "1px solid var(--sd-palette-slate-700)",
                }}
              >
                <div
                  style={{
                    fontSize: "12px",
                    color: "var(--sd-text-muted)",
                    marginBottom: nonZeroRateEntries.length > 0 ? "8px" : "0",
                    display: "flex",
                    justifyContent: "space-between",
                    gap: "8px",
                    flexWrap: "wrap",
                  }}
                >
                  <span>
                    Commission &amp; Product Rates (
                    {nonZeroRateEntries.length}/
                    {AGENT_HIERARCHY_RATE_SPECS.length} non-zero)
                  </span>
                  <span style={{ fontSize: "11px" }}>
                    (M) = master-scoped column
                  </span>
                </div>
                {nonZeroRateEntries.length > 0 ? (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns:
                        "repeat(auto-fit, minmax(145px, 1fr))",
                      gap: "8px",
                    }}
                  >
                    {nonZeroRateEntries.map((spec) => (
                      <div
                        key={spec.key}
                        style={{
                          padding: "6px 8px",
                          borderRadius: "6px",
                          backgroundColor: tint("--sd-state-accent", 10),
                          border: `1px solid ${tint("--sd-state-accent", 28)}`,
                        }}
                      >
                        <div
                          style={{
                            fontSize: "10px",
                            color: "var(--sd-text-muted)",
                            textTransform: "uppercase",
                            letterSpacing: "0.03em",
                          }}
                        >
                          {spec.label}
                          {spec.masterScoped ? " (M)" : ""}
                        </div>
                        <div
                          style={{
                            fontSize: "14px",
                            fontWeight: 700,
                            color: "var(--sd-state-accent)",
                          }}
                        >
                          {detail.rates?.[spec.key]}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div
                    style={{
                      ...textTone("--sd-palette-slate-500", "12px"),
                      marginTop: "4px",
                    }}
                  >
                    All {AGENT_HIERARCHY_RATE_SPECS.length} rate columns are 0.
                  </div>
                )}
              </div>
            )}

            {detail && detail.childAgents.length > 0 && (
              <div>
                <div
                  style={{
                    fontSize: "12px",
                    color: "var(--sd-text-muted)",
                    marginBottom: "6px",
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                  }}
                >
                  <span>
                    Direct Downline Sub-Agents ({detail.childAgents.length}):
                  </span>
                  {detail.childAgents.length > 24 && (
                    <button
                      type="button"
                      onClick={() => setShowAllChildren((v) => !v)}
                      style={{
                        background: "none",
                        border: "none",
                        padding: 0,
                        fontSize: "11px",
                        color: "var(--sd-state-accent)",
                        cursor: "pointer",
                        textDecoration: "underline",
                      }}
                    >
                      {showAllChildren
                        ? "Show first 24"
                        : `Show all ${detail.childAgents.length}`}
                    </button>
                  )}
                </div>
                <div style={flexRow("6px", { wrap: true })}>
                  {(showAllChildren
                    ? detail.childAgents
                    : detail.childAgents.slice(0, 24)
                  ).map((child, idx) => (
                    <Fragment key={child}>
                      {idx > 0 ? " " : null}
                      <button
                        type="button"
                        style={{
                          ...secondaryHeaderBtn,
                          padding: "3px 8px",
                          fontSize: "11px",
                        }}
                        onClick={() => onSelectAgent(child)}
                      >
                        {child}
                      </button>
                    </Fragment>
                  ))}
                </div>
              </div>
            )}

            <div>
              <h4 style={SECTION_HEADING}>
                Profiled Customers ({detail?.customers.length ?? 0})
              </h4>
              {detail && detail.customers.length > 0 ? (
                <table style={styles.table}>
                  <thead>
                    <tr>
                      <th style={styles.th}>Customer</th>
                      <th style={styles.th}>Tier</th>
                      <th style={styles.th}>Sharpness</th>
                      <th style={styles.th}>Rec Limit</th>
                      <th style={styles.th}>Hold %</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.customers.map((c) => (
                      <tr key={c.id}>
                        <td style={styles.td}>
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onSelectCustomerById(c.id);
                            }}
                            style={{
                              background: "none",
                              border: "none",
                              color: "var(--sd-state-accent)",
                              fontWeight: 700,
                              cursor: "pointer",
                              padding: 0,
                            }}
                          >
                            {c.id}
                          </button>
                        </td>
                        <td style={styles.td}>{c.tier}</td>
                        <td style={styles.td}>
                          {c.score === null ? "—" : `${c.score.toFixed(1)}/10`}
                        </td>
                        <td style={styles.td}>
                          {c.recommendedLimitUsd === null
                            ? "—"
                            : `$${c.recommendedLimitUsd.toLocaleString()}`}
                        </td>
                        <td style={styles.td}>
                          {c.holdPct === null
                            ? "—"
                            : `${c.holdPct.toFixed(1)}%`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div style={textTone("--sd-palette-slate-500", "12px")}>
                  No sharp watchlist customer rows linked directly to{" "}
                  {agentId.toUpperCase()}.
                </div>
              )}
            </div>

            <div>
              <h4 style={SECTION_HEADING}>
                Recent Bet-Ticker Wagers ({detail?.recentWagers.length ?? 0})
              </h4>
              {detail && detail.recentWagers.length > 0 ? (
                <table style={styles.table}>
                  <thead>
                    <tr>
                      <th style={styles.th}>Ticket</th>
                      <th style={styles.th}>Customer</th>
                      <th style={styles.th}>Channel</th>
                      <th style={styles.th}>Selection</th>
                      <th style={styles.th}>Risk</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.recentWagers.slice(0, 15).map((w) => (
                      <tr key={w.ticketId}>
                        <td style={styles.td}>#{w.ticketId}</td>
                        <td style={styles.td}>
                          {w.customerId && w.customerId !== "—" ? (
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                onSelectCustomerById(w.customerId);
                              }}
                              style={{
                                background: "none",
                                border: "none",
                                color: "var(--sd-state-accent)",
                                fontWeight: 600,
                                cursor: "pointer",
                                padding: 0,
                              }}
                              title={`Inspect customer ${w.customerId}`}
                            >
                              {w.customerId}
                            </button>
                          ) : (
                            w.customerId
                          )}
                        </td>
                        <td style={styles.td}>{w.writer}</td>
                        <td style={styles.td}>
                          {w.sport} · {w.selection}
                        </td>
                        <td style={styles.td}>${w.riskUsd.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div style={textTone("--sd-palette-slate-500", "12px")}>
                  No recent wagers for {agentId.toUpperCase()} in the current
                  Bet-Ticker window.
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
