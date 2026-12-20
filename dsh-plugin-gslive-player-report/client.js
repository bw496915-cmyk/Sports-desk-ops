/**
 * Client half of the GSLive Player Report DSH plugin: read-only Harness Web UI console.
 *
 * Registers:
 *   - `sidebar.panellist` entry (`id: "sportsdesk-gslive-player-report"`, `order: 145`)
 *   - `main` page (`key: "sportsdesk-gslive-player-report"`) with 5 interactive tabs:
 *       1. Status           — GET  /api/gslive-player-report/status
 *       2. Route URL        — GET  /api/gslive-player-report/url
 *       3. CSV Parse        — POST /api/gslive-player-report/parse (SHA-256 zero-PII redaction)
 *       4. Market Breakdown — POST /api/gslive-player-report/market-breakdown (per-marketId rollup)
 *       5. Reconcile        — POST /api/gslive-player-report/reconcile (Summary baseline gate)
 *
 * Safety rules preserved:
 *   - Zero external dependencies; React comes from Harness `require("react")`.
 *   - Uses only host `--dsw-alias-*` CSS tokens (zero literal colors, zero direct DOM writes).
 *   - Full en/zh dictionary parity registered as a disposable `ctx.effect`.
 *   - One `AbortController` per fetch; disposal aborts in-flight requests.
 *   - Strictly isolated from external venue namespaces and other `dsh-plugin*` bundles.
 *
 * @module dsh-plugin-sportsdesk-gslive-player-report/client
 */

window.__ModuleLoader__.load({
  id: "dsh-plugin-sportsdesk-gslive-player-report",
  factory(require) {
    const React = require("react");
    const h = React.createElement;

    const NS = "sportsdesk-gslive-player-report";
    const PANEL_ID = "sportsdesk-gslive-player-report";
    const ROUTES = Object.freeze({
      status: "/api/gslive-player-report/status",
      url: "/api/gslive-player-report/url",
      parse: "/api/gslive-player-report/parse",
      markets: "/api/gslive-player-report/market-breakdown",
      reconcile: "/api/gslive-player-report/reconcile",
    });

    const TAB_ORDER = Object.freeze([
      "status",
      "url",
      "parse",
      "markets",
      "reconcile",
    ]);
    const FETCH_TIMEOUT_MS = 15_000;

    const DICTS = Object.freeze({
      en: {
        panel: "Player Report",
        title: "GSLive Player Report",
        subtitle:
          "Read-only #/reports/users route builder, integer-cent CSV parser (SHA-256 PII redaction), per-marketId breakdown, and Summary reconciliation.",
        tabsLabel: "GSLive Player Report sections",
        tabStatus: "Status",
        tabUrl: "Route Builder",
        tabParse: "CSV Parse",
        tabMarkets: "Market Breakdown",
        tabReconcile: "Reconcile",
        refresh: "Refresh",
        loading: "Loading...",
        run: "Run",
        modeReadOnly: "read-only",
        zeroPii: "zero raw PII (sha256:16)",
        cronLabel: "Cadence",
        r2KeyLabel: "R2 snapshot key",
        urlLabel: "Canonical route URL",
        csvLabel: "Exported CSV text",
        marketIdLabel: "marketId filter (optional)",
        sortByLabel: "Sort markets by",
        conservationOk:
          "CONSERVATION VERIFIED — market sums match report totals",
        conservationFail: "CONSERVATION MISMATCH",
        colMarketId: "marketId",
        colPlayers: "Players",
        colRows: "Rows",
        colProfitCents: "Profit (¢)",
        colBetCents: "Bet (¢)",
        colHoldPct: "Hold %",
        colBetShare: "Bet Share",
        colWagers: "Wagers",
        profitLabel: "Profit cents",
        betLabel: "Bet cents",
        countLabel: "Player count",
        summaryProfitLabel: "Summary profit cents",
        summaryBetLabel: "Summary bet cents",
        summaryCountLabel: "Summary player count",
        reconciledOk: "RECONCILED — R2 PUT allowed",
        reconciledFail: "MISMATCH — R2 PUT blocked (fail-closed)",
        emptyPrompt: "Submit to inspect live Host response.",
      },
      zh: {
        panel: "玩家报表",
        title: "GSLive 玩家报表",
        subtitle:
          "只读 #/reports/users 路由构建、整数分 CSV 解析（SHA-256 脱敏）、按市场 ID 维度细分与汇总基线对账。",
        tabsLabel: "GSLive 玩家报表分区",
        tabStatus: "状态",
        tabUrl: "路由构建",
        tabParse: "CSV 解析",
        tabMarkets: "市场细分",
        tabReconcile: "基线对账",
        refresh: "刷新",
        loading: "加载中...",
        run: "执行",
        modeReadOnly: "只读",
        zeroPii: "零原始 PII (sha256:16)",
        cronLabel: "调度周期",
        r2KeyLabel: "R2 快照键",
        urlLabel: "规范路由 URL",
        csvLabel: "导出的 CSV 文本",
        marketIdLabel: "marketId 过滤（可选）",
        sortByLabel: "市场排序字段",
        conservationOk: "守恒校验通过 — 各市场合计与总报表完全一致",
        conservationFail: "守恒校验不一致",
        colMarketId: "市场 ID",
        colPlayers: "玩家数",
        colRows: "记录数",
        colProfitCents: "盈亏（分）",
        colBetCents: "投注额（分）",
        colHoldPct: "留存率",
        colBetShare: "流水占比",
        colWagers: "注单数",
        profitLabel: "盈亏（分）",
        betLabel: "投注额（分）",
        countLabel: "玩家数",
        summaryProfitLabel: "汇总盈亏（分）",
        summaryBetLabel: "汇总投注额（分）",
        summaryCountLabel: "汇总玩家数",
        reconciledOk: "对账一致 — 允许写入 R2",
        reconciledFail: "对账偏差 — 阻止写入 R2",
        emptyPrompt: "提交以查看 Host 实时返回。",
      },
    });

    const TAB_KEYS = Object.freeze({
      status: "tabStatus",
      url: "tabUrl",
      parse: "tabParse",
      markets: "tabMarkets",
      reconcile: "tabReconcile",
    });

    const PANEL_STYLE = `
      .gpr-root {
        display: flex;
        flex-direction: column;
        gap: 14px;
        padding: 18px 20px;
        color: var(--dsw-alias-text-primary);
        background: var(--dsw-alias-bg-base);
        min-height: 100%;
        box-sizing: border-box;
      }
      .gpr-header {
        display: flex;
        flex-wrap: wrap;
        justify-content: space-between;
        align-items: flex-start;
        gap: 12px;
        padding-bottom: 12px;
        border-bottom: 1px solid var(--dsw-alias-border-subtle);
      }
      .gpr-title { font-size: 16px; font-weight: 600; margin: 0; }
      .gpr-sub {
        font-size: 12px;
        color: var(--dsw-alias-text-secondary);
        margin: 4px 0 0;
      }
      .gpr-badge {
        display: inline-block;
        padding: 2px 8px;
        font-size: 11px;
        border-radius: 999px;
        border: 1px solid var(--dsw-alias-border-subtle);
        background: var(--dsw-alias-bg-elevated);
        color: var(--dsw-alias-text-secondary);
        font-family: monospace;
      }
      .gpr-tabs {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        border-bottom: 1px solid var(--dsw-alias-border-subtle);
        padding-bottom: 8px;
      }
      .gpr-tab {
        padding: 6px 12px;
        font-size: 12px;
        border-radius: 6px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--dsw-alias-text-secondary);
        cursor: pointer;
      }
      .gpr-tab[aria-selected="true"] {
        background: var(--dsw-alias-bg-elevated);
        border-color: var(--dsw-alias-border-strong);
        color: var(--dsw-alias-text-primary);
        font-weight: 600;
      }
      .gpr-card {
        border: 1px solid var(--dsw-alias-border-subtle);
        background: var(--dsw-alias-bg-surface);
        border-radius: 8px;
        padding: 14px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .gpr-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
        gap: 10px;
      }
      .gpr-field {
        display: flex;
        flex-direction: column;
        gap: 4px;
        font-size: 12px;
        color: var(--dsw-alias-text-secondary);
      }
      .gpr-input, .gpr-textarea {
        padding: 6px 8px;
        font-size: 12px;
        font-family: monospace;
        color: var(--dsw-alias-text-primary);
        background: var(--dsw-alias-bg-base);
        border: 1px solid var(--dsw-alias-border-subtle);
        border-radius: 6px;
      }
      .gpr-btn {
        align-self: flex-start;
        padding: 6px 12px;
        font-size: 12px;
        border-radius: 6px;
        border: 1px solid var(--dsw-alias-border-strong);
        background: var(--dsw-alias-bg-elevated);
        color: var(--dsw-alias-text-primary);
        cursor: pointer;
      }
      .gpr-table-wrap {
        overflow-x: auto;
        border: 1px solid var(--dsw-alias-border-subtle);
        border-radius: 6px;
      }
      .gpr-table {
        width: 100%;
        border-collapse: collapse;
        font-size: 12px;
        font-family: monospace;
      }
      .gpr-table th, .gpr-table td {
        padding: 6px 10px;
        border-bottom: 1px solid var(--dsw-alias-border-subtle);
        text-align: left;
      }
      .gpr-table th {
        color: var(--dsw-alias-text-secondary);
        background: var(--dsw-alias-bg-base);
      }
      .gpr-num { text-align: right; }
      .gpr-pre {
        margin: 0;
        padding: 10px;
        font-size: 12px;
        font-family: monospace;
        overflow-x: auto;
        border-radius: 6px;
        background: var(--dsw-alias-bg-base);
        border: 1px solid var(--dsw-alias-border-subtle);
        color: var(--dsw-alias-text-primary);
      }
      .gpr-ok { color: var(--dsw-alias-state-success); font-weight: 600; font-size: 12px; }
      .gpr-err { color: var(--dsw-alias-state-error); font-weight: 600; font-size: 12px; }
    `;

    let disposed = false;
    const activeControllers = new Set();

    function abortAll() {
      for (const ctrl of activeControllers) {
        try {
          ctrl.abort();
        } catch {
          // ignore: controller already aborted
        }
      }
      activeControllers.clear();
    }

    async function requestJson(url, options) {
      const controller = new AbortController();
      activeControllers.add(controller);
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(url, {
          ...options,
          signal: controller.signal,
          credentials: "same-origin",
        });
        const data = await res.json();
        return { httpStatus: res.status, data };
      } finally {
        clearTimeout(timer);
        activeControllers.delete(controller);
      }
    }

    function PlayerReportIcon() {
      return h(
        "svg",
        {
          xmlns: "http://www.w3.org/2000/svg",
          width: 18,
          height: 18,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.6,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
        },
        h("rect", { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
        h("path", { d: "M3 9h18" }),
        h("path", { d: "M9 9v11" }),
        h("path", { d: "M13 13.5l2 2 4-4" }),
      );
    }

    function PlayerReportPanel(props) {
      const t =
        typeof props?.t === "function"
          ? props.t
          : (key) => DICTS.en[key] ?? key;

      const [tab, setTab] = React.useState("status");
      const [statusData, setStatusData] = React.useState(null);
      const [loading, setLoading] = React.useState(false);
      const [errorText, setErrorText] = React.useState(null);

      // Route Builder state
      const [kind, setKind] = React.useState("users");
      const [partnerId, setPartnerId] = React.useState("118");
      const [searchBy, setSearchBy] = React.useState("agent");
      const [bot, setBot] = React.useState("false");
      const [fromIso, setFromIso] = React.useState("2026-12-13T05:00:00.000Z");
      const [toIso, setToIso] = React.useState("2026-12-21T04:59:59.000Z");
      const [urlMarketId, setUrlMarketId] = React.useState("");
      const [urlResult, setUrlResult] = React.useState(null);

      // CSV Parse & Market Breakdown shared CSV state
      const [csvText, setCsvText] = React.useState(
        [
          "Player,Market ID,Profit,Bet,Hold %,Wager Count,To win",
          'player_ALPHA,MKT-101,"$1,234.56","$10,000.00",12.35%,42,"$8,500.25"',
          'player_BETA,MKT-101,-250.00,"$4,500.00",-5.56%,18,"$4,050.00"',
          'player_ALPHA,MKT-204,"$3,410.20","$22,000.00",15.50%,64,"$19,800.00"',
          'player_GAMMA,MKT-308,"$980.00","$8,000.00",12.25%,21,"$7,200.00"',
        ].join("\n"),
      );
      const [parseResult, setParseResult] = React.useState(null);
      const [marketSortBy, setMarketSortBy] = React.useState("bet");
      const [marketFilterId, setMarketFilterId] = React.useState("");
      const [marketResult, setMarketResult] = React.useState(null);

      // Reconcile state
      const [profitCents, setProfitCents] = React.useState("12337055");
      const [betCents, setBetCents] = React.useState("269566411");
      const [playerCount, setPlayerCount] = React.useState("2515");
      const [summaryProfitCents, setSummaryProfitCents] =
        React.useState("12337055");
      const [summaryBetCents, setSummaryBetCents] = React.useState("269566411");
      const [summaryPlayerCount, setSummaryPlayerCount] =
        React.useState("2515");
      const [reconcileResult, setReconcileResult] = React.useState(null);

      const loadStatus = React.useCallback(async () => {
        setLoading(true);
        setErrorText(null);
        try {
          const { data } = await requestJson(ROUTES.status, { method: "GET" });
          if (!disposed) setStatusData(data);
        } catch (error) {
          if (!disposed) {
            setErrorText(
              error instanceof Error ? error.message : String(error),
            );
          }
        } finally {
          if (!disposed) setLoading(false);
        }
      }, []);

      React.useEffect(() => {
        void loadStatus();
        return () => abortAll();
      }, [loadStatus]);

      const runUrl = async () => {
        setErrorText(null);
        const params = new URLSearchParams({
          kind,
          partnerId,
          searchBy,
          bot,
          fromIso,
          toIso,
        });
        if (urlMarketId.trim() !== "") {
          params.set("marketId", urlMarketId.trim());
        }
        try {
          const { data } = await requestJson(
            `${ROUTES.url}?${params.toString()}`,
            { method: "GET" },
          );
          if (!disposed) setUrlResult(data);
        } catch (error) {
          if (!disposed) {
            setErrorText(
              error instanceof Error ? error.message : String(error),
            );
          }
        }
      };

      const runParse = async () => {
        setErrorText(null);
        try {
          const { data } = await requestJson(ROUTES.parse, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ csvText, sampleLimit: 15 }),
          });
          if (!disposed) setParseResult(data);
        } catch (error) {
          if (!disposed) {
            setErrorText(
              error instanceof Error ? error.message : String(error),
            );
          }
        }
      };

      const runMarketBreakdown = async () => {
        setErrorText(null);
        try {
          const payload = {
            csvText,
            sortBy: marketSortBy,
            limit: 100,
            ...(marketFilterId.trim() !== ""
              ? { marketId: marketFilterId.trim() }
              : {}),
          };
          const { data } = await requestJson(ROUTES.markets, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
          if (!disposed) setMarketResult(data);
        } catch (error) {
          if (!disposed) {
            setErrorText(
              error instanceof Error ? error.message : String(error),
            );
          }
        }
      };

      const runReconcile = async () => {
        setErrorText(null);
        try {
          const { data } = await requestJson(ROUTES.reconcile, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              profitCents: Number(profitCents),
              betCents: Number(betCents),
              playerCount: Number(playerCount),
              summaryProfitCents: Number(summaryProfitCents),
              summaryBetCents: Number(summaryBetCents),
              summaryPlayerCount: Number(summaryPlayerCount),
            }),
          });
          if (!disposed) setReconcileResult(data);
        } catch (error) {
          if (!disposed) {
            setErrorText(
              error instanceof Error ? error.message : String(error),
            );
          }
        }
      };

      let body;
      if (tab === "status") {
        body = h(
          "div",
          { className: "gpr-card" },
          h(
            "button",
            {
              type: "button",
              className: "gpr-btn",
              disabled: loading,
              onClick: loadStatus,
            },
            loading ? t("loading") : t("refresh"),
          ),
          h(
            "pre",
            { className: "gpr-pre" },
            statusData ? JSON.stringify(statusData, null, 2) : t("emptyPrompt"),
          ),
        );
      } else if (tab === "url") {
        body = h(
          "div",
          { className: "gpr-card" },
          h(
            "div",
            { className: "gpr-grid" },
            h(
              "label",
              { className: "gpr-field" },
              "kind",
              h(
                "select",
                {
                  className: "gpr-input",
                  value: kind,
                  onChange: (e) => setKind(e.target.value),
                },
                h("option", { value: "users" }, "users"),
                h("option", { value: "summary" }, "summary"),
                h("option", { value: "markets" }, "markets"),
              ),
            ),
            h(
              "label",
              { className: "gpr-field" },
              "partnerId",
              h("input", {
                className: "gpr-input",
                value: partnerId,
                onChange: (e) => setPartnerId(e.target.value),
              }),
            ),
            h(
              "label",
              { className: "gpr-field" },
              "searchBy",
              h(
                "select",
                {
                  className: "gpr-input",
                  value: searchBy,
                  onChange: (e) => setSearchBy(e.target.value),
                },
                h("option", { value: "agent" }, "agent"),
                h("option", { value: "player" }, "player"),
              ),
            ),
            h(
              "label",
              { className: "gpr-field" },
              "bot",
              h(
                "select",
                {
                  className: "gpr-input",
                  value: bot,
                  onChange: (e) => setBot(e.target.value),
                },
                h("option", { value: "false" }, "false"),
                h("option", { value: "true" }, "true"),
              ),
            ),
            h(
              "label",
              { className: "gpr-field" },
              "fromIso",
              h("input", {
                className: "gpr-input",
                value: fromIso,
                onChange: (e) => setFromIso(e.target.value),
              }),
            ),
            h(
              "label",
              { className: "gpr-field" },
              "toIso",
              h("input", {
                className: "gpr-input",
                value: toIso,
                onChange: (e) => setToIso(e.target.value),
              }),
            ),
            h(
              "label",
              { className: "gpr-field" },
              t("marketIdLabel"),
              h("input", {
                className: "gpr-input",
                value: urlMarketId,
                onChange: (e) => setUrlMarketId(e.target.value),
              }),
            ),
          ),
          h(
            "button",
            { type: "button", className: "gpr-btn", onClick: runUrl },
            t("run"),
          ),
          h(
            "pre",
            { className: "gpr-pre" },
            urlResult ? JSON.stringify(urlResult, null, 2) : t("emptyPrompt"),
          ),
        );
      } else if (tab === "parse") {
        body = h(
          "div",
          { className: "gpr-card" },
          h(
            "label",
            { className: "gpr-field" },
            t("csvLabel"),
            h("textarea", {
              className: "gpr-textarea",
              rows: 6,
              value: csvText,
              onChange: (e) => setCsvText(e.target.value),
            }),
          ),
          h(
            "button",
            { type: "button", className: "gpr-btn", onClick: runParse },
            t("run"),
          ),
          h(
            "pre",
            { className: "gpr-pre" },
            parseResult
              ? JSON.stringify(parseResult, null, 2)
              : t("emptyPrompt"),
          ),
        );
      } else if (tab === "markets") {
        const marketRows = Array.isArray(marketResult?.markets)
          ? marketResult.markets
          : [];
        body = h(
          "div",
          { className: "gpr-card" },
          h(
            "div",
            { className: "gpr-grid" },
            h(
              "label",
              { className: "gpr-field" },
              t("sortByLabel"),
              h(
                "select",
                {
                  className: "gpr-input",
                  value: marketSortBy,
                  onChange: (e) => setMarketSortBy(e.target.value),
                },
                h("option", { value: "bet" }, "bet"),
                h("option", { value: "profit" }, "profit"),
                h("option", { value: "hold" }, "hold"),
                h("option", { value: "wagers" }, "wagers"),
                h("option", { value: "players" }, "players"),
                h("option", { value: "marketId" }, "marketId"),
              ),
            ),
            h(
              "label",
              { className: "gpr-field" },
              t("marketIdLabel"),
              h("input", {
                className: "gpr-input",
                value: marketFilterId,
                onChange: (e) => setMarketFilterId(e.target.value),
              }),
            ),
          ),
          h(
            "label",
            { className: "gpr-field" },
            t("csvLabel"),
            h("textarea", {
              className: "gpr-textarea",
              rows: 6,
              value: csvText,
              onChange: (e) => setCsvText(e.target.value),
            }),
          ),
          h(
            "button",
            {
              type: "button",
              className: "gpr-btn",
              onClick: runMarketBreakdown,
            },
            t("run"),
          ),
          marketResult && marketResult.ok
            ? h(
                "div",
                {
                  className: marketResult.conservationVerified
                    ? "gpr-ok"
                    : "gpr-err",
                },
                marketResult.conservationVerified
                  ? t("conservationOk")
                  : t("conservationFail"),
              )
            : null,
          marketRows.length > 0
            ? h(
                "div",
                { className: "gpr-table-wrap" },
                h(
                  "table",
                  { className: "gpr-table" },
                  h(
                    "thead",
                    null,
                    h(
                      "tr",
                      null,
                      h("th", null, t("colMarketId")),
                      h("th", { className: "gpr-num" }, t("colPlayers")),
                      h("th", { className: "gpr-num" }, t("colRows")),
                      h("th", { className: "gpr-num" }, t("colProfitCents")),
                      h("th", { className: "gpr-num" }, t("colBetCents")),
                      h("th", { className: "gpr-num" }, t("colHoldPct")),
                      h("th", { className: "gpr-num" }, t("colBetShare")),
                      h("th", { className: "gpr-num" }, t("colWagers")),
                    ),
                  ),
                  h(
                    "tbody",
                    null,
                    marketRows.map((row) =>
                      h(
                        "tr",
                        { key: row.marketId },
                        h("td", null, row.marketId),
                        h(
                          "td",
                          { className: "gpr-num" },
                          String(row.playerCount),
                        ),
                        h("td", { className: "gpr-num" }, String(row.rowCount)),
                        h(
                          "td",
                          { className: "gpr-num" },
                          String(row.profitCents),
                        ),
                        h("td", { className: "gpr-num" }, String(row.betCents)),
                        h(
                          "td",
                          { className: "gpr-num" },
                          `${(row.holdPercent * 100).toFixed(2)}%`,
                        ),
                        h(
                          "td",
                          { className: "gpr-num" },
                          `${(row.betShare * 100).toFixed(2)}%`,
                        ),
                        h(
                          "td",
                          { className: "gpr-num" },
                          String(row.wagerCount),
                        ),
                      ),
                    ),
                  ),
                ),
              )
            : null,
          h(
            "pre",
            { className: "gpr-pre" },
            marketResult
              ? JSON.stringify(marketResult, null, 2)
              : t("emptyPrompt"),
          ),
        );
      } else {
        body = h(
          "div",
          { className: "gpr-card" },
          h(
            "div",
            { className: "gpr-grid" },
            h(
              "label",
              { className: "gpr-field" },
              t("profitLabel"),
              h("input", {
                className: "gpr-input",
                value: profitCents,
                onChange: (e) => setProfitCents(e.target.value),
              }),
            ),
            h(
              "label",
              { className: "gpr-field" },
              t("betLabel"),
              h("input", {
                className: "gpr-input",
                value: betCents,
                onChange: (e) => setBetCents(e.target.value),
              }),
            ),
            h(
              "label",
              { className: "gpr-field" },
              t("countLabel"),
              h("input", {
                className: "gpr-input",
                value: playerCount,
                onChange: (e) => setPlayerCount(e.target.value),
              }),
            ),
            h(
              "label",
              { className: "gpr-field" },
              t("summaryProfitLabel"),
              h("input", {
                className: "gpr-input",
                value: summaryProfitCents,
                onChange: (e) => setSummaryProfitCents(e.target.value),
              }),
            ),
            h(
              "label",
              { className: "gpr-field" },
              t("summaryBetLabel"),
              h("input", {
                className: "gpr-input",
                value: summaryBetCents,
                onChange: (e) => setSummaryBetCents(e.target.value),
              }),
            ),
            h(
              "label",
              { className: "gpr-field" },
              t("summaryCountLabel"),
              h("input", {
                className: "gpr-input",
                value: summaryPlayerCount,
                onChange: (e) => setSummaryPlayerCount(e.target.value),
              }),
            ),
          ),
          h(
            "button",
            { type: "button", className: "gpr-btn", onClick: runReconcile },
            t("run"),
          ),
          reconcileResult
            ? h(
                "div",
                { className: reconcileResult.ok ? "gpr-ok" : "gpr-err" },
                reconcileResult.ok ? t("reconciledOk") : t("reconciledFail"),
              )
            : null,
          h(
            "pre",
            { className: "gpr-pre" },
            reconcileResult
              ? JSON.stringify(reconcileResult, null, 2)
              : t("emptyPrompt"),
          ),
        );
      }

      return h(
        React.Fragment,
        null,
        h("style", null, PANEL_STYLE),
        h(
          "div",
          { className: "gpr-root" },
          h(
            "div",
            { className: "gpr-header" },
            h(
              "div",
              null,
              h("h2", { className: "gpr-title" }, t("title")),
              h("p", { className: "gpr-sub" }, t("subtitle")),
            ),
            h(
              "div",
              { style: { display: "flex", gap: "6px" } },
              h("span", { className: "gpr-badge" }, t("modeReadOnly")),
              h("span", { className: "gpr-badge" }, t("zeroPii")),
            ),
          ),
          h(
            "div",
            {
              className: "gpr-tabs",
              role: "tablist",
              "aria-label": t("tabsLabel"),
            },
            TAB_ORDER.map((tabId) =>
              h(
                "button",
                {
                  key: tabId,
                  type: "button",
                  role: "tab",
                  className: "gpr-tab",
                  "aria-selected": tab === tabId ? "true" : "false",
                  onClick: () => setTab(tabId),
                },
                t(TAB_KEYS[tabId]),
              ),
            ),
          ),
          errorText ? h("div", { className: "gpr-err" }, errorText) : null,
          body,
        ),
      );
    }

    return {
      inject: ["slots", "locale"],
      apply(ctx) {
        ctx.effect(() => {
          disposed = false;
          return () => {
            disposed = true;
            abortAll();
          };
        }, "gslive player report: lifecycle");

        ctx.effect(
          () => ctx.locale.register(NS, DICTS),
          "gslive player report: locale dictionaries",
        );
        const t = ctx.locale.bind(NS);

        ctx.slots.inject("main", () =>
          ctx.slots.register(
            {
              name: "main",
              key: PANEL_ID,
              locale: NS,
            },
            PlayerReportPanel,
          ),
        );
        ctx.slots.inject("sidebar.panellist", () =>
          ctx.slots.register(
            {
              name: "sidebar.panellist",
              id: PANEL_ID,
              order: 145,
              locale: NS,
              label: () => t("panel"),
            },
            PlayerReportIcon,
          ),
        );
      },
    };
  },
});
