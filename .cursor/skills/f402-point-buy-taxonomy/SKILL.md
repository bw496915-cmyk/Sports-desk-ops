---
name: f402-point-buy-taxonomy
description: >-
  Use when auditing, detecting or repricing Fantasy402 point purchases (BuyPoints), reading
  SubSport/period scoping on wagers, or judging whether a point-buy, live or alt-line result means
  a leak or a sharp account. Carries the desk's pricing thesis and the interpretive traps in the
  feeds; the parsers and classifiers live in code.
---

# Fantasy402 point-buy and period taxonomy

Code that already answers the mechanical questions:

- Parsing and enrichment: see `lib/f402_figure_date_enricher.ts` (`parseBuyPointsFromDesc`,
  `parseSpreadAndBuyFromShortDesc`, `isLiveSubSport`, `canonicalTeamToken`,
  `buildCanonicalEventId`, `enrichWagerRecord`).
- Per-sub-sport buy policy (`KEY_LEAK_EXPOSED` / `HOUSE_HOLD_ADVANTAGE` / `STRICTLY_BLOCKED`),
  live `#9000` rotations, Game-only buys: see `lib/market_taxonomy_catalog.ts` and
  `tests/market_taxonomy_catalog.test.ts`.
- Period codes -1..6: see `lib/portal_period_taxonomy.ts` (`PORTAL_PERIOD_LABELS`).
- Key numbers, flagged accounts, alerts: see `lib/customer_profile.ts` (`FOOTBALL_KEY_NUMBERS`,
  `isKeyNumberBuy`, `KEY_NUMBER_BUYER_PROFILES`, `evaluateTicketForProfileAlert`).
- Intake corpus path: see `lib/f402_bets_corpus_path.ts` (`resolveF402BetsJsonlPath`).
- Counterfactual ladders: `./bin/dx shadow-price --help` (`scripts/shadow_price.ts`).

## Pricing thesis

- Flat -120/-125 football buy pricing is a **deliberate retail simplification, not a bug**. It
  makes money on casual action (dead numbers, quarters, parlays). The leak comes only from
  sharp/syndicate accounts that put heavy volume on buys onto or across 3 and 7 (and, less so,
  10/14/21). Scoring comes in quanta (FG = 3, TD = 7), so a move across 3 or 7 is worth roughly
  20–28¢.
- **Do not fix it with a global reprice.** Raising catalog prices drives recreational volume away
  and lowers total hold. The P0 response is real-time profile alerts plus per-account max-risk caps
  on key-number buys for flagged accounts. Run `./bin/dx shadow-price` against settled history
  before you propose any ladder change, and re-measure. Do not quote old P&L totals.
- Approximate win-probability lift over a -110 baseline (p0 = 0.5238): key 3 ≈ +5.5 pp, key 7 ≈
  +4.5 pp, 14/21 ≈ +2.8 pp, dead number ≈ +1.8 pp. Fair price = `impliedProbToAmerican(p0 + Δ)`
  (`lib/watchlist_autobet.ts`). The two ladder policies are fair breakeven (indifference, 0% margin)
  and fair plus ~4.5% hold. The desk's choice is alerts and caps, not either ladder.
- **Basketball buys are a house advantage, not a leak.** Margins are smooth (no key numbers), so
  half a point is worth only ~3¢ while the desk charges 10¢. Do not flag NBA/NCAA buy volume as
  exposure.

## Interpretive traps

- **Live is a different risk.** `* Live` sub-sports never allow buys and always grade full game
  (`PeriodNumber 0`). The risk there is feed latency and broadcast-clock arbitrage (bets during a
  drive before odds suspend), so audit timing, not buys. One game appears twice, as pre-game `#544`
  and live `#9544 Lakers (Live)`, so join on the canonical event, never on the rotation number.
- **Rotation numbers are per-day schedule slots, not team IDs** (odd = away, even = home). One team
  carries different numbers on different dates. Join on `DailyFigureDate` plus canonical team
  tokens.
- **Where the buy lives depends on the tier.** The live ticker (`f402-bets.jsonl`) has buys only in
  `ShortDesc` text (`- buying ½ For Game`). Settled `getGraded` has them only in `Description` as
  an HTML entity (`buying &#189;`). Figure-date/pending rows carry numeric `BuyPoints` plus an
  unadjusted `OrigSpread`. A missing `BuyPoints` field does not mean no buy.
- **The intake stream is pre-game and lean.** It has no SportType, SubSport, period, spreads,
  scores or outcome; everything comes from `ShortDesc`. It also repeats a `WagerNumber` across
  poller reconnects, so dedupe on `WagerNumber` before counting unique tickets.
- `PeriodDescription` is `CHAR(20)` with trailing padding on the wire. Trim it before comparing.
- **`AmountWon` is net profit, not return.** Returned capital = `AmountWagered + AmountWon`; never
  add the stake twice.
- **`FinalDecimal` and `FinalNumerator`/`FinalDenominator` are advisory UK-ladder steps** that
  drift from `FinalMoney` (e.g. +150 shown as 29/20). Reconcile P&L only on `AmountWagered` and
  `ToWinAmount`.
- **No buys on hockey, baseball or soccer.** They offer fixed alt lines instead (puck/run lines,
  `Hockey Alter`, Asian handicaps), and Type E individual-points totals are blocked too. An
  underdog `-1.5` alt line (win by 2+) has fair odds of about +350 to +400 (20–22%). Book prices
  of +245 to +375 mean the desk holds a large margin, so a winning alt-line night is variance, not
  evidence of an edge.
- Do not mix NHL rates. About 42–45% of all games end by one goal (unconditional). The ~58.5%
  "no change" figure applies only to trailing by 1 with the goalie pulled under 2:00. One slate is
  too small a sample to validate either rate.
