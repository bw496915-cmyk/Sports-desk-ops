#!/usr/bin/env node
/**
 * verify-load — dependency-free smoke & contract test for `dsh-plugin-gslive-player-report`.
 *
 * Proves without a DSH Host (runs under both plain Node >= 20 and Bun):
 *   - manifest wiring (`package.json`, `cordis.patch.yml`, `icon.svg`, `locale/*.json`, `README.md`),
 *   - locale key parity between `locale/en.json` and `locale/zh.json`,
 *   - Cordis Host `apply(ctx, config)` registers all 4 read-only tools and disposes cleanly,
 *   - `gslive_player_report_url` matches the exact `#/reports/users` route contract,
 *   - `gslive_player_report_parse` parses 2,515 rows into integer cents with zero raw PII leakage,
 *   - `gslive_player_report_reconcile` matches the $123,370.55 / $2,695,664.11 Summary baseline
 *     and fails closed on a 1-cent divergence,
 *   - `gslive_player_report_status` sees the local reporting pipeline modules,
 *   - strict isolation: zero cross-bundle imports and zero F402 references.
 *
 * Run:
 *   node dsh-plugin-gslive-player-report/verify-load.mjs
 *   bun  dsh-plugin-gslive-player-report/verify-load.mjs
 */

// ast-grep-ignore: node-fs-read-write-file -- smoke harness reads its own bundle files under Node & Bun.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// ast-grep-ignore: bun-import-meta-dir -- runs under plain Node as well as Bun.
const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_NAME = "dsh-plugin-sportsdesk-gslive-player-report";
const PLUGIN_ID = "sportsdesk-gslive-player-report";

let passed = 0;
let failed = 0;

/** @param {unknown} condition @param {string} message */
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** @param {string} label @param {() => void | Promise<void>} body */
async function check(label, body) {
  try {
    await body();
    passed += 1;
    console.log(`  OK    ${label}`);
  } catch (error) {
    failed += 1;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`  FAIL  ${label}\n        ${message}`);
  }
}

function readText(relPath) {
  return readFileSync(join(HERE, relPath), "utf8");
}

function leafKeys(value, prefix = "") {
  if (value === null || typeof value !== "object") return [prefix];
  return Object.entries(value).flatMap(([key, child]) =>
    leafKeys(child, prefix === "" ? key : `${prefix}.${key}`),
  );
}

const manifest = JSON.parse(readText("package.json"));

await check("manifest: package identity, exports, and bundle patch", () => {
  assert(manifest.name === PKG_NAME, `unexpected name: ${manifest.name}`);
  assert(
    typeof manifest.version === "string" &&
      /^\d+\.\d+\.\d+$/.test(manifest.version),
    `invalid version: ${manifest.version}`,
  );
  assert(manifest.private === true, "bundle must remain private");
  assert(manifest.type === "module", "bundle must be ESM");
  assert(manifest.exports?.["."] === "./index.js", "missing exports['.']");
  assert(
    manifest.exports?.["./locale/*.json"] === "./locale/*.json",
    "missing locale export",
  );
  assert(manifest.exports?.["./icon"] === "./icon.svg", "missing icon export");
  assert(
    manifest.dsh?.bundle?.patch === "./cordis.patch.yml",
    "dsh.bundle.patch must be ./cordis.patch.yml",
  );
  for (const requiredFile of [
    "index.js",
    "repo_path_resolve.js",
    "cordis.patch.yml",
    "icon.svg",
    "verify-load.mjs",
    "README.md",
  ]) {
    assert(
      existsSync(join(HERE, requiredFile)),
      `missing bundle file: ${requiredFile}`,
    );
    assert(
      manifest.files?.includes(requiredFile),
      `package.json files must include ${requiredFile}`,
    );
  }
});

await check("cordis.patch.yml: inserts plugin row with expected id and name", () => {
  const patch = readText("cordis.patch.yml");
  assert(patch.includes(`id: ${PLUGIN_ID}`), `missing id: ${PLUGIN_ID}`);
  assert(patch.includes(`name: ${PKG_NAME}`), `missing name: ${PKG_NAME}`);
  assert(patch.includes('cron: "0 * * * *"'), "missing hourly cron default");
});

await check("locales: en.json and zh.json have identical non-empty keys", () => {
  const en = JSON.parse(readText("locale/en.json"));
  const zh = JSON.parse(readText("locale/zh.json"));
  const enKeys = leafKeys(en).sort();
  const zhKeys = leafKeys(zh).sort();
  assert(
    JSON.stringify(enKeys) === JSON.stringify(zhKeys),
    `locale key drift: en=${JSON.stringify(enKeys)} zh=${JSON.stringify(zhKeys)}`,
  );
  assert(en.meta?.title && en.meta?.description, "en meta fields required");
  assert(zh.meta?.title && zh.meta?.description, "zh meta fields required");
});

await check("boundaries: zero cross-bundle imports and zero F402 references", () => {
  for (const rel of ["index.js", "repo_path_resolve.js"]) {
    const src = readText(rel);
    assert(
      !/from\s+["']\.\.\/dsh-plugin/.test(src),
      `${rel} must not import another dsh-plugin bundle`,
    );
    assert(!/f402/i.test(src), `${rel} must remain strictly isolated from F402`);
  }
});

const mod = await import(pathToFileURL(join(HERE, "index.js")).href);
const registered = new Map();
let disposedCount = 0;

const fakeCtx = {
  tools: {
    register(def) {
      registered.set(def.name, def);
      return () => {
        disposedCount += 1;
        registered.delete(def.name);
      };
    },
  },
};

const dispose = mod.apply(fakeCtx, { partnerId: 118, defaultSearchBy: "agent" });

await check("host apply(): registers all 4 concurrency-safe tools", () => {
  assert(mod.name === PLUGIN_ID, `unexpected plugin name: ${mod.name}`);
  assert(
    Array.isArray(mod.inject) && mod.inject.includes("tools"),
    "inject must include 'tools'",
  );
  for (const toolName of mod.TOOL_NAMES) {
    const def = registered.get(toolName);
    assert(def !== undefined, `missing tool: ${toolName}`);
    assert(
      def.isConcurrencySafe({}) === true,
      `tool ${toolName} must be concurrency-safe`,
    );
  }
});

await check("tool gslive_player_report_url: matches exact #/reports/users URL", async () => {
  const tool = registered.get("gslive_player_report_url");
  const res = await tool.execute({
    partnerId: 118,
    fromIso: "2026-12-13T05:00:00.000Z",
    toIso: "2026-12-21T04:59:59.000Z",
    searchBy: "agent",
    bot: false,
    eventId: "",
    t: 1_797_802_622_325,
  });
  assert(res.ok === true, `expected ok=true, got ${JSON.stringify(res)}`);
  assert(
    res.url ===
      "https://plive.sportswidgets.pro/manager-tools/#/reports/users?bot=false&eventId=&from=2026-12-13T05%3A00%3A00.000Z&partnerId=118&searchBy=agent&t=1797802622325&to=2026-12-21T04%3A59%3A59.000Z",
    `unexpected URL: ${res.url}`,
  );
  assert(
    res.r2Key === "gslive/players/118/2026-12-13-agent.json",
    `unexpected r2Key: ${res.r2Key}`,
  );

  const bad = await tool.execute({
    fromIso: "2026-12-21T05:00:00.000Z",
    toIso: "2026-12-13T04:59:59.000Z",
  });
  assert(bad.ok === false, "reversed window must fail closed");
});

await check("tool gslive_player_report_parse: redacts PII & parses 2,515-row baseline", async () => {
  const targetRecords = 2515;
  const targetProfitCents = 12_337_055;
  const targetBetCents = 269_566_411;
  const baseProfit = Math.floor(targetProfitCents / targetRecords);
  const remProfit = targetProfitCents - baseProfit * targetRecords;
  const baseBet = Math.floor(targetBetCents / targetRecords);
  const remBet = targetBetCents - baseBet * targetRecords;

  const lines = ["Player,Profit,Bet,Hold %,Wager Count,To win"];
  for (let i = 0; i < targetRecords; i += 1) {
    const pCents = baseProfit + (i === 0 ? remProfit : 0);
    const bCents = baseBet + (i === 0 ? remBet : 0);
    lines.push(
      `player_SENSITIVE_${i},${(pCents / 100).toFixed(2)},${(bCents / 100).toFixed(2)},0%,2,${(bCents / 100).toFixed(2)}`,
    );
  }
  const csvText = lines.join("\n");

  const parseTool = registered.get("gslive_player_report_parse");
  const parsed = await parseTool.execute({ csvText, sampleLimit: 3 });
  assert(parsed.ok === true, `parse failed: ${JSON.stringify(parsed)}`);
  assert(parsed.playerCount === 2515, `expected 2515, got ${parsed.playerCount}`);
  assert(
    parsed.profitCents === targetProfitCents,
    `expected ${targetProfitCents}, got ${parsed.profitCents}`,
  );
  assert(
    parsed.betCents === targetBetCents,
    `expected ${targetBetCents}, got ${parsed.betCents}`,
  );
  assert(parsed.sampleRows.length === 3, "expected 3 sample rows");
  const serialized = JSON.stringify(parsed);
  assert(
    !serialized.includes("player_SENSITIVE_"),
    "raw player identifiers must never appear in tool output",
  );
  assert(
    /^sha256:[0-9a-f]{16}$/.test(parsed.sampleRows[0].playerHash),
    `unexpected playerHash: ${parsed.sampleRows[0].playerHash}`,
  );

  const reconcileTool = registered.get("gslive_player_report_reconcile");
  const okRec = await reconcileTool.execute({
    csvText,
    summaryProfitCents: targetProfitCents,
    summaryBetCents: targetBetCents,
    summaryPlayerCount: targetRecords,
  });
  assert(okRec.ok === true && okRec.matched === true, "baseline must reconcile");

  const badRec = await reconcileTool.execute({
    profitCents: targetProfitCents,
    betCents: targetBetCents,
    summaryProfitCents: targetProfitCents + 1,
    summaryBetCents: targetBetCents,
  });
  assert(
    badRec.ok === false &&
      badRec.code === "ERR_GSLIVE_PLAYER_RECONCILIATION_MISMATCH" &&
      badRec.profitDeltaCents === -1,
    `1-cent mismatch must fail closed: ${JSON.stringify(badRec)}`,
  );
});

await check("tool gslive_player_report_status: inspects checkout pipeline files", async () => {
  const statusTool = registered.get("gslive_player_report_status");
  const res = await statusTool.execute({});
  assert(res.mode === "read-only", "mode must be read-only");
  assert(res.cron === "0 * * * *", `unexpected cron: ${res.cron}`);
  assert(res.repoResolved === true, `repoPath failed: ${res.repoError}`);
  assert(
    res.ok === true,
    `expected all pipeline files present: ${JSON.stringify(res.files)}`,
  );
});

await check("dispose(): cleans up every registered tool", () => {
  dispose();
  assert(
    disposedCount === mod.TOOL_NAMES.length && registered.size === 0,
    `expected ${mod.TOOL_NAMES.length} disposals, got ${disposedCount} (remaining=${registered.size})`,
  );
});

console.log(
  `\nverify-load (${PKG_NAME}): ${passed} passed, ${failed} failed`,
);
process.exit(failed === 0 ? 0 : 1);
