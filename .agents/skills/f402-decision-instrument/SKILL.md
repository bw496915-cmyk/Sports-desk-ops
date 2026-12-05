---
name: f402-decision-instrument
description: Methodological guardrails for F402 customer decision instruments and book-wide sharp/bot/syndicate rankings. Use when building, auditing, or extending a single-customer adjudication or the all-customer ranking, or when judging suspected bots, closing-line sharps, whitelisted exemptions, or multi-account agent-office syndicates.
---

# F402 Customer Decision Instruments

Output is a **decision instrument** (cost-matrix verdict, power status, named labels), not a
narrative report. Reference implementations: `lib/f402_ccc88412_decision_instrument.ts`
(single customer), `lib/f402_customer_decision_ranking.ts` (book-wide), timing/union gates in
`lib/f402_customer_ranking_evidence_gates.ts`. Pinned values (τ*, n_min, sensitivity grid, flip
frontier, conservation, digests) are asserted in the colocated `*.test.ts` files; read them there.

## Guardrails (apply to any new instrument, metric or verdict)

1. **Heuristic ≠ posterior.** A weighted rubric or a curve-fit Φ((x−μ)/σ) is an _uncalibrated
   heuristic score_, never P(State | D). Calling something calibrated requires a labeled training
   set plus reliability diagram and Brier score; F402 has no labeled positive set.
2. **Non-nested metrics.** When a heuristic score, a whole-account Normal-Normal posterior on net
   EV, and a subset hypothesis test appear together, say they answer three different questions.
   One is not a sharpened version of another.
3. **Matched horizons.** C_FP and C_FN must be in the same billing-cycle horizon before forming
   τ* = C_FP / (C_FP + C_FN). Always show the sensitivity grid and the flip frontier.
4. **p-value ≠ posterior.** A binomial tail is P(D ≥ k | H0: p0), not P(Bot | D). Disclose the
   `SuspectedBot` / `SuspectedBotType` composition of the p0 baseline and the direction of bias
   (other flagged accounts in p0 raise it: conservative).
5. **Post-hoc disclosure.** A hypothesis or threshold formalised after looking at the active
   window is post-hoc; label it so, lead the summary with it when the headline verdict depends on
   it, and treat the next unseen window as the first prospective test.
6. **Power per denominator.** Gate every cell with n < n_min as `INSUFFICIENT_EVIDENCE`. A segment
   powered on one denominator (union CLV) can be underpowered on a subset (point-bearing legs);
   report each status separately.
7. **CLV arithmetic.** Convert point and price moves to de-vigged EV% against close; never sum raw
   points across market types. p1 + p2 − p1·p2 is an independence-model estimate, not an observed
   union rate; with unobserved overlap report the Fréchet bounds. Variance for paired bets on one
   event (ML + puckline) is computed at the event level with the covariance term, not per leg.
8. **MONITOR needs triggers.** Every MONITOR / `KEEP_BOT_FLAG_ACTIVE_SYSTEMATIC_PATTERN_NEGATIVE_EV`
   verdict names metric, current baseline, threshold, rolling window and the action when crossed
   (rolling net EV%, point-beat rate, pairing / inter-ticket gap regime, weekly handle/pricing).
9. **No prose-vs-table drift.** Generators prove conservation (`maxAbsDiscrepancy === 0`) and
   byte-identical double-run digests, and every number in prose is interpolated from the computed
   value, not typed.

## Domain traps

- **Same-ticket timestamps are constructed.** Legs of one `Internet` ticket share a timestamp by
  stored-procedure construction, so same-ticket pairing (H7) is a
  `SUPPORTED_SYSTEMATIC_STRATEGY_SIGNATURE`, not evidence of fast clicking. Sub-5 s gaps between
  _distinct_ tickets are a timing signal, still not proof of automation.
- **Cart writers mint tickets milliseconds apart.** `GSBUILDER` / `GSLIVE` checkouts produce
  sequential ticket numbers within one cart; they are excluded from inter-ticket gaps
  (`isBatchWriter`). Keep that exclusion in any new timing metric.
- **getInfoPlayer flags read as defaults.** `WiseLineMovementWeight = 1` is the factory default,
  not a sharp marker; see `lib/f402_get_info_player.ts` for the classification of that and the
  live / point-buy flags.

## Running

```sh
bun scripts/generate_ccc88412_decision_instrument.ts
bun scripts/generate_customer_decision_rankings.ts   # --frozen-at only for a historical freeze
bun run audit:player-info <getInfoPlayer.json>
```

Generators read untracked customer exports (paths are constants in each script); without them they
fail or mark coverage `PARTIAL`. Tests: the colocated `lib/f402_*decision*.test.ts`,
`lib/f402_customer_ranking_evidence_gates.test.ts`, `lib/f402_get_info_player.test.ts`.
