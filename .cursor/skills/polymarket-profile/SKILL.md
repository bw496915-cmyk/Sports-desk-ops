---
name: polymarket-profile
description: >-
  Profile a Polymarket address with the repo's Bun CLI (`dx profile`): PnL, win rate, open
  positions, category mix, activity summary and strategy pattern from public APIs, no key.
---

# Polymarket address profile

Use when given a 0x address, a Polymarket profile URL or a username. Run
`./bin/dx profile <0x|username>` (`--help` for flags, `--json` for the full profile); the logic is
in `lib/polymarket_profile.ts`. Do not shell out to curl or add npm packages.

How to report it:

- **No PnL is not zero.** An unranked wallet has no leaderboard figure; say "no PnL figure". If a
  username does not resolve, ask for the 0x address.
- **Leaderboard PnL is pre-fee.** Quote the fee-aware replay only when activity pagination
  completed; otherwise say the figure is gross.
- **Win rate is labelled by source.** A low settled-position count falls back to activity and is
  marked as an estimate; accounts that cleaned up settled positions skew it.
- Explain the strategy pattern with the trader's own numbers, not the classifier's thresholds.
- Categories for old markets may be inferred from titles; call that a heuristic.
