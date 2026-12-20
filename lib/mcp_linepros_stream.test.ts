/**
 * Colocated smoke coverage for the LinePros stream pure helpers and ring.
 *
 * The integration suite lives in tests/mcp_linepros_stream.test.ts; this file
 * sits under lib/ so the colocated coverage subset (lib/ scripts/ workers/)
 * exercises the same module's pure surface: session redaction, status codec,
 * money parsing, IP masking, TSV column mapping, ring push/summarize/
 * correlate, snapshot save/restore, and wire-version assertion.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BetHistoryRing,
  LINEPROS_WIRE_VERSION,
  assertWireVersion,
  cleanOrphanSnapshotTmp,
  createRedactedLineProsSession,
  decodeBetStatus,
  encodeBetStatus,
  getLineProsIpMaskSaltFingerprint,
  isMaskedIpPrefixHash,
  lineprosMemoryFootprintBytes,
  maskIpPrefixHash,
  parseMoneyCents,
  resolveTsvColumnMap,
  restoreRingSnapshotZst,
  saveRingSnapshotZstSync,
  setLineProsIpMaskKey,
} from "../src/mcp_linepros_stream.ts";

function makeRow(opts: {
  group: number;
  betId: number;
  status?: string;
  risk?: string;
  toWin?: string;
  result?: string;
  player?: string;
  agent?: string;
}): { line: string; cols: string[] } {
  const cols = [
    String(opts.group),
    String(opts.betId),
    String(opts.betId + 1000),
    opts.player ?? "PLAYER1",
    opts.agent ?? "AGENT1",
    "2026-12-14T22:00:00Z",
    opts.status ?? "pending",
    "-110",
    opts.risk ?? "110.00",
    opts.toWin ?? "100.00",
    "0.00",
    opts.result ?? "0.00",
    "NBA",
    "Spread",
    "55501",
  ];
  return { line: cols.join("\t"), cols };
}

describe("createRedactedLineProsSession", () => {
  test("never leaks the secret via JSON, keys, or inspect", () => {
    const secret = "GSID=super-secret-jwt-token-xyz";
    const handle = createRedactedLineProsSession(secret, {
      account: "NOLAROSE",
      source: "bun-secrets",
    });
    expect(handle.readCookieHeader()).toBe(secret);
    expect(Object.keys(handle)).not.toContain("cookieHeader");
    expect(JSON.stringify(handle)).not.toContain(secret);
    expect(Bun.inspect(handle)).not.toContain(secret);
    expect(Bun.inspect(handle)).toContain("redacted");
  });

  test("rejects an empty secret", () => {
    expect(() =>
      createRedactedLineProsSession("   ", { account: "X", source: "env" }),
    ).toThrow();
  });
});

describe("bet status codec", () => {
  test("round-trips every label and defaults unknown to pending/0", () => {
    for (const label of [
      "win",
      "lose",
      "cancel",
      "push",
      "half_win",
      "half_lose",
    ] as const) {
      expect(decodeBetStatus(encodeBetStatus(label))).toBe(label);
    }
    expect(encodeBetStatus(" WIN ")).toBe(1);
    expect(encodeBetStatus("half-win")).toBe(5);
    expect(encodeBetStatus("mystery")).toBe(0);
    expect(decodeBetStatus(0)).toBe("pending");
    expect(decodeBetStatus(99)).toBe("pending");
  });
});

describe("parseMoneyCents", () => {
  test("parses signed, parenthesized, and comma-grouped money", () => {
    expect(parseMoneyCents("$1,250.50")).toBe(125050);
    expect(parseMoneyCents("(45.00)")).toBe(-4500);
    expect(parseMoneyCents("-110.25")).toBe(-11025);
    expect(parseMoneyCents("0")).toBe(0);
  });

  test("honours allowEmpty and rejects junk", () => {
    expect(parseMoneyCents("", true)).toBe(0);
    expect(parseMoneyCents("—", true)).toBe(0);
    expect(parseMoneyCents(undefined, true)).toBe(0);
    expect(parseMoneyCents("", false)).toBeNull();
    expect(parseMoneyCents(undefined)).toBeNull();
    expect(parseMoneyCents("abc")).toBeNull();
  });
});

describe("IP prefix masking", () => {
  test("masks IPv4/IPv6 deterministically and passes pre-masked through", () => {
    setLineProsIpMaskKey(new Uint8Array(32).fill(7));
    expect(getLineProsIpMaskSaltFingerprint()).toMatch(/^[0-9a-f]{16}$/);
    const v4 = maskIpPrefixHash("192.0.2.42");
    expect(v4).toMatch(/^192\.0\.2\.0\/24#[0-9a-f]{8}$/);
    expect(v4).toBe(maskIpPrefixHash("192.0.2.42"));
    expect(v4).not.toBe(maskIpPrefixHash("192.0.2.99"));
    expect(v4).not.toContain("192.0.2.42");
    const v6 = maskIpPrefixHash("2001:db8:abcd:0012::1");
    expect(v6).toMatch(/^2001:db8:abcd::\/48#[0-9a-f]{8}$/);
    expect(maskIpPrefixHash("")).toBeNull();
    expect(maskIpPrefixHash(undefined)).toBeNull();
    expect(maskIpPrefixHash("not-an-ip")).toBeNull();
    expect(isMaskedIpPrefixHash(v4 ?? "")).toBe(true);
    expect(maskIpPrefixHash(v4 ?? "")).toBe(v4);
    expect(isMaskedIpPrefixHash("192.0.2.42")).toBe(false);
  });
});

describe("resolveTsvColumnMap", () => {
  test("maps the 22-column header and rejects missing required columns", () => {
    const header22 = [
      "Bet group",
      "Bet id",
      "Ticket #",
      "Player",
      "Agent",
      "If bet",
      "Then bet",
      "Status",
      "Price",
      "Bet",
      "To win",
      "Premium",
      "Result",
      "Free bet",
      "Sport/League",
      "Sport(SportId)",
      "League(LeagueId)",
      "Event Id",
      "Event Details",
      "Bet Time",
      "Grade Time",
      "Notes",
    ];
    const map = resolveTsvColumnMap(header22);
    expect(map).toMatchObject({
      betGroup: 0,
      betId: 1,
      ticketId: 2,
      player: 3,
      agent: 4,
      status: 7,
      risk: 9,
      toWin: 10,
      result: 12,
      eventId: 17,
    });
    expect(resolveTsvColumnMap(["Bet group", "Bet id"])).toBeNull();
  });
});

describe("BetHistoryRing", () => {
  test("dedupes re-grades in place and reads back tsv/ndjson", () => {
    const ring = new BetHistoryRing(8);
    const pending = makeRow({ group: 10, betId: 100, status: "pending" });
    const regraded = makeRow({
      group: 10,
      betId: 100,
      status: "win",
      result: "100.00",
    });
    expect(ring.push(pending.line, pending.cols)).toMatchObject({
      ok: true,
      seq: 1,
      updated: false,
      version: 1,
    });
    expect(ring.push(regraded.line, regraded.cols)).toMatchObject({
      ok: true,
      seq: 2,
      updated: true,
      version: 2,
    });
    expect(ring.stats()).toEqual({
      capacity: 8,
      uniqueRows: 1,
      writeSeq: 2,
      updates: 1,
      evictions: 0,
    });
    const tsv = ring.readSince(1, "tsv");
    expect(tsv.count).toBe(1);
    expect(tsv.text).toBe(regraded.line);
    const ndjson = ring.readSince(0, "ndjson");
    const parsed = JSON.parse(ndjson.text) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      seq: 2,
      betGroup: 10,
      betId: 100,
      status: "win",
      riskCents: 11000,
      eventId: 55501,
    });
    expect(ring.push("too\tfew", ["too", "few"]).ok).toBe(false);
  });

  test("summarize rolls up tickets; correlate groups by masked IP", () => {
    const ring = new BetHistoryRing(64);
    const a = makeRow({ group: 1, betId: 1, player: "PA" });
    const b = makeRow({ group: 1, betId: 2, player: "PB" });
    const c = makeRow({ group: 2, betId: 1, player: "PC" });
    expect(ring.push(a.line, a.cols).ok).toBe(true);
    expect(ring.push(b.line, b.cols).ok).toBe(true);
    expect(ring.push(c.line, c.cols).ok).toBe(true);
    const summary = ring.summarize();
    expect(summary.tickets.total).toBe(2);
    expect(summary.tickets.pending).toBe(2);
    const filtered = ring.summarize({ status: "win" });
    expect(filtered.tickets.pending).toBe(0);

    const header = [
      "Bet group",
      "Bet id",
      "Ticket #",
      "Player",
      "Agent",
      "If bet",
      "Then bet",
      "Status",
      "Price",
      "Bet",
      "To win",
      "Premium",
      "Result",
      "Free bet",
      "Sport/League",
      "Sport(SportId)",
      "League(LeagueId)",
      "Event Id",
      "Event Details",
      "Bet Time",
      "IP",
      "Notes",
    ];
    const colMap = resolveTsvColumnMap(header);
    expect(colMap).not.toBeNull();
    const mkIp = (
      group: number,
      betId: number,
      player: string,
      ip: string,
    ): string[] => [
      String(group),
      String(betId),
      String(betId + 500),
      player,
      "AG_1",
      "If bet",
      "Then bet",
      "pending",
      "-110",
      "200.00",
      "100.00",
      "0",
      "",
      "",
      "NFL",
      "1",
      "2",
      "9001",
      "A vs B",
      "2026-12-14T22:00:00Z",
      ip,
      "",
    ];
    const shared = "198.51.100.42";
    for (const [group, betId, player] of [
      [1, 1001, "ACCT_A"],
      [2, 1002, "ACCT_B"],
    ] as const) {
      const cols = mkIp(group, betId, player, shared);
      expect(ring.push(cols.join("\t"), cols, colMap ?? undefined).ok).toBe(
        true,
      );
    }
    const report = ring.correlateSyndicateActivity();
    expect(report.flaggedClusters).toBe(1);
    expect(JSON.stringify(report)).not.toContain("198.51.100.42");
  });
});

describe("wire version and memory footprint", () => {
  test("assertWireVersion passes the pinned version and throws otherwise", () => {
    expect(() => assertWireVersion(LINEPROS_WIRE_VERSION)).not.toThrow();
    expect(() => assertWireVersion("0.0.0")).toThrow(/ERR_DOD_WIRE_VERSION/);
  });

  test("memory footprint is a number or null, never a throw", () => {
    const value = lineprosMemoryFootprintBytes();
    expect(value === null || typeof value === "number").toBe(true);
  });
});

describe("snapshot round-trip and orphan cleanup", () => {
  test("save sync + restore recovers rows; orphan tmp files are cleaned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "linepros-colocated-"));
    try {
      const ring = new BetHistoryRing(16);
      const row = makeRow({ group: 7, betId: 70, status: "win" });
      expect(ring.push(row.line, row.cols).ok).toBe(true);
      const path = join(dir, "snap.zst");
      const saved = saveRingSnapshotZstSync(ring, path);
      expect(saved.rows).toBe(1);
      const restored = new BetHistoryRing(16);
      const result = await restoreRingSnapshotZst(restored, path);
      expect(result.loaded).toBe(1);
      expect(restored.stats().uniqueRows).toBe(1);

      writeFileSync(join(dir, "snap.zst.tmp.deadbeef"), "x");
      const cleaned = await cleanOrphanSnapshotTmp(dir);
      expect(cleaned).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
