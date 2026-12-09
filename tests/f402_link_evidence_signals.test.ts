import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AnalyzedAccount,
  LedgerRow,
  PullProjection,
  WagerRow,
  WeblogRow,
} from "../lib/f402_analyze_ingest.ts";
import { linkAccounts } from "../lib/f402_analyze_link.ts";

const hashIp = (ip: string): string => `hash:${ip}`;

function makeAccount(accountId: string): AnalyzedAccount {
  return {
    accountId,
    login: accountId,
    nameFirst: accountId,
    agentBySnapshot: { s1: "AG1" },
    snapshots: ["s1"],
    creditLimitCents: 100_000,
    agentChanged: false,
  };
}

function makeProjection(overrides: Partial<PullProjection>): PullProjection {
  return {
    inDir: join(tmpdir(), "example-f402-evidence"),
    accounts: [],
    ledger: [],
    weblog: [],
    wagers: [],
    censusSnapshots: [],
    snapshotIds: ["s1"],
    censusSnapshotCount: 1,
    ...overrides,
  };
}

function makeWager(
  accountId: string,
  idx: number,
  amountWagered: number,
  sport: string,
  market: string,
  period: string,
): WagerRow {
  const acceptedMs = Date.parse("2026-11-01T12:00:00.000Z") + idx * 60_000;
  return {
    source: "ticker",
    accountId,
    ticketNumber: `${accountId}-${idx}`,
    wagerNumber: "1",
    playNumber: "1",
    amountWagered,
    toWinAmount: Math.round(amountWagered * 0.9),
    acceptedDateTime: new Date(acceptedMs).toISOString(),
    acceptedMs,
    wagerType: "S",
    sport,
    market,
    period,
    description: `${sport} ${market} ${period} #${idx}`,
    legs: [],
    origLine: null,
    adjLine: null,
    documentNumber: null,
    gradeNum: null,
  };
}

function edgeEvidenceTypes(
  report: ReturnType<typeof linkAccounts>,
  a: string,
  b: string,
): string[] {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const edge = report.edges.find((e) => e.a === lo && e.b === hi);
  return edge ? edge.evidence.map((item) => item.type) : [];
}

describe("f402_analyze_link evidence collectors for previously untested signals", () => {
  test("matching_deposit_withdrawal links matching E/I cash pairs within window and ignores late or mismatched amounts", () => {
    const baseMs = Date.parse("2026-11-01T12:00:00.000Z");
    const ledger: LedgerRow[] = [
      {
        accountId: "ACC_DEP",
        documentNumber: 1,
        tranCode: "C",
        tranType: "E",
        kindLabel: "Deposit",
        family: "deposit",
        amountCents: 250_000,
        signedAmountCents: 250_000,
        balanceCents: 250_000,
        enteredBy: "system",
        description: "Deposit",
        tranDateTime: new Date(baseMs).toISOString(),
        tranMs: baseMs,
        ticket: null,
        gradeNum: null,
        deleted: false,
      },
      {
        accountId: "ACC_WD",
        documentNumber: 2,
        tranCode: "D",
        tranType: "I",
        kindLabel: "Withdrawal",
        family: "withdrawal",
        amountCents: 250_000,
        signedAmountCents: -250_000,
        balanceCents: 0,
        enteredBy: "system",
        description: "Withdrawal",
        tranDateTime: new Date(baseMs + 2 * 60 * 60_000).toISOString(),
        tranMs: baseMs + 2 * 60 * 60_000,
        ticket: null,
        gradeNum: null,
        deleted: false,
      },
      {
        accountId: "ACC_LATE",
        documentNumber: 3,
        tranCode: "D",
        tranType: "I",
        kindLabel: "Withdrawal",
        family: "withdrawal",
        amountCents: 250_000,
        signedAmountCents: -250_000,
        balanceCents: 0,
        enteredBy: "system",
        description: "Withdrawal outside 24h window",
        tranDateTime: new Date(baseMs + 30 * 60 * 60_000).toISOString(),
        tranMs: baseMs + 30 * 60 * 60_000,
        ticket: null,
        gradeNum: null,
        deleted: false,
      },
      {
        accountId: "ACC_DIFF",
        documentNumber: 4,
        tranCode: "D",
        tranType: "I",
        kindLabel: "Withdrawal",
        family: "withdrawal",
        amountCents: 175_000,
        signedAmountCents: -175_000,
        balanceCents: 0,
        enteredBy: "system",
        description: "Different amount withdrawal",
        tranDateTime: new Date(baseMs + 10 * 60_000).toISOString(),
        tranMs: baseMs + 10 * 60_000,
        ticket: null,
        gradeNum: null,
        deleted: false,
      },
    ];

    const report = linkAccounts(
      makeProjection({
        accounts: [
          makeAccount("ACC_DEP"),
          makeAccount("ACC_WD"),
          makeAccount("ACC_LATE"),
          makeAccount("ACC_DIFF"),
        ],
        ledger,
      }),
      { hashIp, minEdgeScore: 0.1 },
    );

    expect(edgeEvidenceTypes(report, "ACC_DEP", "ACC_WD")).toContain(
      "matching_deposit_withdrawal",
    );
    const matchEdge = report.edges.find(
      (e) => e.a === "ACC_DEP" && e.b === "ACC_WD",
    );
    const cashItem = matchEdge?.evidence.find(
      (i) => i.type === "matching_deposit_withdrawal",
    );
    expect(cashItem?.amountCents).toBe(250_000);
    expect(edgeEvidenceTypes(report, "ACC_DEP", "ACC_LATE")).not.toContain(
      "matching_deposit_withdrawal",
    );
    expect(edgeEvidenceTypes(report, "ACC_DEP", "ACC_DIFF")).not.toContain(
      "matching_deposit_withdrawal",
    );
  });

  test("stake_fingerprint links accounts with matching non-round stake distributions and ignores round decoys or low-volume accounts", () => {
    const accounts = [
      makeAccount("STK1"),
      makeAccount("STK2"),
      makeAccount("STK_DECOY"),
      makeAccount("STK_FEW"),
      makeAccount("STK_BG1"),
      makeAccount("STK_BG2"),
      makeAccount("STK_BG3"),
    ];
    const wagers: WagerRow[] = [
      // STK1 & STK2 share identical non-round stake distribution (4 bets >= 3)
      makeWager("STK1", 1, 137, "NFL", "Spread", "Game"),
      makeWager("STK1", 2, 137, "NBA", "Total", "Game"),
      makeWager("STK1", 3, 273, "NHL", "Moneyline", "Game"),
      makeWager("STK1", 4, 273, "MLB", "Spread", "Game"),
      makeWager("STK2", 1, 137, "MLB", "Total", "Game"),
      makeWager("STK2", 2, 137, "NHL", "Spread", "Game"),
      makeWager("STK2", 3, 273, "NFL", "Moneyline", "Game"),
      makeWager("STK2", 4, 273, "NBA", "Spread", "Game"),
      // STK_DECOY uses round $500 stakes (different bucket & roundRate)
      makeWager("STK_DECOY", 1, 500, "NFL", "Spread", "Game"),
      makeWager("STK_DECOY", 2, 500, "NFL", "Spread", "Game"),
      makeWager("STK_DECOY", 3, 500, "NFL", "Spread", "Game"),
      makeWager("STK_DECOY", 4, 500, "NFL", "Spread", "Game"),
      // STK_FEW has only 2 wagers (< minimum 3)
      makeWager("STK_FEW", 1, 137, "NFL", "Spread", "Game"),
      makeWager("STK_FEW", 2, 273, "NBA", "Total", "Game"),
    ];

    const report = linkAccounts(makeProjection({ accounts, wagers }), {
      hashIp,
      minEdgeScore: 0.1,
    });

    expect(edgeEvidenceTypes(report, "STK1", "STK2")).toContain(
      "stake_fingerprint",
    );
    expect(edgeEvidenceTypes(report, "STK1", "STK_DECOY")).not.toContain(
      "stake_fingerprint",
    );
    expect(edgeEvidenceTypes(report, "STK1", "STK_FEW")).not.toContain(
      "stake_fingerprint",
    );
  });

  test("sport_market_mix links accounts sharing a niche sport/market/period distribution and ignores mismatched or low-volume decoys", () => {
    const accounts = [
      makeAccount("MIX1"),
      makeAccount("MIX2"),
      makeAccount("MIX_DECOY"),
      makeAccount("MIX_FEW"),
      makeAccount("MIX_BG1"),
      makeAccount("MIX_BG2"),
      makeAccount("MIX_BG3"),
      makeAccount("MIX_BG4"),
    ];
    const wagers: WagerRow[] = [];
    for (let i = 0; i < 6; i += 1) {
      wagers.push(makeWager("MIX1", i, 100 + i * 37, "NHL", "Total", "1P"));
      wagers.push(makeWager("MIX2", i, 211 + i * 41, "NHL", "Total", "1P"));
      wagers.push(
        makeWager("MIX_DECOY", i, 300 + i * 19, "NBA", "Spread", "Game"),
      );
    }
    // Only 4 wagers (< minimum 5)
    for (let i = 0; i < 4; i += 1) {
      wagers.push(makeWager("MIX_FEW", i, 150, "NHL", "Total", "1P"));
    }

    const report = linkAccounts(makeProjection({ accounts, wagers }), {
      hashIp,
      minEdgeScore: 0.1,
    });

    expect(edgeEvidenceTypes(report, "MIX1", "MIX2")).toContain(
      "sport_market_mix",
    );
    expect(edgeEvidenceTypes(report, "MIX1", "MIX_DECOY")).not.toContain(
      "sport_market_mix",
    );
    expect(edgeEvidenceTypes(report, "MIX1", "MIX_FEW")).not.toContain(
      "sport_market_mix",
    );
  });

  test("same_device_timing links accounts using an identical non-generic device fingerprint within 15m and ignores late or distinct fingerprints", () => {
    const baseMs = Date.parse("2026-11-01T14:00:00.000Z");
    const makeWeblog = (
      loginId: string,
      offsetMs: number,
      ipAddress: string,
      deviceClass: "M" | "D" | "UNKNOWN",
      clientVersion: string | null,
      skinDomain: string | null,
    ): WeblogRow => ({
      accessDateTime: new Date(baseMs + offsetMs).toISOString(),
      accessMs: baseMs + offsetMs,
      ipAddress,
      loginId,
      operation: "Login",
      data: "",
      ticket: null,
      actionKind: "LOGIN",
      deviceClass,
      clientVersion,
      skinDomain,
      risk: null,
      win: null,
    });

    const accounts = [
      makeAccount("DEV1"),
      makeAccount("DEV2"),
      makeAccount("DEV_LATE"),
      makeAccount("DEV_OTHER"),
      makeAccount("DEV_BG1"),
      makeAccount("DEV_BG2"),
    ];
    const weblog: WeblogRow[] = [
      makeWeblog("DEV1", 0, "198.51.100.11", "M", "4.2.1", "play.example.test"),
      makeWeblog(
        "DEV2",
        3 * 60_000,
        "198.51.100.12",
        "M",
        "4.2.1",
        "play.example.test",
      ),
      // 30 minutes later: outside 15m deviceWindowMs
      makeWeblog(
        "DEV_LATE",
        30 * 60_000,
        "198.51.100.13",
        "M",
        "4.2.1",
        "play.example.test",
      ),
      // Same timestamp but different clientVersion
      makeWeblog(
        "DEV_OTHER",
        60_000,
        "198.51.100.14",
        "M",
        "5.0.0",
        "play.example.test",
      ),
    ];

    const report = linkAccounts(makeProjection({ accounts, weblog }), {
      hashIp,
      minEdgeScore: 0.1,
    });

    expect(edgeEvidenceTypes(report, "DEV1", "DEV2")).toContain(
      "same_device_timing",
    );
    expect(edgeEvidenceTypes(report, "DEV1", "DEV_LATE")).not.toContain(
      "same_device_timing",
    );
    expect(edgeEvidenceTypes(report, "DEV1", "DEV_OTHER")).not.toContain(
      "same_device_timing",
    );
  });
});
