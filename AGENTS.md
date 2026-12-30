# AGENTS.md — sportsdesk-ops

Operator tooling for Fantasy402 sports desk. Runtime pin: **Bun 1.4.5** (`.bun-version` / `package.json`).

- **Map & standards:** [ROOT_LAYOUT.md](ROOT_LAYOUT.md) · [docs/engineering-standards.md](docs/engineering-standards.md) · [docs/architecture/signal-honesty.md](docs/architecture/signal-honesty.md)
- **Inner loop:** `bun run verify:fast` (avoid full `bun test` while editing). CI steps live in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) (`bun run ci:local --list`).
- **Native lint:** `bun run lint:check` (canary via `BUN_LINT_BIN` or `bun-canary`); after fixing suppressed hits, run `bun run lint:suppressions:prune`.
- **Guards:** `market/**` → run `bun run test:market-index` first. Bet-path edits require the `bet-path` label or `Bet-Path-Audit: <reason>` (`scripts/check_bet_path_guard.ts`). Visual checks: `./bin/dx shot <url> --out scratch/shots/x.png`.
- **Git & PRs:** merge with `git merge origin/main` (no force-push). Do not use GitHub closing keywords (`close`/`fix`/`resolve` + `#N`) unless closing (`bun run check:closing-keywords`). Verify green CI runs match `git rev-parse HEAD`.

## Hard rules

- Never paste Bearer JWTs, live cookies, or portal passwords. Live manager calls use `createF402ReplayTransport()` (`lib/f402_agent_policy.ts`); run `bun run graph:agent` with no `--token` flags.
- **Production is read-only** unless explicitly deploying. Deploy creds come from `./cloudflare.env` or `$XDG_CONFIG_HOME/cloudflare/pages.env` — never source `.env`.
- Never set `BUN_CONFIG_VERBOSE_FETCH` while holding secrets.
- **Tests never read the real keychain** (inject a fake provider via `lib/secret_env.ts`). Register new secret-like env vars in `lib/secret_manifest.ts` and run `bun run audit:secrets`.
