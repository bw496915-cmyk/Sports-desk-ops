# Closing-Edge Skill (CES) v0 — a defensible replacement for “sharp score”

Status: proposal, no implementation. Date: 2026-12-17.

## Decision

Dropping the word “sharp” as a score name. The only thing we will try to estimate is a
narrow, falsifiable property of a customer's betting: **do their accepted prices
systematically beat the de-vigged closing market?**

Call it **Closing-Edge Skill (CES)**. “Sharp” remains an operator interpretation, not a field.

## 1. Estimand

For qualifying wager leg i:

- `p_bet = 1 / decimal_odds_at_bet` (the implied probability of the accepted price)
- `p_close` = de-vigged implied probability at the close for the SAME selection and SAME line/point
- `edge_i_pp = 100 × (p_close − p_bet)`
- `beat_i = 1` when `edge_i_pp > 0`

Positive is good: the customer got a higher price than the market's closing belief.

The customer-level target is the latent mean edge `μ_c` in probability points, plus
`θ_c = P(beat the close)` as a binary companion. Report an estimate, n, CI and evidence state.
**Never a 0–10 mystery number.** A single headline `clvEdgePp` and 90% interval are enough.

## 2. Unit of observation

- Primary unit: one qualifying **leg**.
- A parlay contributes its legs; do not sum leg edge. Inference must cluster by ticket and event so
  a multi-leg ticket or same-event set is not counted as many independent observations.
- Dedupe by WagerNumber (leg/ticket identity); collapse duplicate legs from one ticket.
- Exclude completely: TicketWriter ALERT/BLOCKED (mirror tickets), VolumeAmount=0 mirrors,
  void/push rows (unless needed for accounting, never for skill), and rows with no eligible close.
- First v0: **pregame only**. In-play needs separate closing semantics and its own validation.

## 3. Close-quality gate (all required before a leg is informative)

1. Closing quote is for the same market/selection/line (not merely the same selection_id).
2. Quote timestamp is after the bet was accepted and no earlier than 15 minutes before start;
   keep a flag for 15–60min and exclude >60min in v0.
3. Both sides exist so the close can be de-vigged; no synthetic or stale fallback.
4. Price plausibility passes (`v_clv_genuine` / quote envelope check); a taken price outside
   the observed quote envelope is not an edge measurement.
5. Store the snapshot id, quote timestamp, lag seconds, link method, and quality flags on every
   observation.

No quote → **null / unrated**. Never 0; never fallback to alert rate, win rate, or volume.

## 4. Estimator

- Descriptive: n informative legs, n tickets, mean/median `edge_i_pp`, beat-close rate with Wilson interval.
- Shrunk: empirical-Bayes Beta-Binomial for beat-close (`shrinkRateBetaBinomial`, κ≈20) with the
  book's base rate as prior; hierarchical normal shrinkage toward 0 for mean edge.
- Uncertainty: 90% interval; ticket/event-cluster bootstrap for the mean edge.
- Power gate: the existing one-sided binomial power helper (n≈42 at 80% power for the observed
  base rate). Below gate output `evidenceState: INSUFFICIENT`, not a rank.
- Multiple comparisons: BH q-values over the tested cohort, not raw p-value stars.
- No hard tier, limit, delay, shade or shadow-copy recommendation from v0. Those wait for validation.

Proposed evidence object:

```
clvSkillV0 {
  asOf, windowStart, windowEnd, policyVersion: "clv-skill-v0",
  nInformativeLegs, nTickets,
  meanEdgePp, medianEdgePp, edgeCi90,
  beatCloseRate, beatCloseWilson95,
  shrunkBeatRateKappa20,
  evidenceState: NO_DATA | INSUFFICIENT | PROVISIONAL | VALIDATED,
  coverage: { linkedLegs, closeWithin15m, genuine, joinedAccounts },
  provenance: { snapshotId, maxQuoteAgeSeconds, generatedAt }
}
```

## 5. Window / temporal discipline

Score is as-of a date and predictable backward: trailing 90 desk days, with the last 24h held
out until the daily cut. Never include information after `asOf` (no look-ahead).
Use the same accepted-bet window for CLV and outcome validation.

## 6. Validation gate (separate from the score, must pass before the name is used)

Freeze this definition first. Train/calibrate on a historical window; then evaluate on a later
untouched holdout (e.g. Dec 18–Jan 15). Baselines: market/book prior, volume-only, alert-rate-only.

Minimum checks:

- calibration of predicted beat-close probability (bins + Brier)
- AUC / precision@top-k on the holdout
- mean forward CLV edge (pp) for top decile vs rest, bootstrap CI
- realized ROI / holdout outcomes only as secondary evidence
- coverage & missingness per cohort, not just among the scored

Until those pass: label the output **CLV evidence (experimental)**; do not call it sharp, do not
use it for limits or a customer-facing claim.

## 7. Workstreams required (from the 2026-12-17 deep-research)

1. Remove current conflations: old alert-rate scoring, volume/Gini heuristic, derived radar axes,
   Bayesian-skill labels. Keep them only as explicitly named non-CLV triage fields.
2. Rebuild close data: current link coverage 6.6% of legs; only 13.3% of closes within 1h;
   26.5% of leg_clv pass price plausibility. Fix packed_bundle link coverage and freshness first.
3. Time-align: DOD6 is as-of Nov 3 lifetime; scoring is Nov 17–Dec 17. Recompute same-window CLV.
4. Outcomes: graded export is headers only; settlement unknown ~45.9%. Add a wager-level join before
   any ROI/holdout claim.
5. Validate, then (and only then) decide whether a small presentation score derived from the
   posterior is warranted.

## 8. Default decisions to confirm

- Primary presentation: `clvEdgePp` (probability points) + 90% CI, with beat rate secondary
  (rather than a single 0–10 number).
- Observation: leg-level with ticket/event cluster inference; pregame only for v0.
- Window: trailing 90 desk days; minimum n=42 informative legs; as-of daily cut.
- Close: ≤15 minutes before start, same line/point, de-vigged, genuine-only.
- Validation: temporal holdout; no tiers/limits before it passes.

These are recommendations, not settled choices. The exact thresholds should be derived from the
observed coverage and error rates before the first score is published.
