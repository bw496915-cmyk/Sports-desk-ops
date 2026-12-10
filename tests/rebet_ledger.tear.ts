/**
 * @file tests/rebet_ledger.tear.ts
 * @description Model of the rebet paper ledger's append path.
 *
 * Two lanes can record the same opportunity in one step. The check reads the
 * ledger file: each dedupe key is one opportunity row, and every JSONL line parses.
 */

import { mkdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import type { RebetOpportunity } from "../lib/rebet_engine.ts";
import {
  appendRebetOpportunities,
  readRebetLedger,
  resolveRebetLedgerPath,
} from "../lib/rebet_ledger.ts";

const FIXED_AT = new Date("2026-01-01T00:00:00.000Z");

type Bet = "a" | "b";
type Act = { readonly op: "append"; readonly bet: Bet; readonly lane: 1 | 2 };
type AppendReply = { readonly written: number; readonly skipped: number };
type Snap = {
  readonly opportunityKeys: readonly string[];
  readonly parsedRows: number;
  readonly nonEmptyLines: number;
};

function opportunity(bet: Bet): RebetOpportunity {
  const betKey = bet === "a" ? "b1" : "b2";
  return {
    id: `${betKey}|kalshi|taker`,
    betKey,
    eventLabel: "Event One",
    league: "NFL",
    marketType: "moneyline",
    line: null,
    side: "home",
    venue: "kalshi",
    style: "taker",
    fairProb: 0.55,
    venuePrice: 0.5,
    limitPrice: null,
    edgeBps: 500,
    stakeUsd: 10,
    contracts: 20,
    marketTicker: "KX-NFL-1",
    polyMarketId: null,
    outcomeName: "Home",
    reasons: ["edge"],
  };
}

function isAppendReply(value: unknown): value is AppendReply {
  if (value === null || typeof value !== "object") return false;
  if (!("written" in value) || !("skipped" in value)) return false;
  return typeof value.written === "number" && typeof value.skipped === "number";
}

const ledger = host<string, Act, AppendReply, Snap>({
  open: (ctx) => {
    const root = join(ctx.dataDir, "book");
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    return root;
  },
  close: (root) => {
    rmSync(root, { recursive: true, force: true });
  },
  act: (root, action) =>
    appendRebetOpportunities(root, [opportunity(action.bet)], {
      now: FIXED_AT,
    }),
  async observe(root): Promise<Snap> {
    const path = resolveRebetLedgerPath(root);
    let text = "";
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code?: unknown }).code)
          : undefined;
      if (code !== "ENOENT") throw err;
    }
    let nonEmptyLines = 0;
    for (const line of text.split("\n")) {
      if (line.trim() !== "") nonEmptyLines += 1;
    }
    const { rows } = await readRebetLedger(root);
    const opportunityKeys: string[] = [];
    for (const row of rows) {
      if (row.kind === "opportunity") opportunityKeys.push(row.dedupeKey);
    }
    return {
      opportunityKeys,
      parsedRows: rows.length,
      nonEmptyLines,
    };
  },
});

export default test<Act, undefined, { ledger: typeof ledger }>({
  id: "rebet-ledger-dedupe",
  maxSteps: 10,
  concurrency: 2,
  hosts: { ledger },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "append", bet: "a", lane: 1 }, 2),
      choice<Act>({ op: "append", bet: "a", lane: 2 }, 2),
      choice<Act>({ op: "append", bet: "b", lane: 1 }),
    ];
  },
  act(w, action) {
    w.hosts.ledger.send(action);
  },
  reply(_w, _sent, result) {
    assert(isAppendReply(result), "append-reply-shape");
    expect(result.written + result.skipped, "append-accounts").toEqual(1);
  },
  check(w) {
    const snap = w.snapshots.ledger;
    expect(snap.parsedRows, "jsonl-lines-parse").toEqual(snap.nonEmptyLines);
    const counts: Record<string, number> = {};
    for (const key of snap.opportunityKeys) {
      counts[key] = (counts[key] ?? 0) + 1;
    }
    for (const key of Object.keys(counts)) {
      const count = counts[key];
      if (count === undefined) continue;
      expect(count, "one-row-per-dedupe-key").toEqual(1);
    }
  },
});
