import { describe, expect, test } from "bun:test";
import {
  capturePendingAccountWeblog,
  parseWeblogAccountCoverage,
  WEBLOG_CAPTURE_SLICE_SIZE,
} from "../lib/f402_weblog_capture.ts";
const NOW = Date.parse("2026-11-20T00:10:00Z");
const snapshot = {
  capturedAt: new Date(NOW - 1000).toISOString(),
  dataSource: "live:pending",
  games: [
    { customerID: "A" },
    { customerID: "A " },
    { customerID: "B" },
    { customerID: "" },
  ],
};
const activity = {
  AccessDateTime: "2026-11-19 18:00:00.000",
  Operation: "LOGIN",
  LoginID: "actor",
  IPAddress: "203.0.113.1",
  Data: "private payload",
};
describe("scheduled pending-account weblog capture", () => {
  test("deduplicates account scope, uses Central date and counts empty accounts", async () => {
    const requests: URLSearchParams[] = [];
    const result = await capturePendingAccountWeblog({
      snapshot,
      agentId: "OWNER",
      now: () => NOW,
      fetchActivity: async (body) => {
        requests.push(body);
        return Response.json({
          LIST: body.get("customerID") === "A" ? [activity] : [],
        });
      },
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.get("ip")).toBe("A");
    expect(requests[0]?.get("start")).toBe("11/19/2026");
    expect(requests[0]?.get("type")).toBe("A");
    expect(result.coverage).toMatchObject({
      snapshotTicketRows: 4,
      unidentifiedTicketRows: 1,
      eligibleAccounts: 2,
      requestedAccounts: 2,
      completedAccounts: 2,
      accountsWithActivity: 1,
      emptyAccounts: 1,
      failedAccounts: 0,
      activityRows: 1,
      wholeBookComplete: false,
    });
    expect(result.rows[0]).not.toHaveProperty("Data");
    expect(JSON.stringify(result.coverage)).not.toContain("OWNER");
    expect(parseWeblogAccountCoverage(result.coverage)).toEqual(
      result.coverage,
    );
    expect(
      parseWeblogAccountCoverage({
        ...result.coverage,
        wholeBookComplete: true,
      }),
    ).toBeNull();
    expect(
      parseWeblogAccountCoverage({ ...result.coverage, completedAccounts: 9 }),
    ).toBeNull();
  });
  test("accepts live capture:/cloud/api/Report/Pending snapshots written by positions:cron", async () => {
    const result = await capturePendingAccountWeblog({
      snapshot: {
        ...snapshot,
        dataSource: "capture:/cloud/api/Report/Pending@2026-11-20T00:09:59Z",
      },
      agentId: "OWNER",
      now: () => NOW,
      fetchActivity: async () => Response.json({ LIST: [activity] }),
    });
    expect(result.coverage.completedAccounts).toBe(2);
  });
  test("rejects stale, fixture, empty and oversized scopes before provider calls", async () => {
    let calls = 0;
    const fetchActivity = async () => {
      calls++;
      return Response.json([]);
    };
    for (const bad of [
      { ...snapshot, capturedAt: new Date(NOW - 3600001).toISOString() },
      { ...snapshot, dataSource: "fixture" },
      { ...snapshot, games: [] },
      {
        ...snapshot,
        games: Array.from({ length: 201 }, (_, i) => ({
          customerID: String(i),
        })),
      },
    ]) {
      await expect(
        capturePendingAccountWeblog({
          snapshot: bad,
          agentId: "owner",
          now: () => NOW,
          fetchActivity,
        }),
      ).rejects.toThrow();
    }
    expect(calls).toBe(0);
  });
  test("failed or malformed activity never produces a publishable capture", async () => {
    for (const response of [
      () => new Response(null, { status: 401 }),
      () =>
        Response.json({
          LIST: [{ LoginID: "only", IPAddress: "203.0.113.1" }],
        }),
      () => Response.json({ LIST: [] }),
    ]) {
      await expect(
        capturePendingAccountWeblog({
          snapshot,
          agentId: "owner",
          now: () => NOW,
          fetchActivity: async () => response(),
        }),
      ).rejects.toThrow("capture incomplete");
    }
  });
});

test("a later account failure refuses to publish earlier successful activity", async () => {
  let calls = 0;
  await expect(
    capturePendingAccountWeblog({
      snapshot,
      agentId: "owner",
      now: () => NOW,
      fetchActivity: async () =>
        ++calls === 1
          ? Response.json({ LIST: [activity] })
          : new Response(null, { status: 503 }),
    }),
  ).rejects.toThrow("completed=1/2");
});

describe("rotating slices for pending snapshots beyond the per-run cap", () => {
  const bigSnapshot = {
    ...snapshot,
    games: Array.from({ length: 250 }, (_, i) => ({
      customerID: `C${String(i).padStart(3, "0")}`,
    })),
  };

  test("the default path still refuses a snapshot larger than 200 accounts", async () => {
    await expect(
      capturePendingAccountWeblog({
        snapshot: bigSnapshot,
        agentId: "OWNER",
        now: () => NOW,
        fetchActivity: async () => Response.json({ LIST: [] }),
      }),
    ).rejects.toThrow(/1\.\.200 pending accounts/);
  });

  test("captures the first deterministic slice and records its slice metadata", async () => {
    const calls: string[] = [];
    const result = await capturePendingAccountWeblog({
      snapshot: bigSnapshot,
      agentId: "OWNER",
      now: () => NOW,
      sliceIndex: 0,
      fetchActivity: async (body) => {
        calls.push(body.get("customerID") ?? "");
        return Response.json({ LIST: [activity] });
      },
    });
    expect(calls).toHaveLength(WEBLOG_CAPTURE_SLICE_SIZE);
    expect(calls[0]).toBe("C000");
    expect(calls.at(-1)).toBe(
      `C${String(WEBLOG_CAPTURE_SLICE_SIZE - 1).padStart(3, "0")}`,
    );
    expect(result.coverage).toMatchObject({
      eligibleAccounts: 250,
      requestedAccounts: WEBLOG_CAPTURE_SLICE_SIZE,
      completedAccounts: WEBLOG_CAPTURE_SLICE_SIZE,
      slice: { index: 0, total: 3, startOffset: 0 },
    });
    expect(parseWeblogAccountCoverage(result.coverage)).toEqual(
      result.coverage,
    );
  });

  test("captures the shorter last slice, wraps past the end, and honours a custom slice size", async () => {
    const sliceCustomers = async (opts: {
      sliceIndex: number;
      sliceSize?: number;
    }) => {
      const calls: string[] = [];
      const result = await capturePendingAccountWeblog({
        snapshot: bigSnapshot,
        agentId: "OWNER",
        now: () => NOW,
        sliceIndex: opts.sliceIndex,
        ...(opts.sliceSize === undefined ? {} : { sliceSize: opts.sliceSize }),
        fetchActivity: async (body) => {
          calls.push(body.get("customerID") ?? "");
          return Response.json({ LIST: [activity] });
        },
      });
      return { calls, coverage: result.coverage };
    };

    const last = await sliceCustomers({ sliceIndex: 2 });
    expect(last.calls).toHaveLength(50);
    expect(last.calls[0]).toBe("C200");
    expect(last.coverage.slice).toEqual({
      index: 2,
      total: 3,
      startOffset: 200,
    });

    const wrapped = await sliceCustomers({ sliceIndex: 3 });
    expect(wrapped.coverage.slice).toEqual({
      index: 0,
      total: 3,
      startOffset: 0,
    });

    const custom = await sliceCustomers({ sliceIndex: 1, sliceSize: 60 });
    expect(custom.calls).toHaveLength(60);
    expect(custom.calls[0]).toBe("C060");
    expect(custom.coverage.slice).toEqual({
      index: 1,
      total: 5,
      startOffset: 60,
    });
    expect(parseWeblogAccountCoverage(custom.coverage)).toEqual(
      custom.coverage,
    );
  });

  test("a slice that runs out of budget reports its unattempted accounts and never publishes", async () => {
    let clock = NOW;
    await expect(
      capturePendingAccountWeblog({
        snapshot: bigSnapshot,
        agentId: "OWNER",
        now: () => clock,
        sliceIndex: 0,
        sliceSize: 5,
        fetchActivity: async () => {
          clock += 70_000;
          return Response.json({ LIST: [activity] });
        },
      }),
    ).rejects.toThrow("completed=2/5");
  });

  test("coverage parsing rejects partial scopes without slice proof and malformed slices", async () => {
    const result = await capturePendingAccountWeblog({
      snapshot: bigSnapshot,
      agentId: "OWNER",
      now: () => NOW,
      sliceIndex: 0,
      fetchActivity: async () => Response.json({ LIST: [activity] }),
    });
    const { slice: _slice, ...noSlice } = result.coverage;
    expect(parseWeblogAccountCoverage(noSlice)).toBeNull();
    expect(
      parseWeblogAccountCoverage({
        ...result.coverage,
        slice: { index: 5, total: 3, startOffset: 0 },
      }),
    ).toBeNull();
    expect(
      parseWeblogAccountCoverage({
        ...result.coverage,
        slice: { index: 0, total: 3, startOffset: 999 },
      }),
    ).toBeNull();
  });
});
