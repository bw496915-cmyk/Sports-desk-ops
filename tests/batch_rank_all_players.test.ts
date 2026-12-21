import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadAppConfig, sourceRefPath } from "../lib/config/index.ts";
import {
  PROD_LOAD_CONTEXT,
  STRICT_LOAD_CONTEXT,
} from "../lib/errors/policy.ts";
import {
  getOrComputeRanking,
  peekCachedRankedPlayer,
  resetBatchedRankingCache,
} from "../scripts/batch_rank_all_players.ts";
import { peekCachedRankedPlayer as peekEnrichedRankedPlayer } from "../lib/customer_rankings.ts";

const FIXTURE_NAME = "batch_rank_all_players/generated-corpus";
const FIXTURE_GENERATION = "betRow-template-v1";

beforeAll(() => {
  const hash = new Bun.CryptoHasher("sha256")
    .update(FIXTURE_GENERATION)
    .digest("hex")
    .slice(0, 16);
  console.log(
    `[fixture] ${FIXTURE_NAME} generation=${FIXTURE_GENERATION} sha256:${hash}`,
  );
});

function betRow(login: string, date: string): string {
  return JSON.stringify({
    Login: login,
    CustomerID: login,
    AgentID: "AGENT1",
    AmountWagered: 5000,
    ToWinAmount: 4500,
    InsertDateTime: date,
    WagerType: "S",
    TicketWriter: "Internet",
    ShortDesc: "NFL Football Spread",
  });
}

describe("batch-rank JSONL streaming", () => {
  test("skips malformed and blank lines, ranks the good rows, and reports the corpus window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-rank-stream-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      const rows = [
        JSON.stringify({
          Login: "ALICE1",
          CustomerID: "ALICE1",
          AgentID: "AGENT1",
          AmountWagered: 100,
          ToWinAmount: 90,
          InsertDateTime: "2026-11-01 10:00:00",
          WagerType: "S",
          TicketWriter: "Internet",
          ShortDesc: "NFL Football Spread",
        }),
        "BAD",
        "",
        JSON.stringify({
          Login: "BOB22",
          CustomerID: "BOB22",
          AgentID: "AGENT2",
          AmountWagered: 250,
          ToWinAmount: 227,
          InsertDateTime: "2026-11-09 12:00:00",
          WagerType: "S",
          TicketWriter: "Internet",
          ShortDesc: "NBA Basketball Moneyline",
        }),
      ];
      writeFileSync(corpusPath, `${rows.join("\n")}\n`, "utf8");

      const res = await getOrComputeRanking(corpusPath, 1000, undefined, {
        windowCutoff: "2026-10-01",
      });
      expect(res.baseResult.totalPlayers).toBe(2);
      expect(res.baseResult.totalWagers).toBe(2);
      expect(res.baseResult.windowStart).toBe("2026-11-01");
      expect(res.baseResult.windowEnd).toBe("2026-11-09");
      expect(res.allRankedPlayers.map((p) => p.customerId).sort()).toEqual([
        "ALICE1",
        "BOB22",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("limit counts in-window rows only, not scanned stale rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-rank-limit-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      const rows = [
        ...Array.from({ length: 10 }, () =>
          betRow("STALE1", "2026-10-01 10:00:00"),
        ),
        betRow("FRESH1", "2026-11-05 10:00:00"),
        betRow("FRESH1", "2026-11-06 10:00:00"),
        betRow("FRESH1", "2026-11-07 10:00:00"),
      ];
      writeFileSync(corpusPath, `${rows.join("\n")}\n`, "utf8");

      const cfg = loadAppConfig({
        sources: {
          betsCorpus: {
            kind: "fixture",
            path: corpusPath,
            generation: FIXTURE_GENERATION,
          },
        },
      });
      const resolvedPath = sourceRefPath(cfg.sources.betsCorpus)!;
      const res = await getOrComputeRanking(resolvedPath, 1000, 2, {
        windowCutoff: "2026-10-15",
      });
      expect(res.baseResult.totalWagersScanned).toBe(12);
      expect(res.baseResult.totalWagers).toBe(2);
      expect(res.allRankedPlayers.map((p) => p.customerId)).toEqual(["FRESH1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI exits nonzero with a stale-window warning when no players rank", () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-rank-cli-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      writeFileSync(
        corpusPath,
        `${betRow("STALE1", "2026-10-01 10:00:00")}\n`,
        "utf8",
      );
      const proc = Bun.spawnSync(
        [
          "bun",
          "run",
          "scripts/batch_rank_all_players.ts",
          "--input",
          corpusPath,
          "--out",
          join(dir, "out.json"),
        ],
        {
          cwd: resolve(import.meta.dir, ".."),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(proc.exitCode).toBe(1);
      expect(proc.stderr.toString()).toContain("no in-window players ranked");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PROD collects malformed-line diagnostics; STRICT fails fast", async () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-rank-diag-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      writeFileSync(
        corpusPath,
        `BAD\n${betRow("FRESH1", "2026-11-05 10:00:00")}\n`,
        "utf8",
      );
      const seen: string[] = [];
      const res = await getOrComputeRanking(corpusPath, 1000, undefined, {
        windowCutoff: "2026-10-15",
        loadContext: PROD_LOAD_CONTEXT,
        onDiagnostic: (d) => seen.push(d.code),
      });
      expect(seen).toEqual(["batch_rank.malformed_json"]);
      expect(res.baseResult.totalPlayers).toBe(1);

      await expect(
        getOrComputeRanking(corpusPath, 1000, undefined, {
          windowCutoff: "2026-10-15",
          loadContext: STRICT_LOAD_CONTEXT,
        }),
      ).rejects.toThrow(/batch_rank\.malformed_json/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI with malformed rows exits 2 degraded in PROD and 1 fatal under --strict", () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-rank-cli-diag-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      const recent = `${new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)} 10:00:00`;
      writeFileSync(corpusPath, `BAD\n${betRow("FRESH1", recent)}\n`, "utf8");
      const run = (extra: string[]) =>
        Bun.spawnSync(
          [
            "bun",
            "run",
            "scripts/batch_rank_all_players.ts",
            "--input",
            corpusPath,
            "--out",
            join(dir, "out.json"),
            ...extra,
          ],
          {
            cwd: resolve(import.meta.dir, ".."),
            stdout: "pipe",
            stderr: "pipe",
          },
        );

      const prod = run([]);
      expect(prod.exitCode).toBe(2);
      expect(prod.stderr.toString()).toContain(
        "[load][warn] batch_rank.malformed_json",
      );

      const strict = run(["--strict"]);
      expect(strict.exitCode).not.toBe(0);
      expect(strict.stderr.toString()).toContain(
        "[load][fatal] batch_rank.malformed_json",
      );
      expect(strict.exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("peek returns the newest cached window, not the oldest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-rank-peek-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      writeFileSync(
        corpusPath,
        [
          betRow("PROBE1", "2026-11-05 10:00:00"),
          betRow("PROBE1", "2026-11-06 10:00:00"),
        ].join("\n") + "\n",
        "utf8",
      );
      resetBatchedRankingCache();
      const wide = await getOrComputeRanking(corpusPath, 1000, undefined, {
        windowCutoff: "2026-10-15",
      });
      expect(wide.allRankedPlayers[0]?.totalWagers).toBe(2);
      const narrow = await getOrComputeRanking(corpusPath, 1000, undefined, {
        windowCutoff: "2026-11-06",
      });
      expect(narrow.allRankedPlayers[0]?.totalWagers).toBe(1);

      const peeked = peekCachedRankedPlayer("PROBE1");
      expect(peeked?.totalWagers).toBe(1);
      expect(peeked?.handleUsd).toBe(50);
    } finally {
      resetBatchedRankingCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("peek newest-wins across corpora; re-touching a cache entry restores its recency", async () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-rank-peek-corpora-"));
    try {
      const corpusA = join(dir, "a.jsonl");
      const corpusB = join(dir, "b.jsonl");
      writeFileSync(
        corpusA,
        `${betRow("MULTICORP1", "2026-11-05 10:00:00")}\n`,
        "utf8",
      );
      writeFileSync(
        corpusB,
        [
          betRow("MULTICORP1", "2026-11-05 10:00:00"),
          betRow("MULTICORP1", "2026-11-06 10:00:00"),
          betRow("MULTICORP1", "2026-11-07 10:00:00"),
        ].join("\n") + "\n",
        "utf8",
      );
      const opts = { windowCutoff: "2026-10-15" };
      resetBatchedRankingCache();
      await getOrComputeRanking(corpusA, 1000, undefined, opts);
      await getOrComputeRanking(corpusB, 1000, undefined, opts);
      // Newest corpus wins across entries (no corpus filter in peek).
      expect(peekCachedRankedPlayer("MULTICORP1")?.handleUsd).toBe(150);

      // A cache hit touches A to most-recently-used, so peek flips back.
      await getOrComputeRanking(corpusA, 1000, undefined, opts);
      expect(peekCachedRankedPlayer("MULTICORP1")?.handleUsd).toBe(50);
    } finally {
      resetBatchedRankingCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("proxy conduit flag is set on the record at ranking time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-rank-proxy-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      const bigRow = (
        login: string,
        agentLogin: string,
        amountCents = 30_000_000,
      ) =>
        JSON.stringify({
          Login: login,
          CustomerID: login,
          AgentID: agentLogin,
          AgentLogin: agentLogin,
          AmountWagered: amountCents, // cents ($300k default per wager)
          ToWinAmount: 27_000_000,
          InsertDateTime: "2026-11-05 10:00:00",
          WagerType: "S",
          TicketWriter: "Internet",
          ShortDesc: "NFL Football Spread",
        });
      writeFileSync(
        corpusPath,
        [
          bigRow("WHALE1", "SOLOAGENT"),
          bigRow("WHALE1", "SOLOAGENT"),
          bigRow("WHALE2", "SOLOAGENT", 5000),
          bigRow("SPLIT_A", "DUOAGENT"),
          bigRow("SPLIT_B", "DUOAGENT"),
        ].join("\n") + "\n",
        "utf8",
      );
      resetBatchedRankingCache();
      const res = await getOrComputeRanking(corpusPath, 1000, undefined, {
        windowCutoff: "2026-10-15",
      });
      const byId = new Map(res.allRankedPlayers.map((p) => [p.customerId, p]));
      expect(byId.get("WHALE1")?.isProxyConduit).toBe(true);
      // Top-only semantics: other customers of a proxy group stay unflagged,
      // matching the wrapper rollup (topCustomer === customerId).
      expect(byId.get("WHALE2")?.isProxyConduit).toBeUndefined();
      expect(byId.get("SPLIT_A")?.isProxyConduit).toBeUndefined();
      expect(peekCachedRankedPlayer("WHALE1")?.isProxyConduit).toBe(true);
      expect(peekEnrichedRankedPlayer("WHALE1")?.isProxyConduit).toBe(true);
      expect(peekEnrichedRankedPlayer("SPLIT_A")?.isProxyConduit).toBe(false);
      expect(peekEnrichedRankedPlayer("WHALE2")?.isProxyConduit).toBe(false);
    } finally {
      resetBatchedRankingCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dominant agent by handle wins attribution; max stake is exact past the reservoir cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-rank-dominant-"));
    try {
      const corpusPath = join(dir, "f402-bets.jsonl");
      const row = (login: string, agentLogin: string, amountCents: number) =>
        JSON.stringify({
          Login: login,
          CustomerID: login,
          AgentID: agentLogin,
          AgentLogin: agentLogin,
          AmountWagered: amountCents,
          ToWinAmount: 4500,
          InsertDateTime: "2026-11-05 10:00:00",
          WagerType: "S",
          TicketWriter: "Internet",
          ShortDesc: "NFL Football Spread",
        });
      const rows = [
        // MULTI1: first-seen agent AG_A ($100 total) vs later AG_B ($5,000).
        row("MULTI1", "AG_A", 5000),
        row("MULTI1", "AG_A", 5000),
        row("MULTI1", "AG_B", 500_000),
        // MAXP: 300 small wagers, then one huge stake past the 256 sample cap.
        ...Array.from({ length: 300 }, () => row("MAXP", "AG_C", 100)),
        row("MAXP", "AG_C", 999_999),
      ];
      writeFileSync(corpusPath, `${rows.join("\n")}\n`, "utf8");
      resetBatchedRankingCache();
      const res = await getOrComputeRanking(corpusPath, 1000, undefined, {
        windowCutoff: "2026-10-15",
      });
      const byId = new Map(res.allRankedPlayers.map((p) => [p.customerId, p]));
      expect(byId.get("MULTI1")?.agentId).toBe("AG_B");
      expect(byId.get("MULTI1")?.agentKey).toBe("AG_B");
      expect(byId.get("MAXP")?.maxStakeUsd).toBe(9999.99);
    } finally {
      resetBatchedRankingCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
