#!/usr/bin/env node
/**
 * verify-load — dependency-free smoke & contract test for `dsh-plugin-gslive-player-report`.
 *
 * Proves without a DSH Host (runs under both plain Node >= 20 and Bun):
 *   - manifest wiring (`package.json` `dsh.bundle` + `dsh.client` + `bin`, `cordis.patch.yml`,
 *     `icon.svg`, `locale/*.json`, `client.js`, `mcp.mjs`, `README.md`),
 *   - locale key parity between `locale/en.json` and `locale/zh.json`,
 *   - Cordis Host `apply(ctx, config)` registers all 4 tools + 4 `/api/gslive-player-report/*`
 *     HTTP routes and disposes every registration cleanly,
 *   - HTTP routes reject wrong methods (405), foreign origins (403), invalid queries/bodies (400),
 *     and return redacted JSON with `cache-control: no-store`,
 *   - `client.js` loads into a fake Harness module loader, registers `main` + `sidebar.panellist`
 *     slots and en/zh locale dictionaries, uses only `--dsw-alias-*` tokens (no literal colors,
 *     no `innerHTML`), and disposes cleanly,
 *   - `mcp.mjs` completes a real stdio JSON-RPC 2.0 MCP round-trip (`initialize`, `tools/list`,
 *     `tools/call` for URL, CSV parse with zero PII, and Summary reconciliation),
 *   - strict isolation: zero cross-bundle imports and zero F402 references.
 *
 * Run:
 *   node dsh-plugin-gslive-player-report/verify-load.mjs
 *   bun  dsh-plugin-gslive-player-report/verify-load.mjs
 */

// ast-grep-ignore: node-child-process -- smoke harness runs under plain Node as well as Bun.
import { spawnSync } from "node:child_process";
// ast-grep-ignore: node-fs-read-write-file -- smoke harness reads its own bundle files under Node & Bun.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// ast-grep-ignore: bun-import-meta-dir -- runs under plain Node as well as Bun.
const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_NAME = "dsh-plugin-sportsdesk-gslive-player-report";
const PLUGIN_ID = "sportsdesk-gslive-player-report";
const HTTP_ORIGIN = "http://verify.test";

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

async function invokeHttp(route, { method, url, origin, body }) {
  let status = 0;
  let headers = {};
  let rawBody = "";
  const req = {
    method,
    url,
    headers: origin !== undefined ? { origin } : {},
    ...(body !== undefined ? { body } : {}),
  };
  const res = {
    writeHead(s, h) {
      status = s;
      headers = h;
    },
    end(chunk) {
      rawBody = String(chunk ?? "");
    },
  };
  await route.handler(req, res);
  return { status, headers, json: JSON.parse(rawBody) };
}

const manifest = JSON.parse(readText("package.json"));

await check("manifest: package identity, Host + Client + MCP wiring", () => {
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
    manifest.exports?.["./client"] === "./client.js",
    "missing exports['./client']",
  );
  assert(
    manifest.exports?.["./mcp"] === "./mcp.mjs",
    "missing exports['./mcp']",
  );
  assert(
    manifest.bin?.["gslive-player-report-mcp"] === "./mcp.mjs",
    "missing bin['gslive-player-report-mcp']",
  );
  assert(
    manifest.exports?.["./locale/*.json"] === "./locale/*.json",
    "missing locale export",
  );
  assert(manifest.exports?.["./icon"] === "./icon.svg", "missing icon export");
  assert(
    manifest.dsh?.bundle?.patch === "./cordis.patch.yml",
    "dsh.bundle.patch must be ./cordis.patch.yml",
  );
  assert(
    manifest.dsh?.client?.platform === "web" &&
      manifest.dsh?.client?.immediately === true,
    "dsh.client must declare web platform + immediately: true",
  );
  for (const requiredFile of [
    "index.js",
    "client.js",
    "mcp.mjs",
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

await check(
  "cordis.patch.yml: inserts plugin row with expected id and name",
  () => {
    const patch = readText("cordis.patch.yml");
    assert(patch.includes(`id: ${PLUGIN_ID}`), `missing id: ${PLUGIN_ID}`);
    assert(patch.includes(`name: ${PKG_NAME}`), `missing name: ${PKG_NAME}`);
    assert(patch.includes('cron: "0 * * * *"'), "missing hourly cron default");
  },
);

await check(
  "locales: en.json and zh.json have identical non-empty keys",
  () => {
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
  },
);

await check(
  "boundaries: zero cross-bundle imports, zero F402 references, zero literal colors/innerHTML",
  () => {
    for (const rel of [
      "index.js",
      "client.js",
      "mcp.mjs",
      "repo_path_resolve.js",
    ]) {
      const src = readText(rel);
      assert(
        !/from\s+["']\.\.\/dsh-plugin/.test(src),
        `${rel} must not import another dsh-plugin bundle`,
      );
      assert(
        !/f402/i.test(src),
        `${rel} must remain strictly isolated from F402`,
      );
    }
    const clientSrc = readText("client.js");
    assert(!/innerHTML/.test(clientSrc), "client.js must never use innerHTML");
    assert(
      !/#[0-9a-fA-F]{3,8}\b/.test(clientSrc),
      "client.js must use host --dsw-alias-* tokens instead of literal hex colors",
    );
  },
);

const mod = await import(pathToFileURL(join(HERE, "index.js")).href);
const registeredTools = new Map();
const registeredRoutes = new Map();
let disposedCount = 0;

const fakeCtx = {
  tools: {
    register(def) {
      registeredTools.set(def.name, def);
      return () => {
        disposedCount += 1;
        registeredTools.delete(def.name);
      };
    },
  },
  inject(deps, cb) {
    if (deps.includes("webServer")) {
      cb({
        webServer: {
          getOrigin: () => HTTP_ORIGIN,
          register(route) {
            registeredRoutes.set(route.path, route);
            return () => {
              disposedCount += 1;
              registeredRoutes.delete(route.path);
            };
          },
        },
      });
    }
  },
};

const dispose = mod.apply(fakeCtx, {
  partnerId: 118,
  defaultSearchBy: "agent",
});

await check("host apply(): registers all 5 tools and 5 HTTP routes", () => {
  assert(mod.name === PLUGIN_ID, `unexpected plugin name: ${mod.name}`);
  assert(
    Array.isArray(mod.inject) && mod.inject.includes("tools"),
    "inject must include 'tools'",
  );
  assert(
    mod.TOOL_NAMES.length === 5 && mod.HTTP_ROUTES.length === 5,
    `expected 5 tools & 5 routes, got ${mod.TOOL_NAMES.length}/${mod.HTTP_ROUTES.length}`,
  );
  for (const toolName of mod.TOOL_NAMES) {
    const def = registeredTools.get(toolName);
    assert(def !== undefined, `missing tool: ${toolName}`);
    assert(
      def.isConcurrencySafe({}) === true,
      `tool ${toolName} must be concurrency-safe`,
    );
  }
  for (const routePath of mod.HTTP_ROUTES) {
    assert(registeredRoutes.has(routePath), `missing HTTP route: ${routePath}`);
  }
});

await check(
  "tool gslive_player_report_url: matches exact #/reports/users URL and marketId scoping",
  async () => {
    const tool = registeredTools.get("gslive_player_report_url");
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
      /^gslive\/players\/118\/2026-12-13-agent-[0-9a-f]{16}\.json$/.test(
        res.r2Key,
      ),
      `unexpected scoped r2Key: ${res.r2Key}`,
    );

    const diffTo = await tool.execute({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T05:59:59.000Z",
      searchBy: "agent",
      bot: false,
      eventId: "",
      t: 1_797_802_622_325,
    });
    const diffBot = await tool.execute({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: true,
      eventId: "",
      t: 1_797_802_622_325,
    });
    const diffEvent = await tool.execute({
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
      eventId: "EV-42",
      t: 1_797_802_622_325,
    });
    const diffMarket = await tool.execute({
      kind: "markets",
      partnerId: 118,
      fromIso: "2026-12-13T05:00:00.000Z",
      toIso: "2026-12-21T04:59:59.000Z",
      searchBy: "agent",
      bot: false,
      eventId: "",
      marketId: "MKT-101",
      t: 1_797_802_622_325,
    });
    assert(
      diffMarket.ok === true &&
        diffMarket.url.includes("#/reports/markets?") &&
        diffMarket.url.includes("&marketId=MKT-101&partnerId=118"),
      `unexpected markets URL: ${JSON.stringify(diffMarket)}`,
    );
    assert(
      new Set([
        res.r2Key,
        diffTo.r2Key,
        diffBot.r2Key,
        diffEvent.r2Key,
        diffMarket.r2Key,
      ]).size === 5,
      "distinct report scopes (including marketId) must produce distinct R2 snapshot keys",
    );

    const bad = await tool.execute({
      fromIso: "2026-12-21T05:00:00.000Z",
      toIso: "2026-12-13T04:59:59.000Z",
    });
    assert(bad.ok === false, "reversed window must fail closed");
  },
);

await check(
  "tool gslive_player_report_parse & reconcile: 2,515-row baseline, strict counts & zero PII",
  async () => {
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

    const parseTool = registeredTools.get("gslive_player_report_parse");
    const parsed = await parseTool.execute({ csvText, sampleLimit: 3 });
    assert(parsed.ok === true, `parse failed: ${JSON.stringify(parsed)}`);
    assert(
      parsed.playerCount === 2515,
      `expected 2515, got ${parsed.playerCount}`,
    );
    assert(
      parsed.profitCents === targetProfitCents,
      `expected ${targetProfitCents}, got ${parsed.profitCents}`,
    );
    assert(
      parsed.betCents === targetBetCents,
      `expected ${targetBetCents}, got ${parsed.betCents}`,
    );
    assert(parsed.sampleRows.length === 3, "expected 3 sample rows");
    assert(
      !JSON.stringify(parsed).includes("player_SENSITIVE_"),
      "raw player identifiers must never appear in tool output",
    );
    assert(
      /^sha256:[0-9a-f]{16}$/.test(parsed.sampleRows[0].playerHash),
      `unexpected playerHash: ${parsed.sampleRows[0].playerHash}`,
    );

    const fractionalCount = await parseTool.execute({
      csvText:
        "Player,Profit,Bet,Hold %,Wager Count,To win\nplayer_FRAC,10.00,20.00,50%,1.5,15.00",
    });
    assert(
      fractionalCount.ok === false &&
        fractionalCount.code === "ERR_GSLIVE_PLAYER_INVALID_COUNT",
      `fractional wagerCount must fail closed: ${JSON.stringify(fractionalCount)}`,
    );

    const unsafeCount = await parseTool.execute({
      csvText:
        "Player,Profit,Bet,Hold %,Wager Count,To win\nplayer_BIG,10.00,20.00,50%,9007199254740993,15.00",
    });
    assert(
      unsafeCount.ok === false &&
        unsafeCount.code === "ERR_GSLIVE_PLAYER_INVALID_COUNT",
      `unsafe integer wagerCount must fail closed: ${JSON.stringify(unsafeCount)}`,
    );

    const reconcileTool = registeredTools.get("gslive_player_report_reconcile");
    const okRec = await reconcileTool.execute({
      csvText,
      summaryProfitCents: targetProfitCents,
      summaryBetCents: targetBetCents,
      summaryPlayerCount: targetRecords,
    });
    assert(
      okRec.ok === true && okRec.matched === true,
      "baseline must reconcile",
    );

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

    const missingCountRec = await reconcileTool.execute({
      profitCents: targetProfitCents,
      betCents: targetBetCents,
      summaryProfitCents: targetProfitCents,
      summaryBetCents: targetBetCents,
      summaryPlayerCount: targetRecords,
    });
    assert(
      missingCountRec.ok === false &&
        missingCountRec.code === "ERR_INVALID_ARGUMENTS",
      `summaryPlayerCount without playerCount must fail closed: ${JSON.stringify(missingCountRec)}`,
    );

    const directMissingCount = mod.reconcileWithSummary(
      { profitCents: targetProfitCents, betCents: targetBetCents },
      {
        summaryProfitCents: targetProfitCents,
        summaryBetCents: targetBetCents,
        summaryPlayerCount: targetRecords,
      },
    );
    assert(
      directMissingCount.matched === false &&
        directMissingCount.code ===
          "ERR_GSLIVE_PLAYER_RECONCILIATION_COUNT_MISSING",
      `direct reconcileWithSummary must fail closed when playerCount is absent: ${JSON.stringify(directMissingCount)}`,
    );
  },
);

await check(
  "tool gslive_player_report_market_breakdown: per-marketId rollup, conservation, sort, filter & zero PII",
  async () => {
    const tool = registeredTools.get("gslive_player_report_market_breakdown");
    const multiCsv = [
      "Player,Market ID,Profit,Bet,Hold %,Wager Count,To win",
      "player_SECRET_A,MKT-101,100.00,1000.00,10%,10,900.00",
      "player_SECRET_A,MKT-101,50.00,500.00,10%,5,450.00",
      "player_SECRET_B,MKT-101,-25.00,500.00,-5%,4,450.00",
      "player_SECRET_A,MKT-204,400.00,4000.00,10%,20,3600.00",
      "player_SECRET_C,,10.00,100.00,10%,1,90.00",
    ].join("\n");

    const res = await tool.execute({ csvText: multiCsv });
    assert(res.ok === true, `market breakdown failed: ${JSON.stringify(res)}`);
    assert(
      res.conservationVerified === true &&
        res.totalMarketCount === 3 &&
        res.totalRowCount === 5 &&
        res.totalPlayerCount === 3 &&
        res.totalProfitCents === 53_500 &&
        res.totalBetCents === 610_000,
      `unexpected totals: ${JSON.stringify(res)}`,
    );
    assert(
      !JSON.stringify(res).includes("player_SECRET_"),
      "raw player identifiers must never appear in market breakdown output",
    );
    // Default sortBy="bet": MKT-204 ($4000) > MKT-101 ($2000) > UNASSIGNED ($100)
    assert(
      res.markets[0].marketId === "MKT-204" &&
        res.markets[1].marketId === "MKT-101" &&
        res.markets[1].playerCount === 2 &&
        res.markets[1].rowCount === 3 &&
        res.markets[1].profitCents === 12_500 &&
        res.markets[2].marketId === "UNASSIGNED",
      `unexpected market buckets: ${JSON.stringify(res.markets)}`,
    );

    const filtered = await tool.execute({
      csvText: multiCsv,
      marketId: "MKT-101",
      sortBy: "marketId",
    });
    assert(
      filtered.ok === true &&
        filtered.marketCount === 1 &&
        filtered.totalMarketCount === 3 &&
        filtered.markets[0].marketId === "MKT-101",
      `marketId filter failed: ${JSON.stringify(filtered)}`,
    );

    const badSort = await tool.execute({
      csvText: multiCsv,
      sortBy: "invalid",
    });
    assert(
      badSort.ok === false && badSort.code === "ERR_INVALID_ARGUMENTS",
      `invalid sortBy must fail closed: ${JSON.stringify(badSort)}`,
    );
  },
);

await check(
  "HTTP routes: enforce method (405), origin (403), validation (400), and live 200 responses",
  async () => {
    const statusRoute = registeredRoutes.get(
      "/api/gslive-player-report/status",
    );
    const urlRoute = registeredRoutes.get("/api/gslive-player-report/url");
    const parseRoute = registeredRoutes.get("/api/gslive-player-report/parse");
    const marketRoute = registeredRoutes.get(
      "/api/gslive-player-report/market-breakdown",
    );
    const reconcileRoute = registeredRoutes.get(
      "/api/gslive-player-report/reconcile",
    );

    const wrongMethod = await invokeHttp(statusRoute, {
      method: "POST",
      url: "/api/gslive-player-report/status",
    });
    assert(
      wrongMethod.status === 405,
      `expected 405, got ${wrongMethod.status}`,
    );

    const foreignOrigin = await invokeHttp(statusRoute, {
      method: "GET",
      url: "/api/gslive-player-report/status",
      origin: "https://evil.example",
    });
    assert(
      foreignOrigin.status === 403,
      `expected 403, got ${foreignOrigin.status}`,
    );

    const okStatus = await invokeHttp(statusRoute, {
      method: "GET",
      url: "/api/gslive-player-report/status",
      origin: HTTP_ORIGIN,
    });
    assert(
      okStatus.status === 200 && okStatus.json.ok === true,
      `expected status 200 ok=true, got ${JSON.stringify(okStatus)}`,
    );
    assert(
      okStatus.headers["cache-control"] === "no-store",
      "expected cache-control: no-store",
    );

    const okUrl = await invokeHttp(urlRoute, {
      method: "GET",
      url: "/api/gslive-player-report/url?kind=markets&marketId=MKT-101&fromIso=2026-12-13T05:00:00.000Z&toIso=2026-12-21T04:59:59.000Z&t=1797802622325",
      origin: HTTP_ORIGIN,
    });
    assert(
      okUrl.status === 200 &&
        okUrl.json.ok === true &&
        okUrl.json.url.includes("&marketId=MKT-101&"),
      "url route with marketId failed",
    );

    const badUrl = await invokeHttp(urlRoute, {
      method: "GET",
      url: "/api/gslive-player-report/url?fromIso=bad&toIso=bad",
      origin: HTTP_ORIGIN,
    });
    assert(
      badUrl.status === 400 && badUrl.json.ok === false,
      "bad url must 400",
    );

    const okParse = await invokeHttp(parseRoute, {
      method: "POST",
      url: "/api/gslive-player-report/parse",
      origin: HTTP_ORIGIN,
      body: {
        csvText:
          "Player,Market ID,Profit,Bet\nplayer_HTTP_SECRET,MKT-9,10.00,100.00",
        sampleLimit: 5,
      },
    });
    assert(
      okParse.status === 200 &&
        okParse.json.profitCents === 1000 &&
        okParse.json.marketCount === 1 &&
        okParse.json.marketBreakdown[0].marketId === "MKT-9" &&
        !JSON.stringify(okParse.json).includes("player_HTTP_SECRET"),
      "parse route must redact PII, parse cents, and return marketBreakdown",
    );

    const okMarkets = await invokeHttp(marketRoute, {
      method: "POST",
      url: "/api/gslive-player-report/market-breakdown",
      origin: HTTP_ORIGIN,
      body: {
        csvText:
          "Player,Market ID,Profit,Bet\nplayer_HTTP_M1,MKT-10,20.00,200.00\nplayer_HTTP_M2,MKT-20,50.00,500.00",
        sortBy: "profit",
      },
    });
    assert(
      okMarkets.status === 200 &&
        okMarkets.json.ok === true &&
        okMarkets.json.conservationVerified === true &&
        okMarkets.json.markets[0].marketId === "MKT-20" &&
        !JSON.stringify(okMarkets.json).includes("player_HTTP_M"),
      `market-breakdown route failed: ${JSON.stringify(okMarkets)}`,
    );

    const okReconcile = await invokeHttp(reconcileRoute, {
      method: "POST",
      url: "/api/gslive-player-report/reconcile",
      origin: HTTP_ORIGIN,
      body: {
        profitCents: 1000,
        betCents: 10_000,
        summaryProfitCents: 1000,
        summaryBetCents: 10_000,
      },
    });
    assert(
      okReconcile.status === 200 && okReconcile.json.matched === true,
      "reconcile route failed",
    );
  },
);

await check(
  "client.js: registers Harness main + sidebar.panellist slots, en/zh locales, and cleans up",
  async () => {
    let loadedModule = null;
    const prevWindow = globalThis.window;
    globalThis.window = {
      __ModuleLoader__: {
        load(spec) {
          loadedModule = spec;
        },
      },
    };
    try {
      await import(pathToFileURL(join(HERE, "client.js")).href);
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }

    assert(
      loadedModule !== null,
      "client.js did not call __ModuleLoader__.load",
    );
    assert(
      loadedModule.id === PKG_NAME,
      `unexpected client id: ${loadedModule.id}`,
    );

    const fakeReact = {
      Fragment: Symbol("Fragment"),
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (init) => [init, () => {}],
      useEffect: () => {},
      useCallback: (fn) => fn,
    };
    const plugin = loadedModule.factory((name) => {
      assert(name === "react", `unexpected client require: ${name}`);
      return fakeReact;
    });
    assert(
      Array.isArray(plugin.inject) &&
        plugin.inject.includes("slots") &&
        plugin.inject.includes("locale"),
      "client plugin must inject slots + locale",
    );

    const registeredSlots = [];
    const registeredLocales = [];
    const cleanups = [];
    plugin.apply({
      effect(fn) {
        const cleanup = fn();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      },
      locale: {
        register(ns, dicts) {
          registeredLocales.push({ ns, dicts });
          return () => {};
        },
        bind() {
          return (k) => k;
        },
      },
      slots: {
        inject(_slotName, fn) {
          fn();
        },
        register(meta, component) {
          registeredSlots.push({ meta, component });
        },
      },
    });

    assert(registeredLocales.length === 1, "expected 1 locale registration");
    const { dicts } = registeredLocales[0];
    assert(
      JSON.stringify(Object.keys(dicts.en).sort()) ===
        JSON.stringify(Object.keys(dicts.zh).sort()),
      "client.js en/zh dictionary keys must match",
    );
    const mainSlot = registeredSlots.find((s) => s.meta.name === "main");
    const sidebarSlot = registeredSlots.find(
      (s) => s.meta.name === "sidebar.panellist",
    );
    assert(mainSlot?.meta.key === PLUGIN_ID, "missing main slot registration");
    assert(
      sidebarSlot?.meta.id === PLUGIN_ID && sidebarSlot?.meta.order === 145,
      "missing sidebar.panellist registration",
    );

    // Invoke icon + panel render under fake React to prove zero runtime throw.
    const iconTree = sidebarSlot.component();
    assert(iconTree?.type === "svg", "sidebar icon must render svg");
    const panelTree = mainSlot.component({ t: (k) => dicts.en[k] ?? k });
    assert(panelTree !== null, "main panel must render");
    for (const cleanup of cleanups) cleanup();
  },
);

await check(
  "mcp.mjs: live stdio JSON-RPC 2.0 round-trip (initialize, tools/list, tools/call)",
  () => {
    const requests = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "gslive_player_report_parse",
          arguments: {
            csvText: "Player,Profit,Bet\nplayer_MCP_SECRET,12.34,100.00",
            sampleLimit: 5,
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "gslive_player_report_market_breakdown",
          arguments: {
            csvText:
              "Player,Market ID,Profit,Bet\nplayer_MCP_M1,MKT-101,10.00,100.00\nplayer_MCP_M2,MKT-204,40.00,400.00",
            sortBy: "bet",
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "gslive_player_report_reconcile",
          arguments: {
            profitCents: 1234,
            betCents: 10_000,
            summaryProfitCents: 1235,
            summaryBetCents: 10_000,
          },
        },
      },
    ];

    const run = spawnSync(process.execPath, [join(HERE, "mcp.mjs")], {
      input: `${requests.map((r) => JSON.stringify(r)).join("\n")}\n`,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert(run.status === 0, `mcp.mjs exited ${run.status}: ${run.stderr}`);
    const responses = run.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert(
      responses.length === 5,
      `expected 5 replies, got ${responses.length}`,
    );

    const [initRes, listRes, parseRes, marketRes, recRes] = responses;
    assert(
      initRes.result?.serverInfo?.name === "gslive-player-report" &&
        initRes.result?.serverInfo?.version === manifest.version,
      "unexpected MCP serverInfo",
    );
    assert(
      listRes.result?.tools?.length === 5 &&
        listRes.result.tools.every(
          (t) =>
            t.annotations?.readOnlyHint === true &&
            t.annotations?.destructiveHint === false,
        ),
      "tools/list must expose 5 read-only tools",
    );
    assert(
      parseRes.result?.isError === false &&
        parseRes.result?.structuredContent?.profitCents === 1234 &&
        !JSON.stringify(parseRes).includes("player_MCP_SECRET"),
      "MCP tools/call parse must parse integer cents and redact PII",
    );
    assert(
      marketRes.result?.isError === false &&
        marketRes.result?.structuredContent?.conservationVerified === true &&
        marketRes.result?.structuredContent?.markets?.[0]?.marketId ===
          "MKT-204" &&
        !JSON.stringify(marketRes).includes("player_MCP_M"),
      "MCP tools/call market_breakdown must aggregate markets with zero PII",
    );
    assert(
      recRes.result?.isError === true &&
        recRes.result?.structuredContent?.code ===
          "ERR_GSLIVE_PLAYER_RECONCILIATION_MISMATCH",
      "MCP tools/call reconcile must fail closed on 1-cent mismatch",
    );
  },
);

await check("dispose(): cleans up every registered tool and HTTP route", () => {
  dispose();
  const expectedDisposals = mod.TOOL_NAMES.length + mod.HTTP_ROUTES.length;
  assert(
    disposedCount === expectedDisposals &&
      registeredTools.size === 0 &&
      registeredRoutes.size === 0,
    `expected ${expectedDisposals} disposals, got ${disposedCount} (tools=${registeredTools.size}, routes=${registeredRoutes.size})`,
  );
});

console.log(`\nverify-load (${PKG_NAME}): ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
