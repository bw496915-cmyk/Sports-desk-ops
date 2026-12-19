import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { DASHBOARD_META } from "../packages/ui/src/config/dashboard.ts";
import {
  ShiftHandoffModal,
  criticalSteamWagerCopy,
  formatDeskHandoffInstant,
  shiftHandoffStatusCopy,
} from "../packages/ui/src/panels/ShiftHandoffModal.tsx";
import {
  formatPtyEngineReadyLabel,
  readBunVersionFromHealth,
} from "../packages/ui/src/panels/TerminalTabPanel.tsx";
import type { ShiftSummaryData } from "../packages/ui/src/types.ts";

type WindowedShiftSummary = ShiftSummaryData & {
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly deskDate: string;
};

const SHIFT: WindowedShiftSummary = {
  date: "2026-12-16",
  deskDate: "2026-12-17",
  windowStart: "2026-12-16T21:19:56.000Z",
  windowEnd: "2026-12-17T21:19:56.000Z",
  operatorId: "operator",
  totalAlerts: 0,
  deliveredAlerts: 0,
  failedAttempts: 0,
  deadLetterAlerts: 0,
  acknowledgedAlerts: 0,
  terminalCommandsCount: 0,
  loginEventsCount: 0,
};

function renderModal(
  summary: WindowedShiftSummary,
  criticalSteamCount?: number,
): string {
  const noop = () => {};
  return renderToStaticMarkup(
    React.createElement(ShiftHandoffModal, {
      shiftOperator: "operator",
      onShiftOperatorChange: noop,
      shiftLoading: false,
      onRefresh: noop,
      shiftSummary: summary,
      ...(criticalSteamCount === undefined ? {} : { criticalSteamCount }),
      onClose: noop,
    }),
  );
}

describe("shift handoff state copy (ISS-12)", () => {
  test("shows both ends of the window and the Chicago desk day", () => {
    const html = renderModal(SHIFT);
    expect(html).toContain("Handoff window:");
    expect(html).toContain(SHIFT.windowStart);
    expect(html).toContain(SHIFT.windowEnd);
    expect(html).toContain("America/Chicago");
    expect(html).toContain("desk day 2026-12-17");
    expect(html).toContain("Dec 16, 2026");
    expect(html).toContain("Dec 17, 2026");
    expect(html).not.toContain("Rolling\n24h & Shift Span");
  });

  test("READY copy is DLQ-only and does not claim critical/steam wagers are accounted for", () => {
    const html = renderModal(SHIFT, 9);
    expect(html).toContain("No dead-letter alerts pending");
    expect(html).not.toContain("All critical and steam wagers accounted for");
    expect(html).toContain("Critical/steam wagers flagged in Live Wagers: 9");
    expect(html).toContain("separate from the alert DLQ");
  });

  test("warns on dead-letter alerts and omits an unavailable critical/steam count", () => {
    const html = renderModal({ ...SHIFT, deadLetterAlerts: 2 });
    expect(html).toContain("2 dead alert(s) in the DLQ");
    expect(html).not.toContain("No dead-letter alerts pending");
    expect(html).not.toContain("data-shift-critical-steam");
  });

  test("status helpers keep the DLQ readiness claim separate from wager-tier flags", () => {
    expect(shiftHandoffStatusCopy(0)).toContain("DLQ only");
    expect(shiftHandoffStatusCopy(0)).not.toMatch(/critical|steam/i);
    expect(criticalSteamWagerCopy(undefined)).toBeNull();
    expect(criticalSteamWagerCopy(9)).toContain("Live Wagers");
  });

  test("formats desk instants in America/Chicago across the UTC midnight boundary", () => {
    // 2026-12-17T05:30Z is 2026-12-16 23:30 CST on the desk clock.
    const winter = formatDeskHandoffInstant("2026-12-17T05:30:00.000Z");
    expect(winter).toContain("Dec 16, 2026");
    expect(winter).toContain("CST");
    expect(winter).not.toContain("Dec 17");
    // 2026-07-01T04:30Z is 2026-06-30 23:30 CDT.
    const summer = formatDeskHandoffInstant("2026-07-01T04:30:00.000Z");
    expect(summer).toContain("Jun 30, 2026");
    expect(summer).toContain("CDT");
  });
});

describe("PTY engine Bun version label (ISS-13)", () => {
  test("uses the runtime-reported bunVersion from /health", () => {
    expect(readBunVersionFromHealth({ bunVersion: "1.4.5" })).toBe("1.4.5");
    expect(readBunVersionFromHealth(null)).toBeNull();
    expect(readBunVersionFromHealth({ bunVersion: 145 })).toBeNull();
    expect(formatPtyEngineReadyLabel("1.4.5")).toBe(
      "● PTY Engine Ready (Bun v1.4.5)",
    );
    expect(formatPtyEngineReadyLabel(null)).not.toContain("1.4.4");
  });

  test("no hard-coded Bun v1.4.4 literal remains in the PTY label source", () => {
    const source = readFileSync(
      new URL(
        "../packages/ui/src/panels/TerminalTabPanel.tsx",
        import.meta.url,
      ),
      "utf8",
    );
    expect(source).not.toContain("Bun v1.4.4");
    expect(source).toContain("DASHBOARD_API.health");
    expect(source).toContain("bunVersion");
  });
});

describe("dashboard config snapshot (ISS-11)", () => {
  test("generated_at records this validated config change date", () => {
    expect(DASHBOARD_META.generated_at).toBe("2026-12-17T00:00:00Z");
    expect(Number.isNaN(Date.parse(DASHBOARD_META.generated_at))).toBe(false);
  });
});

describe("churn simulation link safety (ISS-14)", () => {
  test("the external link declares target, rel and referrer policy", () => {
    const source = readFileSync(
      new URL("../packages/ui/src/App.tsx", import.meta.url),
      "utf8",
    );
    expect(source).toContain('target="_blank"');
    expect(source).toContain('rel="noopener noreferrer"');
    expect(source).toContain('referrerPolicy="no-referrer"');
  });
});
