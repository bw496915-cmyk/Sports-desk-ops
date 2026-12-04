---
name: polymarket-combo
description: >-
  Discover and price Polymarket CFB combos with the repo's Bun CLI: series 12756 legs,
  product-of-legs pricing, wallet combo positions/activity, and per-game uniqueness.
---

# Polymarket CFB combos

`./bin/dx combo --help` lists the commands and flags; the logic is in `lib/polymarket_combo.ts`
and `lib/combo_uniqueness.ts`. Public APIs only, no key.

How to read the output:

- **Discovery is user-anchored.** There is no global combo feed; counts cover only the seeded
  wallets. A wallet that never appears in sampled trades or the leaderboard is invisible unless
  passed with `--wallet-file`.
- **Fair price assumes independent legs.** Same-game legs are correlated, so the product is not
  a true price; leg prices also include vig.
- **Gates are nested filters** (`--strict-full-game` ⊆ `--all-legs-cfb` ⊆ permissive). Bucket
  counts are not comparable across gates, and `UNRESOLVED_LEGS > 0` makes a gated count a floor.
- **A zero proves nothing.** An empty treatment or a vacuous `verify-subset` is not evidence that
  such combos do not exist. Narrow windows (`--open-only`, `--since`) once produced the false
  finding "single-game CFB combos do not exist"; check the full index before claiming absence.
- **Verify, don't inspect.** Prove subset claims with `verify-subset --chain` or emitted id sets
  (`comm -23` must print nothing), and check that the dedupe diagnostics are non-zero before
  trusting them.
- Per-game counts double-count cross-game combos; compare against distinct combos.
- `combo backtest` reports realized outcomes of what wallets did, not a simulated strategy.
