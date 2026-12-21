#!/usr/bin/env bun
/**
 * Verifies `dsh-plugin-market-roi` loads cleanly (under both Bun and Node),
 * registers the single `market_roi` tool, refuses invalid/prototype views,
 * and executes validate_yaml, color_spec, encode_badge, and sort_preview.
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const plugin = await import(new URL("./index.js", import.meta.url).href);

const registered = [];
plugin.apply(
  {
    tools: {
      register(def) {
        registered.push(def);
      },
    },
  },
  { repoPath: REPO, bunPath: "bun", timeoutMs: 30_000 },
);

assert.equal(registered.length, 1, "expected exactly 1 registered tool");
const tool = registered[0];
assert.equal(tool.name, "market_roi");

// Reject unknown and prototype keys
for (const badView of ["__proto__", "toString", "constructor", "nope"]) {
  const res = await tool.execute({ view: badView });
  assert.equal(res.ok, false, `expected refusal for view=${badView}`);
}

// 1. validate_yaml against repo-root bun.yaml
const validated = await tool.execute({ view: "validate_yaml" });
assert.equal(validated.ok, true);
assert.equal(validated.version, "6.0.0");
assert.equal(validated.microCount, 8);
assert.equal(validated.teamCount, 114);
assert.equal(validated.parityOk, true);

// 2. color_spec (micro + team)
const liveSpec = await tool.execute({
  view: "color_spec",
  kind: "micro",
  key: "LIVE",
});
assert.equal(liveSpec.ok, true);
assert.equal(liveSpec.spec.hex, "#10B981");

const bufSpec = await tool.execute({
  view: "color_spec",
  kind: "team",
  key: 301,
});
assert.equal(bufSpec.ok, true);
assert.equal(bufSpec.spec.hex, "#00338D");

// 3. encode_badge
const badged = await tool.execute({
  view: "encode_badge",
  plain: true,
  row: {
    fixture_id: "EVT-NFL-202614-BUF@KC",
    away_rot: 301,
    home_rot: 302,
    selection_rot: 302,
    micro_structure: "LIVE",
    micro_value: "3Q_04:12",
    settlement_basis: "Q3_END_ONLY",
    gap_code: "BASIS_OT",
    edge_value: "+2.1%",
  },
});
assert.equal(badged.ok, true);
assert.equal(badged.plain.includes("\x1b["), false);
assert.ok(badged.plain.includes("[ROT 301 BUF]"));
assert.ok(badged.plain.includes("LIVE:3Q_04:12"));

// 4. sort_preview with CentsCell formatting
const sorted = await tool.execute({
  view: "sort_preview",
  ppmMarketIds: [208, 101],
  sortBy: "roi_bps",
  sortDir: "desc",
  rows: [
    {
      marketId: 101,
      totalLegs: 5,
      settledLegs: 4,
      totalStakeCents: "250000",
      settledStakeCents: "200000",
      netCents: "-20000",
      roiBps: -1000,
    },
    {
      marketId: 208,
      totalLegs: 2,
      settledLegs: 2,
      totalStakeCents: "100000",
      settledStakeCents: "100000",
      netCents: "25000",
      roiBps: 2500,
    },
    {
      marketId: 905,
      totalLegs: 1,
      settledLegs: 0,
      totalStakeCents: "50000",
      settledStakeCents: "0",
      netCents: "0",
      roiBps: null,
    },
  ],
});
assert.equal(sorted.ok, true);
assert.equal(sorted.count, 2);
assert.deepEqual(
  sorted.rows.map((r) => r.marketId),
  [208, 101],
);
assert.equal(sorted.rows[0].net, "+$250.00");
assert.equal(sorted.rows[1].net, "-$200.00");

console.log(
  `dsh-plugin-market-roi verify-load OK (${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`})`,
);
