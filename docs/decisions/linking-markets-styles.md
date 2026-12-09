# Decision: account linking, markets/sub-markets, shared bets, and bettor styles

Status: **open — awaiting B's decision on nine behavior choices** (2026-12-09). Wave 1
(#743–#749) and Wave 2 characterization/wrapper PRs pinned today's outputs without changing
production behavior. Each section below records what is already true in code, the constraint
that makes it a policy choice rather than a bugfix, concrete side-by-side outputs on the same
real-shaped fake-data input, and acceptance criteria binding whichever option is chosen.

All examples below use synthetic placeholder data (`ACCT_*`, `AG_EXAMPLE`, `198.51.100.*`,
`203.0.113.*`) and never reference real customer logins, IPs, wallets, or agent/office IDs.

---

## 1. Login-normalization rule

### What is already true

Five different login normalizers coexist across `lib/`:

1. [`lib/weight_tier_stream_signals.ts`](../../lib/weight_tier_stream_signals.ts)
   (`normalizeCustomerLogin`) and [`lib/alert_performance.ts`](../../lib/alert_performance.ts)
   (`normalizeLogin`): `trim().toUpperCase()`.
2. [`lib/watchlist_account_overlay.ts`](../../lib/watchlist_account_overlay.ts)
   (`normalizeAccountLogin`): trims, strips leading `player_` (case-insensitive), uppercases.
3. [`lib/customer_wager_artifacts.ts`](../../lib/customer_wager_artifacts.ts)
   (`normalizeCustomerId`): trims, strips leading `player_` or `player-`, trims, uppercases.
4. [`lib/customer_profile.ts`](../../lib/customer_profile.ts) (`normalizeCustomerId`): trims,
   uppercases, strips trailing `_<digits>` sub-account suffix (`_1`, `_02`).
5. [`lib/dod6_spine_overlay.ts`](../../lib/dod6_spine_overlay.ts)
   (`normalizeCanonicalCustomer`): trims, uppercases, strips trailing `.` dots, then strips
   trailing `_<digits>` when the prefix is alphanumeric.

### The constraint

Stripping `_<digits>` collapses sub-accounts (`ACCT_1` and `ACCT_2`) into a single root
identity. That is desirable when attributing lifetime CLV or detecting suffix-splitting rings,
but destructive if a login-level audit or per-account limit needs to distinguish sub-accounts.

### Side-by-side on the same fake-data inputs

| Input string             | Option A: `trim + upper` (`weight_tier`, `alert_performance`) | Option B: strip `player[_-]` (`customer_wager_artifacts`) | Option C: strip `_<digits>` (`customer_profile`) | Option D: strip trailing `.` + `_<digits>` (`dod6_spine_overlay`) | Option E: two explicit fields (`loginKey` + `rootAccountKey`) |
| ------------------------ | ------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------- |
| `"  player_ACME42_1.  "` | `"PLAYER_ACME42_1."`                                          | `"ACME42_1."`                                             | `"PLAYER_ACME42_1."`                             | `"PLAYER_ACME42_1"`                                               | `loginKey: "ACME42_1"`, `rootAccountKey: "ACME42"`            |
| `"  player-ACME42_1  "`  | `"PLAYER-ACME42_1"`                                           | `"ACME42_1"`                                              | `"PLAYER-ACME42"`                                | `"PLAYER-ACME42_1"`                                               | `loginKey: "ACME42_1"`, `rootAccountKey: "ACME42"`            |
| `"ACME42_1"`             | `"ACME42_1"`                                                  | `"ACME42_1"`                                              | `"ACME42"`                                       | `"ACME42"`                                                        | `loginKey: "ACME42_1"`, `rootAccountKey: "ACME42"`            |
| `"ACME42."`              | `"ACME42."`                                                   | `"ACME42."`                                               | `"ACME42."`                                      | `"ACME42"`                                                        | `loginKey: "ACME42"`, `rootAccountKey: "ACME42"`              |

### Acceptance criteria

- One documented canonical normalizer (or explicit `(loginKey, rootAccountKey)` pair) owns all
  joins; cross-pipeline join keys never silently drop rows because one side kept `player_` or
  trailing `.` while the other stripped it.

---

## 2. Steam / co-bet definition

### What is already true

Four distinct multi-account steam / co-bet detectors coexist:

1. [`lib/f402_analyze_link.ts`](../../lib/f402_analyze_link.ts) (`steam_chase`): `5 min`
   window, `>= 2` accounts with a line move OR `>= 3` without a move, keyed by `legs[0].lineKey`,
   no stake floor, no surge suppression.
2. [`lib/syndicate_burst_guard.ts`](../../lib/syndicate_burst_guard.ts)
   (`SYNCHRONIZED_STEAM_BURST`): `120 s` window, `>= 3` logins, `>= 3` wagers, `>= $1,000`
   handle, cohesion `>= 0.65`, keyed by `gameId::selection`, no line-move check.
3. [`src/lib/syndicate_bot_detector.ts`](../../src/lib/syndicate_bot_detector.ts)
   (`SyndicateTrackerArena` dual-regime): `LIVE_IN_PLAY <= 1.5 s` (ignores half-point ticks,
   suppresses `> 8` accounts in `3 s` broadcast surges); `PREGAME <= 5 s` API bot / `<= 90 s`
   tip channel (exact `linePoints100` match), `>= 2` accounts, no stake floor.
4. [`packages/contracts/src/weblog_detectors.ts`](../../packages/contracts/src/weblog_detectors.ts):
   `detectSynchronousBurstRing` (`<= 3 s`, `>= 3` accts), `detectSplitVolumeBeards` (`<= 90 s`,
   `>= 3` accts, `>= $10,000`), `detectCumulativeRotationBeards` (lifetime, `>= 3` accts,
   `>= $25,000`).

### The constraint

Window length, stake floor, line-move requirement, and broadcast-surge suppression trade off
recall on small-stake tip-channel followers against false positives on public TV-goal spikes.

### Side-by-side on the same fake-data scenarios

| Synthetic scenario (fake accounts `ACCT_1..ACCT_10`)                                | Opt 1: `f402_analyze_link` (`steam_chase`) | Opt 2: `syndicate_burst_guard`                 | Opt 3: `syndicate_bot_detector`                             | Opt 4: `contracts/weblog_detectors`                       |
| ----------------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------- |
| **A.** 2 accts, `45 s` apart, line moved `-3.5 -> -4.0`, `$250` each (`$500` total) | **Fires** (1 edge: `steam_chase`)          | Silent (`< 3` accts, `< $1k`)                  | Silent (line moved; pregame requires exact `linePoints100`) | Silent (`< 3` accts)                                      |
| **B.** 3 accts, `2.0 s` apart, identical `-3.5`, `$300` each (`$900` total)         | **Fires** (3 edges)                        | Silent (`$900 < $1,000`)                       | **Fires** (2 `PREGAME_API_BOT` edges)                       | **Fires** (`synchronousBurst`; beard silent `< $10k`)     |
| **C.** 3 accts, `40 s` span, identical `-3.5`, `$4,000` each (`$12,000` total)      | **Fires** (3 edges)                        | **Fires** (`SYNCHRONIZED_STEAM_BURST`, `$12k`) | **Fires** (2 `PREGAME_TIP_CHANNEL` edges)                   | **Fires** (`splitVolumeBeards`; sync burst silent `> 3s`) |
| **D.** 10 accts inside `1.0 s` on `LIVE_IN_PLAY` goal spike, `$200` each            | **Fires** (45 edges)                       | **Fires** (`$2,000`, 10 accts)                 | **Suppressed** (`> 8` accts in `3 s` broadcast surge)       | **Fires** (`synchronousBurst`, 10 accts)                  |

### Acceptance criteria

- Pick either one canonical definition or an explicit two-tier split (e.g., real-time
  live-ingest bot detector vs offline/batch beard & link detector) with shared window/floor
  constants in one SSOT module.

---

## 3. Sharpness-tier cutpoints

### What is already true

Three sharpness-tier ladders classify the same `0.0–10.0` score differently:

1. [`lib/customer_rating.ts`](../../lib/customer_rating.ts): `>= 8.5 ELITE_SHARP`,
   `>= 7.0 SHARP`, `>= 5.0 SEMI_SHARP`, `>= 2.5 RECREATIONAL`, `< 2.5 SQUARE`.
2. [`lib/customer_profiling_enhanced.ts`](../../lib/customer_profiling_enhanced.ts):
   `>= 8.5 TIER_1_ELITE_ORIGINATOR`, `>= 7.0 TIER_2_STEAM_SYNDICATE`,
   `>= 5.5 TIER_3_SHARP_DISCIPLINED`, `>= 4.0 TIER_4_SEMI_SHARP`,
   `< 4.0 TIER_5_RECREATIONAL`.
3. [`lib/live_profile_harvester.ts`](../../lib/live_profile_harvester.ts):
   `>= 8.6 TIER_1_ELITE_ORIGINATOR`, `>= 7.8 TIER_2_STEAM_SYNDICATE`,
   `>= 7.0 TIER_3_SHARP_DISCIPLINED`, `>= 5.8 TIER_4_SEMI_SHARP`,
   `< 5.8 TIER_5_RECREATIONAL` — plus anomaly-flag overrides (`VELOCITY_BURST_SNIPER` or
   `SUB_ACCOUNT_SUFFIX_SPLITTING` promotes any score straight to `TIER_2_STEAM_SYNDICATE`;
   `KEY_NUMBER_HOOK_BUYER` promotes to `TIER_3_SHARP_DISCIPLINED`).

### The constraint

The same customer with score `5.2` (or `7.4`) receives contradictory operational labels across
reports and UI views, and harvester anomaly overrides can jump a `5.5` account to Tier 2.

### Side-by-side on the same fake-data scores (no anomaly flags)

| Fake account & score        | Option A: `customer_rating` (`8.5 / 7.0 / 5.0 / 2.5`) | Option B: `customer_profiling_enhanced` (`8.5 / 7.0 / 5.5 / 4.0`) | Option C: `live_profile_harvester` (`8.6 / 7.8 / 7.0 / 5.8`) |
| --------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------ |
| `ACCT_DEMO` (`score = 5.2`) | `SEMI_SHARP` (3rd of 5)                               | `TIER_4_SEMI_SHARP` (4th of 5)                                    | `TIER_5_RECREATIONAL` (5th of 5)                             |
| `ACCT_DEMO` (`score = 6.0`) | `SEMI_SHARP` (3rd of 5)                               | `TIER_3_SHARP_DISCIPLINED` (3rd of 5)                             | `TIER_4_SEMI_SHARP` (4th of 5)                               |
| `ACCT_DEMO` (`score = 7.4`) | `SHARP` (2nd of 5)                                    | `TIER_2_STEAM_SYNDICATE` (2nd of 5)                               | `TIER_3_SHARP_DISCIPLINED` (3rd of 5)                        |
| `ACCT_DEMO` (`score = 8.5`) | `ELITE_SHARP` (1st of 5)                              | `TIER_1_ELITE_ORIGINATOR` (1st of 5)                              | `TIER_2_STEAM_SYNDICATE` (2nd of 5)                          |

### Acceptance criteria

- One canonical cutpoint table and enum mapping (plus an explicit policy on whether anomaly
  flags may override numeric tier or are rendered as separate badges) governs all three callers.

---

## 4. Persisting account links (owned by the Risk & Data bot's DBs)

### What is already true

[`lib/f402_analyze_link.ts`](../../lib/f402_analyze_link.ts) (`linkAccounts`) and
[`lib/f402_analyze_rings.ts`](../../lib/f402_analyze_rings.ts) (`buildRings`) compute edges,
clusters, and rings purely in memory from a `PullProjection`. No SQLite table or durable store
currently persists account links in this repo; persistent risk/data SQLite DBs belong to the
Risk & Data bot (no new DBs or migrations may be introduced without B's sign-off).

### The constraint

Operators want historical link provenance (when two accounts first linked, which evidence
decayed, whether an operator confirmed or dismissed a ring), while keeping single-writer DB
ownership inside the Risk & Data bot and avoiding untracked local customer-PII files.

### Side-by-side on the same fake-data link graph

Input: 3-account transitive ring `ACCT_ALPHA1 <-> ACCT_ALPHA2 <-> ACCT_ALPHA3`, edge scores
`0.8125` (`shared_ip` + `transfer`) and `0.6400` (`matching_deposit_withdrawal`), ring
tightness `0.6667`, evaluated at `2026-11-05T16:10:00Z`.

| Dimension                                    | Option A: Tables inside Risk & Data bot's existing SQLite DB                                                           | Option B: Versioned snapshot artifact (R2 CAS manifest) read by bot                                | Option C: Ephemeral on-demand computation (no persistence)         |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Stored representation                        | `account_link_edges`, `account_link_evidence`, `account_rings` rows keyed by `(run_id, a, b)` + `operator_disposition` | Immutable JSON/SoA snapshot under `manifests/account-links/latest` with SHA-256 content addressing | None — recomputed from `PullProjection` on each CLI/API invocation |
| Operator confirm / dismiss                   | Supported transactionally alongside risk state                                                                         | Requires separate overlay table or append-only disposition log                                     | Not supported (stateless)                                          |
| Historical diff ("new edge since yesterday") | SQL query over `first_seen_at` / `last_seen_at`                                                                        | Diff two CAS manifest generations                                                                  | Requires re-running against archived pulls                         |
| DB/schema footprint                          | Additive tables in existing Risk & Data bot DB (requires Risk & Data bot migration approval)                           | Zero SQLite migrations                                                                             | Zero storage / zero migrations                                     |

### Acceptance criteria

- Whichever persistence mechanism is chosen, every persisted edge carries `label: "evidence-scored guess"`
  (or explicit human-verified status), hashed IPs only (no raw IPs), and a documented retention
  and PII boundary.

---

## 5. Alt-line type

### What is already true

Alt lines are currently represented four incompatible ways:

- [`lib/bet_market_parse.ts`](../../lib/bet_market_parse.ts): keeps `marketType: "spread" | "total"`
  and sets boolean `isAltLine: true` (`buying`/`selling`/`alt`/comma line).
- [`lib/rotation_normalizer.ts`](../../lib/rotation_normalizer.ts): sets `rotationKind: "ALT_SPREAD_TOTAL"`
  and `isAlt: true` for rotations `5000–5999` while keeping `period: "GAME"`.
- [`lib/combo_identity.ts`](../../lib/combo_identity.ts): sets `isAltSpreadRotation: true` for
  rotations `5000–5999`.
- [`lib/customer_profile.ts`](../../lib/customer_profile.ts): comment states `WagerType "E"`
  (team totals / derivative points) maps to `"other"`, yet `normalizeObservationTicket` falls
  through to `ShortDesc` enrichment (`"NFL Team Total Over 24.5 -110"` -> `"total"`,
  `"NFL Team Total 24.5 -110"` -> `"spread"`).

### The constraint

Alt lines behave differently from main lines for CLV grading, key-number discipline, and
cross-venue Kalshi/Polymarket matching, yet mixing alt lines into `MarketKind` explodes every
switch over `spread | total | moneyline`.

### Side-by-side on the same fake-data tickets

| Fake-data ticket                                                                                                 | Option A: Orthogonal `SubMarket` (`marketKind` + `subMarket`) | Option B: Dedicated `MarketKind` variants (`alt_spread`, `alt_total`) | Option C: Boolean `isAltLine` flag only                                    |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `"Football - Chiefs vs Bills / Game / Point spread / Chiefs -2.5 buying 0.5 -125"` (`rot 5451`, `buyPoints 0.5`) | `marketKind: "spread"`, `subMarket: "alt_line"`               | `marketKind: "alt_spread"`                                            | `marketKind: "spread"`, `isAltLine: true`                                  |
| `"Basketball - Lakers vs Celtics / 1st Half / Point spread / Lakers -1.5 -110"` (`rot 1501`)                     | `marketKind: "spread"`, `subMarket: "period_line"`            | `marketKind: "spread"` (period separate)                              | `marketKind: "spread"`, `isAltLine: false`                                 |
| `WagerType: "E"`, `"NFL Team Total 24.5 -110"`                                                                   | `marketKind: "team_total"`, `subMarket: "team_total"`         | `marketKind: "team_total"`                                            | `marketKind: "spread"` (current bug) or `"team_total"`, `isAltLine: false` |

### Acceptance criteria

- `football_key_number_discipline`, CLV grading, and venue matching share one explicit predicate
  that separates main lines from alt lines and team totals without relying on `ShortDesc`
  fallthrough side effects.

---

## 6. Bettor-style labels (`arber`, `middler`, etc.)

### What is already true

Four separate style/archetype vocabularies exist today, and none explicitly unify `arber` and
`middler` at the customer-profile level:

1. `CustomerBehavioralArchetype` ([`lib/customer_profile.ts`](../../lib/customer_profile.ts)):
   `key_number_buyer`, `second_half_concentration`, `cbb_under_concentration`,
   `early_line_mover`, `in_play_specialist`, `post_halftime_specialist`, `closing_line_sharp`,
   `recreational`, `square` (single winner per customer via priority cascade).
2. `TimingArchetype` ([`lib/customer_profiling_enhanced.ts`](../../lib/customer_profiling_enhanced.ts)):
   `EARLY_ORIGINATOR`, `STEAM_CHASER`, `CLOSING_SNIPER`, `HALFTIME_SPECIALIST`,
   `CASUAL_GAMEDAY`, `UNCLASSIFIED`.
3. `LiveAnomalyFlag` ([`lib/live_profile_harvester.ts`](../../lib/live_profile_harvester.ts)):
   `WHALE_SINGLE_AGENT_CONDUIT`, `KEY_NUMBER_HOOK_BUYER`, `VELOCITY_BURST_SNIPER`,
   `POSITIVE_CLV_OR_NET_SHARP`, `SUB_ACCOUNT_SUFFIX_SPLITTING`.
4. `StrategyPattern` ([`lib/polymarket_profile.ts`](../../lib/polymarket_profile.ts)):
   `SPLIT Arbitrage`, `Market Maker`, `Whale / Concentrated`, `Diversified`, `Small Trader`,
   `Mixed`. Meanwhile `middling_arb` exists only as a pairwise account-linking evidence type in
   [`lib/f402_analyze_link.ts`](../../lib/f402_analyze_link.ts).

### The constraint

Real sharp accounts frequently exhibit **multiple** styles simultaneously (e.g., buys key
numbers AND middles spreads AND chases steam). A single-label cascade hides secondary edges,
while an uncalibrated multi-label set risks noisy tags on low-sample accounts.

### Side-by-side on the same fake-data customer profile

Input: `ACCT_STYLE_DEMO` — 35 settled tickets: 12 opposite-side spread middles across games
(`-2.5` / `+4.5`), 40% half-point buys touching 3 or 7, 6 bets placed `< 5 s` after steam
moves, mean CLV `+140 bps`.

| Option                                                                                                                                                                                                                                                         | Output label(s) for `ACCT_STYLE_DEMO`                                                                                                                                                              | Consequence                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Option A:** Single primary archetype (`CustomerBehavioralArchetype` today)                                                                                                                                                                                   | `primaryArchetype: "key_number_buyer"`                                                                                                                                                             | Drops both middling and steam-chasing signals completely; `arber` and `middler` do not exist as customer labels.                         |
| **Option B:** Canonical multi-label style tags (`arber`, `middler`, `steam_chaser`, `key_number_buyer`, `early_originator`, `closing_line_sharp`, `in_play_specialist`, `post_halftime_specialist`, `whale_conduit`, `recreational`) with minimum-sample gates | `styles: ["key_number_buyer", "middler", "steam_chaser", "closing_line_sharp"]`, `primaryStyle: "key_number_buyer"`                                                                                | Captures every distinct exploit vector and supports operator filters (`style=middler`), with explicit `sampleSize` / confidence per tag. |
| **Option C:** Keep separate per-module vocabularies (status quo)                                                                                                                                                                                               | Rating: `"key_number_buyer"`; Enhanced timing: `"STEAM_CHASER"`; Harvester: `["KEY_NUMBER_HOOK_BUYER", "POSITIVE_CLV_OR_NET_SHARP"]`; Linker: `"middling_arb"` (only if paired with a 2nd account) | Same customer has four unrelated names across views; single-account middlers/arbers remain invisible.                                    |

### Acceptance criteria

- Every style label has a written numeric threshold, minimum sample size, and negative test
  case so low-volume recreational accounts are never mislabeled `arber` or `middler`.

---

## 7. The `9000–9099` rotation divergence

### What is already true

Four modules disagree on raw DGS rotations in `9000–9099` (tested on `9050`):

1. [`lib/rotation_normalizer.ts`](../../lib/rotation_normalizer.ts) (`normalizeRotationNumber(9050)`):
   classifies `9050` as `LIVE_IN_PLAY` (`isLive: true`, `period: "LIVE"`), but keeps
   `parentRotation: 9050` because it only subtracts `9000` when `rot >= 9100`.
2. [`src/lib/customer_pairwise_cross_ref.ts`](../../src/lib/customer_pairwise_cross_ref.ts):
   subtracts `9000` for the entire `9000–9999` band, mapping `9050` to `parentRotation: 50`
   (below standard DGS 3-digit pregame rotations `100–999`).
3. [`lib/market_taxonomy_catalog.ts`](../../lib/market_taxonomy_catalog.ts): promotes `#9050`
   into the live sub-sport bucket (`NFL_Live`).
4. [`lib/combo_identity.ts`](../../lib/combo_identity.ts) (`extractF402RotationNumber`): only
   normalizes `5000–5999`, returning `{ rawRotNum: 9050, canonicalRotNum: 9050, isAltSpreadRotation: false }`.

### The constraint

Standard DGS pregame game rotations start at `101` (`100–999`), so `9000 + parent` naturally
lands in `9100–9999`. Whether `9000–9099` ever carries live props/futures with two-digit
parents or non-live custom propositions determines whether subtracting `9000` collides with
unrelated low-numbered props.

### Side-by-side on the same fake-data input (`Team1RotNum: 9050`, `"LIVE #9050 Chiefs -3.5 -110"`)

| Option                                                                                          | `isLive` | `rotationKind`       | `parentRotation` | Join behavior with pregame `#50` vs `#9050`                                                          |
| ----------------------------------------------------------------------------------------------- | -------- | -------------------- | ---------------- | ---------------------------------------------------------------------------------------------------- |
| **Option A:** `rotation_normalizer` rule (`9000–9999` live; subtract `9000` only for `>= 9100`) | `true`   | `LIVE_IN_PLAY`       | `9050`           | Keeps `#9050` isolated from `#50`; aligns `9100–9999` with `100–999` pregame parents.                |
| **Option B:** `customer_pairwise_cross_ref` rule (subtract `9000` across all `9000–9999`)       | `true`   | `LIVE_IN_PLAY`       | `50`             | Joins `#9050` with `#50` in pairwise cross-ref and CLV linking.                                      |
| **Option C:** Narrow live band to `9100–9999` (`9000–9099` = `CUSTOM_PROPOSITION`, non-live)    | `false`  | `CUSTOM_PROPOSITION` | `9050`           | Never promotes `9000–9099` to `*_Live` unless explicit `"LIVE"` text or `GSLIVE` channel is present. |

### Acceptance criteria

- All four modules share the single rule encoded in `DGS_ROTATION_RANGES` (`lib/rotation_normalizer.ts`),
  backed by a real capture check for any `9000–9099` rows observed on the desk.

---

## 8. Shared-infra IP class lists

### What is already true

Three different IP-class lists define "shared infrastructure / relay / datacenter" across the
codebase:

1. [`lib/f402_analyze_config.ts`](../../lib/f402_analyze_config.ts)
   (`DEFAULT_LINK_LISTS.sharedInfraClasses`): includes `MOBILE_CARRIER`, `ICLOUD_RELAY`,
   `CLOUDFLARE_WARP`, `DATACENTER_VPN`, **and `BOT_RING_140_248`**. Because
   [`lib/f402_analyze_link.ts`](../../lib/f402_analyze_link.ts) applies a `0.25×` score penalty
   to any class in `sharedInfraClasses`, two accounts sharing a `140.248.*` bot-ring IP get
   **down-weighted by 75%** in `linkAccounts()`!
2. [`lib/f402_weblog_pattern_tracker.ts`](../../lib/f402_weblog_pattern_tracker.ts)
   (`SHARED_CARRIER_OR_RELAY_IP_CLASSES`): includes `MOBILE_CARRIER`, `ICLOUD_RELAY`,
   `CLOUDFLARE_WARP`, `DATACENTER_VPN` — **excludes `BOT_RING_140_248`** (treats bot-ring
   matches as high-signal, not benign shared infrastructure).
3. [`lib/fraud_logs.ts`](../../lib/fraud_logs.ts)
   (`DEFAULT_FRAUD_CONFIG.detectors.datacenterClasses`): contains only `["ICLOUD_RELAY"]` (with
   `botRingCidr: "140.248.0.0/16"` checked separately).

### The constraint

Down-weighting carrier NAT and iCloud Private Relay avoids linking unrelated mobile bettors,
whereas down-weighting a known bot-ring CIDR suppresses the exact signal account linking is
supposed to elevate.

### Side-by-side on the same fake-data IP pairs

| Fake-data shared IP pair                                         | Option A: `DEFAULT_LINK_LISTS` (`BOT_RING_140_248` penalized) | Option B: `SHARED_CARRIER_OR_RELAY_IP_CLASSES` (`BOT_RING_140_248` unpenalized) | Option C: `DEFAULT_FRAUD_CONFIG` (`ICLOUD_RELAY` only) |
| ---------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `ACCT_X1` & `ACCT_X2` share `140.248.12.34` (`BOT_RING_140_248`) | Penalized `0.25×` (`shared infrastructure`)                   | **Full weight `1.0×`** (not shared carrier/relay)                               | **Full weight** (flagged separately by `botRingCidr`)  |
| `ACCT_Y1` & `ACCT_Y2` share `172.224.10.5` (`ICLOUD_RELAY`)      | Penalized `0.25×`                                             | Penalized `0.25×`                                                               | Flagged as datacenter/relay                            |
| `ACCT_Z1` & `ACCT_Z2` share `172.56.10.5` (`MOBILE_CARRIER`)     | Penalized `0.25×`                                             | Penalized `0.25×`                                                               | Not in `datacenterClasses`                             |

### Acceptance criteria

- One canonical shared-infra taxonomy distinguishes **benign shared NAT/relay**
  (`MOBILE_CARRIER`, `ICLOUD_RELAY`, `CLOUDFLARE_WARP`) from **hostile/automated infrastructure**
  (`BOT_RING_140_248`, `DATACENTER_VPN`), with explicit multiplier policy per category.

---

## 9. Harvester fallback numbers

### What is already true

In [`lib/live_profile_harvester.ts`](../../lib/live_profile_harvester.ts)
(`buildProfileFromAccumulator`), when a customer has no DOD6 lifetime spine match and no
settled history, every numeric field silently falls back to hardcoded constants:

- Component score fallbacks: `clvScore = 1.5`, `skillScore = 1.4`, `sizingScore = 1.4` (when
  `gini < 0.18`, which is always true for 1 bet since `gini = 0`) or `0.9` (when `gini >= 0.30`),
  `sigScore = 1.1`, `timingScore = 0.6`.
- Total fallback score for a **zero-history single-$50 bettor**: `1.5 + 1.4 + 1.4 + 1.1 + 0.6 = 6.0`,
  which crosses `>= 5.8` and labels them **`TIER_4_SEMI_SHARP`**!
- Minimum reachable score in the entire harvester (even with high Gini `>= 0.30`): `5.5`
  (`TIER_5_RECREATIONAL`). Score `5.2` is mathematically unreachable in live harvester output.
- Financial fallbacks: `settledStakedUsd = Math.max(openRiskUsd * 4, 25_000)` (`$25,000`
  synthetic volume for a `$50` bettor), `rawHoldPct = -3.5` (when `settledStakedUsd === 0`),
  `var95Usd` floor `2_500`.

### The constraint

Synthesizing `$25,000` lifetime handle, `-3.5%` hold, and a `6.0` (`TIER_4_SEMI_SHARP`) score
for a brand-new `$50` bettor violates signal honesty (making unknown accounts look semi-sharp
and funded), while returning `null` / `UNRATED` requires downstream dashboard tables and
sorting comparators to handle unrated rows explicitly.

### Side-by-side on the same fake-data zero-history accounts

Inputs:

- `ACCT_SINGLE_SMALL`: 1 open `$50` NFL spread wager, no DOD6 match, no settled history (`gini = 0`).
- `ACCT_HIGH_GINI`: 2 open NFL spread wagers (`$50` and `$5,000`), no DOD6 match (`gini = 0.49`).

| Field                                      | Option A: Keep current fallbacks (`lib/live_profile_harvester.ts` today) | Option B: Fail-closed `UNRATED` / `null` when DOD6 & settled history absent | Option C: Lower neutral fallback floor to `TIER_5_RECREATIONAL` + `provenance: "fallback"` |
| ------------------------------------------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `ACCT_SINGLE_SMALL` score & tier           | `6.0` -> **`TIER_4_SEMI_SHARP`**                                         | `score: null`, `tier: "UNRATED"`                                            | `2.0` -> `TIER_5_RECREATIONAL` (`fallbackFields: 5`)                                       |
| `ACCT_HIGH_GINI` score & tier              | `5.5` -> `TIER_5_RECREATIONAL`                                           | `score: null`, `tier: "UNRATED"`                                            | `2.0` -> `TIER_5_RECREATIONAL` (`fallbackFields: 5`)                                       |
| `ACCT_SINGLE_SMALL` `settledStakedUsd`     | `$25,000` (fabricated floor)                                             | `null` (0 settled)                                                          | `0` (`provenance: "no_settled_history"`)                                                   |
| `ACCT_SINGLE_SMALL` `holdPct` / `var95Usd` | `holdPct: 0.0` (from `0 / 25000`), `var95Usd: $2,500`                    | `holdPct: null`, `var95Usd: null`                                           | `holdPct: null`, `var95Usd: $50` (actual open risk)                                        |

### Acceptance criteria

- No zero-history `$50` account is ever promoted to `TIER_4_SEMI_SHARP` purely from missing
  data, and every harvested profile explicitly exposes whether each metric came from `dod6`,
  `settled`, or `fallback`.
