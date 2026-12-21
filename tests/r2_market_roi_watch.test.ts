import { describe, expect, test } from "bun:test";
import {
  hydrateSnapshotRows,
  renderDashboardFrame,
  toPlainAuditFrame,
} from "../cli/r2_market_roi_watch.ts";
import { createRotColorEncoder } from "../src/lib/rot_color_encoder.ts";
import type {
  MarketRoiSnapshotPayload,
  SnapshotPublishReceipt,
} from "../src/lib/r2_market_roi_publisher.ts";

const SAMPLE_PAYLOAD: MarketRoiSnapshotPayload = {
  schemaVersion: 1,
  snapshotId: "01941234-5678-7000-8000-000000000001",
  generatedAt: "2026-12-14T16:00:00.000Z",
  lookbackDays: 7,
  uniqueMarketsNDays: 3,
  counters: {
    ingestedCount: 42,
    rejectedCount: 1,
  },
  sort: {
    sortBy: "handle",
    sortDir: "desc",
    filterIds: null,
  },
  rows: [
    {
      marketId: 101,
      totalLegs: 10,
      settledLegs: 8,
      totalStakeCents: "250000",
      settledStakeCents: "200000",
      netCents: "15000",
      roiBps: 750,
    },
    {
      marketId: 208,
      totalLegs: 5,
      settledLegs: 5,
      totalStakeCents: "100000",
      settledStakeCents: "100000",
      netCents: "-20000",
      roiBps: -2000,
    },
    {
      marketId: 905,
      totalLegs: 2,
      settledLegs: 0,
      totalStakeCents: "50000",
      settledStakeCents: "0",
      netCents: "0",
      roiBps: null,
    },
  ],
};

const SAMPLE_RECEIPT: SnapshotPublishReceipt = {
  snapshotId: SAMPLE_PAYLOAD.snapshotId,
  generatedAt: SAMPLE_PAYLOAD.generatedAt,
  archiveKey: "rollups/ppm-roi/2026-12-14/01941234.json.zst",
  latestKey: "rollups/ppm-roi/latest.json.zst",
  rawBytes: 1200,
  compressedBytes: 380,
  sha256Hex: "a".repeat(64),
  activeMarkets: 3,
  uniqueMarketsNDays: 3,
  ingestedCount: 42,
  rejectedCount: 1,
  durationMs: 12.3,
};

describe("r2_market_roi_watch", () => {
  test("hydrateSnapshotRows converts JSON string cents into bigint", () => {
    const hydrated = hydrateSnapshotRows(SAMPLE_PAYLOAD);
    expect(hydrated[0]?.totalStakeCents).toBe(250_000n);
    expect(hydrated[1]?.netCents).toBe(-20_000n);
    expect(hydrated[2]?.roiBps).toBeNull();
  });

  test("renderDashboardFrame renders plain pipe output and unescaped ANSI TTY output", () => {
    const nowMs = Date.parse("2026-12-14T16:00:12.000Z");

    const plain = renderDashboardFrame(SAMPLE_PAYLOAD, SAMPLE_RECEIPT, {
      prefix: "rollups/ppm-roi",
      intervalMs: 2000,
      sortBy: "handle",
      sortDir: "desc",
      fetchMs: 4.2,
      colors: false,
      isTty: false,
      nowMs,
    });
    expect(plain).not.toContain("\x1b[");
    expect(plain).toContain("─".repeat(80));
    expect(plain).toContain("(12s ago)");
    expect(plain).toContain("Legs: 42 (rejected=1)");
    expect(plain).toContain("$2,500.00");
    expect(plain).toContain("-$200.00");
    expect(plain).toContain("+7.50%");
    expect(plain).toContain("-20.00%");
    expect(plain).toContain("OPEN");

    const ansi = renderDashboardFrame(SAMPLE_PAYLOAD, SAMPLE_RECEIPT, {
      prefix: "rollups/ppm-roi",
      intervalMs: 2000,
      sortBy: "roi_bps",
      sortDir: "asc",
      fetchMs: 4.2,
      colors: true,
      isTty: true,
      nowMs,
    });
    expect(ansi).toContain("\x1b[2J\x1b[H");
    expect(ansi).toContain("\x1b[92m"); // greenBright
    expect(ansi).toContain("\x1b[91m"); // redBright
    expect(ansi).toContain("\x1b[33m"); // yellow OPEN
    expect(ansi).not.toContain("\\x1B["); // no escaped ANSI literals

    const empty = renderDashboardFrame(SAMPLE_PAYLOAD, SAMPLE_RECEIPT, {
      prefix: "rollups/ppm-roi",
      intervalMs: 2000,
      sortBy: "handle",
      sortDir: "desc",
      ppmMarketIds: [9999],
      fetchMs: 1.0,
      colors: false,
      isTty: false,
      nowMs,
    });
    expect(empty).toContain("(no active markets matching filter)");

    // maxRows caps rendered rows and rotEncoder decorates header + toPlainAuditFrame strips ANSI/cursor codes
    const rotEncoder = createRotColorEncoder(
      {
        micro_structures: {
          LIVE: {
            icon: "●",
            hex: "#FF00AA",
            truecolor: { rgb: [255, 0, 170] },
            typography: { weight: 700 },
          },
        },
        rot_registry: { teams: [] },
      },
      { colorEnabled: true, ansiMode: "ansi-16m" },
    );
    const badgedFrame = renderDashboardFrame(SAMPLE_PAYLOAD, SAMPLE_RECEIPT, {
      prefix: "rollups/ppm-roi",
      intervalMs: 2000,
      sortBy: "handle",
      sortDir: "desc",
      maxRows: 1,
      rotEncoder,
      fetchMs: 2.0,
      colors: true,
      isTty: true,
      nowMs,
    });
    expect(badgedFrame).toContain("\x1b[38;2;255;0;170m");
    expect(badgedFrame).toContain("LIVE:WATCH");
    expect(badgedFrame).toContain("$2,500.00");
    expect(badgedFrame).not.toContain("-$200.00");

    const plainAudit = toPlainAuditFrame(badgedFrame, rotEncoder);
    expect(plainAudit).not.toContain("\x1b[");
    expect(plainAudit).toContain("LIVE:WATCH");
    expect(plainAudit).toContain("$2,500.00");

    // NO_COLOR (colors: false) suppresses clear-screen even when isTty is true
    const noColorTty = renderDashboardFrame(SAMPLE_PAYLOAD, SAMPLE_RECEIPT, {
      prefix: "rollups/ppm-roi",
      intervalMs: 2000,
      sortBy: "handle",
      sortDir: "desc",
      fetchMs: 1.0,
      colors: false,
      isTty: true,
      nowMs,
    });
    expect(noColorTty).not.toContain("\x1b[2J\x1b[H");
    expect(noColorTty).not.toContain("\x1b[");
    expect(noColorTty).toContain("─".repeat(80));
  });
});
