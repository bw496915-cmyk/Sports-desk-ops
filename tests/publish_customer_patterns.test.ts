import { describe, expect, test } from "bun:test";

import type { CustomerRow } from "../lib/customer_profile.ts";
import {
  assertNoRawPii,
  buildCustomerPatternsSnapshot,
  clampIpSubnet,
} from "../scripts/publish_customer_patterns.ts";

const GENERATED_AT = "2026-12-11T17:00:00.000Z";

function liveRow(overrides: Partial<CustomerRow> = {}): CustomerRow {
  return {
    customer_id: "BG994450",
    provenance: "live-wagers",
    status: "Active",
    agent_id: "99BONGO4",
    recent_tickets: [
      {
        wager_number: 1,
        league: "NBA",
        market: "SPREAD",
        risk_usd: 100,
        net_usd: 90,
        result: "WIN",
        channel: "GSLIVE",
        placed_at: "2026-12-11 11:35:16.340",
      },
      {
        wager_number: 2,
        league: "NBA",
        market: "TOTAL",
        risk_usd: 50,
        net_usd: -50,
        result: "LOSS",
        channel: "Internet",
        placed_at: "2026-12-10 09:00:00.000",
      },
    ],
    open_positions: [
      {
        sport: "Hockey",
        market: "MONEYLINE",
        risk_usd: 25,
        placed_at: "2026-12-11T12:00:00Z",
        writer: "GSLIVE",
      },
    ],
    ...overrides,
  };
}

describe("clampIpSubnet", () => {
  test("clamps raw IPv4 and CIDR inputs to the /24 network", () => {
    expect(clampIpSubnet("104.28.14.77")).toBe("104.28.14.0/24");
    expect(clampIpSubnet("104.28.14.77/32")).toBe("104.28.14.0/24");
    expect(clampIpSubnet("203.0.113.128/25")).toBe("203.0.113.0/24");
    expect(clampIpSubnet("203.0.113.0/24")).toBe("203.0.113.0/24");
  });

  test("clamps IPv6 to /64 and rejects garbage", () => {
    expect(clampIpSubnet("2001:db8:85a3:8d3:1319:8a2e:370:7348")).toBe(
      "2001:db8:85a3:8d3::/64",
    );
    expect(clampIpSubnet("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(clampIpSubnet("not-an-ip")).toBeNull();
    expect(clampIpSubnet("999.1.1.1")).toBeNull();
    expect(clampIpSubnet("")).toBeNull();
    expect(clampIpSubnet(null)).toBeNull();
    expect(clampIpSubnet(undefined)).toBeNull();
  });
});

describe("buildCustomerPatternsSnapshot", () => {
  test("schema bounds, merges live+book, and stays null-honest for unmeasured fields", () => {
    const bookRow: CustomerRow = {
      customer_id: "BG994450",
      agent_id: "99BONGO4",
      master_agent: "MASTER1",
      context_type: "SHARP",
      delay_seconds: 3,
      ip_subnet: "104.28.14.77",
      lifetime_volume_usd: 5000,
      lifetime_net_usd: 450,
      hold_pct: 9,
      clv_bps: 120,
      sharp_score: 81.5,
      total_wagers: 42,
      recent_tickets: [],
    };
    const snapshot = buildCustomerPatternsSnapshot(
      {
        liveRows: [liveRow()],
        harvestedRows: [],
        harvestedRawById: new Map(),
        bookRows: [bookRow],
      },
      { windowDays: 30, generatedAt: GENERATED_AT },
    );

    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.generatedAt).toBe(GENERATED_AT);
    expect(snapshot.windowDays).toBe(30);
    expect(snapshot.rowCount).toBe(1);
    expect(snapshot.rows).toHaveLength(1);

    const row = snapshot.rows[0]!;
    expect(row.customerId).toBe("BG994450");
    expect(row.agentId).toBe("99BONGO4");
    expect(row.masterAgentId).toBe("MASTER1");
    expect(row.venues).toEqual(["FANTASY_402"]);
    expect(row.styles).toContain("SHARP");
    expect(row.clvBps).toBe(120);
    expect(row.betCount).toBe(42);
    expect(row.handleUsd).toBe(5000);
    // Book lifetime_net is desk-sign (shares hold_pct sign) -> player net flips.
    expect(row.netUsd).toBe(-450);
    expect(row.holdPct).toBe(9);
    expect(row.sharpAxisScore).toBe(81.5);
    expect(row.volumeAxisScore).not.toBeNull();
    expect(row.delaySec).toBe(3);
    expect(row.ipSubnets).toEqual(["104.28.14.0/24"]);
    expect(row.topSports).toEqual(["NBA"]);
    expect(row.topSubSports).toEqual(["Hockey"]);
    expect(row.topMarkets).toEqual(["SPREAD", "TOTAL"]);
    expect(row.liveSharePct).toBe(66.7);
    expect(row.lastBetAt).toBe("2026-12-11T12:00:00Z");
    expect(row.ringClusterId).toBeNull();
  });

  test("unmeasured fields stay null (no book row, no CLV, no delay, no subnet)", () => {
    const snapshot = buildCustomerPatternsSnapshot(
      {
        liveRows: [liveRow({ recent_tickets: [], open_positions: [] })],
        harvestedRows: [],
        harvestedRawById: new Map(),
        bookRows: [],
      },
      { windowDays: 7, generatedAt: GENERATED_AT },
    );
    const row = snapshot.rows[0]!;
    expect(row.clvBps).toBeNull();
    expect(row.holdPct).toBeNull();
    expect(row.liveSharePct).toBeNull();
    expect(row.delaySec).toBeNull();
    expect(row.lastBetAt).toBeNull();
    expect(row.ipSubnets).toEqual([]);
    expect(row.handleUsd).toBeNull();
    expect(row.netUsd).toBeNull();
    expect(row.masterAgentId).toBeNull();
  });

  test("synthetic seed-book rows are never published", () => {
    const synthBook: CustomerRow = {
      customer_id: "SYNTH_SYN_01",
      agent_id: "SYNTH_AGENT_01",
      master_agent: "SYNTH_MASTER_01",
      ip_subnet: "203.0.113.0/24",
      clv_bps: 40,
      recent_tickets: [],
    };
    const snapshot = buildCustomerPatternsSnapshot(
      {
        liveRows: [liveRow()],
        harvestedRows: [],
        harvestedRawById: new Map(),
        bookRows: [synthBook],
      },
      { windowDays: 30, generatedAt: GENERATED_AT },
    );
    expect(snapshot.rows.map((r) => r.customerId)).toEqual(["BG994450"]);
  });

  test("output carries zero raw PII: allowlisted keys, no raw IPs, no emails/logins", () => {
    const snapshot = buildCustomerPatternsSnapshot(
      {
        liveRows: [liveRow()],
        harvestedRows: [],
        harvestedRawById: new Map(),
        bookRows: [],
      },
      { windowDays: 30, generatedAt: GENERATED_AT },
    );
    expect(() => assertNoRawPii(snapshot)).not.toThrow();
    const json = JSON.stringify(snapshot);
    // Clamped subnet form is allowed; a bare IPv4 literal is not.
    expect(/\b(?:\d{1,3}\.){3}\d{1,3}(?![\d/:])/.test(json)).toBe(false);
    const allowed = new Set([
      "customerId",
      "agentId",
      "masterAgentId",
      "venues",
      "styles",
      "sharpAxisScore",
      "volumeAxisScore",
      "clvBps",
      "betCount",
      "handleUsd",
      "netUsd",
      "holdPct",
      "liveSharePct",
      "topSports",
      "topSubSports",
      "topMarkets",
      "ipSubnets",
      "ringClusterId",
      "delaySec",
      "lastBetAt",
    ]);
    for (const row of snapshot.rows) {
      for (const key of Object.keys(row)) expect(allowed.has(key)).toBe(true);
    }
  });

  test("harvested sub-accounts sharing a master form a ring cluster", () => {
    const mk = (id: string): CustomerRow => ({
      customer_id: id,
      provenance: "harvested-live-profiles",
      master_agent: "MASTER9",
      recent_tickets: [],
    });
    const snapshot = buildCustomerPatternsSnapshot(
      {
        liveRows: [],
        harvestedRows: [mk("SUB_02"), mk("SUB_03"), mk("SOLO1")],
        harvestedRawById: new Map([
          ["SUB_02", { subAccountIndex: 2, syndicateProb: 0.9 }],
          ["SUB_03", { subAccountIndex: 3, syndicateProb: 0.8 }],
          ["SOLO1", { subAccountIndex: 0, syndicateProb: 0.1 }],
        ]),
        bookRows: [],
      },
      { windowDays: 30, generatedAt: GENERATED_AT },
    );
    const byId = new Map(
      snapshot.rows.map((r) => [r.customerId, r.ringClusterId]),
    );
    expect(byId.get("SUB_02")).toBe("ring-MASTER9");
    expect(byId.get("SUB_03")).toBe("ring-MASTER9");
    expect(byId.get("SOLO1")).toBeNull();
  });
});
