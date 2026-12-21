/**
 * @file scripts/live_positions_cron.test.ts
 * @description The cron must omit the hierarchy index for unsupported or
 * garbage agent-tree payloads instead of casting whatever JSON is present.
 */
import { describe, expect, test } from "bun:test";

import {
  formatTelegramPulseHtml,
  hierarchyIndexFromAgentTreePayload,
  type LivePositionsPulseSummary,
} from "./live_positions_cron.ts";

const validTree = {
  schemaVersion: 1,
  source: "test",
  agentCount: 3,
  roots: ["ROOT"],
  nodes: {
    ROOT: { l: 1, p: null, t: "M" },
    LEAF: { l: 2, p: "ROOT", t: "A" },
    AMBIG: { l: 9, p: "ROOT", t: "A", a: true },
  },
};

describe("hierarchyIndexFromAgentTreePayload", () => {
  test("indexes a schema-v1 tree and skips ambiguous keys", () => {
    const index = hierarchyIndexFromAgentTreePayload(validTree);
    expect(index).toBeDefined();
    const entries = [...(index?.values() ?? [])].map((entry) => ({
      id: entry.id,
      level: entry.level,
    }));
    expect(entries).toContainEqual({ id: "ROOT", level: 1 });
    expect(entries).toContainEqual({ id: "LEAF", level: 2 });
    expect(entries.map((entry) => entry.id)).not.toContain("AMBIG");
  });

  test("omits the index for a schema-v2 payload", () => {
    expect(
      hierarchyIndexFromAgentTreePayload({ ...validTree, schemaVersion: 2 }),
    ).toBeUndefined();
  });

  test("omits the index for garbage payloads", () => {
    expect(hierarchyIndexFromAgentTreePayload("nope")).toBeUndefined();
    expect(hierarchyIndexFromAgentTreePayload(null)).toBeUndefined();
    expect(hierarchyIndexFromAgentTreePayload({ nodes: {} })).toBeUndefined();
    expect(
      hierarchyIndexFromAgentTreePayload({ schemaVersion: 1 }),
    ).toBeUndefined();
  });
});

type MutableSummary = {
  -readonly [
    K in keyof LivePositionsPulseSummary
  ]: LivePositionsPulseSummary[K];
};

function makeSummary(
  mutate?: (summary: MutableSummary) => void,
): LivePositionsPulseSummary {
  const summary: MutableSummary = {
    schemaVersion: 1,
    generatedAtIso: "2026-12-21T02:50:00.000Z",
    schedule: "*/10 * * * *",
    sourceStreamPath: "f402-bets.jsonl",
    sourceStreamBytes: 12_345_678,
    sourceStreamMtimeIso: "2026-12-15T22:25:16.000Z",
    dodSpine: null,
    cumulative: {
      rawRows: 1_403_706,
      countedWagers: 1_100_252,
      excludedAlerts: 303_454,
      excludedBlocked: 0,
      riskCents: 42_414_001_675,
      toWinCents: 0,
      volumeCents: 34_627_834_947,
      latestWagerNumber: 772_869_808,
      latestInsertedAt: "2026-12-15 17:25:16.453",
    },
    deltaSinceLastCheck: {
      previousCheckAtIso: "2026-12-21T02:40:00.000Z",
      newRawRows: 0,
      newCountedWagers: 0,
      newRiskCents: 0,
      newToWinCents: 0,
      newVolumeCents: 0,
      wagerNumberFrom: 772_869_808,
      wagerNumberTo: 772_869_808,
    },
    window10m: {
      wagers: 195,
      riskCents: 3_180_345,
      toWinCents: 2_500_000,
      volumeCents: 2_678_333,
    },
    window1h: {
      wagers: 842,
      riskCents: 32_563_174,
      toWinCents: 25_000_000,
      volumeCents: 28_626_716,
    },
    window24hOpenPositions: {
      openTicketsCount: 3_974,
      liveInPlayCount: 0,
      pregameCount: 3_974,
      openRiskCents: 127_361_264,
      openToWinCents: 193_697_084,
      openVolumeCents: 0,
      byChannel: [
        {
          key: "internet",
          count: 2_905,
          riskCents: 115_036_703,
          toWinCents: 0,
          volumeCents: 97_748_904,
        },
      ],
      bySport: [
        {
          key: "Football",
          count: 1_439,
          riskCents: 42_758_651,
          toWinCents: 64_959_803,
          volumeCents: 0,
        },
      ],
      byWagerType: [
        {
          key: "S",
          count: 3_974,
          riskCents: 127_361_264,
          toWinCents: 0,
          volumeCents: 0,
        },
      ],
      topAgents: [
        {
          key: "FAKEMONEY",
          count: 17,
          riskCents: 39_600_000,
          toWinCents: 35_600_000,
          volumeCents: 0,
        },
      ],
      topActiveAccounts: [
        {
          customerId: "RF2003",
          canonicalId: "RF2003",
          agentId: "FAKEMONEY",
          wagersCount: 17,
          riskCents: 39_600_000,
          toWinCents: 35_600_000,
          volumeCents: 0,
          liveCount: 0,
          latestSelection: "",
          dodLifetimeStakedCents: null,
          dodSettledStakedCents: null,
          dodSettledNetCents: -240_810_809,
          dodAvgClvPoints: 0,
        },
      ],
      latestWagers: [
        {
          wagerNumber: 772_869_808,
          customerId: "TACC145",
          agentId: "EGGTC",
          writer: "gslive",
          wagerType: "S",
          riskCents: 1_700,
          toWinCents: 1_429,
          insertedAt: "2026-12-15 17:25:16.453",
          summary:
            "Basketball - BYU W vs Weber State W / Game / Point spread / Weber St",
        },
      ],
    },
    artifactsSynced: {
      liveWagersPath: "data/live-wagers.json",
      liveWagersCount: 0,
      liveBetsPath: "data/live-bets.json",
      liveBetsCount: 0,
      captureHealthPath: "data/capture-health.json",
      r2Publish: { ok: true, summary: "ok" },
    },
    telegramDelivery: { ok: true, mode: "live" },
  };
  mutate?.(summary);
  return summary;
}

describe("formatTelegramPulseHtml", () => {
  test("flags a multi-day-old stream as stale instead of presenting it as live", () => {
    const html = formatTelegramPulseHtml(makeSummary());
    expect(html).toContain("STALE STREAM");
    expect(html).toContain("5d 4h ago");
    expect(html).not.toContain("🟢 LIVE");
  });

  test("marks a fresh stream live and explains a zero checkpoint delta", () => {
    const html = formatTelegramPulseHtml(
      makeSummary((s) => {
        s.generatedAtIso = "2026-12-15T22:27:16.453Z";
      }),
    );
    expect(html).toContain("🟢 LIVE · last wager 2m ago");
    expect(html).toContain("0</b> new wagers");
    expect(html).toContain("By type (24h):");
    expect(html).toContain("10m pace");
  });

  test("escapes stream-derived strings for Telegram HTML", () => {
    const html = formatTelegramPulseHtml(
      makeSummary((s) => {
        s.window24hOpenPositions = {
          ...s.window24hOpenPositions,
          latestWagers: [
            {
              ...s.window24hOpenPositions.latestWagers[0]!,
              customerId: "A<B>&C",
              agentId: "X<Y>",
              summary:
                "Team <b>bold</b> & more selections here to truncate past limit",
            },
          ],
        };
      }),
    );
    expect(html).toContain("A&lt;B&gt;&amp;C");
    expect(html).toContain("X&lt;Y&gt;");
    expect(html).not.toContain("<b>bold</b>");
  });

  test("formats CLV consistently and flags open-risk concentration", () => {
    const html = formatTelegramPulseHtml(makeSummary());
    expect(html).toContain("(CLV +0.00)");
    expect(html).toContain("31% of open risk");
    expect(html).toContain("90% of open risk");
  });

  test("truncates tape summaries on a word boundary with an ellipsis", () => {
    const html = formatTelegramPulseHtml(
      makeSummary((s) => {
        s.window24hOpenPositions = {
          ...s.window24hOpenPositions,
          latestWagers: [
            {
              ...s.window24hOpenPositions.latestWagers[0]!,
              summary:
                "Football #198 Tulsa -3.5 -105 for the game and the second leg continues well beyond the display limit",
            },
          ],
        };
      }),
    );
    expect(html).toContain("second leg…</i>");
    expect(html).not.toContain("continues well beyond");
  });

  test("handles zero-filled windows without NaN or division artifacts", () => {
    const html = formatTelegramPulseHtml(
      makeSummary((s) => {
        s.window10m = {
          wagers: 0,
          riskCents: 0,
          toWinCents: 0,
          volumeCents: 0,
        };
        s.window1h = { wagers: 0, riskCents: 0, toWinCents: 0, volumeCents: 0 };
        s.window24hOpenPositions = {
          ...s.window24hOpenPositions,
          openTicketsCount: 0,
          openRiskCents: 0,
        };
      }),
    );
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("Infinity");
    expect(html).toContain("DOD6 v5.4 spine: <code>offline</code>");
  });
});
