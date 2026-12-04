# AGENTS.md — sportsdesk-ops

Operator tooling for the Fantasy402 sports desk: ingestion, settlement, combo/CLV analytics, the R2
portal and the VPS service. Bun 1.4.5 (`.bun-version`, `package.json` `engines.bun`,
`packageManager`, `@types/bun`). Pin agreement is `bun run check:derived-contracts`.

## Verification

`bun run verify:fast` is the inner loop. It formats the diff, type-checks, lints when a native
binary exists, runs path-triggered gates, and runs `test:changed`. When the diff touches data or
config that nothing imports, it also runs `test:readers`. `bun test --changed` follows imports
only.

`bun run ci:local --list` prints the full chain from `.github/workflows/ci.yml`. Do not copy that
list into prose. `bun run test:market-index` is the catalog gate when `market/**` changes.
`bun run agent:doctor` reports environment gaps before a long run.

On Bun 1.4.5, `bun run lint` is not a read-only check. `bun run lint:check` resolves a native
canary binary and exits 2 when that binary is absent. `bun check` type-checks. `bun --check`
type-checks and then runs the file. Runtime flags belong before the script path. `bun fmt
--changed` includes untracked files.

## Hard rules

Never paste bearer tokens, live cookies, or portal passwords into chat, commits, or scripts.
Production is read-only unless the task is a deploy. Probe with `./bin/dx`.

Tests never read the real keychain. A test may call `./bin/dx exec --with` only when every
requested name is already set in the spawned environment (`tests/dx_cli.test.ts`). Otherwise
inject a fake `read` through `lib/secret_env.ts`.

Secret-like environment names are registered in `lib/secret_manifest.ts`. `bun run audit:secrets`
rejects a missing one. `checkVerboseFetchSecretSafety` refuses `BUN_CONFIG_VERBOSE_FETCH` while a
manifest secret is set (`scripts/dx_run_control.ts`).

GitHub closes an issue when a commit message or a pull request body pairs a closing keyword with
an issue reference, including inside backticks and including a negated sentence. Refer to an issue
by number alone. `bun run check:closing-keywords` fails on that pair.

A green check belongs to the commit SHA it ran on. After a rebase or a base change, compare
`git rev-parse HEAD` with the run's head SHA before trusting the tick.

Hot-path aggregation, untracked live captures, and R2 CAS exits are tests
(`tests/tally_allocation_invariant.test.ts`, `tests/data_artifacts_tracking.test.ts`,
`tests/customer_pairwise_cross_ref.test.ts`). New core modules stay generic: no new brand or
tenant identifiers in core paths, schemas, or fault codes.

`Bun.semver` comparisons and the npm `semver` import allowlist are
`tests/bun_semver_policy.test.ts`. `feature()` from `bun:bundle` is
`tests/feature_bundle_ast.test.ts`.

## Operator facts checks cannot see

On the operator Mac, `op` does not run under launchd, and the F402 Keychain items are ACL-locked.
Install `scripts/install_session_refresh_agent.sh install --target session-refresh-env`.
Procedure: `docs/runbooks/f402_session_refresh.md`. Do not source `.env`. Pages credentials come
from `./cloudflare.env` or `$XDG_CONFIG_HOME/cloudflare/pages.env`.

`Manager/getWebLog` returns an empty list with HTTP 200 when `agentOwner` or `customerID` is
empty. Whole-book coverage is empty. The hourly job passes `--capture-pending`. Contract:
`docs/runbooks/capture_weblog.md`.

A fresh `session:login` has to exit explicitly. The Chrome helper keeps the event loop alive.
`session_login.ts` calls `process.exit(0)`. The refresher bounds the child with
`F402_MINT_TIMEOUT_MS` (default 180 seconds).

Squash-merge SHAs diverge from `main`. Compare merge-base file diffs before deleting a branch.
Detach HEAD before deleting a branch that an auxiliary worktree has checked out.

Signal honesty is `docs/architecture/signal-honesty.md` and `bin/check-signal-honesty.ts`. Leave
an omission contract in that ADR in place until a test fails when the behavior regresses. Pull
requests use `.github/PULL_REQUEST_TEMPLATE.md`.

Editor filesystem errors and the measured tool-friction audit are
`docs/runbooks/agent_tool_friction.md`. A claim about `main` is verified in a clean worktree.

## Where words go

`docs/runbooks/` is procedure. `docs/` is long-form. Keep procedure out of the repository root.
