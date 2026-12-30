# Engineering standards

Canonical orientation for standards that landed on `main` as of 2026-12-02.
Procedure stays in [runbooks](./runbooks/README.md); this page is the short map.
Nothing on this page is in-flight: every section below names code that is on
`main`. A standard that is still a held draft belongs in its PR, not here.

The runtime pin is stable **Bun 1.4.5** (`1.4.5+a7733435c`): `.bun-version`,
`package.json` `engines.bun`, `packageManager`, and `@types/bun` must agree.
`bun run check:derived-contracts` is the gate. Historical measurements taken on
the earlier `1.4.4+38afee6c8` pin stay dated in place; do not rewrite them as if
they were taken on 1.4.5, and do not leave “the repo pins 1.4.4” as a current claim.

## `Bun.semver` (standing)

Enforced by `no-restricted-imports` (`config/oxlintrc.json`, loaded via `bunfig.toml` `[lint].config`) and
`tests/bun_semver_policy.test.ts` (blocks third-party semver imports, dynamic
`import()` / `require()`, and non-root-dev dependencies; allowlists only
`tests/market_index.test.ts`).

Known shape:

- `Bun.semver.satisfies` takes only `(version, range)`. A third options argument
  such as `{ includePrerelease: true }` is ignored.
- A range is tuple-bound for prereleases:
  `satisfies("1.4.5-canary.1", ">=1.4.4-0")` is `false` even though that build is
  newer than the floor. Gate a floor with `Bun.semver.order(v, "1.4.4-0") >= 0`
  (see `lib/manager_fetch.ts`).

**Allowlisted exception (`tests/market_index.test.ts`):** root `devDependencies.semver`
matches upstream Harness install behaviour (`includePrerelease: true`). Measured on
stable Bun 1.4.5: for `">=0.2.0-0 <0.3.0-0"`, `semver.satisfies("0.2.2-rc.1", range,
{ includePrerelease: true })` is `true` while `Bun.semver.satisfies("0.2.2-rc.1",
range)` is `false`.

**Not comparators (leave alone):** the `^\d+\.\d+\.\d+…` regexes in
`lib/pm_policy.ts` (exact-version check), `lib/build_constants.ts` and
`scripts/build_signed.ts` (build-stamp shape), `scripts/nsh_desk_cli.ts` (extracts
the version string, then compares with `Bun.semver`), and
`packages/contracts/src/bun_release_channel.ts` (canary-token classifier) validate
or extract a version and never order two. Integer format versions
(`lib/schema_binary.ts`, `lib/schema_prod_dump.ts`, `lib/webp_metadata.ts`) and the
`ClvSlab` wire `major.minor` schema header are not package versions and are
compared as integers.

## Gate and audit script map

`./bin/dx scripts [substring]` groups every `package.json` script by prefix and
is the full catalog; `./bin/dx scripts --workspaces` lists the workspace scripts.
The gates below are the ones a change most often has to satisfy beyond
`typecheck`, `format:check`, `lint:check`, `verify:docs` and
`check:derived-contracts` (see [README.md](../README.md)).

| Script                                           | What it enforces                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `check:features`                                 | `gen:features` output (`tests/bundle_types.test-d.ts`, `types/README.md`, the feature-flag demo) is committed |
| `check:design-registry`                          | `design/registry.json` against its schema and the generated token registry                                    |
| `check:fetch-init`                               | `RequestInit` / `fetch` invariants across source (method casing, body typing, `Content-Type`)                 |
| `check:home-paths`                               | No tracked file hardcodes an operator home directory                                                          |
| `check:tracked-ignored`                          | No tracked file matches the repository's own `.gitignore`                                                     |
| `check:signal-honesty`                           | The signal-honesty rules in `docs/architecture/signal-honesty.md`                                             |
| `check:ledger-consistency`                       | `docs/evidence/ledger.json` agrees with itself and with `docs/openapi.json` (part of `verify:docs`)           |
| `check:oracle-frozen`                            | A Code Mode schema or snapshot change is paired with an oracle change                                         |
| `check:profile-snapshot`                         | The committed synthetic profile snapshot is current                                                           |
| `check:staged`                                   | Type-checks only the TypeScript files staged for commit                                                       |
| `check:plugin-boundaries`                        | One `dsh-plugin*` bundle does not import another bundle's tree                                                |
| `ci:code-mode`                                   | The sequential Code Mode gates: snapshot drift, oracle freeze, tests, mutation, guest probe                   |
| `verify:lint-surface`                            | The native linter surface: `bunfig.toml` `[lint]` and `config/oxlintrc*.json` against the linter's own rules  |
| `lint:canary:type-aware`                         | Type-aware native lint (`config/oxlintrc.type-aware.json`, `--deny-warnings`)                                 |
| `typecheck:ui` / `typecheck:ws`                  | Type checks for the UI and dashboard projects, and the workspace project references                           |
| `pack:check`                                     | Pack boundaries, `files` allowlists and `exports` targets of the `@sportsdesk-ops/*` workspaces               |
| `verify:licenses`                                | Fail-closed `bun pm licenses --prod` gate                                                                     |
| `audit:deps`                                     | `bun audit`                                                                                                   |
| `pm:prune:check`                                 | `bun prune --check` (nothing to prune)                                                                        |
| `naming:fitness`                                 | The executable naming-migration guarantees                                                                    |
| `validate:dashboard` / `validate:field-contract` | The dashboard TOML config, and `schema/wagers_field_contract.json`                                            |
| `audit:plugins` / `audit:branches`               | Plugin manifest vs `package.json` at the pinned commit, and worktree and branch hygiene                       |
| `hooks:install`                                  | Points git at the tracked `.githooks` directory (run once per clone)                                          |

## Code style

- Prefer **classes with static methods** over a pile of module-level helpers
  (`SportsdeskMcpDiscovery`, `SportsdeskMcpHttpPolicy`,
  `SportsdeskMcpCoreHelperTools`, `CodesignIdentity`).
- Validation is **fail-closed**: malformed input throws a named error with a
  stable code; do not guess, coerce, or skip a check to keep a path green.
- Do not skip tests or weaken gates to land a change.

## Separation rule (core vs brand)

New core logic uses generic module paths and error codes. Do not introduce new
brand or tenant identifiers into core modules, schemas, or fault codes. Brand
copy belongs in the brand layer only. Existing identifiers are left in place
until a later, explicit rename; this rule is about not adding more coupling.

## Data-handling budgets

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

## Landed surfaces

The modules are the source of truth. `tests/mcp_handler_policy.test.ts` requires
the `sportsdesk-ops` tool names below to stay in this file, in backticks, matching
`SPORTSDESK_MCP_TOOL_NAMES`.

- `int32`: [`types/bun-int32.d.ts`](../types/bun-int32.d.ts), [`lib/int32.ts`](../lib/int32.ts), `tests/bun_int32.test.ts`
- `ClvSlab`: [`lib/clv_slab_view.ts`](../lib/clv_slab_view.ts), [`lib/clv_bit_planes.ts`](../lib/clv_bit_planes.ts), [`lib/clv_slab_kernel.ts`](../lib/clv_slab_kernel.ts), `tests/clv_slab.test.ts`
- WebP metadata: [`lib/webp_metadata.ts`](../lib/webp_metadata.ts)
- Keychain signing and `--define`: [`scripts/build_signed.ts`](../scripts/build_signed.ts), [`lib/macos_codesign.ts`](../lib/macos_codesign.ts), [`lib/build_constants.ts`](../lib/build_constants.ts)
- MCP registry: [`lib/sportsdesk_mcp_server.ts`](../lib/sportsdesk_mcp_server.ts). Tool names: `get_channel_provenance`, `get_bridge_channel_catalog`, `check_sor_slippage`, `decode_nsh_frame`, `get_trading_desk_kpis_and_sport_tree`, `get_live_line_trading_board`, `get_active_bet_blotter`, `get_liability_and_polymarket_liquidity`, `resolve_ppm_feed_endpoint`, `inspect_f402_server_timestamp`, `get_r2_manifest_contract`. Remote read-only HTTP endpoints: `desk-mcp.bookdeskops.com/mcp`, `mcp.bookdeskops.com/mcp`, and `mcp-portal.bookdeskops.com/mcp?codemode=search_and_execute`.
- F402 read-only pipeline: [`lib/f402_readonly_pipeline.ts`](../lib/f402_readonly_pipeline.ts)
- PLIVE / PPM read-only pipeline: [`lib/plive_ppm_readonly.ts`](../lib/plive_ppm_readonly.ts)

## Sleeper `"bun"` module types

Beyond `int32`, the repo imports Bun's `ServerWebSocketSendStatus`, `CompressionFormat`,
`ReadableSubprocess` and `ReadableSyncSubprocess` (inventory and measurements in
[`bun-upstream-reference.md`](./bun-upstream-reference.md#bun-module-types--types-82-measured-2026-12-02)).

- WebSocket sends: read `send()` / `publish()` results with
  [`WsSendStatus`](../lib/ws_send_status.ts) (`> 0` sent, `-1` backpressure, `0` dropped, or a delivered
  empty payload when the caller says so) rather than comparing against `-1` / `0` inline.
- Compression: stream with [`StreamCompression`](../lib/compression_stream.ts) and
  `CompressionFormat`; `CompressionStream("zstd")` is typed on `@types/bun@1.4.5`, so no `as never`
  cast. Keep `Bun.*Sync` and `Bun.Archive` paths buffered and say why where they are used.
- Child processes: declare piped children as `ReadableSubprocess` / `ReadableSyncSubprocess` and read
  them with [`SpawnOutput`](../lib/spawn_output.ts); do not add `stdout?.` guards or `!` assertions.
- Types the pinned `@types/bun` lacks (`int32`, `AotReport`) are tracked in `BunModuleBindings`;
  do not import an upstream-only alias without a shim and a test.
