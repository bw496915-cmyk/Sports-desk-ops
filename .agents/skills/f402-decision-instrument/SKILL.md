---
name: f402-decision-instrument
description: >-
  Build, audit, and run pre-registered, power-gated, cost-matrix-calibrated F402 customer decision
  instruments and book-wide sharp/bot/syndicate rankings. Use when evaluating suspected bots,
  closing-line sharps, whitelisted exemptions, or multi-account agent-office syndicates.
---

# F402 Customer Decision-Instrument & Ranking (`v3.0.0`)

Produce a **decision instrument** (not a narrative report) for single-customer adjudications (`lib/f402_ccc88412_decision_instrument.ts`) and book-wide rankings (`lib/f402_customer_decision_ranking.ts`). Every output must satisfy these nine guardrails:

1. **Heuristic scores vs. calibrated posteriors:** Never call a weighted rubric or normal CDF a calibrated posterior $P(\text{State} \mid D)$ without a labeled training set, reliability diagram, and Brier score. Report `limitHeuristicScore` and `linkHeuristicScore` as uncalibrated scores in $[0, 1]$ vs. $\tau^* = C_{\text{FP}} / (C_{\text{FP}} + C_{\text{FN}})$. Disclose when conjugate EV, heuristic score, and subset tests are **non-nested**.
2. **Matched time horizons in cost matrix:** Express $C_{\text{FP}}$ and $C_{\text{FN}}$ in the exact same billing-cycle horizon (e.g., 36-day: \$2,200 / \$1,450; 6-month `5.0x`: \$11,000 / \$7,250; $\tau^* = 0.6027$). Include a `0.015x..10x` sensitivity grid and exact flip frontier $C_{\text{FP,flip}} = C_{\text{FN}} \cdot s / (1 - s)$.
3. **Same-ticket pairing vs. distinct-ticket automation (`H7`):** Under `TicketWriter = "Internet"`, a 2-leg straight slip shares one timestamp via `sp_InsertTicket` — label it `SUPPORTED_SYSTEMATIC_STRATEGY_SIGNATURE` and automation as `CONSISTENT_WITH_NOT_PROVEN_BY_SAME_TICKET_DATA` unless distinct `TicketNumber`s exhibit sub-5s gaps (`PROVEN_BY_SUB5S_DISTINCT_TICKET_GAPS`). Exclude batch cart writers (`GSBUILDER`, `GSLIVE`) from inter-bet gap checks.
4. **Baseline composition & tail likelihood:** Audit and disclose `SuspectedBot` / `SuspectedBotType` composition in any baseline $p_0$ and state the direction of bias. State explicitly that a binomial $p$-value is $P(D \ge k \mid H_0: p_0)$, **not** $P(\text{Bot} \mid D)$.
5. **Post-hoc disclosure:** Label exploratory-window hypotheses `POST_HOC_RETROSPECTIVE`, lead Section 0 with a disclosure if the headline verdict depends on one, and treat the next out-of-sample window (`W3`) as the first prospective test.
6. **Power gating (`80%`, $\alpha = 0.05$):** Compute $n_{\min}$ per metric and denominator (e.g., $n_{\min} = 42$ for $+15\%$ CLV lift from $p_{2,0} = 14.83\%$). Gate any cell with $n < n_{\min}$ as `INSUFFICIENT_EVIDENCE` and report separate power statuses when denominators differ.
7. **De-vigged CLV & correlated variance:** Separate `beatPointsRate` ($p_1$) and `beatPriceRate` ($p_2$), compute $P(A \cup B) = p_1 + p_2 - p_1 p_2$, and convert to de-vigged EV% (never sum raw points across market types). Compute paired-bet variance with covariance ($\text{Var}(X_1 + X_2) = \text{Var}(X_1) + \text{Var}(X_2) + 2\text{Cov}(X_1, X_2)$).
8. **Operational `MONITOR` triggers:** Every `MONITOR` / `KEEP_BOT_FLAG_ACTIVE_SYSTEMATIC_PATTERN_NEGATIVE_EV` verdict must define numeric triggers (metric, baseline, threshold, rolling window, action) for rolling Net EV%, $p_1$, pairing/gap shifts, and weekly handle/pricing shifts.
9. **Conservation oracles & zero drift:** Generators must assert exact conservation of counts, risk, and net PnL across partitions (`maxAbsDiscrepancy === 0`), verify byte-identical SHA-256 digests across two consecutive runs, and bind prose dynamically to computed table cells. When auditing `getInfoPlayer` (`lib/f402_get_info_player.ts`), disambiguate `WiseLineMovementWeight = 1` (`DEFAULT_BASELINE_1` vs `> 1` `ELEVATED_SHARP`), `AllowUltraLive` vs `AllowEZLive`, and `AllowBuyPointsExtraGames` vs `HalfPointInetFootballFlag`.

## Canonical Entrypoints

```sh
# 1. Regenerate & verify CCC88412 Decision Instrument (JSON + Markdown)
bun scripts/generate_ccc88412_decision_instrument.ts

# 2. Regenerate & verify All-Customer Decision Ranking System
bun scripts/generate_customer_decision_rankings.ts

# 3. Audit a single player profile
bun run audit:player-info <path-to-getInfoPlayer.json>

# 4. Run unit & conservation-oracle suites
bun test lib/f402_ccc88412_decision_instrument.test.ts lib/f402_customer_decision_ranking.test.ts lib/f402_weblog_pattern_tracker.test.ts lib/f402_get_info_player.test.ts
```
