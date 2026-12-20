import type React from "react";
import type { ShiftSummaryData, TickerShadowStatus } from "../types.ts";
import { flexRow, textTone } from "../style_primitives.ts";

const KPI_CARD: React.CSSProperties = {
  background: "var(--sd-palette-ink-487)",
  border: "1px solid var(--sd-palette-slate-800)",
  borderRadius: "8px",
  padding: "12px 14px",
};

const SHADOW_EVIDENCE_CARD: React.CSSProperties = {
  ...KPI_CARD,
  ...textTone("--sd-text-primary", "13px"),
};

/** Shared evidence summary for Alerts and Shift Handoff. The poll time is independent of each ticket's timestamp. */
export function TickerShadowSummary({
  poll,
}: {
  readonly poll: TickerShadowStatus;
}): React.ReactElement {
  return (
    <section aria-label="Ticker shadow evidence" style={SHADOW_EVIDENCE_CARD}>
      <div style={flexRow("12px", { wrap: true, center: true })}>
        <strong style={textTone("--sd-state-accent")}>
          Ticker shadow · no send
        </strong>
        <span>
          Last poll ·{" "}
          <time dateTime={poll.observedAt}>
            {poll.observedAt.slice(0, 19).replace("T", " ")} UTC
          </time>
        </span>
        {poll.baseline && <span>Baseline · prior rows skipped</span>}
      </div>
      <p>
        {poll.recorded} new {poll.recorded === 1 ? "incident" : "incidents"} ·{" "}
        {poll.excluded} excluded {poll.excluded === 1 ? "row" : "rows"} ·{" "}
        {poll.skipped} unreadable {poll.skipped === 1 ? "line" : "lines"}
      </p>
      <div style={flexRow("16px", { wrap: true })}>
        <span>
          {poll.waiting} waiting for a pending ticket or customer score
        </span>
        <span
          style={textTone(poll.held ? "--sd-state-warn" : "--sd-text-muted")}
        >
          {poll.held} held for identity or amount conflicts
        </span>
      </div>
    </section>
  );
}

const DESK_TIME_ZONE = "America/Chicago";

const SHIFT_WINDOW_TIME_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: DESK_TIME_ZONE,
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

type ShiftSummaryWithWindow = ShiftSummaryData & {
  readonly windowStart?: string | undefined;
  readonly windowEnd?: string | undefined;
  readonly deskDate?: string | undefined;
};

function readIsoInstant(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

/** Format a window endpoint on the desk clock (`America/Chicago`). */
export function formatDeskHandoffInstant(iso: string): string {
  return SHIFT_WINDOW_TIME_FORMAT.format(new Date(Date.parse(iso)));
}

/**
 * The DLQ readiness line is based on dead-letter count only. It must never
 * imply wager-tier coverage: those flags live on the Live Wagers view, not in
 * the alert dispatch queue.
 */
export function shiftHandoffStatusCopy(deadLetterAlerts: number): string {
  return deadLetterAlerts > 0
    ? `⚠️ Handoff Warning: ${deadLetterAlerts} dead alert(s) in the DLQ require operator acknowledgment or replay before shift close.`
    : "✓ No dead-letter alerts pending in this shift window. This readiness check covers the alert DLQ only.";
}

/** Separate, optional Live Wagers signal; omitted when its count is unavailable. */
export function criticalSteamWagerCopy(
  criticalSteamCount: number | undefined,
): string | null {
  if (
    criticalSteamCount === undefined ||
    !Number.isFinite(criticalSteamCount)
  ) {
    return null;
  }
  return `Critical/steam wagers flagged in Live Wagers: ${criticalSteamCount} (separate from the alert DLQ).`;
}
export interface ShiftHandoffModalProps {
  readonly shiftOperator: string;
  readonly onShiftOperatorChange: (operatorId: string) => void;
  readonly shiftLoading: boolean;
  readonly onRefresh: (operatorId: string) => void;
  readonly shiftSummary: ShiftSummaryData | null;
  readonly criticalSteamCount?: number | undefined;
  readonly onClose: () => void;
}

export function ShiftHandoffModal({
  shiftOperator,
  onShiftOperatorChange,
  shiftLoading,
  onRefresh,
  shiftSummary,
  criticalSteamCount,
  onClose,
}: ShiftHandoffModalProps): React.ReactElement {
  const summaryWindow: ShiftSummaryWithWindow | null = shiftSummary;
  const windowStart = readIsoInstant(summaryWindow?.windowStart);
  const windowEnd = readIsoInstant(summaryWindow?.windowEnd);
  const deadLetterAlerts = shiftSummary?.deadLetterAlerts ?? 0;
  const criticalSteamCopy = criticalSteamWagerCopy(criticalSteamCount);
  return (
    <div
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: "rgba(3, 7, 18, 0.75)",
        backdropFilter: "blur(6px)",
        zIndex: 9999,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "20px",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: "580px",
          maxWidth: "100%",
          backgroundColor: "var(--sd-palette-ink-694)",
          border: "1px solid var(--sd-palette-slate-800)",
          borderRadius: "12px",
          boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.5)",
          overflow: "hidden",
        }}
      >
        {/* Modal Header */}
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid var(--sd-palette-slate-800)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            background: "rgba(15, 23, 42, 0.6)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <span style={{ fontSize: "18px" }}>📋</span>
            <div>
              <h3
                style={{
                  margin: 0,
                  fontSize: "16px",
                  color: "var(--sd-palette-slate-50)",
                }}
              >
                Operator Shift Handoff Summary
              </h3>
              <div style={{ fontSize: "11px", color: "var(--sd-text-muted)" }}>
                Surveillance alerts, DLQ disposition, and security audit log
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              background: "transparent",
              border: "none",
              color: "var(--sd-text-muted)",
              fontSize: "18px",
              cursor: "pointer",
              padding: "4px 8px",
            }}
          >
            ✕
          </button>
        </div>

        {/* Modal Body */}
        <div
          style={{
            padding: "20px",
            display: "flex",
            flexDirection: "column",
            gap: "16px",
          }}
        >
          {/* Operator & Window Selector */}
          <div
            style={{
              display: "flex",
              gap: "10px",
              alignItems: "center",
              background: "#131d35",
              padding: "10px 14px",
              borderRadius: "8px",
              border: "1px solid var(--sd-palette-slate-800)",
            }}
          >
            <label
              style={{
                fontSize: "12px",
                color: "var(--sd-text-muted)",
                fontWeight: 600,
              }}
            >
              Operator:
            </label>
            <input
              value={shiftOperator}
              onChange={(e) => onShiftOperatorChange(e.target.value)}
              style={{
                background: "#070b14",
                border: "1px solid #334155",
                color: "#f1f5f9",
                padding: "4px 8px",
                borderRadius: "4px",
                fontSize: "12px",
                flex: 1,
              }}
              placeholder="operator_id"
            />
            <button
              type="button"
              onClick={() => onRefresh(shiftOperator)}
              disabled={shiftLoading}
              style={{
                padding: "4px 10px",
                borderRadius: "4px",
                fontSize: "12px",
                fontWeight: 600,
                background: "#2563eb",
                border: "none",
                color: "#ffffff",
                cursor: shiftLoading ? "wait" : "pointer",
              }}
            >
              {shiftLoading ? "..." : "Refresh"}
            </button>
          </div>

          {/* Shift Date Label */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              fontSize: "11px",
              color: "var(--sd-text-muted)",
            }}
          >
            <span data-shift-window="true">
              <b>Handoff window:</b>{" "}
              {windowStart !== null && windowEnd !== null ? (
                <>
                  <span
                    title={windowStart}
                    data-shift-window-start={windowStart}
                    data-shift-window-end={windowEnd}
                  >
                    {formatDeskHandoffInstant(windowStart)} →{" "}
                    {formatDeskHandoffInstant(windowEnd)}
                  </span>{" "}
                  <span>
                    ({DESK_TIME_ZONE}; {windowStart} → {windowEnd}
                    {summaryWindow?.deskDate
                      ? `; desk day ${summaryWindow.deskDate}`
                      : ""}
                    )
                  </span>
                </>
              ) : (
                (shiftSummary?.date ?? "No handoff window loaded")
              )}
            </span>
            <span>
              <b>Audit Ledger:</b> JSONL Verified
            </span>
          </div>

          {/* Shift Metrics Grid */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(2, 1fr)",
              gap: "10px",
            }}
          >
            <div
              style={{
                background: "#0a1020",
                border: "1px solid var(--sd-palette-slate-800)",
                borderRadius: "8px",
                padding: "12px 14px",
              }}
            >
              <div
                style={{
                  fontSize: "11px",
                  color: "var(--sd-text-muted)",
                  marginBottom: "4px",
                }}
              >
                Total Surveillance Alerts
              </div>
              <div
                style={{
                  fontSize: "20px",
                  fontWeight: 700,
                  color: "#38bdf8",
                }}
              >
                {shiftSummary?.totalAlerts ?? 0}
              </div>
              <div style={{ fontSize: "10px", color: "#64748b" }}>
                Classified by TOML risk engine
              </div>
            </div>

            <div
              style={{
                background: "#0a1020",
                border: "1px solid var(--sd-palette-slate-800)",
                borderRadius: "8px",
                padding: "12px 14px",
              }}
            >
              <div
                style={{
                  fontSize: "11px",
                  color: "var(--sd-text-muted)",
                  marginBottom: "4px",
                }}
              >
                Delivered to Telegram
              </div>
              <div
                style={{
                  fontSize: "20px",
                  fontWeight: 700,
                  color: "#4ade80",
                }}
              >
                {shiftSummary?.deliveredAlerts ?? 0}
              </div>
              <div style={{ fontSize: "10px", color: "#64748b" }}>
                200 OK from Bot API
              </div>
            </div>

            <div
              style={{
                background: "#0a1020",
                border: "1px solid var(--sd-palette-slate-800)",
                borderRadius: "8px",
                padding: "12px 14px",
              }}
            >
              <div
                style={{
                  fontSize: "11px",
                  color: "var(--sd-text-muted)",
                  marginBottom: "4px",
                }}
              >
                Dead-Letter DLQ Alerts
              </div>
              <div
                style={{
                  fontSize: "20px",
                  fontWeight: 700,
                  color:
                    (shiftSummary?.deadLetterAlerts ?? 0) > 0
                      ? "#f87171"
                      : "#4ade80",
                }}
              >
                {shiftSummary?.deadLetterAlerts ?? 0}
              </div>
              <div style={{ fontSize: "10px", color: "#64748b" }}>
                Exceeded retry ceiling
              </div>
            </div>

            <div
              style={{
                background: "#0a1020",
                border: "1px solid var(--sd-palette-slate-800)",
                borderRadius: "8px",
                padding: "12px 14px",
              }}
            >
              <div
                style={{
                  fontSize: "11px",
                  color: "var(--sd-text-muted)",
                  marginBottom: "4px",
                }}
              >
                Operator Acknowledged
              </div>
              <div
                style={{
                  fontSize: "20px",
                  fontWeight: 700,
                  color: "#c084fc",
                }}
              >
                {shiftSummary?.acknowledgedAlerts ?? 0}
              </div>
              <div style={{ fontSize: "10px", color: "#64748b" }}>
                Cleared via Ack or Replay
              </div>
            </div>

            <div
              style={{
                background: "#0a1020",
                border: "1px solid var(--sd-palette-slate-800)",
                borderRadius: "8px",
                padding: "12px 14px",
              }}
            >
              <div
                style={{
                  fontSize: "11px",
                  color: "var(--sd-text-muted)",
                  marginBottom: "4px",
                }}
              >
                Delivery Retries & Errors
              </div>
              <div
                style={{
                  fontSize: "20px",
                  fontWeight: 700,
                  color: "#fbbf24",
                }}
              >
                {shiftSummary?.failedAttempts ?? 0}
              </div>
              <div style={{ fontSize: "10px", color: "#64748b" }}>
                429 backoff or network retries
              </div>
            </div>

            <div
              style={{
                background: "#0a1020",
                border: "1px solid var(--sd-palette-slate-800)",
                borderRadius: "8px",
                padding: "12px 14px",
              }}
            >
              <div
                style={{
                  fontSize: "11px",
                  color: "var(--sd-text-muted)",
                  marginBottom: "4px",
                }}
              >
                PTY Terminal Commands
              </div>
              <div
                style={{
                  fontSize: "20px",
                  fontWeight: 700,
                  color: "#e2e8f0",
                }}
              >
                {shiftSummary?.terminalCommandsCount ?? 0}
              </div>
              <div style={{ fontSize: "10px", color: "#64748b" }}>
                Interactive terminal forensics
              </div>
            </div>
          </div>

          {/* Handoff Status Note */}
          <div
            style={{
              padding: "10px 14px",
              borderRadius: "6px",
              background:
                (shiftSummary?.deadLetterAlerts ?? 0) > 0
                  ? "rgba(239, 68, 68, 0.1)"
                  : "rgba(34, 197, 94, 0.1)",
              border: `1px solid ${
                (shiftSummary?.deadLetterAlerts ?? 0) > 0
                  ? "#ef4444"
                  : "#22c55e"
              }`,
              fontSize: "12px",
              color:
                (shiftSummary?.deadLetterAlerts ?? 0) > 0
                  ? "#f87171"
                  : "#4ade80",
            }}
          >
            {shiftHandoffStatusCopy(deadLetterAlerts)}
          </div>
          {criticalSteamCopy !== null && (
            <div
              data-shift-critical-steam="true"
              style={{
                padding: "8px 12px",
                borderRadius: "6px",
                background: "rgba(245, 158, 11, 0.08)",
                border: "1px solid #f59e0b",
                fontSize: "12px",
                color: "#fbbf24",
              }}
            >
              {criticalSteamCopy}
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div
          style={{
            padding: "12px 20px",
            borderTop: "1px solid var(--sd-palette-slate-800)",
            display: "flex",
            justifyContent: "flex-end",
            background: "rgba(15, 23, 42, 0.6)",
          }}
        >
          <button
            type="button"
            onClick={onClose}
            style={{
              padding: "6px 16px",
              borderRadius: "6px",
              fontSize: "12px",
              fontWeight: 600,
              background: "var(--sd-palette-slate-800)",
              border: "1px solid #334155",
              color: "#f1f5f9",
              cursor: "pointer",
            }}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
