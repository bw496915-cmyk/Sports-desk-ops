# Halftime cross-sport parlay — Ticket #1093651667-1 / G326261006

Rule: [`packages/sportsdesk-ops/src/risk/halftime_xsport_parlay_rule.ts`](../../packages/sportsdesk-ops/src/risk/halftime_xsport_parlay_rule.ts) ·
Rule tests: [`tests/halftime_xsport_parlay_rule.test.ts`](../../tests/halftime_xsport_parlay_rule.test.ts) ·
Tick projection: [`packages/sportsdesk-ops/src/risk/halftime_xsport_tick_projection.ts`](../../packages/sportsdesk-ops/src/risk/halftime_xsport_tick_projection.ts) ·
Projection tests: [`tests/halftime_xsport_tick_projection.test.ts`](../../tests/halftime_xsport_tick_projection.test.ts) ·
Class-mask reader: [`packages/sportsdesk-ops/src/risk/halftime_xsport_class_mask.ts`](../../packages/sportsdesk-ops/src/risk/halftime_xsport_class_mask.ts) ·
Class-mask tests: [`tests/halftime_xsport_class_mask.test.ts`](../../tests/halftime_xsport_class_mask.test.ts) ·
Sport consts: [`leg_sport_consts.ts`](../../packages/sportsdesk-ops/src/risk/leg_sport_consts.ts) ·
Catalog: [`wager_leg_sport_catalog.ts`](../../packages/sportsdesk-ops/src/risk/wager_leg_sport_catalog.ts) ·
Resolver: [`wager_leg_sport_resolver.ts`](../../packages/sportsdesk-ops/src/risk/wager_leg_sport_resolver.ts) ·
Store/backfill: [`wager_leg_sport_store.ts`](../../packages/sportsdesk-ops/src/risk/wager_leg_sport_store.ts) ·
CLI: [`scripts/backfill_wager_leg_sports.ts`](../../scripts/backfill_wager_leg_sports.ts) ·
Migration: [`20261214_wager_leg_sport_resolution.sql`](../../schema/migrations/20261214_wager_leg_sport_resolution.sql) ·
Resolver tests: [`tests/wager_leg_sport_resolver.test.ts`](../../tests/wager_leg_sport_resolver.test.ts)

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

| When                                                                            | Returned new bits | Cumulative `alertMask` | `maxDivergenceBps`                         | Flagged leg |
| ------------------------------------------------------------------------------- | ----------------- | ---------------------- | ------------------------------------------ | ----------- |
| 02:52:11.810Z (placement, divergence-only)                                      | `0x0002`          | `0x0002`               | **2397**                                   | 0           |
| 02:58:19.794Z (first both-late; sync enters)                                    | `0x0003`          | `0x0003`               | **2397** (retained; new max would be 1844) | 0           |
| **03:06:00.838Z** (NBA 50–66 = 116 at Q2 clock 61; NFL 23–13 = 36 intermission) | **`0x0007`**      | **`0x0007`**           | **2397**                                   | 0           |
| ~03:08:46Z (68–54 / 23–13 settled halftime, both mapped HALFTIME)               | `0x0007`          | `0x0007`               | **2397** (retained; 1576 fresh)            | 0           |
| Q3 03:24:53Z → final (live 232 / 77)                                            | **`0x0000`**      | `0x0007`               | **2397**                                   | 0           |

Q3/Q4 contribute no new bits: the rule-level first-half guard skips divergence outside
Q1/Q2/HALFTIME. The first `0x0007` is **03:06:00.838Z** (tick `210861191:1797217560838`), before the 68–54 score:
NBA 116 total makes the compressed-OVER divergence 1058 bps; NFL is 23–13 = 36 in intermission
(raw p3 clock 1 → projected `PERIOD_HALFTIME`), so both legs are in window and new bits are
`0x0007` (sync was already set at 02:58:19.794Z). A fresh arena at 03:06:00.838Z returns
`0x0007` / peak 1058. The fresh-halftime snapshot returns `0x0007` / 1576; a continuously-
evaluated ticket keeps the same mask but `maxDivergenceBpsU16Col = 2397`.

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

### Full-game tick replay (deeper)

All 374 tick chunks touching the two games were fetched (2,519 target rows, 00:50–06:00Z window):

- **Final scores confirm the event mapping/orientation:** NBA ticks end `home SAC 110 – away NO
122` (`210861191:1797222900608` @ `04:35:00.608Z`) = anchor 122–110; NFL ticks end `home GB
37 – away BUF 40` (`197769761:1797223405161` @ `04:43:25.161Z`) = anchor 40–37.
- **Anchor quarter splits re-derived from period ends match exactly:** NBA home SAC 27/27/24/32
  = 110, away NO 27/41/24/30 = 122; NFL home GB 3/20/7/7 = 37, away BUF 7/6/14/13 = 40. So the
  quarter tables are no longer merely operator-supplied — only player-level attribution remains so.
- **PPM period codes are quarters, not a halftime code:** `period` 1–4 = Q1–Q4; there is **no
  `period=5`**. Intermission is a noisy boundary: low-clock `period=3` rows appear before Q3
  clocks start (NBA first clock 717 at `03:24:53.701Z`; NFL first clock 623 at `03:22:38.595Z`),
  and stale `period=2` clock-0 rows persist (NBA to `03:24:42.407Z`; NFL to `03:16:23.924Z`).
  A production adapter must map intermission from clock/score freeze, not `period` alone.
- **Rule-level first-half guard (implemented):** divergence/peak now evaluate only legs in
  Q1/Q2/HALFTIME; Q3/Q4/pregame/unknown periods are skipped. Before the guard, a naive replay
  feeding live Q3/Q4 scores pushed the peak to **16407 bps** and flipped the flagged leg to 1
  while the mask stayed `0x0007` (path: 2815 at `03:22:59Z`, 3203, 5533, 10970, 16407 at
  `04:36:23Z`; NBA final 11079). With the guard, a fresh Q3/Q4 arena returns `0` / peak 0 /
  no flagged leg, and the stateful arena keeps `0x0007` / **2397** / leg 0. Freezing
  `legScore1HHundredthsI32Col` at the first-half final (NBA 12200; NFL 3600) via the projector
  is still the intended caller contract, so Q1/Q2/HALFTIME values are correct.

- **Projection helper now enforces both contracts:**
  [`halftime_xsport_tick_projection.ts`](../../packages/sportsdesk-ops/src/risk/halftime_xsport_tick_projection.ts)
  `advanceHalftimeTickProjection(state, tick)` freezes `score1HHundredths` on the first
  period-3+ observation, maps low-clock period-3 rows (clock < **600**) to `PERIOD_HALFTIME` until
  Q3's clock is confirmed at ≥600 (observed 623/717), ignores post-Q3 stale Q1/Q2 rows, and keeps
  stale Q2 clock-0 intermission rows at frozen score. Its replay test drives the six hydrated
  snapshots (placement → first sync → 03:06 first 0x0007 → halftime → Q3 → final) through the
  projector and asserts the exact return bits/mask/peak/flagged leg (final frozen 122/36, peak
  2397, no 23200/7700 runaway).
- **Full-series validation:** feeding all **1,493 post-placement target ticks** through the actual
  TS projector + rule produced exactly two state changes — `02:58:19.794Z → 0x0003` and
  `03:06:00.838Z → 0x0007` — ending mask `0x0007`, peak **2397**, flagged **0**, projected
  scores `[12200, 3600]`, periods `[Q4, Q4]`.
- **Period mapping caveat:** raw PPM ticks encode Q2 as `period=2`; no tick emits the rule's
  `PERIOD_HALFTIME=5`. The projection threshold is derived from these two games, not a universal
  PPM contract; a different clock convention needs its own projector.

### Resolved sport persistence + market-class reader

Existence check for market class: ticket payload keys, `sportsdesk_wagers` /
`sportsdesk_wager_legs` columns, PPM catalog, and the (stale) `desk-mcp/v1` snapshot contain
**no** market-class field (`marketClass`, `market_class`, `MKT_*`, `liveInPlay`, `crossGame`
all absent); local `sportsdesk`/`fraud` tools do not contain `DR137_0`; MCP is unmounted.
The class mask stays a derivation, but it is now READ-ONLY over persisted sport ids:

- **Schema:** `sportsdesk_wager_legs` gains `sport_id INTEGER NULL`,
  `sport_source TEXT NOT NULL DEFAULT 'unresolved'`,
  `sport_resolution_reason TEXT NULL`, `sport_resolved_at TIMESTAMPTZ NULL`
  ([`schema/migrations/20261214_wager_leg_sport_resolution.sql`](../../schema/migrations/20261214_wager_leg_sport_resolution.sql);
  `ensureWagerLegSportSchema` mirrors it idempotently via PRAGMA). The existing `sport` TEXT
  column is retained and never read/overwritten for resolution.
- **Canonical codes:** `SPORT_NFL=2`, `SPORT_NBA=3` shared by resolver and class-mask
  (`leg_sport_consts.ts`). The live R2 PPM snapshot numbers raw sport ids `2=Basketball`,
  `3=Football`, so `wager_leg_sport_catalog.ts` maps by sport NAME; canonical persisted IDs
  are therefore NBA=3 / NFL=2 (raw ids are never written to `sport_id`).
- **Single writer:** only `resolveLegSport()` calls the catalog
  (`wager_leg_sport_resolver.ts`). Precedence: explicit slot > catalog by event id > persisted
  `sport_id` (readers) > text (never used). Precedence/fail-closed table implemented exactly;
  explicit conflict keeps the explicit value with reason `conflict` (logged + metric).
  `resolveLegSport` is called from exactly two production places: `ingestWagerLegSport()`
  (ticket-write hook) and `backfillWagerLegSports()` (idempotent backfill CLI
  [`scripts/backfill_wager_leg_sports.ts`](../../scripts/backfill_wager_leg_sports.ts)).
  Resolved rows (non-NULL `sport_id`) are skipped on re-run; no `sport_source` rewrite.
  Unresolved/conflict emit structured warn lines; no existing ops metric sink was found, so
  structured JSON logs + returned/backfill metrics (unresolvedRate, conflictRate) are used.
- **Reader:** `deriveHalftimeMarketClassMask()` now reads persisted `sport_id` (camel or
  snake_case row aliases); `sport_id NULL` or non-canonical → `unresolved_sport`, mask 0,
  `verdict: "degraded"`. It carries `legResolutionReasons` so the ledger can distinguish
  DEGRADED (`catalog_miss` / `no_event_id` / `error` / `explicit_missing`) from CLEAN NEGATIVE
  (resolved but not a live cross-game parlay: `verdict: "clean_negative"`). `crossGameParlay`
  needs ≥2 distinct persisted sport ids (and distinct event ids when all are present).
  The module imports neither the catalog nor the resolver; test 10 sets an active catalog that
  throws and asserts catalog call count stays 0 (plus static import check).
- **Actual ticket:** canonical persisted ids would be leg0 `SPORT_NBA=3`, leg1 `SPORT_NFL=2`;
  event starts `02:00:00Z` / `01:20:00Z`; live ticks `02:52:10.879Z` / `02:51:58.595Z` →
  both resolved + live + distinct sports → **`0x03`** = `MKT_REQUIRED_LIVE_XGAME`;
  class-mask `0x03` → rule `0x0007` / 1576 / leg 0 path intact.
- **Known limit found while wiring:** the live dashboard `sportsdesk_wager_legs` table has no
  `event_id` column and this repo has no ticket-write path for it. Backfill reads an
  `event_id`/`eventId`/`catalog_event_id` column or accepts `--event-ids`
  (`eventIdLookup`); missing → `no_event_id` fail-closed, never text fallback. The live DB was
  not mutated; the CLI was smoke-tested on temp SQLite only. Until ingest captures event ids,
  a real-DB backfill would report all `no_event_id` (unresolved).

### Score-guard semantics (residual checks)

- The Q3/Q4/unknown skip is **per call**, not sticky: columns are re-read on the next
  evaluation, so a leg whose period is unknown/late and later resolves to Q1/Q2/HALFTIME is
  evaluated then (tests: unknown → Q2 resolves → 0x0007; late Q2 after a Q3 tick → sync/divergence
  still set).
- Return value is the bits detected **on this call**, not a delta: the same state re-returns
  `0x0007` while `alertMask` stays `0x0007`; a lower-divergence state still returns the sync bit
  already in the mask. An alert emitter must diff **`(maskAfter & ~emittedMask) >>> 0`**; one
  keyed on `mask != 0`, the peak, or the raw return would double-fire. No emitter exists yet
  (integration gap); this contract is documented at the return site and tested.
- Sync is computed before the divergence gate, so an unknown/Q3 leg drops only its own
  divergence/peak contribution, never the sync bit once all legs are in Q1/Q2/HALFTIME window.

## 2. MCP evidence still open

| Server                                    | Tool & parameters                                                     | Still would confirm                                                      |
| ----------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `bookdeskops-mcp`                         | `wager_search({ query: "1093651667", source: "all" })`                | Paired `ALERT` (`L21.N0884`) twin (local `sportsdesk_alerts` has 0 rows) |
| `bookdeskops-mcp`                         | `detect_timing_rings` & `detect_copy_pairs` (1797216720000 ± 3000 ms) | Synchronized cluster hits and `/24#hash` SHARED_IP peers                 |
| `desk-mcp`                                | `get_channel_provenance` & `get_active_bet_blotter`                   | `PARTNER_118` vs `FANTASY_402` routing and liability state               |
| `sportsdesk-customer-drilldown_drilldown` | `compare_customer_wagers_vs_pinn({ customerId: "DR137_0" })`          | Exact ms lead/lag vs Pinnacle XML and `derived_book_close`               |

`ppm_live_ticks_lines` was replaced locally by direct R2 `ppm-live-ticks` chunks above. The
MCP servers remain unmounted here.

Local/R2 fallback searches for the paired ALERT twin and ring context also came up empty:
`sportsdesk_alerts` has 0 rows; `manifests/syndicate-rings/latest` is generation 1 with
`data_window_max_epoch_ms 1794948590413` (2026-11-17) and `ring_count_u32: 0`;
`desk-mcp/v1/latest` has `dataWindowMaxEpochMs 1797123965650` (2026-12-13 01:06Z);
`wagers-by-state/latest` has `data_window_max_epoch_ms 1797026392153` (2026-12-11 21:59Z);
`live-wagers/latest.json` and `live-bets/latest.json` are the 2026-12-14 21:40Z current capture.
None contains ticket `772750714` / customer `DR137_0` / `L21.N0884`.

Local timing/IP fallback from `sportsdesk.sqlite` (367,893 wagers, 2026-11-21 → 2026-12-14
21:52Z): **±3s around placement contains only ticket 772750714-1**; ±30s has three other wagers
(`PP35903`, `JD945_1`, `BB7884`), none the same two-game pair; four both-game tickets occur in
02:40–03:05Z (others at 02:42:12, 02:42:33, 02:46:42) — no tight cluster. `DR137_0`'s only IP
link is its own on subnet `172.56.39.0/24` (last seen 2026-11-26; 1 customer on that subnet).
So the local corpus shows no shared-IP/timing peer, but this is not equivalent to the MCP
`detect_timing_rings` / `detect_copy_pairs` detectors.

## 3. What is verified locally vs not

- **Verified locally:** ticket row, bridge key, customer/agent, placement timestamp, selections,
  risk/toWin; pre-game closing totals 231.5 / 51.5; placement tick state and first both-late tick;
  full-game final scores and quarter splits (NBA 110–122; NFL 37–40); first compressed-OVER at
  03:06:00.838Z; expected timestamps/arithmetic; harness 0x0007/1576, placement 0x0002/2397,
  stateful sequence 0x0002→0x0003→0x0007 at 03:06:00.838Z; rule-level Q3/Q4 guard blocking the
  pre-guard 16407-bps live-score runaway; 1000-bps boundaries, monotonic mask, zero heap
  allocations, and a 300-case deterministic fuzz comparison against an independent reference
  (sport codes 0–255). Projection helper replay: six hydrated snapshots through the
  projector → rule, exact bits and frozen final scores. Resolved-sport schema/resolver/backfill:
  canonical SPORT_NFL=2/SPORT_NBA=3, precedence/fail-closed cases 1–9, idempotent re-resolve,
  structured conflict/unresolved logging, catalog-by-name adapter; class-mask reader over
  persisted sport_id with degraded vs clean-negative verdicts, reader isolation (catalog call
  count 0), and downstream fail-closed through the rule. Guard per-call re-evaluation and
  emitter-delta semantics. Test suite: **46 tests / 2,810 expects** (22 rule + 2 projection +
  7 class-mask + 15 resolver).
- **Not explicit-field sourced:** the market-class mask remains a `v1` derivation (no local
  field exists); MCP may expose one. Sport is now persisted via the resolver; ticket text is
  still wrong but audit-only. Deferred follow-on: `market_kind`/`side` are still parsed from
  selection text (not touched in the sport task).
- **Operator-supplied only (not re-captured):** player-level play-by-play attribution/order
  (scores, quarter aggregates, and finals were re-derived from the ticks above).
- **Still unverified:** paired ALERT twin; channel routing/liability; Pinnacle XML lead/lag and
  `derived_book_close`; timing-ring/copy-pair detection (stale snapshots only); any cross-feed
  reconciliation; the PPM intermission → rule-`PERIOD_HALFTIME` mapping decision noted above.

## Reproduce

```sh
bun test tests/halftime_xsport_parlay_rule.test.ts tests/halftime_xsport_tick_projection.test.ts tests/halftime_xsport_class_mask.test.ts tests/wager_leg_sport_resolver.test.ts
bun run typecheck

# Idempotent backfill (event ids supplied via table column or --event-ids JSON):
bun run scripts/backfill_wager_leg_sports.ts --db <sportsdesk.sqlite> --catalog <ppm-catalog.json> --json
```

Key reads: `data/sportsdesk.sqlite` ticket `772750714-1`; R2
`manifests/ppm-catalog/latest`; `ppm-live-ticks/chunks/2026-12-14/`;
`ppm-prematch-lines/chunks/2026-12-14/` (rows/chunk keys listed above).
