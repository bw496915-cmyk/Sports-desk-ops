# AGENTS.md — sportsdesk-ops

Operator tooling for the Fantasy402 sports desk: ingestion, settlement, combo/CLV analytics, the R2
portal and the VPS service. Bun **1.4.5** (`package.json` `engines.bun` / `.bun-version`); the pin is
stable `1.4.5+a7733435c`. Re-check any version-scoped claim against that pin.

Landed engineering standards (runtime pin, `Bun.semver`, `int32`, `ClvSlab`, MCP discovery, WebP
metadata, Keychain signing, F402 / PLIVE read-only pipelines, core-vs-brand separation, code style,
gate map): [docs/engineering-standards.md](docs/engineering-standards.md).

## Verification loop

Iterate on the fast path; never run the whole suite on iterative edits:

```sh
bun run verify:fast      # fmt + typecheck + native lint + path gates + test:changed
bun run test:changed
```

Before merge or a scheduled run, replay the canonical chain:

```sh
bun run ci:local         # --list, --keep-going, --install
```

`bun test --changed` follows module imports, not data. A change confined to `data/`,
`tests/fixtures/`, `design/`, `schema/`, `config/`, `bunfig.toml` or `.bun-version` selects zero
tests; `verify:fast` recovers the suites that read those paths. Regenerate committed baselines from
staged state — generators that scan `git ls-files` cannot see untracked files.

`bun run agent:doctor` reports the gaps that otherwise surface one failed call at a time; the
tool-call audit is [docs/runbooks/agent_tool_friction.md](docs/runbooks/agent_tool_friction.md),
reproducible with `bun run audit:tool-calls`. When you change `market/**`, the market plugin devDep
or the market CI steps, run `bun run test:market-index`; contract: [market/README.md](market/README.md).

## Agent friction quick reference

**Workspace and edits**

- **Anchor to the checkout root (`git rev-parse --show-toplevel`).** Write code, tests and config
  inside the worktree — never into an isolated agent `$HOME`.
- **Read immediately before `edit`.** `bun fmt`, `docs:stage`, `artifacts:value` and the feed poller
  rewrite tracked files; a read taken before them is stale (`FS_STALE_VERSION`).
- **`write` for new files, `edit` for existing ones.** `FS_NOT_OBSERVED` means this session has not
  read the file: read it, then retry.
- **Writes outside the workspace are denied.** The pre-push gate still runs; only its log and
  proof-cache writes fail. Do not retry them.
- **Derive counts, never hardcode them.** State the behavioural contract and let `bun test`,
  `Bun.Glob` or the committed baselines enforce exactness.
- **Regenerate derived artifacts from the committed state.** Stage first, regenerate, commit both.

**Evidence and citations**

- **Citations pin line numbers.** Insert below cited ranges, or re-point anchors in
  `docs/evidence/ledger.json` and the citing docs. `bun run check:spec-citations` names the corrected
  range; `--sync-anchors` applies unambiguous moves.
- **Evidence labelling:** any claim in docs or commits states what was measured and when.
- **A gate verdict belongs to the tree it ran in.** Verify claims about `main` in a clean worktree.

**Environment and tooling**

- **Stock Chrome does not start under the sandbox.** Verify pages with
  `./bin/dx shot <url> --out scratch/shots/x.png` (WebKit via `Bun.WebView`); `agent:doctor` reports
  it as `OK Bun.WebView available`.
- **Deploy credentials** come from `./cloudflare.env` or `$XDG_CONFIG_HOME/cloudflare/pages.env`.
  Never `source` `.env`: it is a 1Password FIFO carrying R2/F402 secrets that shadow the Pages token.
  Bun's `.env` loader skips non-regular files, so `bun run` / `bun test` are unaffected.
- **Feed-only refresh:** `graph_feed_poller_daemon.ts --once --live --no-backtest-artifact` (under
  `scripts/`) so a live refresh does not rewrite the committed 4-week backtest artifact.

**F402 session and weblog (verified 2026-12-04)**

- **`op` cannot run under launchd on this Mac.** The Developer ID `op` stalls in `_dyld_start`;
  an ad-hoc re-signed copy runs `op --version` but `op read` blocks in `open`. Do not wire
  `op run` into a LaunchAgent here. Install the materialized-env target instead:
  `scripts/install_session_refresh_agent.sh install --target session-refresh-env`. The installer
  resolves `.env.op` once in the interactive shell, writes only
  `F402_ALLOW_ENV_CREDENTIALS`, `F402_AGENT_ID` and `F402_PASSWORD` to
  `~/.local/state/sportsdesk/f402-session.env` (0600), and the plist runs Bun with `--env-file`.
  Nothing calls `op` at runtime and no Keychain ACL is involved. Re-run after a password rotation.
  Procedure: `docs/runbooks/f402_session_refresh.md`.
- **The F402 Keychain items are ACL-locked here** (`security` / `Bun.secrets` exit 128,
  `ERR_SECRETS_USER_CANCELED`). Do not re-manage per-binary ACLs or re-sign binaries to chase it;
  use the env-file path above.
- **The 1Password service accounts used here are read-only.** They can read `DEV` (the
  `Fantasy402 Worker` item) but item create returns `(101) You do not have permission`; do not
  promise to save credentials into 1Password. Resolve them into the 0600 file instead.
- **`Manager/getWebLog` is scoped by two fields.** `agentOwner` must be the session agent
  (e.g. `BILLY666`) and `customerID` a specific bettor; if either is empty the endpoint returns
  `{"LIST":"","INFO":""}` with HTTP 200. `ip` does not filter (empty, account and lowercase
  account returned identical counts). Whole-book (`customerID=""`) is always empty.
  `buildWebLogFormFields` now defaults `agentOwner` to `agentID`; the hourly job uses
  `--capture-pending`. Observation:
  `docs/runbooks/operational_guardrails_runbook.md` §10.
- **A fresh `session:login` must exit explicitly.** The persistent Chrome helper keeps Bun's event
  loop alive, so the CLI and the refresher child hang after a successful mint. `session_login.ts`
  calls `process.exit(0)`; `f402_session_refresh.ts` bounds the child
  (`F402_MINT_TIMEOUT_MS`, default 180 s) and stops reading stderr once the child exits.

## DSH Discover (plugin market index)

The `dsh-plugin*` bundles are listed in `market/index.json` for the Harness Discover tab, not the web
ops host. Enable **Custom plugin indexes** before adding an index URL; the publisher field is
`author` (`Sportsdesk Ops`); install reproducibility is `versions[].source.commit`. Policy/cache:
[market/README.md](market/README.md) · cross-host: `$CODE_ROOT/dsh-ops/notes/SPORTSDESK-MARKET.md`.

## Signal honesty

Architecture and review standard: [docs/architecture/signal-honesty.md](docs/architecture/signal-honesty.md).
PRs complete the **Signal Honesty Checklist** in
[`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md). The Nov 2026 contract history
now lives in the architecture doc; read it before re-litigating one of those changes.

## Layout

`lib/` (ingestion, settlement, R2 CAS manifests, hostname extraction, venue stores) · `src/lib/`
(SoA analytics: `portal_taxonomy_normalizer.ts`, `syndicate_bot_detector.ts`,
`syndicate_adjacency_rollup.ts`, `customer_pairwise_cross_ref.ts`) · `cli/` (`sportsdesk_cli.ts`,
`sportsdesk_fraud_cli.ts`) · `bin/` (dx, linters) · `market/` (format-1 index) · `tests/` ·
**colocated `*.test.ts` in `lib/` and `scripts/`** · `packages/` · `design/` · `schema/` · `infra/` ·
`docs/` (runbooks in `docs/runbooks/`).

## Hard rules

### ⚠️ SECURITY WARNING (Fantasy402 session)

Never paste **Bearer JWTs**, live cookies or portal passwords into chat, commits or scripts. Revoke
any token that was exposed. Live manager API calls must use **`createF402ReplayTransport()`**
(WebView profile / session file / replay proxy) — see `lib/f402_agent_policy.ts` and
`docs/evidence/agent-graph-operator.md`. Agent graph CLI: **`bun run graph:agent`** (no `--token`
flags).

- **Production is read-only unless the task is explicitly a deploy.** Probe with `./bin/dx`; never
  mutate live data to make a number look right.
- **Tests never read the real keychain.** `./bin/dx exec --with <group|NAME>` reads it for a name
  missing from the environment; a test may call it only with every requested name already set (see
  `tests/dx_cli.test.ts`). Otherwise inject through `lib/secret_env.ts`.
- **Never set `BUN_CONFIG_VERBOSE_FETCH` while the process holds a bearer, cookie or keychain
  secret.** Bun logs request headers verbatim. Use `--dry-run` output or capture fixtures.
- **A new secret-like environment variable goes in `lib/secret_manifest.ts`.** Names ending
  `_TOKEN`, `_SECRET`, `_PASSWORD`, `_COOKIE`, `_SESSION`, `_API_KEY` must be registered; `_KEY`,
  `_KEY_ID`, `_ID` must be registered or listed in `NON_SECRET_ALLOWLIST` with a reason. Run
  `bun run audit:secrets`.
- **Token/secret work goes through the SSOT path.** `.1password/environments.toml` is wired by
  `code-project sync-environments --apply`; `.env` is a 1Password-mounted pipe. Do not hand-write
  secrets into the repo.
- **The Bun-native policy ratchet was removed 2026-11-09.** Its rules (`zod-not-guard-calls`,
  `bun-env`, `node-fs-read-write-file`, …) are review conventions, not gates; nothing fails when
  they are violated.

### PR bodies and commits

GitHub closes issues on a literal `close`/`fix`/`resolve` + `#N` anywhere — inside backticks, code
or a sentence denying the close. Reference issues by number alone; to close deliberately, write the
keyword once on its own line with the reference. Re-check issue state after merging.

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
  exit `77`). `bun x sportsdesk-fraud cross-ref` hydrates R2 SoA chunks directly and fails closed on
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
