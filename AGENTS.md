# AGENTS.md — sportsdesk-ops

Operator tooling for the Fantasy402 sports desk: ingestion, settlement, combo/CLV analytics, the R2
portal, and the VPS service. Bun **1.4.5** (`package.json` `engines.bun` / `.bun-version`).

Engineering standards (runtime pin, `Bun.semver`, `int32`, `ClvSlab`, MCP discovery, WebP metadata,
Keychain signing, read-only pipelines, core-vs-brand separation, code style, and the gate map) live
in [docs/engineering-standards.md](docs/engineering-standards.md). Signal-honesty standards live in
[docs/architecture/signal-honesty.md](docs/architecture/signal-honesty.md).

## Verification loop

- [`.github/workflows/ci.yml`](.github/workflows/ci.yml) is the only list of CI steps
  (`bun run ci:local --list`; `--event pull_request` for the PR view).
- While editing, run `bun run verify:fast` (format, typecheck, scoped lint, path-triggered gates,
  and `test:changed`, including data/config reader recovery); do not run full `bun test` in the
  inner loop. Run `bun run agent:doctor` before a long run (see
  [`docs/runbooks/agent_tool_friction.md`](docs/runbooks/agent_tool_friction.md)).
- `bun run check:agent-guards` (`lib/agent_guards.ts`) mechanically enforces Bun CLI/runtime flags,
  `Bun.semver`, `bun x` declared bins, `.env` shell reads, verbose fetch, and test keychain guards.
- Native lint (`bun run lint:check` / `bun run lint:canary`) requires a Bun canary (`BUN_LINT_BIN`
  or `bun-canary`, exit 2 if absent; `bun run lint:native:doctor`). After fixing a suppressed hit in
  `config/lint-suppressions.json`, run `bun run lint:suppressions:prune`.
- Bet-path edits fail CI without the `bet-path` label or a `Bet-Path-Audit: <reason>` line (≥8
  chars); file list: [`scripts/check_bet_path_guard.ts`](scripts/check_bet_path_guard.ts).
- Merge with `git merge origin/main`; do not force-push. Detach `HEAD` or prune an auxiliary
  worktree before deleting its branch.
- Stage new files before running generators that scan `git ls-files` (such as
  `bun scripts/bun_shapes_catalog.ts --write` after `Bun.*` API changes, or `bun run agent:index`).
- For `market/**` changes, run `bun run test:market-index` first and follow `market/README.md`.

## Behavioral & evidence guardrails

- **Derive counts, never hardcode them.** Let tests, `Bun.Glob`, or committed baselines
  (`tests/bun_docs_surface_baseline.json`, `docs/artifacts.lock.json`) enforce exactness.
- **Line-pinned citations:** insert code below cited ranges, or re-point `docs/evidence/ledger.json`
  and citing docs (`bun run check:spec-citations`; `--sync-anchors` for unambiguous moves).
- **Evidence labelling:** state what was measured and when in docs and commits.
- **Browser verification:** use `./bin/dx shot <url> --out scratch/shots/x.png` (`Bun.WebView`).
- **Feed-only refresh:** run `scripts/graph_feed_poller_daemon.ts --once --live --no-backtest-artifact`
  so a live refresh does not rewrite the committed 4-week backtest artifact.

## Layout & discovery

See [ROOT_LAYOUT.md](ROOT_LAYOUT.md) for the directory map. Test suites live under `tests/` with
colocated `*.test.ts` suites in `lib/`, `scripts/`, and `workers/` (`test:colocated`).

All repo skills live in `.agents/skills/` and `skills/`. Use the read-only `sportsdesk_search` tool
on `sportsdesk-desk` (`skills/sportsdesk-desk-tools/SKILL.md`) or `bun run agent:search <query>` to
discover skills, runbooks, docs, scripts, `./bin/dx` commands, and MCP tools in
`docs/agent-index.json`. Use `sportsdesk_macro` to list or run typed, versioned, read-only command
macros inside the QuickJS WASM sandbox (`lib/codemode_macro_sandbox.ts`,
`lib/mcp_command_macros.ts`). After adding or renaming any indexed entry, stage first, run
`bun run agent:index`, and verify with `bun run check:agent-index`.

## Hard rules

### Security & Fantasy402 session

- Never paste **Bearer JWTs**, live cookies, or portal passwords into chat, commits, or scripts;
  revoke any exposed token. Live manager calls must use `createF402ReplayTransport()`
  (`lib/f402_agent_policy.ts`, `docs/evidence/agent-graph-operator.md`). Run `bun run graph:agent`
  with no `--token` flags.
- **Production is read-only** unless the task is explicitly a deploy. Probe with `./bin/dx`.
- **Deploy credentials** come from `./cloudflare.env` or `$XDG_CONFIG_HOME/cloudflare/pages.env`.
  Never source `.env` (1Password FIFO carrying R2/F402 secrets).
- **Never set `BUN_CONFIG_VERBOSE_FETCH`** while holding a bearer token, cookie, or keychain secret.
- **Tests never read the real keychain.** Call `./bin/dx exec --with` in tests only with every
  requested variable already set in the spawned env; otherwise inject a fake provider
  (`lib/secret_env.ts`).
- Register new secret-like env vars in `lib/secret_manifest.ts` and verify with
  `bun run audit:secrets`. Secret SSOT: `.1password/environments.toml`.

### PRs & CI

- **Closing keywords (`bun run check:closing-keywords`):** GitHub matches `close`/`fix`/`resolve` +
  `#N` literally (even in backticks or negated prose). Cite issues by number alone unless closing.
- **Check the run's head SHA**, not just the green tick: verify it matches `git rev-parse HEAD`.

### Data-handling budgets

- Keep live captures `data/live-bets.json` and `data/live-wagers.json` **untracked**; tests use
  `tests/fixtures/fraud/live-*.json` or `tests/fixtures/live-wagers.partial.json`
  (`tests/data_artifacts_tracking.test.ts`).
- Hot aggregation (10k+ rows) uses fixed-capacity TypedArray arenas and `Uint32Array` bitsets (no
  `Map`, `Set`, `boolean[]`, or growing `T[]`); DOD6 loops use `lookupInto(login, target)` (opaque
  handles via `rowOfHandle`). Stream >1 MB fixtures in request paths and check
  `bun run audit:data-handling` (`tests/tally_allocation_invariant.test.ts`).
- Canonical R2 CAS promotion (`lib/r2_manifest_cas.ts`): `If-None-Match: *` (gen 1) / `If-Match`
  (gen > 1), zero rebases on HTTP `412` (`ERR_R2_MANIFEST_CAS_REJECTED`, exit `74`), zero
  `unresolved_gap_cents` (`ERR_OPS_RECONCILIATION_GAP`, exit `65`), token-bleed isolation
  (`ERR_CF_TOKEN_BLEED_10000`, exit `77`). `bun cli/sportsdesk_fraud_cli.ts cross-ref` reads R2 SoA
  chunks directly and rejects local files (`ERR_OPS_LOCAL_JSON_FORBIDDEN`, exit `78`).
- Keep new core logic generic (brand copy stays in the brand layer); see
  [docs/engineering-standards.md](docs/engineering-standards.md).

## Doc ownership

`README.md` = orientation + runbook tree · `docs/runbooks/` = operational procedure · `docs/` =
long-form.
