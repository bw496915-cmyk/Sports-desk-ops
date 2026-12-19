import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  LiveWagersTabPanel,
  normalizeLiveBetsV2Summary,
} from "@sportsdesk-ops/ui";

const noop = () => {};

function renderWagersSnapshot(liveBetsSnapshot: unknown): string {
  return renderToStaticMarkup(
    React.createElement(LiveWagersTabPanel, {
      wagers: [],
      liveBetsSnapshot: liveBetsSnapshot as never,
      wagerSearch: "",
      onWagerSearchChange: noop,
      wagerSportFilter: "ALL",
      onWagerSportFilterChange: noop,
      wagerAlertFilter: "ALL",
      onWagerAlertFilterChange: noop,
      wagerTypeFilter: "ALL",
      onWagerTypeFilterChange: noop,
      wagerSortField: "timestamp",
      wagerSortDir: "desc",
      onWagerSort: noop,
      selectedWager: null,
      onSelectWager: noop,
      copiedTicketId: null,
      onCopyText: noop,
      tiersConfig: null,
      onSelectCustomerById: noop,
      onInspectPty: noop,
    }),
  );
}

describe("dashboard vocabulary contract — pending wagers and integer cents", () => {
  test("normalizeLiveBetsV2Summary reports pendingWagerCount and keeps integer-cent totals", () => {
    const snapshot = normalizeLiveBetsV2Summary({
      dataSource: "file",
      fallbackUsed: false,
      summary: {
        totalGames: 10404,
        totalPending: 10404,
        totalWagered: 503506230,
        totalToWin: 714405226,
      },
      provenance: { capturedAt: null, generatedAt: "2026-12-17T00:00:00Z" },
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.pendingWagerCount).toBe(10404);
    expect(snapshot?.totalPending).toBe(10404);
    expect(snapshot?.totalWageredCents).toBe(503506230);
    expect(snapshot?.totalToWinCents).toBe(714405226);
    expect(snapshot).not.toHaveProperty("totalGames");
  });

  test("the Pending Bets strip shows pending wagers and divides integer cents by 100 exactly once", () => {
    const snapshot = normalizeLiveBetsV2Summary({
      dataSource: "file",
      fallbackUsed: false,
      summary: {
        totalPending: 10404,
        totalWagered: 503506230,
        totalToWin: 714405226,
      },
      provenance: { capturedAt: null, generatedAt: "2026-12-17T00:00:00Z" },
    });
    const html = renderWagersSnapshot(snapshot);
    expect(html).toContain("10,404 pending wagers");
    expect(html).toContain("$5,035,062");
    expect(html).toContain("$7,144,052");
    expect(html).not.toContain("$503,506,230");
    expect(html).not.toContain("10,404 games");
  });

  test("legacy snapshot objects (totalGames alias) still read as pending wagers", () => {
    const html = renderWagersSnapshot({
      dataSource: "fixture",
      fallbackUsed: true,
      totalGames: 2,
      totalPending: 5,
      totalWageredCents: 2500000,
      totalToWinCents: 2200000,
      capturedAt: null,
      generatedAt: "2026-11-18T00:00:00Z",
    });
    expect(html).toContain("5 pending wagers");
    expect(html).toContain("$25,000");
    expect(html).toContain("$22,000");
    expect(html).not.toContain("2 games");
  });
});
