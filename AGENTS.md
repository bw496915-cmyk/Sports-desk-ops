# AGENTS.md — sportsdesk-ops

Operator tooling for the Fantasy402 sports desk. Runtime pin: Bun **1.4.5** (`.bun-version`).

- Iterate with `bun run verify:fast`; the CI chain in order is `bun run ci:local --list`.
- Production is read-only unless the task is explicitly a deploy. Never commit credentials, tokens
  or customer identifiers.
