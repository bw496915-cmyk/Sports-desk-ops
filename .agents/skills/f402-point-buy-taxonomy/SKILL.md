---
name: f402-point-buy-taxonomy
description: >-
  Audit, detect, and verify Fantasy402 BuyPoints, SubSport/LIVE taxonomy, PeriodNumber scoping,
  3-tier feed schema boundaries, and settlement P&L invariants. Full empirical tables live in
  docs/f402-point-buy-taxonomy.md.
---

# Fantasy402 Point-Buy & Period Taxonomy

Operational invariants for auditing `BuyPoints`, `SportSubType`, and period scoping across Fantasy402 feeds and settlement ledgers. Empirical audit tables and repricing economics live in [`docs/f402-point-buy-taxonomy.md`](../../../docs/f402-point-buy-taxonomy.md).

## 1. SubSport & `LIVE` Rotation Rules

- **Football key numbers (3, 7, 14, 21):** Flat `-120`/`-125` pricing on pre-game `College` / `NFL` spreads creates selective sharp exposure; basketball (`NBA` / `NCAA`) point buying favors the house.
- **`LIVE` in-play markets:** `SportType: "LIVE"`, `SportSubType` ending in `Live`, or `ChosenTeamID` containing `(Live)` use `9000`-series rotations (`9000 + base_rot`). Point buys are strictly blocked.
- **Always blocked from point buys:** All `* Live` SubSports, NHL puck lines/alt lines/totals, MLB run lines, soccer goal lines, and individual points totals (Type E).

## 2. Period Taxonomy (`PeriodNumber` & `PeriodDescription`)

- Backend stores `PeriodDescription` as fixed-width `CHAR(20)` with trailing spaces (always `.trim()`):
  `-1` All Periods · `0` Game (incl. OT) · `1` 1st Half · `2` 2nd Half · `3..6` 1st–4th Quarter.
- **Point buys are Game-only (`PeriodNumber: 0`).** Halves and quarters lock out point buys. Live in-play lines grade on full final score (`PeriodNumber: 0`).
- Ticker text fallback: match `/-\s*For\s+([^-]+)$/i`; default to `"Game"` (`PeriodNumber: 0`).

## 3. Three-Tier Schema Boundary & Normalization

- **Intake stream (`f402-bets.jsonl`):** Lean 15-key pre-game stream — no `SportType`, `SportSubType`, `PeriodNumber`, `AdjSpread`, `OrigSpread`, `FinalScore`, `Outcome`, or `AmountWon`. Parse market attributes from `ShortDesc` and deduplicate sightings by `WagerNumber`. Resolve path via `resolveF402BetsJsonlPath()` (`lib/f402_bets_corpus_path.ts`).
- **Settled list (`getGraded`):** No standalone `BuyPoints` column; parse HTML entities (e.g. `buying &#189;`) from `Description`.
- **Figure Date / Pending (`getWagersByFigureDate`):** Authoritative structured settlement columns (`BuyPoints`, `OrigSpread`, final scores, P&L).
- Use `classifySubSport` / `parseBuyPointsFromDesc` in [`lib/f402_figure_date_enricher.ts`](../../../lib/f402_figure_date_enricher.ts).
- Rotation numbers are assigned daily per game (odd = away, even = home); build event identity as `{SubSport}-{YYYYMMDD}-{AwayTeam}@{HomeTeam}` using `canonicalTeamToken` (`Saint ` / `St ` → `St.`, collapse spaces, preserve punctuation).

## 4. Settlement & Accounting Invariants

- **`AmountWon` is net profit, not gross return.** `AmountLost` is lost stake; returned capital on a win is `AmountWagered + AmountWon`. Never add stake twice.
- **`FinalDecimal` and `FinalNumerator`/`FinalDenominator` can drift** from `FinalMoney` (advisory UK ladder rounding). Treat **`AmountWagered` and `ToWinAmount`** as the sole source of truth for P&L reconciliation.

## 5. Verification

Evaluate counterfactual spread ladders against `$SHADOW_PRICE_DB` (falls back to synthetic fixture when absent) before changing pricing:

```sh
bun run scripts/shadow_price.ts --ladder-3=-140 --ladder-7=-135 --elasticity=0.15
./bin/dx shadow-price --ladder-3=-140 --ladder-7=-135 --elasticity=0.15
```
