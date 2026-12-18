import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadCustomerWagerArtifacts,
  tickerWagerRows,
} from "./customer_wager_artifacts.ts";

describe("ticker writer policy", () => {
  test("alert and blocked ticker rows are not returned as wagers", () => {
    const rows = tickerWagerRows({
      LIST: [
        {
          CustomerID: "C1",
          TicketWriter: "Internet",
          AmountWagered: 10000,
          ToWinAmount: 20000,
          WagerNumber: 1,
        },
        {
          CustomerID: "C1",
          TicketWriter: "ALERT     ",
          AmountWagered: 10000,
          ToWinAmount: 20000,
          WagerNumber: 2,
        },
        {
          CustomerID: "C1",
          TicketWriter: "blocked",
          AmountWagered: 10000,
          ToWinAmount: 20000,
          WagerNumber: 3,
        },
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.writer).toBe("Internet");
  });

  test("an artifact mtime ahead of the clock is flagged, not read as fresh", async () => {
    const root = mkdtempSync(join(tmpdir(), "cwa-future-"));
    try {
      const pendingPath = join(root, "live-bets.json");
      writeFileSync(pendingPath, "{}");
      const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
      const future = new Date(nowMs + 10 * 60_000);
      utimesSync(pendingPath, future, future);
      const loaded = await loadCustomerWagerArtifacts({
        root,
        customerId: "C1",
        nowMs,
        overrides: { pending: pendingPath },
      });
      const pending = loaded.sources.find((file) => file.id === "pending");
      expect(pending?.ageMinutes).toBe(0);
      expect(pending?.futureMtime).toBe(true);
      // The flag must reach the printed surface, not stay a dead field.
      expect(pending?.note).toContain("clock skew");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
