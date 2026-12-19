import { describe, expect, test } from "bun:test";
import { normalizeLiveBetsV2Summary } from "../packages/ui/src/hydration.ts";

describe("dashboard money units contract", () => {
  test("Report/Pending summary money remains integer cents (no Usd rename, no /100 removal)", () => {
    const snapshot = normalizeLiveBetsV2Summary({
      dataSource: "file",
      fallbackUsed: false,
      summary: {
        totalGames: 2,
        totalPending: 2,
        totalWagered: 503506230,
        totalToWin: 714405226,
      },
      provenance: {
        capturedAt: "2026-12-15T22:24:01.453Z",
        generatedAt: "2026-12-17T21:17:37.794Z",
      },
    });
    expect(snapshot?.totalWageredCents).toBe(503506230);
    expect(snapshot?.totalToWinCents).toBe(714405226);
    // The UI divides integer cents by 100 exactly once: 503,506,230 cents = $5,035,062.30.
    expect(Math.round(snapshot!.totalWageredCents / 100)).toBe(5_035_062);
    expect(Math.round(snapshot!.totalToWinCents / 100)).toBe(7_144_052);
  });
});
