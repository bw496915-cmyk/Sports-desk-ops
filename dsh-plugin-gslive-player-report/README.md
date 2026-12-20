# `dsh-plugin-sportsdesk-gslive-player-report`

Read-only DSH Discover Host plugin for the **GSLive Player report (`#/reports/users`)** reporting pipeline.

- Strictly isolated from `F402*` and from other `dsh-plugin*` bundles.
- Zero third-party runtime dependencies (runs under Electron's Node >= 20 Host and under Bun).
- Signed integer-cent boundaries (`profitCents`, `betCents`, `toWinCents`), pure `computeHoldPercent()`, and zero raw player PII in tool outputs (`sha256:<16>`).

## Tools

| Tool | Purpose |
| :--- | :--- |
| `gslive_player_report_url` | Builds canonical `#/reports/users` or `#/reports/summary` SPA route URLs + expected R2 snapshot key. |
| `gslive_player_report_parse` | Header-aware RFC-4180 CSV parser to integer cents and `holdPercent`, hashing all player IDs to `sha256:<16>`. |
| `gslive_player_report_reconcile` | Cross-checks CSV or integer-cent totals against a `summary?searchBy=player` baseline; fails closed on any 1-cent mismatch. |
| `gslive_player_report_status` | Verifies checkout readiness (`src/pricing/holdPercent.ts`, `src/reporting/gslive/*`), cron cadence (`0 * * * *`), and R2 key template. |

## Verification

Run the dependency-free smoke harness under either Node or Bun:

```bash
node dsh-plugin-gslive-player-report/verify-load.mjs
bun  dsh-plugin-gslive-player-report/verify-load.mjs
```

And check bundle boundaries across the repository:

```bash
bun run check:plugin-boundaries
```

## Publishing to `market/index.json`

Once this bundle is committed, add a `dsh-plugin-sportsdesk-gslive-player-report` entry to `market/index.json` pinning `versions[0].source.commit` to that commit SHA, then run `bun run test:market-index` and `bun run audit:plugins`.
