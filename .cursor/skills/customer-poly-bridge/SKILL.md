---
name: customer-poly-bridge
description: >-
  Join the SportsDesk customer book to Polymarket wallets with `dx bridge`: attribution health,
  fee-aware cross-venue PnL, and leg-level mirror/opposite matching. Read-only, no key.
---

# Customer ↔ Polymarket bridge

Answers: do our customers show value on Polymarket, and where? `./bin/dx bridge --help` lists
`coverage`, `value` and `match`; the logic is in `lib/customer_poly_bridge.ts`.

Rules for any summary:

1. **State the evidence tier** (`LIVE`, `MIXED` or `FIXTURE`) and the sample size. The bundled
   book is a sample, not the downline, and attribution coverage is the binding constraint.
2. **Gross is not net.** Polymarket PnL is pre-fee; a row is `NET` only when pagination
   completed. Never present a partial cashflow replay as final.
3. **Count wallets once.** A wallet attributed to two customers stays out of advantage totals.
4. **`POLY_ONLY_UP` is a lead, not proof**, and **`OPPOSITE` is a shape, not a hedge.** Calling
   something a hedge needs leg-level matching on the same market with ticket timestamps.
5. **Null is not zero.** Unranked wallets have no PnL figure and stay out of verdict counts.
6. **Quarantine beats guessing.** Never pad or repair a placeholder wallet to make it queryable.
