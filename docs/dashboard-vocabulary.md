# SportsDesk Dashboard Vocabulary & Unit Contract (v1)

Status: normative for the 2026-12-17 dashboard remediation (ISS-15). All dashboard contracts, panels, tables, docs, logs and data payloads use these terms and units.

## 1. Money and units

- A JSON field ends in `Usd` when its value is US dollars (for example `riskUsd`, `totalWageredUsd`, `totalToWinUsd`).
- A JSON field ends in `Cents` only when its value is integer cents (for example `totalWageredCents` only from a cents source). Never store dollars in a `*Cents` field; never divide a `*Usd` value by 100.
- Two feeds use different authoritative units: **Report/Pending** `summary.totalWagered` / `totalToWin` and `LiveBetGame.wagered` / `toWin` are INTEGER CENTS (do not rename or remove the /100). **getBetTicker live-wagers** `/api/wagers` `riskUsd` / `toWinUsd` are whole-dollar amounts. Never compare or sum values across these feeds without converting.
- Field names must match units: keep `totalWageredCents`, `totalToWinCents`, `riskUsd`; use `maxRecommendedStakeUsd` for the tier threshold.
- JSON field names stay camelCase; SQL columns stay snake_case. Display formatting (thousands separators, currency symbol) belongs in the UI, not the contract.

## 2. Counts and tables

- Call rows **wagers** or **tickets**, never **games**. `totalGames` is deprecated for the 10,404 row count; use `pendingWagerCount` (or `totalPending` where the API exposes it). `gameCount` is reserved for distinct events and must be derived from distinct games.
- Table headers use these canonical labels: `Account / master`, `Tier`, `Risk (USD)`, `To win (USD)`, `Review threshold (USD)`, `Wager`, `Observed (UTC)`, `Age`.
- A count that could not be measured is not `0`; show its provenance (`pending`, `unavailable`) with `ageSeconds`/`observedAt` when known.

## 3. Status vocabulary

- Companion daemon state: `online | degraded | offline` (and the UI label is `SportsDesk daemon (:4020)`; never the bare `API :4020`).
- R2 sink state: `fresh | stale | error`; an auth failure (HTTP 401) is an **auth error** with a structured `blockerClass`, not `stale`. `stale` is a time condition only.
- Capture freshness: `live | store | stale` as supplied by the source, not guessed from a colour.
- Shadow pricing DB provenance: `hist-mine.db` is a `LOCAL_READ_ONLY_EXEMPTION` for `bun x dx shadow-price` only. It is opened `{ readonly: true }`, is not a live R2 feed / `derived_book_close` / Pinnacle XML source, and must not be uploaded to R2. 90-day review date: 2027-03-17; optional future partitioned-R2 migration ticket.
- Shadow pricing source: `live` corpus vs `fixture` fallback. Fixture data is labelled `fixture://fallback (missing hist-mine.db)` until the snapshot exists; fixture numbers are never called live.

## 4. Time and provenance

- Instants end in `At` and are ISO-8601 UTC in JSON (`capturedAt`, `observedAt`, `lastUpdatedIso`); durations end in `Seconds`.
- Windows are explicit pairs (`windowStart`, `windowEnd`); a UTC start date is not a 'handoff date'. The handoff display uses the `America/Chicago` desk day and shows both ends of the rolling window.
- Every displayed count carries its source/time; stale provenance is visible.

## 5. Watch-list vocabulary

- `tier review threshold` = the per-tier `maxStakeUsd` that triggers manual review (currently $250 for ORIGINATOR_HIGH_RISK). It is **not** the hard cap.
- `hard ticket cap` = `surveillance.maxWagerPerTicketUsd` ($25,000); `surveillance.maxWagerPerMinuteUsd` ($50,000) is per venue (FANTASY_402 vs PARTNER_118) plus an optional combined view.
- Runtime cap mode is `ALERT_AND_AUDIT_ONLY`: cap findings are audit/alert only and do NOT block. Do not label a configured cap as enforced/blocked while this mode is active.
- `cumulativeCustomerSoftAlertUsd` / `cumulativeEventSoftAlertUsd` are configurable soft-alert thresholds; they never block.
- `CRITICAL` is a wager-tier flag on live wagers; the `alerts` queue is the dispatch/audit stream. They are not interchangeable in copy.
- The agent-tree branch key is the real key (`BILLY667` if that is what agent data carries); do not print `BILLY666 Tree` beside a `BILLY667 (0)` branch button.

## 6. Tab names

- `System Logs` becomes **Operator Terminal (PTY)** everywhere; the hash `#system-logs` stays for link compatibility.
- `Bettor Churn Simulation` links to the real customer-churn simulation page (`static/customer-churn-simulation-dashboard.html`, served by the daemon) — or the label is changed to the content actually shown (Profiles). It never opens an unrelated profile list under a simulation label.

## 7. Migration decisions for this remediation

| Old name                             | Canonical name                       | Rule                                                                    |
| ------------------------------------ | ------------------------------------ | ----------------------------------------------------------------------- |
| `totalWageredCents` (Report/Pending) | unchanged                            | correct integer cents; audit 100x claim was a cross-feed false positive |
| `totalToWinCents` (Report/Pending)   | unchanged                            | same                                                                    |
| `totalGames` (10,404 wager rows)     | `pendingWagerCount` / `totalPending` | games means distinct events only                                        |
| `maxRecommendedStake`                | `maxRecommendedStakeUsd`             | unit suffix is mandatory                                                |
| `System Logs`                        | `Operator Terminal (PTY)`            | hash unchanged                                                          |
| `API :4020 Offline`                  | `SportsDesk daemon (:4020) offline`  | one daemon name                                                         |

## 8. Verification

- The vocabulary contract test asserts the cents source fields remain cents and the UI divides them by 100 exactly once.
- Do NOT equate Pending Bets (`summary.totalWagered` cents → $5,035,062 from 503,506,230 cents) with `/api/wagers.totalRiskUsd` (getBetTicker dollars): different feeds, different units, no cross-check.
- This file is the single source for new table headers and copy touched by this remediation.

## 9. `Volume≠Stake` (ISS-16)

`Volume≠Stake` is the count of actionable, non-sentinel getBetTicker tickets where wire `VolumeAmount !== AmountWagered` (both whole-dollar integers in this feed). It is a field-semantics count, not a data-quality error: 6,126 of the original 10,404 actionable tickets differed (all volume below stake); the fresh 21:26Z capture recomputed 133 of 289. Do not silently reconcile the two wire fields; display the count with that definition.
