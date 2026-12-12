# AGENTS.md — sportsdesk-ops

Operator tooling for the Fantasy402 sports desk: ingestion, settlement, combo/CLV analytics, the R2
portal and the VPS service. Bun **1.4.5** (`package.json` `engines.bun` / `.bun-version`).

Landed engineering standards (runtime pin, `Bun.semver`, `int32`, `ClvSlab`, MCP discovery,
WebP metadata, Keychain signing, F402 / PLIVE read-only pipelines, core-vs-brand
separation, code style, and the gate script map) are in [docs/engineering-standards.md](docs/engineering-standards.md).

## Verification loop

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) is the only list of CI steps.
`bun run ci:local --list` prints it (`--event pull_request` for the PR view). The gate
script map is [docs/engineering-standards.md](docs/engineering-standards.md).

On iterative edits run `bun run verify:fast` (format, typecheck, scoped lint,
path-triggered gates, and `test:changed`). Do not run the whole suite (`bun test` /
`bun test tests/`) while editing.

**`bun test --changed` follows module imports, not data.** A data or config-only diff
(`data/*.json`, `tests/fixtures/**`, `bunfig.toml`) selects zero tests. `verify:fast`
recovers suites that reference changed paths under `data/`, `tests/fixtures/`,
`design/`, `schema/`, `config/`, `bunfig.toml`, or `.bun-version`.

Bet-path edits fail CI unless the PR has the `bet-path` label or a
`Bet-Path-Audit: <reason>` line of at least 8 characters. The file list is
[`scripts/check_bet_path_guard.ts`](scripts/check_bet_path_guard.ts).

Merge with `git merge origin/main`. Do not force-push. Before deleting a branch
checked out in an auxiliary worktree, detach `HEAD` or prune the worktree.

After changing `Bun.*` API usage, stage first, then run
`bun scripts/bun_shapes_catalog.ts --write` (checked by
`tests/bun_shapes_coverage.test.ts`). When you change `market/**`, run
`bun run test:market-index` first.

### Before a long run

`bun run agent:doctor` reports the gaps that otherwise surface one failed call at a time: worktree
`node_modules`, installed-package drift from `bun.lock` (the 2026-11-17 red-typecheck cause),
blocked dependency lifecycle scripts (`bun pm untrusted` exits 0 either way, so a
skipped native build is otherwise silent), the gitignored `enriched_customers_full.json`, feed
provenance, dist staging, graphviz, `Bun.WebView` availability, the `:4020` daemon, sandbox write
access and the Pages deploy token. The tool-call audit lives in
[`docs/runbooks/agent_tool_friction.md`](docs/runbooks/agent_tool_friction.md) and is reproducible
with `bun run audit:tool-calls`.

## Agent friction quick reference

**Workspace and edits**

- **Anchor to the checkout root (`git rev-parse --show-toplevel`).** Write repository code, tests
  and config inside the worktree — never into an isolated agent `$HOME` directory.
- **Read immediately before `edit`.** `bun fmt`, `docs:stage`, `artifacts:value` and the feed
  poller rewrite tracked files; a read taken before them is stale (`FS_STALE_VERSION`). Re-read
  after any formatter or generator.
- **`write` for new files, `edit` for existing ones.** `FS_NOT_OBSERVED` means this session has not
  read the file: read it, then retry — one extra call, not a workaround.
- **Writes outside the workspace are denied** (for example `~/.dsh`). The pre-push gate still runs;
  only its log and proof-cache writes fail. Do not retry them.
- **Derive counts, never hardcode them.** File, test, rule and plugin counts drift on every commit.
  State the behavioural contract and let `bun test`, `Bun.Glob` or the committed baselines
  (`tests/bun_docs_surface_baseline.json`, `docs/artifacts.lock.json`) enforce exactness. Prefer
  generating an inventory from its source over writing one down.
- **Regenerate derived artifacts from the committed state.** Generators that scan `git ls-files`
  (the shape catalogue, the Bun docs baseline) cannot see an untracked file, so
  generating before staging writes an artifact CI rejects. Stage first, regenerate, commit both.

**Evidence and citations**

- **Citations pin line numbers.** Insert code below cited ranges, or re-point anchors in
  `docs/evidence/ledger.json` plus the citing docs. `bun run check:spec-citations` names the
  corrected range when an anchor drifts; `--sync-anchors` applies the unambiguous moves (anchor
  occurs exactly once in the file, span preserved). Ambiguous or vanished anchors still fail —
  they do not identify one site.
- **Evidence labelling:** any claim in docs or commits states what was measured and when. The docs
  gates exist because fabricated contracts shipped before.
- **A gate verdict belongs to the tree it ran in.** `bun fmt`, `bun check` and `oxlint` read
  `bunfig.toml` and `tsconfig.json` from the working tree, so another session's uncommitted config
  decides the answer. 2026-11-18: `bun fmt --check` failed on a committed file only while an
  uncommitted `[[fmt.overrides]]` block was present; that file passes under every committed
  `bunfig.toml` (pre- and post-#384). The same checkout also loses work when the other session
  switches branches, which is why a claim about `main` gets verified in a clean worktree
  (`git worktree add --detach`) rather than in the shared one.

**Bun toolchain**

- **Linting is native `bun lint` on canary only.** Stable 1.4.5 has no native linter (`bun lint`
  runs the package `"lint"` script). `lint:check` / `lint:canary` resolve `BUN_LINT_BIN`
  or `bun-canary` and exit 2 if absent (`bun run lint:native:doctor` prints candidate probes). CI's
  required `lint-native` job runs `lint:native` (`config/oxlintrc.json` via `bunfig.toml`, carrying
  Bun-only `bun/*` and `bun:test/*` rules) and `lint:native:type-aware`
  (`config/oxlintrc.type-aware.json`, after `bun run nsh:check`) on one pinned, integrity-checked
  canary build (`BUN_CANARY_*` in `.github/workflows/ci.yml`). Existing `no-floating-promises` and
  `bun/no-cast-to-brand` hits live in `config/lint-suppressions.json`: a new hit fails (fix it), and
  a fixed one fails until `bun run lint:suppressions:prune` removes it. `config/oxlintrc.oxlint.json` is
  the derived stock-oxlint projection (`bun run lint:portable` / `bun run lint:portable:write`). Pin
  stays exact across `.bun-version`, `engines.bun`, `packageManager`, and `@types/bun`.
- **`bun:bundle` AST constraint:** `feature()` from `"bun:bundle"` may appear only directly inside an
  `if` condition or ternary (enforced by `tests/feature_bundle_ast.test.ts`); test `--feature=FLAG`
  via subprocess (`Bun.spawnSync`).
- **`Bun.semver` is enforced** by `config/oxlintrc.json` and `tests/bun_semver_policy.test.ts`
  (allowlisting only `tests/market_index.test.ts`). `Bun.semver.satisfies(v, range)` ignores a third
  arg and is tuple-bound for prereleases; gate floors with `Bun.semver.order(v, "1.4.4-0") >= 0`
  (`lib/manager_fetch.ts`).
- **Never `bun x <name>` for a repo-declared bin** (enforced by `check:agent-guards` and
  `tests/bun_x_cli_help.test.ts`): if `node_modules/.bin/<name>` is unlinked, `bun x` hits npm. Run
  `node_modules/.bin/<bin>` or `bun <bin target>`.
- **`bun run` flags & profiling:** runtime flags (`--watch`, `--hot`, `--smol`, `--check`, `--bun`,
  `--console-depth=<val>`, `--inspect`, `--cpu-prof`, `--heap-prof`, `--no-env-file`) must precede
  the script/entrypoint (`--flag=<val>`); anything after is forwarded to `process.argv`. Native
  profiler flags are `--cpu-prof` (`--cpu-prof-md`, `--cpu-prof-name`, `--cpu-prof-dir`) and
  `--heap-prof` — never `--profile-cpu`.
- **`bun --check` type-checks and executes; `bun check` only checks.** Use `bun check <files…>` for
  gates; reserve `--check` for entrypoints meant to run.
- **`bun fmt --changed` includes modified + untracked files** vs `origin/main` (use `--changed=HEAD`
  for uncommitted only; `--check --changed` for read-only).

**Environment and tooling**

- **Stock Chrome does not start under the sandbox.** Verify pages with
  `./bin/dx shot <url> --out scratch/shots/x.png` — WebKit through `Bun.WebView`, in-process and
  zero-dependency; `agent:doctor` reports it as `OK Bun.WebView available`. The `chrome` backend
  (Linux/Windows) needs a system Chrome, Chromium, Edge or Brave, not a downloaded browser.
- **Deploy credentials** come from `./cloudflare.env` or `$XDG_CONFIG_HOME/cloudflare/pages.env`.
  Never source `.env` — it is a 1Password FIFO carrying R2/F402 secrets that shadow the Pages token.
  Bun's own `.env` auto-loader skips non-regular files (verified 2026-11-18: `bun run` opened a FIFO `.env`
  in cwd without blocking and read no values), so `bun run` / `bun test` are unaffected; only a shell
  `source`/`cat` reads the pipe.
- **Feed-only refresh:** `graph_feed_poller_daemon.ts --once --live --no-backtest-artifact` (under
  `scripts/`) so a live refresh does not rewrite the committed 4-week backtest artifact.

**F402 session and weblog:** procedure lives in `docs/runbooks/f402_session_refresh.md` (macOS
session refresh, `F402_MINT_TIMEOUT_MS`) and `docs/runbooks/capture_weblog.md` (`Manager/getWebLog`
is scoped by `agentOwner` and `customerID`; an empty either one returns an empty list).

## DSH Discover (plugin market index)

The `dsh-plugin*` bundles are listed in **`market/index.json`** for the Harness **Discover** tab —
not for the `web` ops host by default (see `$CODE_ROOT/dsh-ops/notes/PROFILES.md`).

- Enable **Custom plugin indexes** in Harness **Plugins → Experimental** before adding an index URL.
- The catalog's publisher field is **`author`** (`Sportsdesk Ops` on every row).
- Install reproducibility is **`versions[].source.commit`**, not the index URL; keep `market-pin-*`
  tags when a pin is branch-only until it merges to `main`.
- Operator URL policy and cache behaviour: **`market/README.md`** · cross-host notes:
  **`$CODE_ROOT/dsh-ops/notes/SPORTSDESK-MARKET.md`**.

## Signal honesty

The architecture, the review standard, and the Nov 2026 contract list are in
[docs/architecture/signal-honesty.md](docs/architecture/signal-honesty.md).
The PR template asks whether surfaced data names its provenance.

## Layout

`lib/` (ingestion, settlement, R2 CAS manifests, hostname extraction, venue stores) · `src/lib/`
(SoA analytics: `portal_taxonomy_normalizer.ts`, `syndicate_bot_detector.ts`,
`syndicate_adjacency_rollup.ts`, `customer_pairwise_cross_ref.ts`) · `cli/` (`sportsdesk_cli.ts`,
`sportsdesk_fraud_cli.ts`) · `bin/` (dx, linters) · `market/` (format-1 index for Discover) ·
`tests/` (`*.test.ts` suites plus fixtures) · **colocated `*.test.ts` suites in `lib/`,
`scripts/`, and `workers/`** (CI runs `test:colocated` on PRs and `main`) ·
`packages/` · `design/` · `schema/` · `infra/` · `docs/` (including `docs/runbooks/` for runtime
shapes, guardrails, token architecture, R2/API, and VPS domain).

**Agent search, MCP discovery & command macros:** Use the read-only `sportsdesk_search` tool on the
`sportsdesk-desk` stdio MCP server (`skills/sportsdesk-desk-tools/SKILL.md`) or
`bun run agent:search <query>` to find skills (`.cursor/skills/`, `.agents/skills/`, `skills/`),
runbooks (`docs/runbooks/`), docs, `package.json` scripts, `./bin/dx` commands, and MCP tools in
the checked-in index `docs/agent-index.json`. Use `sportsdesk_macro` on `sportsdesk-desk` to list
or execute typed, versioned, read-only command macros inside the isolated
`@cloudflare/codemode`-pattern QuickJS WASM sandbox (`lib/codemode_macro_sandbox.ts`,
`lib/mcp_command_macros.ts`). After adding or renaming any indexed entry, stage
first, regenerate with `bun run agent:index`, and verify with `bun run check:agent-index`.

## Hard rules

### ⚠️ SECURITY WARNING (Fantasy402 session)

Never paste **Bearer JWTs**, live cookies or portal passwords into chat, commits or scripts. Revoke
any token that was exposed. Live manager API calls must use **`createF402ReplayTransport()`**
(WebView profile / session file / replay proxy) — see `lib/f402_agent_policy.ts` and
`docs/evidence/agent-graph-operator.md`. Agent graph CLI: **`bun run graph:agent`** (no `--token`
flags).

- **Production is read-only unless the task is explicitly a deploy.** Probe with `./bin/dx`; never
  mutate live data to make a number look right.
- **Inject the narrowest set.** Prefer `--with NAME` over a group: a group hands every member to the
  child, so a secret with one consumer has its own group (`gsdiffusion`) and a `consumers` entry in
  `lib/secret_manifest.ts` that a test enforces.
- **Tests never read the real keychain.** `./bin/dx exec --with <group|NAME>` reads it for any name
  missing from the environment, and no source scan sees a shell wrapper. A test may call it only
  with every requested name already set in the spawned environment (see `tests/dx_cli.test.ts`);
  otherwise inject through a fake provider (`lib/secret_env.ts` takes `read`).
- **Never set `BUN_CONFIG_VERBOSE_FETCH` while the process holds a bearer token, session cookie or
  keychain-injected secret.** Bun logs request headers verbatim (`Authorization`, `Cookie`), and a
  cron or daemon sends them on to its logs. Use `--dry-run` output or the capture fixtures;
  `scripts/wagers_by_state_capture.ts` already limits it to loopback.
- **A new secret-like environment variable goes in `lib/secret_manifest.ts`.** Names ending in
  `_TOKEN`, `_SECRET`, `_PASSWORD`, `_COOKIE`, `_SESSION` or `_API_KEY` must be registered; `_KEY`,
  `_KEY_ID` and `_ID` must be registered or listed in `NON_SECRET_ALLOWLIST` with a reason. Run
  `bun run audit:secrets` (`--explain NAME`, `--report-only`); `bun run secrets:env status --all`
  lists every entry and where its value would come from.
- **Token/secret work goes through the documented SSOT path.** `.1password/environments.toml` is
  wired by `code-project sync-environments --apply` (2026-11-02: it carries an environment id, and
  `.env` is a 1Password-mounted pipe on the operator machine). Do not hand-write secrets into the
  repo.

### PR bodies, commit messages, and check SHAs

- **Closing keywords (`bun run check:closing-keywords`):** GitHub's auto-close parser matches
  `close`/`fix`/`resolve` + `#N` literally — even inside backticks, code blocks, or negated
  sentences. Reference issues by number alone unless deliberately closing on its own line.
- **Check the run's head SHA, not the green tick:** check runs attach to a commit SHA, not a PR.
  After a base change or merge, verify the run's head SHA matches `git rev-parse HEAD`.

### Data-handling budgets

- Live captures `data/live-bets.json` and `data/live-wagers.json` stay **untracked**; `positions:cron`
  rewrites them with customer logins. Tests use `tests/fixtures/fraud/live-*.json` or
  `tests/fixtures/live-wagers.partial.json`. `tests/data_artifacts_tracking.test.ts` fails if either
  path is tracked again.
- Hot aggregation over roughly 10k+ rows uses fixed-capacity TypedArray arenas: no `Map`, `Set`,
  `boolean[]` or growing `T[]` on the aggregation path. Reference: `lib/gslive_tally_rollup.ts`,
  `src/lib/customer_pairwise_cross_ref.ts` (`PairwiseWagerColumnStore`,
  `PairwiseOverlapColumnStore`); ratchet: `tests/tally_allocation_invariant.test.ts` (0 collection
  allocations).
- Canonical R2 CAS manifest promotion (`lib/r2_manifest_cas.ts`, `CANONICAL_R2_SINK_SPECS`,
  `BRIDGE_R2_SINK_SPECS`): `If-None-Match: *` (gen 1) / `If-Match` (gen > 1) with zero rebases on
  HTTP `412` (`ERR_R2_MANIFEST_CAS_REJECTED`, exit `74`), zero `unresolved_gap_cents`
  (`ERR_OPS_RECONCILIATION_GAP`, exit `65`), and token-bleed isolation (`ERR_CF_TOKEN_BLEED_10000`,
  exit `77`). `bun cli/sportsdesk_fraud_cli.ts cross-ref` hydrates R2 SoA chunks directly and fails closed on
  local file inputs (`ERR_OPS_LOCAL_JSON_FORBIDDEN`, exit `78`).
- Dense flags are `Uint32Array` bitsets. Do not add `boolean[]` to runtime aggregation.
- DOD6 reader: `lookupInto(login, target)` in per-row loops; `lookup()` allocates a result and a
  handle union per call. Handles are opaque; use `rowOfHandle`, never sort by handle.
- Large fixtures (for example the 12 MB `tests/fixtures/f402-general-oracle-production.json`) must
  not be read whole in a request path; stream them or crop a test slice.
- Run `bun run audit:data-handling` before adding a collection or a >1 MB artifact to a hot path.
  The audit is advisory; the tests above are the contracts.
- **New core logic stays generic.** Do not add new brand or tenant identifiers to core
  modules, schemas, or fault codes. Brand copy belongs in the brand layer. Prefer classes
  with static methods over a pile of module-level helpers, and fail closed (named error
  codes, no skipped checks). See [docs/engineering-standards.md](docs/engineering-standards.md).

## Doc ownership

`README.md` = orientation + the runbook tree · `docs/runbooks/` = operational procedure ·
`docs/` = long-form. Move procedure into `docs/runbooks/` rather than growing the root.
