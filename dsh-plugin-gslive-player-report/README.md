# `dsh-plugin-sportsdesk-gslive-player-report`

Read-only DSH Discover **Host + Web UI + stdio MCP** plugin for the **GSLive
Player report (`#/reports/users`)** reporting pipeline.

- Strictly isolated from `F402*` and from other `dsh-plugin*` bundles.
- Zero third-party runtime dependencies (runs under Electron's Node >= 20 Host
  and under Bun).
- Signed integer-cent boundaries (`profitCents`, `betCents`, `toWinCents`), pure
  `computeHoldPercent()`, and zero raw player PII in tool/HTTP/MCP outputs
  (`sha256:<16>`).

## Surfaces

1. **Cordis Host tools** (`index.js`) — four concurrency-safe read-only tools.
2. **Harness Web UI** (`client.js`) — left-sidebar entry (`order: 145`) +
   4-tab operator console backed by same-origin `/api/gslive-player-report/*`
   Host routes (origin-checked, `cache-control: no-store`).
3. **Stdio MCP server** (`mcp.mjs`) — dependency-free JSON-RPC 2.0 MCP server
   exposing the exact same four tools over stdin/stdout with read-only
   annotations.

## Tools & HTTP Routes

| Tool                             | Host HTTP Route                            | Purpose                                                                                             |
| :------------------------------- | :----------------------------------------- | :-------------------------------------------------------------------------------------------------- |
| `gslive_player_report_url`       | `GET /api/gslive-player-report/url`        | Builds canonical `#/reports/users` or `#/reports/summary` SPA route URLs + expected R2 key.         |
| `gslive_player_report_parse`     | `POST /api/gslive-player-report/parse`     | Header-aware RFC-4180 CSV parser to integer cents and `holdPercent`, hashing player IDs to sha256.  |
| `gslive_player_report_reconcile` | `POST /api/gslive-player-report/reconcile` | Cross-checks CSV or integer-cent totals against a `summary?searchBy=player` baseline (fail-closed). |
| `gslive_player_report_status`    | `GET /api/gslive-player-report/status`     | Verifies checkout readiness (`src/pricing/holdPercent.ts`, `src/reporting/gslive/*`), cron, R2 key. |

## Launching the Stdio MCP Server

```bash
bun  dsh-plugin-gslive-player-report/mcp.mjs
# or plain Node >= 20:
node dsh-plugin-gslive-player-report/mcp.mjs
```

Example MCP client config entry:

```json
{
  "mcpServers": {
    "gslive-player-report": {
      "type": "stdio",
      "command": "bun",
      "args": ["dsh-plugin-gslive-player-report/mcp.mjs"]
    }
  }
}
```

## Verification

Run the dependency-free smoke harness (covers manifest, Host tools, HTTP route
security, `client.js` Harness UI wiring, and live stdio MCP round-trips) under
either Node or Bun:

```bash
node dsh-plugin-gslive-player-report/verify-load.mjs
bun  dsh-plugin-gslive-player-report/verify-load.mjs
```
