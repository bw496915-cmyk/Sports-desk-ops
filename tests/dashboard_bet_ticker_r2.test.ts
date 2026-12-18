import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentDetailService,
  createBetTickerService,
  createDevLiveWagersLoader,
  createR2PipelineService,
  deriveAgentCustomers,
  isSentinelTickerWriter,
  probeDaemon4020Status,
  R2_PIPELINE_TARGETS,
} from "@sportsdesk-ops/backend";
import { resolveDaemon4020State } from "@sportsdesk-ops/contracts";
import { parseShortDesc } from "../lib/live_wagers.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Bet-Ticker, R2 Pipeline & Agent Detail backend services", () => {
  test("isSentinelTickerWriter detects ALERT/BLOCKED and excludes them from loadDevLiveWagers totals", async () => {
    expect(isSentinelTickerWriter("ALERT")).toBe(true);
    expect(isSentinelTickerWriter(" blocked ")).toBe(true);
    expect(isSentinelTickerWriter("Internet")).toBe(false);
    expect(isSentinelTickerWriter("GSLIVE")).toBe(false);

    const dir = makeTempDir("sd-wagers-");
    const wagersPath = join(dir, "live-wagers.json");
    writeFileSync(
      wagersPath,
      JSON.stringify({
        LIST: [
          {
            WagerNumber: 1001,
            CustomerID: "GP301",
            AgentID: "AG99",
            TicketWriter: "Internet",
            WagerType: "S",
            AmountWagered: 500,
            VolumeAmount: 500,
            ToWinAmount: 455,
            ShortDesc: "[NFL] - KC Chiefs -3 -110",
            InsertDateTime: "2026-11-12T18:00:00Z",
          },
          {
            WagerNumber: 1002,
            CustomerID: "GP301",
            AgentID: "AG99",
            TicketWriter: "ALERT",
            WagerType: "S",
            AmountWagered: 500,
            VolumeAmount: 500,
            ToWinAmount: 455,
            ShortDesc: "ALERT MIRROR KC Chiefs",
            InsertDateTime: "2026-11-12T18:00:00Z",
          },
          {
            WagerNumber: 1003,
            CustomerID: "CUST2",
            AgentID: "AG88",
            TicketWriter: "BLOCKED",
            WagerType: "M",
            AmountWagered: 200,
            VolumeAmount: 200,
            ToWinAmount: 180,
            ShortDesc: "BLOCKED MIRROR",
            InsertDateTime: "2026-11-12T18:01:00Z",
          },
        ],
      }),
    );

    const loader = createDevLiveWagersLoader({
      cwd: dir,
      candidatePaths: [wagersPath],
      loadSharpDeps: async () => ({
        parseShortDesc,
        sharpCustomerIds: new Set(["GP301"]),
      }),
    });

    const result = await loader.loadDevLiveWagersDetailed();
    expect(result.rawRowCount).toBe(3);
    expect(result.sentinelNoiseCount).toBe(2);
    expect(result.rows.length).toBe(1);
    expect(result.rows[0]?.ticketId).toBe("1001");
    expect(result.rows[0]?.ticketWriter).toBe("Internet");

    const payload = await loader.buildLiveWagersPayload();
    expect(payload.totalRiskUsd).toBe(500);
    expect(payload.autoExecute).toBe(false);
  });

  test("createR2PipelineService dereferences pointer rollups, checks SLA and ADR #78 dataAgeSeconds, and probes :4020", async () => {
    const fixedNow = new Date("2026-11-12T18:00:00.000Z");
    const freshModified = new Date(
      fixedNow.getTime() - 5 * 60 * 1000,
    ).toUTCString();
    const staleModified = new Date(
      fixedNow.getTime() - 2 * 3600 * 1000,
    ).toUTCString();
    const oldDataEpochSec = Math.floor(
      (fixedNow.getTime() - 30 * 3600 * 1000) / 1000,
    );

    const mockFetch = async (url: string): Promise<Response> => {
      if (url.startsWith("http://127.0.0.1:4020/")) {
        throw new Error("ECONNREFUSED");
      }
      if (url.endsWith("/f402-bet-ticker/latest.json")) {
        return new Response(
          JSON.stringify({
            generatedAt: new Date(
              fixedNow.getTime() - 5 * 60 * 1000,
            ).toISOString(),
            deskDate: "2026-11-12",
            deskHour: 12,
            watermark: "768283486",
            ticketCount: 87,
            legCount: 110,
            alertTwinCount: 25,
            orphanCount: 25,
            byChannel: [
              {
                channel: "Internet",
                ticketCount: 40,
                legCount: 50,
                canonicalVolumeCents: 120000,
              },
              {
                channel: "ALERT",
                ticketCount: 25,
                legCount: 25,
                canonicalVolumeCents: 0,
              },
            ],
            byWagerType: [{ wagerType: "S", ticketCount: 60, legCount: 60 }],
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Last-Modified": freshModified,
            },
          },
        );
      }
      if (url.endsWith("/gslive-tally/latest.json")) {
        return new Response(
          JSON.stringify({
            key: "gslive-tally/2026-11-09/rollup.json",
            sha256: "abc123",
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Last-Modified": staleModified,
            },
          },
        );
      }
      if (url.endsWith("/gslive-tally/2026-11-09/rollup.json")) {
        return new Response(
          JSON.stringify({
            deskDate: "2026-11-09",
            window: {
              fromEpochSec: oldDataEpochSec - 3600,
              toEpochSec: oldDataEpochSec,
            },
            totals: {
              ticketCount: 150,
              legCount: 180,
              riskCents: 500000,
              settledNetCents: -25000,
            },
            gates: { balanced: true },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Last-Modified": staleModified,
            },
          },
        );
      }
      if (url.endsWith("/f402-weblog/latest.json")) {
        return new Response(null, { status: 404 });
      }
      if (url.endsWith("/wagers-by-state/latest.json")) {
        return new Response(null, { status: 500 });
      }
      return new Response(null, { status: 404 });
    };

    const r2 = createR2PipelineService({
      fetchImpl: mockFetch,
      now: () => fixedNow,
    });

    const report = await r2.probeAll({ refresh: true });
    expect(report.totalCount).toBe(4);
    expect(report.freshCount).toBe(1);
    expect(report.overallStatus).toBe("stale");
    expect(report.daemon4020.online).toBe(false);

    const tickerSink = report.sinks.find((s) => s.id === "f402-bet-ticker");
    expect(tickerSink?.state).toBe("fresh");
    expect(
      tickerSink?.metrics.some(
        (m) => m.label === "Watermark" && m.value === "768283486",
      ),
    ).toBe(true);

    const tallySink = report.sinks.find((s) => s.id === "gslive-tally");
    expect(tallySink?.resolvedRollupKey).toBe(
      "gslive-tally/2026-11-09/rollup.json",
    );
    expect(tallySink?.state).toBe("stale");
    expect(tallySink?.dataStale).toBe(true);
    expect(
      tallySink?.metrics.some(
        (m) => m.label === "Desk Date" && m.value === "2026-11-09",
      ),
    ).toBe(true);

    const weblogSink = report.sinks.find((s) => s.id === "f402-weblog");
    expect(weblogSink?.state).toBe("missing");

    const wagersStateSink = report.sinks.find(
      (s) => s.id === "wagers-by-state",
    );
    expect(wagersStateSink?.state).toBe("error");

    const bridge3a = await r2.getLatestBetTickerBridge3a();
    expect(bridge3a.available).toBe(true);
    expect(bridge3a.watermark).toBe("768283486");
    expect(bridge3a.byChannel.ALERT?.volumeCents).toBe(0);
  });

  test("createR2PipelineService correlates failing bridgeJobs into structured sink diagnostics and cached-republish ADR #78 alerts", async () => {
    const fixedNow = new Date("2026-11-16T03:30:04.000Z");
    const freshModified = new Date(fixedNow.getTime() - 3_000).toUTCString();
    const staleModified = new Date(
      fixedNow.getTime() - 2 * 3600 * 1000,
    ).toUTCString();
    const oldObsEnd = new Date(
      fixedNow.getTime() - 6 * 86_400_000,
    ).toISOString();

    const mockFetch = async (url: string): Promise<Response> => {
      if (url.startsWith("http://127.0.0.1:4020/")) {
        throw new Error("ECONNREFUSED");
      }
      if (url.endsWith("/wagers-by-state/latest.json")) {
        return new Response(
          JSON.stringify({
            window: { observedEnd: oldObsEnd, spanHours: 88.1 },
            totals: { wagers: 100, legs: 120 },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Last-Modified": freshModified,
            },
          },
        );
      }
      return new Response(
        JSON.stringify({
          generatedAt: new Date(
            fixedNow.getTime() - 2 * 3600 * 1000,
          ).toISOString(),
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Last-Modified": staleModified,
          },
        },
      );
    };

    const r2 = createR2PipelineService({
      fetchImpl: mockFetch,
      now: () => fixedNow,
      getAutomationsSnapshot: () => ({
        observedAt: fixedNow.toISOString(),
        bridgeRollupUpdatedAt: fixedNow.toISOString(),
        bridgeJobs: [
          {
            id: "bridge3a",
            label: "Bet ticker poll (3a)",
            ok: false,
            durationMs: 317,
            error: "exit 1: [bridge3a] fatal: F402 live login disabled",
          },
          {
            id: "bridge3c",
            label: "GSLive tally rollup (3c)",
            ok: false,
            durationMs: 0,
            error: "GSLive expired. Manual dual-auth required.",
          },
          {
            id: "weblog",
            label: "WebLog overlap bridge",
            ok: false,
            durationMs: 5400,
            error:
              'F402 weblog pre-publish sanitization failed: forbidden key "LOGIN"',
          },
          {
            id: "wagers-by-state",
            label: "Wagers by State Publish",
            ok: false,
            durationMs: 0,
            error: "GSLive expired. Manual dual-auth required.",
          },
          {
            id: "wagers-publish",
            label: "Wagers R2 Snapshot Publish",
            ok: true,
            durationMs: 850,
          },
        ],
        schedules: [],
        ticketVerification: null,
      }),
    });

    const report = await r2.probeAll({ refresh: true });
    expect(report.freshCount).toBe(1);
    expect(report.dataStaleKeys).toContain("wagers-by-state/latest.json");

    expect(
      report.sinks.find((s) => s.id === "f402-bet-ticker")?.diagnostic,
    ).toMatchObject({
      blockerClass: "f402_auth_expired",
      failedJobIds: ["bridge3a"],
      suggestedCommand: "bun run session:login --from-keychain",
    });
    expect(
      report.sinks.find((s) => s.id === "gslive-tally")?.diagnostic,
    ).toMatchObject({
      blockerClass: "gslive_auth_expired",
      failedJobIds: ["bridge3c"],
    });
    expect(
      report.sinks.find((s) => s.id === "f402-weblog")?.diagnostic,
    ).toMatchObject({
      blockerClass: "sanitization_guard",
      failedJobIds: ["weblog"],
    });
    expect(
      report.sinks.find((s) => s.id === "wagers-by-state")?.diagnostic,
    ).toMatchObject({
      blockerClass: "upstream_capture_stale",
      failedJobIds: ["wagers-by-state"],
    });
  });

  test("createBetTickerService demuxes channels & wager types, excludes sentinel volume, and filters queries", async () => {
    const dir = makeTempDir("sd-ticker-");
    const wagersPath = join(dir, "live-wagers.json");
    const pendingPath = join(dir, "live-bets.json");
    const healthPath = join(dir, "capture-health.json");

    writeFileSync(
      wagersPath,
      JSON.stringify({
        observedAt: "2026-11-12T17:55:00Z",
        LIST: [
          {
            WagerNumber: "T1",
            CustomerID: "GP301",
            AgentID: "AG99",
            TicketWriter: "Internet",
            WagerType: "S",
            AmountWagered: 500,
            VolumeAmount: 750,
            ToWinAmount: 455,
            VIP: "1",
            LiveFlag: "N",
            ShortDesc: "[NFL] - Bills -3 -110",
            InsertDateTime: "2026-11-12T17:50:00Z",
          },
          {
            WagerNumber: "T2",
            CustomerID: "CUST2",
            AgentID: "FAKEMONEY",
            TicketWriter: "GSLIVE",
            WagerType: "L",
            AmountWagered: 300,
            VolumeAmount: 300,
            ToWinAmount: 270,
            VIP: "0",
            LiveFlag: "Y",
            ShortDesc: "[NBA] - Lakers LIVE +4.5",
            InsertDateTime: "2026-11-12T17:51:00Z",
          },
          {
            WagerNumber: "T3",
            CustomerID: "GP301",
            AgentID: "AG99",
            TicketWriter: "ALERT",
            WagerType: "S",
            AmountWagered: 500,
            VolumeAmount: 500,
            ToWinAmount: 455,
            ShortDesc: "ALERT TWIN",
            InsertDateTime: "2026-11-12T17:50:01Z",
          },
        ],
      }),
    );
    writeFileSync(
      pendingPath,
      JSON.stringify({
        pendingCount: 2,
        capturedAt: "2026-11-12T17:55:00Z",
        dataSource: "Report/Pending",
        games: [
          { wagered: 80000, toWin: 72500 },
          { wagered: 20000, toWin: 19000 },
        ],
      }),
    );
    writeFileSync(
      healthPath,
      JSON.stringify({
        updatedAt: "2026-11-12T17:56:00Z",
        sources: {
          getBetTicker: {
            outcome: "ok",
            finishedAt: "2026-11-12T17:56:00Z",
            rows: 3,
          },
        },
      }),
    );

    const ticker = createBetTickerService({
      cwd: dir,
      candidatePaths: [wagersPath],
      pendingBetsPath: pendingPath,
      captureHealthPath: healthPath,
      parseShortDesc,
      getSharpCustomerIds: () => new Set(["GP301"]),
    });

    const full = await ticker.getPayload();
    expect(full.autoExecute).toBe(false);
    expect(full.localFeed.rawRowCount).toBe(3);
    expect(full.localFeed.actionableTicketCount).toBe(2);
    expect(full.localFeed.sentinelNoiseCount).toBe(1);
    expect(full.localFeed.totalWageredCents).toBe(80000);
    expect(full.localFeed.totalVolumeCents).toBe(105000);
    expect(full.localFeed.volumeDiffersCount).toBe(1);
    expect(full.localFeed.vipCount).toBe(1);
    expect(full.localFeed.liveCount).toBe(1);

    const alertBucket = full.localFeed.byWriter.find(
      (b) => b.writer === "ALERT",
    );
    expect(alertBucket?.isSentinelNoise).toBe(true);
    expect(alertBucket?.wageredCents).toBe(0);
    expect(alertBucket?.count).toBe(1);

    expect(full.pendingGames.available).toBe(true);
    expect(full.pendingGames.gameCount).toBe(2);
    expect(full.captureHealth.available).toBe(true);
    expect(full.captureHealth.status).toBe("ok");

    const filtered = await ticker.getPayload({
      writer: "GSLIVE",
      wagerType: "L",
    });
    expect(filtered.localFeed.tickets.length).toBe(1);
    expect(filtered.localFeed.tickets[0]?.ticketId).toBe("T2");
  });

  test("wager rows resolve agents canonically; missing agents emit one diagnostic, never AG01", async () => {
    const dir = makeTempDir("sd-agent-resolution-");
    const wagersPath = join(dir, "live-wagers.json");
    const baseRow = {
      WagerType: "S",
      TicketWriter: "Internet",
      AmountWagered: 5000,
      VolumeAmount: 5000,
      ToWinAmount: 4500,
      VIP: "0",
      LiveFlag: "N",
      ShortDesc: "[NFL] - Bills -3 -110",
      InsertDateTime: "2026-11-12T17:50:00Z",
    };
    writeFileSync(
      wagersPath,
      JSON.stringify({
        LIST: [
          {
            ...baseRow,
            WagerNumber: "T1",
            CustomerID: "CUSTX",
            Login: "CUSTX",
            AgentID: "AGENTID_X",
            AgentLogin: "AGENTLOGIN_Y",
          },
          {
            ...baseRow,
            WagerNumber: "T2",
            CustomerID: "CUSTY",
            Login: "CUSTY",
            InsertDateTime: "2026-11-12T17:51:00Z",
          },
        ],
      }),
    );

    const tickerDiags: Array<{ code: string; message: string }> = [];
    const ticker = createBetTickerService({
      cwd: dir,
      candidatePaths: [wagersPath],
      pendingBetsPath: join(dir, "absent-pending.json"),
      captureHealthPath: join(dir, "absent-health.json"),
      parseShortDesc,
      getSharpCustomerIds: () => new Set(),
      onDiagnostic: (d) => tickerDiags.push(d),
    });
    const full = await ticker.getPayload();
    const t1 = full.localFeed.tickets.find((t) => t.ticketId === "T1");
    const t2 = full.localFeed.tickets.find((t) => t.ticketId === "T2");
    expect(t1?.agentId).toBe("AGENTLOGIN_Y");
    expect(t1?.masterAgent).toBe("");
    expect(t2?.agentId).toBe("");
    expect(tickerDiags).toEqual([
      {
        code: "wager.missing_agent",
        message: "1 wager row(s) missing agent; agent left unattributed",
      },
    ]);

    const loaderDiags: Array<{ code: string; message: string }> = [];
    const loader = createDevLiveWagersLoader({
      cwd: dir,
      candidatePaths: [wagersPath],
      loadSharpDeps: async () => ({
        parseShortDesc,
        sharpCustomerIds: new Set(),
      }),
      onDiagnostic: (d) => loaderDiags.push(d),
    });
    const payload = await loader.buildLiveWagersPayload();
    const rows = payload.wagers as Array<Record<string, unknown>>;
    expect(rows.find((r) => r.ticketId === "T1")?.agentId).toBe("AGENTLOGIN_Y");
    expect(rows.find((r) => r.ticketId === "T2")?.agentId).toBe("");
    expect(loaderDiags).toEqual([
      {
        code: "wager.missing_agent",
        message: "1 wager row(s) missing agent; agent left unattributed",
      },
    ]);
  });

  test("agent detail walks to the true root, nulls ambiguous/non-finite levels, and matches AgentLogin-only wagers", async () => {
    const dir = makeTempDir("sd-agents-root-");
    const treePath = join(dir, "agent-tree.json");
    writeFileSync(
      treePath,
      JSON.stringify({
        schemaVersion: 1,
        nodes: {
          ROOT: { l: 1, p: null, t: "M" },
          MID: { l: 2, p: "ROOT", t: "M" },
          LEAF: { l: 3, p: "MID", t: "A" },
          AMBIG: { l: 9, p: "ROOT", t: "A", a: true },
          FLAT: { l: "x", p: "ROOT", t: "A" },
        },
      }),
    );
    const svc = createAgentDetailService({
      cwd: dir,
      agentTreePath: treePath,
      getRecentWagers: async () => [
        {
          ticketId: "T-AGENTLOGIN",
          customerId: "CUST9",
          AgentLogin: "leaf",
          AgentID: "DIFFERENT_CODE",
          alertTier: "RECREATIONAL",
        },
      ],
    });

    const leaf = await svc.getAgentDetail("leaf");
    expect(leaf.masterAgent).toBe("ROOT");
    expect(leaf.level).toBe(3);
    expect(leaf.recentWagers.map((w) => w.ticketId)).toEqual(["T-AGENTLOGIN"]);

    const ambig = await svc.getAgentDetail("AMBIG");
    expect(ambig.level).toBeNull();
    expect(ambig.masterAgent).toBe("ROOT");

    const flat = await svc.getAgentDetail("FLAT");
    expect(flat.level).toBeNull();

    const derived = deriveAgentCustomers([
      {
        customerId: "CUST9",
        AgentID: "AGENTID_X",
        AgentLogin: "agentlogin_y",
        alertTier: "STEAM",
      },
      { customerId: "CUST10", alertTier: "RECREATIONAL" },
    ]);
    expect(derived).toHaveLength(1);
    expect(derived[0]?.agentId).toBe("AGENTLOGIN_Y");
  });

  test("agent detail aligns loader semantics: schema gate, mixed-case keys, ambiguous type, orphan master", async () => {
    const dir = makeTempDir("sd-agents-align-");
    const treePath = join(dir, "agent-tree.json");
    let treeWriteTick = 0;
    const writeTree = (payload: unknown) => {
      writeFileSync(treePath, JSON.stringify(payload));
      // Stamp cache keys on mtime+size; make each rewrite's mtime distinct.
      const at = new Date(Date.now() + 1000 * ++treeWriteTick);
      utimesSync(treePath, at, at);
    };
    const nodes = {
      RootMix: { l: 1, p: null, t: "M" },
      LeafMix: { l: 2, p: "RootMix", t: "A" },
      AMBIG: { l: 9, p: "RootMix", t: "A", a: true },
      ORPHAN: { l: 2, p: "GHOST", t: "A" },
    };
    writeTree({
      schemaVersion: 1,
      source: "test",
      agentCount: 4,
      roots: ["RootMix"],
      nodes,
    });

    const svc = createAgentDetailService({ cwd: dir, agentTreePath: treePath });
    const leaf = await svc.getAgentDetail("leafmix");
    expect(leaf.found).toBe(true);
    expect(leaf.masterAgent).toBe("ROOTMIX");
    expect(leaf.level).toBe(2);
    expect(leaf.agentType).toBe("A");

    const ambig = await svc.getAgentDetail("AMBIG");
    expect(ambig.level).toBeNull();
    expect(ambig.agentType).toBeNull();
    expect(ambig.masterAgent).toBe("ROOTMIX");

    const orphan = await svc.getAgentDetail("ORPHAN");
    expect(orphan.masterAgent).toBeNull();

    const withConduit = createAgentDetailService({
      cwd: dir,
      agentTreePath: treePath,
      getConduits: async () => [
        {
          agentId: "ORPHAN",
          masterAgent: "CONDUITMASTER",
          handleUsd: 1,
          wagers: 1,
        },
      ],
    });
    expect((await withConduit.getAgentDetail("ORPHAN")).masterAgent).toBe(
      "CONDUITMASTER",
    );

    // Schema v2 file: lib reader rejects it, so the detail degrades to
    // not-found instead of reading old-shaped nodes.
    writeTree({
      schemaVersion: 2,
      source: "test",
      agentCount: 4,
      roots: [],
      nodes,
    });
    const rejected = await svc.getAgentDetail("LeafMix");
    expect(rejected.found).toBe(false);
    expect(rejected.level).toBeNull();
    expect(rejected.masterAgent).toBeNull();
  });

  test("agent detail reports tree cycles, missing parents, and schema rejection via onDiagnostic", async () => {
    const dir = makeTempDir("sd-agents-diag-");
    const treePath = join(dir, "agent-tree.json");
    let tick = 0;
    const writeTree = (payload: unknown) => {
      writeFileSync(treePath, JSON.stringify(payload));
      const at = new Date(Date.now() + 1000 * ++tick);
      utimesSync(treePath, at, at);
    };
    const nodes = {
      CYCA: { l: 2, p: "CYCB", t: "A" },
      CYCB: { l: 2, p: "CYCA", t: "M" },
      ORPH: { l: 2, p: "GHOST", t: "A" },
    };
    writeTree({
      schemaVersion: 1,
      source: "test",
      agentCount: 3,
      roots: [],
      nodes,
    });

    const diags: Array<{ readonly code: string; readonly message: string }> =
      [];
    const svc = createAgentDetailService({
      cwd: dir,
      agentTreePath: treePath,
      onDiagnostic: (d) => diags.push(d),
    });
    const cyc = await svc.getAgentDetail("CYCA");
    expect(cyc.found).toBe(true);
    expect(cyc.masterAgent).toBeNull();
    expect(cyc.childAgents).toEqual(["CYCB"]);
    expect(diags.map((d) => d.code)).toContain("agent_tree.cycles");
    expect(diags.map((d) => d.code)).toContain("agent_tree.missing_parents");
    expect(
      diags.find((d) => d.code === "agent_tree.missing_parents")?.message,
    ).toContain("GHOST");

    const schemaDiags: Array<{
      readonly code: string;
      readonly message: string;
    }> = [];
    const schemaSvc = createAgentDetailService({
      cwd: dir,
      agentTreePath: treePath,
      onDiagnostic: (d) => schemaDiags.push(d),
    });
    writeTree({
      schemaVersion: 2,
      source: "test",
      agentCount: 3,
      roots: [],
      nodes,
    });
    const rejected = await schemaSvc.getAgentDetail("CYCA");
    expect(rejected.found).toBe(false);
    expect(schemaDiags.map((d) => d.code)).toContain(
      "agent_tree.schema_unsupported",
    );
  });

  test("agent detail content-stamps the tree cache and validates alert tiers", async () => {
    const dir = makeTempDir("sd-agents-stamp-");
    const treePath = join(dir, "agent-tree.json");
    const fixedTime = new Date("2026-11-10T00:00:00.000Z");
    const writeTree = (root: string) => {
      writeFileSync(
        treePath,
        JSON.stringify({
          schemaVersion: 1,
          source: "test",
          agentCount: 3,
          roots: [root],
          nodes: {
            [root]: { l: 1, p: null, t: "M" },
            MID: { l: 2, p: root, t: "M" },
            LEAF: { l: 3, p: "MID", t: "A" },
          },
        }),
      );
      // Same mtime and same byte length for both roots: only a content
      // stamp can tell the rewrite apart from the cached tree.
      utimesSync(treePath, fixedTime, fixedTime);
    };
    writeTree("ROOT");

    const svc = createAgentDetailService({
      cwd: dir,
      agentTreePath: treePath,
      getRecentWagers: async () => [
        {
          ticketId: "T-BOGUS",
          customerId: "CUST9",
          AgentLogin: "leaf",
          alertTier: "bogus-tier",
        },
        {
          ticketId: "T-STEAM",
          customerId: "CUST9",
          AgentLogin: "leaf",
          alertTier: "steam",
        },
      ],
    });
    const before = await svc.getAgentDetail("LEAF");
    expect(before.masterAgent).toBe("ROOT");
    expect(before.recentWagers.map((w) => w.alertTier)).toEqual([
      "RECREATIONAL",
      "STEAM",
    ]);

    writeTree("ROKT");
    const after = await svc.getAgentDetail("LEAF");
    expect(after.masterAgent).toBe("ROKT");
  });

  test("agent detail reports a missing tree file instead of degrading silently", async () => {
    const dir = makeTempDir("sd-agents-missing-");
    const diags: Array<{ readonly code: string; readonly message: string }> =
      [];
    const svc = createAgentDetailService({
      cwd: dir,
      agentTreePath: join(dir, "does-not-exist.json"),
      onDiagnostic: (d) => diags.push(d),
    });
    const detail = await svc.getAgentDetail("LEAF");
    expect(detail.found).toBe(false);
    expect(diags.map((d) => d.code)).toContain("agent_tree.missing");
  });

  test("agent detail refuses an oversized tree file without reading it", async () => {
    const dir = makeTempDir("sd-agents-oversized-");
    const treePath = join(dir, "agent-tree.json");
    // Valid schema header, then padding past any sane tree size: the loader
    // must gate on size before hashing/parsing the whole file.
    const payload = `{"schemaVersion":1,"nodes":{}}${" ".repeat(9 * 1024 * 1024)}`;
    writeFileSync(treePath, payload);
    const diags: Array<{ readonly code: string; readonly message: string }> =
      [];
    const svc = createAgentDetailService({
      cwd: dir,
      agentTreePath: treePath,
      onDiagnostic: (d) => diags.push(d),
    });
    const detail = await svc.getAgentDetail("LEAF");
    expect(detail.found).toBe(false);
    expect(diags.map((d) => d.code)).toContain("agent_tree.too_large");
  });

  test("a throwing diagnostic sink cannot break the detail response", async () => {
    const dir = makeTempDir("sd-agents-sink-");
    const treePath = join(dir, "agent-tree.json");
    writeFileSync(
      treePath,
      JSON.stringify({
        schemaVersion: 1,
        source: "test",
        agentCount: 2,
        roots: [],
        nodes: {
          CYCA: { l: 2, p: "CYCB", t: "A" },
          CYCB: { l: 2, p: "CYCA", t: "M" },
        },
      }),
    );
    const svc = createAgentDetailService({
      cwd: dir,
      agentTreePath: treePath,
      onDiagnostic: () => {
        throw new Error("sink exploded");
      },
    });
    // The cyclic tree makes the loader emit a diagnostic on every load;
    // the throw must be contained, not propagated into the request.
    const detail = await svc.getAgentDetail("CYCA");
    expect(detail.found).toBe(true);
    expect(detail.masterAgent).toBeNull();
  });

  test("createAgentDetailService resolves agent hierarchy, conduit metrics, customers, and unknown agents", async () => {
    const dir = makeTempDir("sd-agents-");
    const treePath = join(dir, "agent-tree.json");
    writeFileSync(
      treePath,
      JSON.stringify({
        schemaVersion: 1,
        nodes: {
          FAKEMONEY: { l: 3, p: "NOLAWOLF", t: "Agent" },
          SUB1: { l: 4, p: "FAKEMONEY", t: "SubAgent" },
        },
      }),
    );

    const agentSvc = createAgentDetailService({
      cwd: dir,
      agentTreePath: treePath,
      getConduits: async () => [
        {
          agentId: "FAKEMONEY",
          masterAgent: "NOLAWOLF",
          handleUsd: 1200000,
          wagers: 400,
          topCustomer: "VIP1",
          concentrationPct: 88.5,
          isProxyConduit: true,
        },
      ],
      getCustomers: () => [
        {
          id: "VIP1",
          agentId: "FAKEMONEY",
          tier: "TIER_1",
          score: 9.4,
          recommendedLimitUsd: 250,
          holdPct: -4.2,
        },
      ],
      getRecentWagers: async () => [
        {
          ticketId: "W-1",
          customerId: "VIP1",
          agentId: "FAKEMONEY",
          sport: "NFL",
          betType: "Spread",
          selection: "Chiefs -3",
          riskUsd: 1100,
          toWinUsd: 1000,
          ticketWriter: "Internet",
          alertTier: "CRITICAL",
          timestamp: "12:00",
        },
      ],
    });

    const found = await agentSvc.getAgentDetail("fakemoney");
    expect(found.found).toBe(true);
    expect(found.agentId).toBe("FAKEMONEY");
    expect(found.masterAgent).toBe("NOLAWOLF");
    expect(found.childAgents).toEqual(["SUB1"]);
    expect(found.conduit30d?.isProxyConduit).toBe(true);
    expect(found.customers.length).toBe(1);
    expect(found.recentWagers.length).toBe(1);
    expect(found.autoExecute).toBe(false);

    const missing = await agentSvc.getAgentDetail("NONEXISTENT_AGENT_999");
    expect(missing.found).toBe(false);
    expect(missing.childAgents).toEqual([]);
  });

  test("deriveAgentCustomers keys by agent+customer, keeps the highest tier, and leaves unmeasured metrics null", () => {
    const derived = deriveAgentCustomers(
      [
        {
          customerId: "NA108_0",
          agentId: "NATE318",
          alertTier: "RECREATIONAL",
        },
        { customerId: "NA108_0", agentId: "NATE318", alertTier: "STEAM" },
        { customerId: "NA108_0", agentId: "OTHER9", alertTier: "CRITICAL" },
        { customerId: "  ", agentId: "NATE318", alertTier: "CRITICAL" },
        { customerId: "VIP1", agentId: "NATE318", alertTier: "LATENCY" },
      ],
      (id) =>
        id === "VIP1"
          ? {
              tierLabel: "TIER_1",
              compositeScore: 8.5,
              recommendedLimitUsd: 2500,
            }
          : null,
    );

    expect(derived).toHaveLength(3);
    const nate = derived.find(
      (c) => c.agentId === "NATE318" && c.id === "NA108_0",
    );
    // Feed-only customer: identity + tier are measured, metrics stay null (never 0).
    expect(nate).toEqual({
      id: "NA108_0",
      agentId: "NATE318",
      tier: "STEAM",
      score: null,
      recommendedLimitUsd: null,
      holdPct: null,
    });
    expect(derived.find((c) => c.id === "VIP1")).toEqual({
      id: "VIP1",
      agentId: "NATE318",
      tier: "TIER_1",
      score: 8.5,
      recommendedLimitUsd: 2500,
      holdPct: null,
    });
  });

  test("agent detail passes unmeasured customer metrics through as null and sorts measured scores first", async () => {
    const dir = makeTempDir("sd-agents-null-");
    const agentSvc = createAgentDetailService({
      cwd: dir,
      getCustomers: () => [
        {
          id: "UNMEASURED1",
          agentId: "NATE318",
          tier: "RECREATIONAL",
          score: null,
          recommendedLimitUsd: null,
          holdPct: null,
        },
        {
          id: "MEASURED1",
          agentId: "NATE318",
          tier: "TIER_2",
          score: 7.25,
          recommendedLimitUsd: 1000,
          holdPct: 3.5,
        },
      ],
    });

    const detail = await agentSvc.getAgentDetail("NATE318");
    expect(detail.customers.map((c) => c.id)).toEqual([
      "MEASURED1",
      "UNMEASURED1",
    ]);
    expect(detail.customers[1]).toEqual({
      id: "UNMEASURED1",
      tier: "RECREATIONAL",
      score: null,
      recommendedLimitUsd: null,
      holdPct: null,
    });
  });

  test("probeDaemon4020Status treats HTTP 503 /health JSON as reachable degraded instead of offline", async () => {
    const fixedNow = new Date("2026-11-14T03:45:00.000Z");

    const status503 = await probeDaemon4020Status({
      now: () => fixedNow,
      fetchImpl: async () =>
        Response.json(
          {
            status: "down",
            operationalStatus: "down",
            degradedReasons: [
              {
                message: "F402 session expired",
                kind: "auth",
                severity: "error",
              },
              {
                message: "GSLive session expired (Cloudflare blocks auto-mint)",
                kind: "auth",
                severity: "error",
              },
            ],
          },
          { status: 503 },
        ),
    });
    expect(status503.online).toBe(true);
    expect(status503.state).toBe("degraded");
    expect(status503.operationalStatus).toBe("down");
    expect(status503.status).toBe(503);
    expect(status503.latencyMs).toBeGreaterThanOrEqual(1);
    expect(status503.reason).toContain("HTTP 503");
    expect(status503.reason).toContain("F402 session expired");
    expect(resolveDaemon4020State(status503)).toBe("degraded");

    const status200Degraded = await probeDaemon4020Status({
      now: () => fixedNow,
      fetchImpl: async () =>
        Response.json(
          {
            status: "degraded",
            operationalStatus: "degraded",
            degradedReasons: [
              {
                message: "R2 sink 'f402-bet-ticker' publish is stale",
                kind: "publish",
                severity: "warn",
              },
            ],
          },
          { status: 200 },
        ),
    });
    expect(status200Degraded.online).toBe(true);
    expect(status200Degraded.state).toBe("degraded");
    expect(status200Degraded.operationalStatus).toBe("degraded");
    expect(status200Degraded.reason).toContain("f402-bet-ticker");
    expect(resolveDaemon4020State(status200Degraded)).toBe("degraded");

    const status404 = await probeDaemon4020Status({
      now: () => fixedNow,
      fetchImpl: async () => new Response(null, { status: 404 }),
    });
    expect(status404.online).toBe(false);
    expect(status404.state).toBe("offline");
    expect(resolveDaemon4020State(status404)).toBe("offline");
  });

  test("every R2 remediation command names a real package script", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { scripts?: Record<string, string> };
    for (const target of R2_PIPELINE_TARGETS) {
      const match = /^bun run (\S+)/.exec(target.remediationCommand);
      expect(match).not.toBeNull();
      expect(pkg.scripts?.[match?.[1] ?? ""]).toBeDefined();
    }
  });
});
