# Ranking schema — canonical names and units

Owner: `scripts/batch_rank_all_players.ts` (engine) wrapped by
`lib/customer_rankings.ts` (`runBatchedRanking`). Identity keys are owned by
`lib/identity/agent_key.ts`; this document covers ranking records only.

## Canonical names

| Canonical name | Where it lives                                 | Meaning                                                                                                                                                                     |
| -------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `handleUsd`    | exported record (USD float)                    | Sum of in-window stakes, converted from integer cents at the export boundary                                                                                                |
| `wagerCount`   | accumulator (internal)                         | Exported as `totalWagers` on the record. Never renamed to imply settled bets                                                                                                |
| `settledCount` | reserved                                       | **Not emitted by the ranking engine.** The corpus carries open and settled rows without a settlement split in the accumulator; do not backfill this name onto `totalWagers` |
| `agentKey`     | `AgentKey` brand (`lib/identity/agent_key.ts`) | Trimmed, upper-cased, `AgentLogin > Login > AgentID` hierarchy key. Distinct from `PaddedCustomerId` (11-char customer write id) and Partner 118 ids                        |
| `customerId`   | exported record                                | The player key: `Login` (fallback `CustomerID`), upper-cased. Seat suffixes (`_0`, `_1`) are merged into the login player; seats are counted separately (`seatCount`)       |

Related exported fields: `avgStakeUsd`, `medianStakeUsd`, `maxStakeUsd`
(sample-based — see Failure modes), `toWinUsd`, `stakeGini`,
`alertRatePct`, `dominantSport`, `dominantBetType`, `compositeScore`,
`tier`/`tierLabel` (wrapper bands), `agentId` (first-seen sub-agent login),
`masterAgent` (agent-tree root resolution).

## Units rule (integer cents inside, USD at the boundary)

- The bets corpus (`f402-bets.jsonl`) denominates `AmountWagered` /
  `ToWinAmount` in **integer cents** (5000 = $50.00, verified against odds
  ratios and the pre-slim engine).
- Accumulators therefore store integer cents (`handleCents`, `toWinCents`,
  stake samples in cents). Conversion to USD happens **once**, in
  `buildRankings` (`/ 100`), at the export boundary. Nothing downstream
  re-scales.
- The live capture (`data/live-wagers.json`) is a _different_ source whose
  amounts are already dollars; its projection (`riskUsd`) must never share
  the corpus path. Mixing the two unit conventions was a real ranking bug
  (100× handle inflation) — see the 2026-12-17 correctness fix.

## Exclusions

- **Sentinel writers (ranking engine):** rows whose `TicketWriter` contains
  `ALERT` or `BLOCKED` still count toward wagers/handle and `alertCount`,
  but contribute **no seat or buy evidence** (they are duplicate alert
  echoes of real wagers).
- **Sentinel writers (live-wagers loader):** excluded entirely and counted
  in `wire_contract.skipped_rows` — the two surfaces intentionally differ;
  do not “align” them silently.
- **FreePlay:** the live-wagers projection exposes `isFreePlay` per wager;
  the ranking accumulator does not split free plays out. Free-play amounts
  are normally 0, but the exclusion is _not_ implemented in ranking — noted
  here so nobody assumes it.

## CSV ↔ JSON mapping

Legacy CSV/export column names map to canonical JSON names as follows.
No current exporter emits the legacy names (grep-verified 2026-12-17); this
table is the rule for any future CSV surface, and input parsers accept the
legacy aliases on read (see `COLUMN_ALIASES` in `lib/stale_line_cohort.ts`).

| Legacy CSV name   | Canonical JSON name                   |
| ----------------- | ------------------------------------- |
| `bettor`          | `customerId`                          |
| `lifetime_staked` | `handleUsd`                           |
| `lifetime_bets`   | `wagerCount` (exported `totalWagers`) |

## Snake_case exceptions

Canonical exported names are camelCase. Known exceptions, kept for
compatibility and not to be “fixed” silently:

- Simulation meta: `active_sports_bettors` (`cli/sportsdesk_cli.ts`).
- Stale-cohort CLI input aliases (`lib/stale_line_cohort.ts`,
  `COLUMN_ALIASES`) accept legacy spellings on read; its `--json` report
  itself is camelCase (`windowMinutes`, …).
- CLI flags are kebab-case (`--window-min`, `--inspect-player`); flag
  spelling is not part of the JSON schema.

## Source / window boundary

- Source: one JSONL bets corpus (`resolveF402BetsJsonlPath()`), streamed;
  malformed lines are skipped with a warning, never fatal.
- Window: trailing 30 days by `InsertDateTime` (ISO date string compare),
  cutoff overridable via `windowCutoff`. Rows without a date are excluded.
- Cache: keyed by resolved path + batch size + limit + cutoff + tree stamp
  - content stamp (`lib/ranking/bun_runtime.ts`).

## Failure modes

- Zero in-window players is a loud CLI failure (exit 1 + warning), not an
  empty success.
- Stake statistics (`medianStakeUsd`, `maxStakeUsd`, `stakeGini`) derive
  from a ≤256 reservoir sample per player: median/Gini are estimates and
  the sample max is a lower bound on the true max.
- `agentId`/`masterAgent` attribution is first-row-wins per login (see
  audit F4); a login moving between agents keeps its first attribution.
