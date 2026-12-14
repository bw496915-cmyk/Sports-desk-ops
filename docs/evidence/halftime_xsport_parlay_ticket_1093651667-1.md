# Halftime cross-sport parlay — Ticket #1093651667-1 / G326261006

Rule: [`packages/sportsdesk-ops/src/risk/halftime_xsport_parlay_rule.ts`](../../packages/sportsdesk-ops/src/risk/halftime_xsport_parlay_rule.ts) ·
Tests: [`tests/halftime_xsport_parlay_rule.test.ts`](../../tests/halftime_xsport_parlay_rule.test.ts)

**Status: locally hydrated from SQLite + R2 (ppm-live-ticks / ppm-prematch-lines / ppm-catalog);
MCP-only surfaces remain `[UNVERIFIED_MCP_NOT_MOUNTED]`.**

No external MCP server (`bookdeskops-portal`, `bookdeskops-mcp`, `desk-mcp`,
`bookdeskops-search-graph`, `sportsdesk-customer-drilldown_drilldown`) is mounted in this
runtime. The live ticket, closing totals and ticks below were read from local/R2 artifacts
instead of MCP.

## 1. Local hydration (executed)

Sources on the operator machine:
`~/code/Bun-terminal-profiles/sportsdesk-ops-surveillance-dashboard/data/sportsdesk.sqlite`
(ticket), R2 bucket `sportsdesk-ops-reports` (ticks/lines/catalog), read-only access via the
stored `book-ledger.env` R2 credentials.

### Ticket row (`sportsdesk_wagers` + `sportsdesk_wager_legs`)

| Field                  | Value                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Ticket key             | `772750714-1` (`ticket_number 772750714`, `sub_wager_num 1`)                                                       |
| Bridge key             | `gradedBridgeKey 1093651667-1`, `gradedBridgeMethod exact_second`                                                  |
| Customer / agent       | `DR137_0` / `DREW`                                                                                                 |
| Placed at              | **`2026-12-14T02:52:11.810Z`** = 9:52:11.810 PM EST (`1797216731810`)                                              |
| Type / status          | `wagerTypeCode P` (Parlay), `won`, risk **$167**, toWin **$511.05**                                                |
| Alert tier / directive | `RECREATIONAL`, `Accept Normal (autoExecute: false)`                                                               |
| Leg 0                  | Over **219.5 +101** → event `210861191`, Sacramento Kings vs New Orleans Pelicans, start `02:00:00Z` (9:00 PM EST) |
| Leg 1                  | Over **60.5 +102** → event `197769761`, Green Bay Packers vs Buffalo Bills, start `01:20:00Z` (8:20 PM EST)        |

Caveats:

- `sportsdesk_wagers.close_line/open_line` and all CLV columns are **NULL**; the closing totals
  below come from PPM `ppm-prematch-lines`, not from the ticket row.
- The local payload's `structuredLegs[1].sport` (and `sportsdesk_wager_legs.sport`) is
  **mislabeled `BASKETBALL`** and its `line`/tail duplicates leg 0's text. The selection/event
  identity is correct. Map the sport from the catalog event (`sport_id 2 = Basketball`,
  `sport_id 3 = Football`); do not consume `structuredLegs[].sport` for leg 1.
- Catalogue event mapping came from `manifests/ppm-catalog/latest` →
  `ppm-catalog/snapshots/2026-12-14/f107c4ffd0c0e06ef4415cd6749ee42df0fcf712132845c1eb706820d796cf72.json`.

### Pre-game closing totals (R2 `ppm-prematch-lines`, `market_id 5 TOTAL FG`, `is_closing=true`)

| Leg   | Row id                           | Captured at                                    | Closing line | Odds                |
| ----- | -------------------------------- | ---------------------------------------------- | ------------ | ------------------- |
| 0 NBA | `210861191:5:FG:1797214255009:1` | `02:10:55.009Z`                                | **231.5**    | 1.909091 / 1.909091 |
| 1 NFL | `197769761:5:FG:1797211297016:1` | `01:21:37.016Z` (1m37 after scheduled kickoff) | **51.5**     | 1.909091 / 1.909091 |

Chunk keys: NBA `ppm-prematch-lines/chunks/2026-12-14/7c8bbac861ee39ce2809be58a3880930730a851337c98d256d07be6db721e8df.ndjson`;
NFL `ppm-prematch-lines/chunks/2026-12-14/479b2b9abd5f5afa230a3d723e40b080622b6e2ed2b895b5b702be3b56f0bef2.ndjson`.

The earlier harness used **231.0 / 50.5**; the hydrated closes are **231.5 / 51.5** (expected 2H
totals 115.75 / 25.75 instead of 115.5 / 25.25), so every harness bps below is updated.

### Live ticks at ticket placement — `02:52:11.810Z` (R2 `ppm-live-ticks`)

| Leg   | Event     | Last tick ≤ placement                       | Score (home–away)               | Period / clock                                                  | Chunk                                                              |
| ----- | --------- | ------------------------------------------- | ------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------ |
| 0 NBA | 210861191 | `210861191:1797216730879` @ `02:52:10.879Z` | SAC **33** – NO **43** = **76** | Q2, clock **355** (5:55 left)                                   | `f7a576265f805221380a819cc345fa6df5f59e62b65729ccfa8d5b0b84608346` |
| 1 NFL | 197769761 | `197769761:1797216718595` @ `02:51:58.595Z` | GB **23** – BUF **7** = **30**  | Q2, clock **94** (1:34 left; next tick 02:53:03.621Z, clock 93) | same `ppm-live-ticks/chunks/2026-12-14/f7a576…ndjson`              |

At acceptance the NBA leg is **not** in the ≤180s late-Q2 window, so
`ALERT_SYNC_HALFTIME_XSPORT` does **not** fire; both totals diverge (NBA 2397 bps, NFL 1844 bps):

| Snapshot (fresh arena)                                                                       | NBA (booked 219.5, close 231.5 vs expected 115.75)             | NFL (booked 60.5, close 51.5 vs expected 25.75) | Returned mask                    | Peak / flagged               |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------- | -------------------------------- | ---------------------------- |
| **Ticket placement** 02:52:11.810Z (NBA 76 Q2 355; NFL 30 Q2 94)                             | implied 143.5, delta **+27.75**, **2397 bps**                  | implied 30.5, delta +4.75, **1844 bps**         | **`0x0002`** (divergence only)   | **2397 bps / leg 0**         |
| **First both-late tick** 02:58:19.794Z (NBA 43–57 = 100, clock 180; NFL 23–7 = 30, clock 14) | implied 119.5, delta +3.75, **323 bps**                        | implied 30.5, delta +4.75, **1844 bps**         | **`0x0003`** (sync + divergence) | 1844 bps / leg 1 (fresh)     |
| **Halftime** 68–54 = 122 & 23–13 = 36, mapped to `PERIOD_HALFTIME`                           | implied 97.5, delta **−18.25**, **1576 bps** → OVER compressed | implied 24.5, delta −1.25, **485 bps**          | **`0x0007`**                     | **1576 bps / leg 0** (fresh) |
| Hypothetical late-Q2 pair NBA 107 + NFL 30 (never co-occurred; see below)                    | delta −3.25, **280 bps**                                       | delta +4.75, **1844 bps**                       | **`0x0003`**                     | 1844 bps / leg 1             |

### Stateful evolution of the same ticket (monotonic arena)

If the rule evaluates the ticket continuously from placement, the monotonic peak metrics retain
the first snapshot's larger divergence:

| When                                         | Returned new bits | Cumulative `alertMask` | `maxDivergenceBps`                           | Flagged leg |
| -------------------------------------------- | ----------------- | ---------------------- | -------------------------------------------- | ----------- |
| 02:52:11.810Z (placement, divergence-only)   | `0x0002`          | `0x0002`               | **2397**                                     | 0           |
| 02:58:19.794Z (first both-late; sync enters) | `0x0003`          | `0x0003`               | **2397** (retained; new max would be 1844)   | 0           |
| ~03:08:46Z (68–54 / 23–13 settled halftime)  | `0x0007`          | `0x0007`               | **2397** (retained; halftime adds only 1576) | 0           |

So `0x0007` is the fresh-halftime snapshot result; a continuously-evaluated ticket ends with the
same final mask and flagged leg but `maxDivergenceBpsU16Col = 2397`, not 1576.

### Timing corrections to the earlier anchor table

The earlier “late-Q2 anchor” row pairing **NBA 62–45 (107)** with **NFL 23–7 (30)** is **not a real
simultaneous snapshot** in the R2 ticks:

- NFL 23–7 ran from `02:51:29.326Z` to `02:59:48.539Z`, when it became **23–13 (36)**.
- NBA 62–45 first appears at **`03:02:40.881Z`** (tick `210861191:1797217360881`, Q2 clock 144),
  after NFL had already reached 23–13. At that moment both legs' divergences are below threshold
  (NBA 280 bps, NFL 485 bps).
- NBA 68–54 (122) first appears at **`03:08:46.459Z`** (tick `210861191:1797217726459`, Q2
  clock 4) — **16m35s after ticket placement**, not at 9:52 PM EST.
- First both-late tick after placement: `02:58:19.794Z` NBA clock 180, score 100; NFL clock 14,
  score 30.

**Period mapping caveat:** raw PPM ticks encode Q2 as `period=2`; after Q2 they emit
`period=3`/clock transitions (sometimes noisy) and do **not** emit the rule's
`PERIOD_HALFTIME=5`. The placement state is unambiguous (both `period=2`); the halftime harness
explicitly maps settled halftime to `PERIOD_HALFTIME`. A production ingestion adapter must map
PPM period/clock to the rule's codes (and decide how to treat the feed's period-3 transition).

## 2. MCP evidence still open

| Server                                    | Tool & parameters                                                     | Still would confirm                                                      |
| ----------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `bookdeskops-mcp`                         | `wager_search({ query: "1093651667", source: "all" })`                | Paired `ALERT` (`L21.N0884`) twin (local `sportsdesk_alerts` has 0 rows) |
| `bookdeskops-mcp`                         | `detect_timing_rings` & `detect_copy_pairs` (1797216720000 ± 3000 ms) | Synchronized cluster hits and `/24#hash` SHARED_IP peers                 |
| `desk-mcp`                                | `get_channel_provenance` & `get_active_bet_blotter`                   | `PARTNER_118` vs `FANTASY_402` routing and liability state               |
| `sportsdesk-customer-drilldown_drilldown` | `compare_customer_wagers_vs_pinn({ customerId: "DR137_0" })`          | Exact ms lead/lag vs Pinnacle XML and `derived_book_close`               |

`ppm_live_ticks_lines` was replaced locally by direct R2 `ppm-live-ticks` chunks above. The
MCP servers remain unmounted here.

## 3. What is verified locally vs not

- **Verified locally:** ticket row, bridge key, customer/agent, placement timestamp, selections,
  risk/toWin; pre-game closing totals 231.5 / 51.5; placement tick state and first both-late tick;
  expected timestamps/arithmetic; harness 0x0007/1576, placement 0x0002/2397, stateful sequence
  0x0002→0x0003→0x0007; 1000-bps boundaries, monotonic mask, zero heap allocations, and a
  300-case deterministic fuzz comparison against an independent reference (sport codes 0–255).
- **Operator-supplied only (not re-captured):** quarter splits/final scores (their sums match the
  ticks' half totals 122 / 36).
- **Still unverified:** paired ALERT twin; channel routing/liability; Pinnacle XML lead/lag and
  `derived_book_close`; timing-ring/copy-pair detection; any cross-feed reconciliation; the
  ambiguous PPM period-3 → rule-period mapping noted above.

## Reproduce

```sh
bun test tests/halftime_xsport_parlay_rule.test.ts
bun run typecheck
```

Key reads: `data/sportsdesk.sqlite` ticket `772750714-1`; R2
`manifests/ppm-catalog/latest`; `ppm-live-ticks/chunks/2026-12-14/`;
`ppm-prematch-lines/chunks/2026-12-14/` (rows/chunk keys listed above).
