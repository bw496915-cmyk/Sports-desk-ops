# NHL Pre-Tip (T-60m) Multi-Book Odds Movement & Lead-Lag Watcher

Monitors full-game NHL Moneyline (`ML`) and Total (`TOTAL`) markets from **T-60m to puck drop**, detects significant line/price moves across 4C sportsbooks + live PPM Partner 118 overlay, and ranks **first-mover vs last-mover** books per wave.

## Detection Rules

- **Markets:** Full-game `NHL` Moneyline (`ML`) and Total (`TOTAL`). Player props, period derivatives (`1P`/`1H`), puck-line spreads (`SP`), and post-tip live ticks (`isLive === true` or `observedAtMs > startMs`) are excluded.
- **Pre-tip window:** `startMs - 60m <= observedAtMs <= startMs`, anchored against the latest pre-window observation within the prior 12 hours (`preWindowAnchorLookbackMs`).
- **Move thresholds:**
  - `TOTAL`: `|lineDelta| >= 0.5` OR `|impliedProbDeltaPct| >= 1.5` percentage points.
  - `ML`: `|impliedProbDeltaPct| >= 1.5` percentage points (~6–8 cents near `-110`).
- **Wave clustering & sequencing:** Moves sharing `(eventKey, market, direction)` within 20 minutes cluster into one `MoveWave`. Each book votes at most once per wave (opposite-side echoes such as `over` + `under` within 60s are deduplicated), ranked by `lagFromFirstSec`:
  - `firstMovers`: books tied at `lagFromFirstSec === 0`.
  - `lastMovers`: books tied at the wave's maximum `lagFromFirstSec`.
  - Role classification requires `>= 2` multi-book waves (`INSUFFICIENT_SAMPLE` below 2): `LEADER` (`firstMoverPct >= 40%` or `medianLagSec <= 30s`), `LAGGARD` (`lastMoverPct >= 40%` and `firstMoverPct < 20%`), otherwise `FOLLOWER`.

## Local CLI & OS Cron Watcher (`Bun.cron`)

```bash
# Ad-hoc report / historical backtest from Cloudflare R2 (4c-odds-archive + desk-archive + PPM overlay)
bun run nhl:odds:report -- --r2 --dates 2026-11-10,2026-11-11,2026-11-12,2026-11-13 --md

# Ad-hoc report from a local 4C capture (.jsonl, .jsonl.zst, or nested board .json)
bun run nhl:odds:report -- --input path/to/ticks.jsonl.zst --md

# Dry-run one watcher poll (no Telegram send, no state write)
bun run nhl:odds:watcher --once --dry-run --r2 --dates 2026-11-12,2026-11-13

# Install / remove persistent OS-level Bun.cron watcher (runs every 5m via launchd/crontab)
bun run nhl:odds:watcher --install-os --schedule "*/5 * * * *"
bun run nhl:odds:watcher --remove-os
```

State and JSONL alert logs default to `scratch/nhl-odds-watcher-state.json` and `scratch/nhl-odds-watcher-alerts.jsonl` (overridable with `NHL_ODDS_WATCHER_STATE_PATH` and `NHL_ODDS_WATCHER_ALERTS_PATH`).

## Cloudflare Worker (`workers/nhl-odds-watcher/`)

- Deployed on `nhl-watcher.bookdeskops.com` with cron `*/5 * * * *`.
- Reads `FOURC_ARCHIVE` (`4c-odds-archive`), `DESK_ARCHIVE` (`desk-archive`), and `REPORTS_BUCKET` (`sportsdesk-ops-reports`).
- Caches per-run NHL ticks under `sportsdesk-ops-reports/nhl-odds-watcher/cache/` and persists `state.json` (strong-ETag CAS), `latest-report.json` (adjacent UTC date pair `[prevDate, latestFourcDate]` + live PPM overlay), `backtest-nov10-12.json` (`2026-11-10..13` UTC covering Nov 10–12 ET slates across UTC midnight), and `alerts/<YYYY-MM-DD>.ndjson`.
- Provision the bearer token before querying `/report`, `/backtest`, `/alerts`, or `/run` (`/health` is unauthenticated non-PII; authenticated routes fail closed with `503` until set):

```bash
cd workers/nhl-odds-watcher && ../../bin/wrangler secret put WATCHER_API_TOKEN
```

## Provenance Status (Measured 2026-12-12)

- **4C R2 Archive (`4c-odds-archive`):** Latest `4c/board/` upload is `2026-11-13T17:42:53Z` (`desk/v1/4c/board/latest.json` is `2026-10-20T02:11:25Z`); `https://4codds.com/api/v2/board/*` returns HTTP 403 to direct non-browser fetches, so multi-book live monitoring resumes automatically once Mac/WebView 4C uploads to `4c-odds-archive` resume.
- **PPM Partner 118 (`sportsdesk-ops-reports`):** Live today (`2026-12-12`), covering 14 NHL events as single-supplier (`singleBookOnly: true`) until multi-book 4C uploads resume.
- **Telegram (`@DeskByOps_bot`):** Returns HTTP 401 since `2026-12-05` (owner rotation item 672 in `desk_credential_registry.md`). The local watcher degrades gracefully (records JSONL + R2 alerts without crashing).
