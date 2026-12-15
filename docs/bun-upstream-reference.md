# Bun docs & `bun-types` (upstream canonical index)

This file is handwritten. It holds the pinned runtime (`Bun 1.4.5`, `a7733435cf40429e3b35c36072769df2052b80f1`), the canonical `bun-types` links, and the measured behavior sections. Contract tests re-measure those sections.

Symbol counts and the shape catalog stay in the tools that produce them: `./bin/dx bun`, `./bin/dx bun --strict`, `bun run probe:bun`, and `bun scripts/bun_shape_contracts.ts --check`. `lib/bun_release_behaviors.ts` derives its registry from the `<!-- bun-behavior: <id> -->` markers in this file.

## Runtime & `bun-types` SSOT

| Surface           | Canonical pin                                                                                                                                     | Local verification                                                                 |
| :---------------- | :------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------- |
| Release tag       | [`bun-v1.4.5`](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5) (`2026-11-19`)                                                             | `package.json` `engines.bun` / `.bun-version`                                      |
| Release commit    | [`a7733435cf40429e3b35c36072769df2052b80f1`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/package.json)           | `Bun.revision` (`bun run probe:bun` vs `tests/bun_baseline.json`)                  |
| `bun-types` root  | [`packages/bun-types` @ `a7733435cf`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/index.d.ts) | `@types/bun@1.4.5` (`./bin/dx bun --strict`)                                       |
| Shape catalog     | [`docs/runbooks/bun_shape_contracts_runbook.md`](./runbooks/bun_shape_contracts_runbook.md)                                                       | `bun scripts/bun_shape_contracts.ts --check` (`tests/bun_shapes_coverage.test.ts`) |
| Docs MCP baseline | `bun.sh/docs/mcp` (scheme-less; transport endpoint, not a `bun-types` blob)                                                                       | `bun run bun:docs-mcp surfaces --check tests/bun_docs_surface_baseline.json`       |

## Canonical `bun-types` files (`a7733435cf40429e3b35c36072769df2052b80f1`)

| Declaration file     | Canonical upstream link                                                                                                                                       | Scope                                                                                                                                                                          |
| :------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.d.ts`         | [`packages/bun-types/index.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/index.d.ts)                 | Entry reference order                                                                                                                                                          |
| `bun.d.ts`           | [`packages/bun-types/bun.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/bun.d.ts)                     | `Bun.*` namespace, `serve`, `spawn`, `file`, `write`, `build`, `TOML`, `YAML`, `JSONL`, `JSON5`, `JSONC`, `XML`, `markdown`, `cron`, `secrets`, `Image`, `WebView`, `Terminal` |
| `globals.d.ts`       | [`packages/bun-types/globals.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/globals.d.ts)             | Global constructors (`WebSocket`, `Worker`, `Blob`, `Request`, `Response`, `ImportMeta`)                                                                                       |
| `extensions.d.ts`    | [`packages/bun-types/extensions.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/extensions.d.ts)       | Module loader wildcards (`*.toml`, `*.yaml`, `*.yml`, `*.jsonc`, `*.json5`, `*.xml`, `*/bun.lock`, `*.html`, `*.txt`)                                                          |
| `overrides.d.ts`     | [`packages/bun-types/overrides.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/overrides.d.ts)         | `ReadableStream` / `Blob` consumer methods, `NodeJS.Process` (`memoryPressure`), `node:fs/promises` `exists`, `node:tls`                                                       |
| `s3.d.ts`            | [`packages/bun-types/s3.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/s3.d.ts)                       | `Bun.S3Client`, `Bun.s3`, `S3File`, `S3Options`, `S3Stats`                                                                                                                     |
| `sqlite.d.ts`        | [`packages/bun-types/sqlite.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/sqlite.d.ts)               | `bun:sqlite` (`Database`, `Statement`, `Changes`)                                                                                                                              |
| `sql.d.ts`           | [`packages/bun-types/sql.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/sql.d.ts)                     | `Bun.SQL`, `Bun.sql` tagged template                                                                                                                                           |
| `redis.d.ts`         | [`packages/bun-types/redis.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/redis.d.ts)                 | `Bun.RedisClient`, `Bun.redis`                                                                                                                                                 |
| `shell.d.ts`         | [`packages/bun-types/shell.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/shell.d.ts)                 | `Bun.$`, `ShellPromise`, `ShellOutput`, `ShellError`                                                                                                                           |
| `test.d.ts`          | [`packages/bun-types/test.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/test.d.ts)                   | `bun:test` (`describe`, `test`, `expect`, `expectTypeOf`, `mock`, `spyOn`, `onTestFinished`, `setSystemTime`)                                                                  |
| `ffi.d.ts`           | [`packages/bun-types/ffi.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/ffi.d.ts)                     | `bun:ffi` (`dlopen`, `ptr`, `CString`, `FFIType`)                                                                                                                              |
| `jsc.d.ts`           | [`packages/bun-types/jsc.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/jsc.d.ts)                     | `bun:jsc` heap/GC diagnostics                                                                                                                                                  |
| `security.d.ts`      | [`packages/bun-types/security.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/security.d.ts)           | `Bun.Security` scanner hooks                                                                                                                                                   |
| `html-rewriter.d.ts` | [`packages/bun-types/html-rewriter.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/html-rewriter.d.ts) | `HTMLRewriter`                                                                                                                                                                 |
| `fetch.d.ts`         | [`packages/bun-types/fetch.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/fetch.d.ts)                 | Fetch `Headers`/`Request`/`Response` overrides with DOM-or-`undici-types` fallbacks, plus Bun fetch-init extensions                                                            |
| `devserver.d.ts`     | [`packages/bun-types/devserver.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/devserver.d.ts)         | `ImportMeta.hot` HMR API (`accept`, `dispose`, `data`, `invalidate`) and dev-server module fields                                                                              |
| `wasm.d.ts`          | [`packages/bun-types/wasm.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/wasm.d.ts)                   | `WebAssembly` namespace augmentation (`CompileError`, `Global`, `Instance`, `LinkError`, `Memory`, `Module`, `RuntimeError`, `Table`, descriptors, `ValueTypeMap`)             |
| `deprecated.d.ts`    | [`packages/bun-types/deprecated.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/deprecated.d.ts)       | Deprecated aliases kept for compatibility (`readableStreamToBytes`, `Platform`, `Architecture`, listener types)                                                                |
| `serve.d.ts`         | [`packages/bun-types/serve.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/serve.d.ts)                 | `Bun.serve` server, route and WebSocket types (`Server`, `ServerWebSocket`, `WebSocketHandler`, `Serve.*`)                                                                     |
| `bundle.d.ts`        | [`packages/bun-types/bundle.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/bundle.d.ts)               | `bun:bundle` `feature()` flag registry augmentation                                                                                                                            |
| `bun.ns.d.ts`        | [`packages/bun-types/bun.ns.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/bun.ns.d.ts)               | Global `Bun` namespace binding (`export import Bun = BunModule`)                                                                                                               |

### Declaration vs runtime drift (`./bin/dx bun`)

Do not hardcode member counts. `./bin/dx bun` reports the runtime surface and does not load the TypeScript compiler. It reads the installed `bun.d.ts` for `dns-resolve`. `./bin/dx bun --json` is that report as JSON. `./bin/dx bun --strict` exits 1 when `@types/bun` does not match `Bun.version`. The declared catalog is `bun scripts/bun_shape_contracts.ts --check`. `--types` remains a slow compiler inventory; it is not the check. The two drift IDs below were recorded on the historical Bun 1.4.4 binary (`38afee6c84`). They are not a 1.4.5 re-audit, and the `#L` fragments were not re-checked on the current pin. [`tests/bun_capabilities.test.ts`](../tests/bun_capabilities.test.ts) still asserts the IDs:

- **`dns-resolve`**: on the 1.4.4 reading, `bun-types` and the [`dns` namespace](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/bun.d.ts#L2503) declared only `lookup`, `prefetch`, and `getCacheStats`. `./bin/dx bun` now lists every own runtime function that declaration omits. On Bun 1.4.5 those names are `getServers`, `lookupService`, `resolve`, `resolveAny`, `resolveCaa`, `resolveCname`, `resolveMx`, `resolveNaptr`, `resolveNs`, `resolvePtr`, `resolveSoa`, `resolveSrv`, `resolveTxt`, `reverse`, and `setServers`. `resolve4` and `resolve6` are not own functions on this binary.
- **`websocket-global`**: [`WebSocket`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/bun.d.ts#L5178) and [`Worker`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/bun.d.ts#L714) were filed under the `bun` module page, but `Bun.WebSocket` and `Bun.Worker` were `undefined` at runtime — the constructors live on `globalThis`.

## `Bun.XML`, `bun x` and package catalogs (measured 2026-11-18)

Three surfaces measured on Bun 1.4.4 (2026-11-18). A `Bun.*` shape row cannot express them on
its own. Local claims were read from that 1.4.4 tree and were not re-measured for the 1.4.5 pin.
The release-note claims are external and dated.
Each subsection below is written in this file. It carries a `<!-- bun-behavior: <id> -->` marker,
and its contract test carries a `// @bun-behavior: <id>` tag. `lib/bun_release_behaviors.ts`
builds the registry from those two anchors.

<!-- bun-behavior: xml-parse -->

### `Bun.XML` — parse only; validate the tree yourself

| Surface               | Where                                          | What it does                                                                                                     |
| :-------------------- | :--------------------------------------------- | :--------------------------------------------------------------------------------------------------------------- |
| `Bun.XML.parse`       | `src/lib/xml_ingest_preflight.ts`              | HTML-on-200 rejection and entity-bomb classification, then the compact tree                                      |
| `XML.stringify`       | `packages/sportsdesk-ops/src/bin/xml-parse.ts` | Serializes the hydrated SoA feed into the canonical `chunks/<sha256>.bin` XML                                    |
| `POST /api/parse-xml` | `services/sportsdesk_webview_server.ts`        | Parses one body with `Bun.XML.parse`; the daemon's 1 MiB `maxRequestBodySize` bounds it, and OpenAPI declares it |

- `Bun.XML` is a parser, not a schema validator. The feed root and its event collection are
  resolved by **local name**, so `<feed>` and `<m:feed>` hydrate the same rows; a document
  with no feed root fails closed with `ERR_XML_FEED_ROOT_MISSING` instead of reading as a
  healthy zero-row feed. Rows are hydrated into typed SoA columns (`eventId32` /
  `packedComboKey15` / `lineHundredthsI32`), the whole frame is capacity-checked before the
  first row is written, and the written count is asserted against the returned count
  (`ERR_DOD_CSR_CONSERVATION_BREACH`).
- A zero-row frame is refused with `ERR_XML_FEED_EMPTY` and writes no chunk, generation or
  manifest; `--allow-empty` opts into publishing a deliberate empty generation. The manifest
  body and the `--json` summary both carry `row_count`.
- The HTML-login-page guard runs **before** parsing and reports a 200 HTML body as
  `ERR_GSLIVE_SESSION_EXPIRED`. Entity-shaped parse failures map to `ERR_XML_ENTITY_BOMB`;
  every other `SyntaxError` maps to `ERR_XML_PARSE_FAILED`, so a truncated tag is not
  misreported as an entity bomb and no raw `SyntaxError` leaks through.
- Docs coverage: `tests/bun_docs_surface_baseline.json` marks `XML` documented — the docs
  page is `bun.com/docs/runtime/xml`, pinned upstream at
  [`docs/runtime/xml.mdx`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/docs/runtime/xml.mdx)
  — and the generated row is `#### Bun.XML` in the
  [shape catalog](./runbooks/bun_shape_contracts_runbook.md).
- Evidence: `bun test tests/xml_feed_spine_hydrator.test.ts tests/xml_parse_sportsdesk_ops_cli.test.ts`.

<!-- bun-behavior: bun-x-catalog -->

### `bun x` — the bin catalogue

`bun x <bin>` resolves workspace bins declared in `packages/sportsdesk-ops/package.json`;
`./bin/dx scripts --bins` renders the full `bun x` ↔ `bun run` ↔ target catalog, and
`cli/README.md` carries the operator-facing table.

| `bun x`                    | `bun run`           | Target                          |
| :------------------------- | :------------------ | :------------------------------ |
| `bun x xml-parse`          | `bun run xml:parse` | `bin/xml-parse.ts`              |
| `bun x sportsdesk-catalog` | `bun run catalog`   | `cli/sportsdesk_catalog_cli.ts` |

- `bun run xml:build` writes `dist/dx-xml`, the same command compiled with `bun build --compile --bytecode` and `--compile-exec-argv=--disallow-code-generation-from-strings=strict`. On Bun 1.4.5 that is the ahead-of-time step `bun build --help` lists. `bun compile` on that pin is a package-script lookup (`Script not found "compile"`), and `bun build --help` does not list `--aot` or `--explain`. On `bun-canary` 1.4.6-canary.1 (`e13b16bc7`), `bun compile` is `bun build --compile --aot`, and the slow-path report is `bun compile --explain=<trim|json|guards|guards-json|allocations>`.
- `bun run cli:bins:verify` checks the declaration/target pairs; a declared bin without its
  shim target fails the gate. It derives its bin list from the root `package.json` map — there is
  no hand-kept list to update.
- `cli/README.md`'s table is generated from the same map: `bun run cli:readme` writes the
  marker-delimited block and `bun run cli:readme:check` (also
  `tests/bun_x_catalog_docs.test.ts`) fails on drift. Descriptions come from each target's
  header comment, so a new bin documents itself.
- Every bin in the catalog answers `-h` / `--help` with exit 0. `tests/bun_x_cli_help.test.ts`
  spawns all of them, so a bin that treats `--help` as an input filename fails the gate
  (`xml-parse` and `blob-formdata` were fixed on 2026-11-18).
- Bun 1.4.4 `bunx` additions (release-note, external): `--cwd`, `--env-file`,
  `--minimum-release-age`, `--trust`. Do not assume them on an older pin.

<!-- bun-behavior: package-catalogs -->

### Package catalogs — `catalog:` ranges

- Measured: the root `package.json` `catalog` map pins `@types/bun`, `@types/react`,
  `@types/react-dom`, `react`, `react-dom` and `typescript`. `packages/api`,
  `packages/backend`, `packages/contracts`, `packages/sportsdesk-ops` and `packages/ui`
  reference them as `"catalog:"`. The tree contains no `.yarnrc.yml` and no `yarn.lock`.
- The [bun-v1.4.4 release](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4) notes
  (`bun.com/blog/bun-v1.4.4`, _bun install_ section) state that during Yarn Berry lockfile
  migration, `catalog:` ranges are read from `.yarnrc.yml` and the catalogs are copied into
  `package.json`. That migration path is inactive here — the root `catalog` map is the SSOT, and
  a `catalog:` reference without an entry is an install failure.
- Gates: `tests/pm_policy_workspaces.test.ts` (missing and named catalog entries),
  `bun run test:pm-contracts`, `bun run pm:doctor`, `bun run check:pm-state`.

<!-- bun-behavior: install-flags -->

## `bun install` flag compatibility (measured 2026-11-18)

The [bun-v1.4.4 release](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4) _bun install_
notes describe three classes: Bun translates npm/Yarn/pnpm flags when it has an equivalent, ignores a
foreign flag together with its value when it has none, and exits non-zero for a flag none of those
tools supports. The last class is the CI hazard — before 1.4.4, `bun install --frozen-lockfil` ran a
plain mutable install instead of failing.

| Origin            | Flag                                                                                 | Bun behavior                                                |
| :---------------- | :----------------------------------------------------------------------------------- | :---------------------------------------------------------- |
| npm               | `--package-lock-only`                                                                | `--lockfile-only`                                           |
| npm / Yarn / pnpm | `--immutable`                                                                        | `--frozen-lockfile`                                         |
| npm               | `--save-dev` / `--save-exact` / `--save-optional` / `--save-peer` / `--save-catalog` | `--dev` / `--exact` / `--optional` / `--peer` / `--catalog` |
| npm               | `--no-optional` / `--ignore-optional`                                                | `--omit=optional`                                           |
| npm               | `--only=production`                                                                  | `--omit=dev`                                                |
| npm               | `--location=global`                                                                  | `--global`                                                  |
| pnpm              | `--shamefully-hoist` / `--node-linker=hoisted` / `--install-strategy=hoisted`        | `--linker=hoisted`                                          |
| pnpm              | `--node-linker=isolated` / `--install-strategy=linked`                               | `--linker=isolated`                                         |
| npm               | `--no-package-lock`, `--network-timeout <ms>`                                        | ignored together with the value                             |
| none              | e.g. `--frozen-lockfil`                                                              | exit 1, `bun install has no --frozen-lockfil flag.`         |

- Measured on the pinned runtime: an empty fixture exits 1 with
  `bun install has no --frozen-lockfil flag.` and writes nothing.
- This repo's CI invokes only native flags: `.github/workflows/*.yml` runs
  `bun install --frozen-lockfile --no-env-file`, and `check:pm-state` runs
  `bun install --frozen-lockfile` then `bun prune --check`. `tests/bun_upstream_reference.test.ts`
  re-derives the native flag set from `bun install --help` and fails if a workflow adds a flag
  outside it.
- `scripts/bun-1.4.4-probe.sh` (P8) deliberately exercises the rejection and asserts the error
  text; do not "fix" that invocation.
- Evidence: `tests/bun_pm_behaviors.test.ts` covers unknown-flag rejection, `--immutable` against
  a dirty lockfile, the ignored `--network-timeout` value, `--env-file`, and the `--save-dev`
  dependency-group move.
- Re-measured 2026-12-04 on 1.4.5 `a7733435c`, against the pasted `bun install` page:
  - `bun ci` on a `package.json` that adds a dependency exits 1 with `lockfile is frozen` and
    the added name. The lockfile bytes stay put. `bun install --production` on that same
    shape does too, which is the page's "`--production` implies `--frozen-lockfile`".
  - `bun install --quiet` and `--loglevel=error` still print `package installed` and
    `Saved lockfile`. `--silent` and `--loglevel=silent` print nothing. Help's
    `--quiet` line, "Only show tarball name when packing", is the `bun pm pack` behavior
    already in `tests/bun_pm_pack_contract.test.ts`, not an install silencer.
  - `bun install --help` lists `--backend` values `"clonefile" (default), "hardlink", "symlink", "copyfile"`.
    It does not list `clonefile_each_dir`. With a private `--cache-dir` and `left-pad@1.3.0`,
    `--backend hardlink` stores `package.json` at the cache file's inode with `nlink >= 2`.
    `--backend clonefile_each_dir` and `--backend nope` both exit 0 and store a new inode
    with `nlink` 1. `--backend symlink` leaves `index.js` a regular file, not a symlink.
  - `bun install --dry-run` exits 0, creates no `node_modules` and no `bun.lock`, leaves
    `package.json` byte-for-byte, and does not run a root `postinstall`.
  - `bun install --frozen-lockfile` with no lockfile installs the `file:` dependency and
    writes no `bun.lock`. `--omit=dev` installs a `dependencies` entry and skips
    `devDependencies`. On a clean lockfile, `--production` leaves a devDependency that is
    already in `node_modules`. A `file:` package whose own dependencies changed prints
    `dependencies in <dir>/package.json changed since lockfile was saved` and does not
    install the new dependency or rewrite `bun.lock`.
  - With `[install] ignoreScripts = false` overriding this machine's `~/.bunfig.toml`
    (`ignoreScripts = true`), a root `postinstall` runs. A tarball dependency's
    `postinstall` is `Blocked 1 postinstall` until that package is in `trustedDependencies`,
    and then the marker file appears. `ignoreScripts = true` and `--ignore-scripts` run
    neither script. A `file:` `react@17.0.2` plus `react-dom@18.3.1` peer `react@^18.3.1`
    install prints no `incorrect peer dependency` line under `--verbose`.
  - `--minimum-release-age 999999999` rejects both `left-pad@1.3.0` and `left-pad@^1.3.0`
    with `blocked by minimum-release-age: 999999999 seconds` and installs nothing.
    `--minimum-release-age-excludes left-pad` lets that exact version install. An exact
    version does not skip the age gate.
  - `--only-missing local-fixture` leaves an existing `file:` spec unchanged.
    `--only-missing left-pad` adds `"left-pad": "^1.3.0"`.
  - `--yarn` writes `bun.lock` and a `yarn.lock` whose header is `yarn lockfile v1`.
  - `--offline` against an empty `--cache-dir` exits 1 with
    `--offline: no cached manifest for "left-pad"`. `--prefer-offline` on that empty
    cache still downloads. A later `--offline` against the warmed cache exits 0.
  - `--filter pkg-a` and `--filter ./packages/pkg-a` install that workspace's `file:`
    dependency and not the others. `--filter '!pkg-c'` installs `pkg-a` and `pkg-b` and
    not `pkg-c`. Deleting a locked workspace directory that nothing depends on exits 0
    and prints `package removed`, with no `note:`. Deleting `package.json` of a
    workspace another workspace depends on exits 1:
    `workspace "pkg-b" depends on workspace "pkg-a" (packages/a), which is listed in bun.lock but not on disk`.
  - `bun add --trust ./dep.tgz` appends that package to `trustedDependencies` and runs
    its `postinstall`. `bun install --trust` on an already-declared tarball does neither:
    the script stays `Blocked 1 postinstall`.
  - `bun install --no-save` and `bun add --no-save ./local` install into `node_modules`
    and leave `package.json` unchanged. Neither writes `bun.lock`.
  - `--prefer-frozen-lockfile` on a `package.json` that adds a dependency exits 0,
    rewrites `bun.lock`, and installs the new package. It does not print
    `lockfile is frozen`.
  - An optional peer (`peerDependenciesMeta.*.optional`) is not installed. The
    declaring package is. `--omit=dev` also leaves out a devDependency that is only
    that optional peer.
  - `catalog:` on a workspace installs the catalog version (`left-pad@1.3.0` into
    `packages/app/node_modules`) and leaves the specifier as `catalog:`.
  - `os` and `cpu` on a `file:` optionalDependency do not filter it: a `win32` package
    and a `darwin` package both install on this Mac. npm optional packages do filter:
    `@esbuild/darwin-arm64@0.21.5` installs and `@esbuild/win32-x64@0.21.5` does not.
    `--os=win32 --cpu=x64` swaps those two.
  - `--force` on an unchanged `file:` install prints `package installed` and leaves
    `bun.lock` byte-for-byte.
- Compiled strict mode (1.4.5): the direct `--disallow-code-generation-from-strings` build flag
  and `Bun.build`'s `compile.disallowCodeGenerationFromStrings` are silently ignored. Use
  `--compile-exec-argv=--disallow-code-generation-from-strings=strict`; guard with
  `tests/build_hardening.test.ts` and `scripts/bun-1.4.5-delta-probe.sh`.

<!-- bun-behavior: bun-upgrade -->

## `bun upgrade` — channel switches (measured 2026-12-05)

The feedback page shows `bun upgrade --canary` and `bun upgrade --stable` as one command.
The two binaries split those examples. Neither help text lists a dry run.
[`docs/feedback.mdx`](https://github.com/oven-sh/bun/blob/main/docs/feedback.mdx)
is blob `8aab31a77e25b1e20c75448134d386182ee832ed` on both `main` and `bun-v1.4.5`.
`bun feedback` was removed in #38444. On 1.4.5 and 1.4.6-canary.1 it exits 1 with
`Script not found "feedback"`, and `bun --help` does not list it.

- `bun --version` on the pinned binary prints `1.4.5`. `bun --revision` prints
  `1.4.5+a7733435c`. The page asks for `bun --version`, which drops the commit.
  The bug template (`.github/ISSUE_TEMPLATE/2-bug-report.yml`) asks for
  `bun --revision`. `uname -mprs` on this host is `Darwin 25.6.0 arm64 arm`.
- `~/.bun/bin/bun upgrade --help` says plain `bun upgrade` installs the latest stable
  release and `bun upgrade --canary` installs the canary. It does not mention `--stable`.
- `bun-canary` 1.4.6-canary.1 (`e13b16bc7`) says plain `bun upgrade` installs the latest
  canary and `bun upgrade --stable` switches back. It does not mention `--canary`.
- `dotfiles/shell/config/path.sh` defaults `BUN_OPTIONS` to `--bun`. An empty
  value does not break `bun upgrade`. Any option token does (`--bun`, `--smol`,
  `--silent`, `--no-env-file`, `--watch`, `--hot`), exit 1,
  `Use bun update upgrade instead`. Two tokens keep the second one:
  `BUN_OPTIONS='--bun --smol'` says `Use bun update --smol upgrade instead`.
  `bun --version`, `bun install --help`, `bun update --help`, and `bun pm -h`
  still exit 0 with `BUN_OPTIONS=--bun`. That is the open report
  [oven-sh/bun#20347](https://github.com/oven-sh/bun/issues/20347). With the
  variable unset, `bun upgrade` and `bun upgrade --stable` print
  `already on the latest version of Bun (which is v1.4.5)`. `bun upgrade 1.4.5`
  still exits 1. Evidence: `tests/bun_upgrade_contract.test.ts`.

<!-- bun-behavior: semver-wildcards -->

## `Bun.semver.satisfies` — wildcards and the 2^64 ceiling (measured 2026-11-18)

Pinned docs: [`docs/runtime/semver.mdx`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/docs/runtime/semver.mdx).
The API exposes two functions — `satisfies(version, range)` and `order(a, b)` — and `satisfies`
takes no options object: a third argument is ignored, so node-semver's
`{ includePrerelease: true }` has no effect. Use the npm `semver` dependency where that option
matters (`tests/market_index.test.ts` does).

| Case                                                               | Result  | Rule                                                                                 |
| :----------------------------------------------------------------- | :------ | :----------------------------------------------------------------------------------- |
| `satisfies("1.0.0", "1.0.x")`, `"1.x.x"`, `"x.x.x"`, `"*"`         | `true`  | wildcards fill the missing parts                                                     |
| `satisfies("1.0.0", "")`, `"not-a-range"`                          | `true`  | a range with no parseable part behaves like `*`                                      |
| `satisfies("1.0.0", "1.x.18446744073709551616")`                   | `true`  | a numeric part after a wildcard is not compared                                      |
| `satisfies("1.0.0", "18446744073709551616.x")`                     | `false` | a major/minor/patch above 2^64-1 **before** a wildcard makes the range unsatisfiable |
| `satisfies("1.0.0", "18446744073709551616")`                       | `false` | the same ceiling applies to a bare number                                            |
| `satisfies("1.0.0", "1.0.0-é")`                                    | `false` | non-ASCII input returns false                                                        |
| `satisfies("1.0.0-beta.1", "^1.0.0")`                              | `false` | a prerelease needs a prerelease in the range                                         |
| `satisfies("1.0.0-beta.1", "^1.0.0-beta.0")`                       | `true`  |                                                                                      |
| `satisfies("1.0.0-beta.1", "^1.0.0", { includePrerelease: true })` | `false` | the options object is inert                                                          |

- Repo use: `scripts/nsh_desk_cli.ts` gates the NSH runtime with
  `Bun.semver.satisfies(version.semver, ">=0.5.0")`, and the pinned probe is `data.semver` in
  `scripts/probe_bun.ts`.
- `tests/bun_semver_wildcards.test.ts` re-measures this table on every run, so a Bun bump that
  changes any row fails instead of drifting the prose.

<!-- bun-behavior: bun-fmt -->

## `bun fmt` — check/edit contract (measured 2026-11-18)

The [bun-v1.4.4 release](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4) adds
`bun fmt`, a Prettier/oxfmt-compatible formatter. Measured on the pinned runtime in an otherwise
empty directory:

| Command                               | Result                                       |
| :------------------------------------ | :------------------------------------------- |
| `bun fmt --check a.ts` on `const x=1` | exit 1; lists the file as needing formatting |
| `bun fmt a.ts`                        | exit 0; rewrites it to `const x = 1;`        |
| `bun fmt --check a.ts` afterwards     | exit 0                                       |

- The repo drives this through `bun fmt` (write path), `bun fmt --check --changed` in
  `verify:fast`, and the CI `format:check` step.
- `bun fmt` is not `bun lint`: linting stays oxlint (`bun run lint:check`), because bare
  `bun lint` still resolves to the package `lint` script that rewrites files.
- Docs: the docs MCP search for `bun fmt check` returns `/guides/format/migrate-from-oxfmt`;
  `docs/cli/fmt.mdx` does not exist at the audited commit (checked 2026-11-18), so there is no
  pinned blob to cite for the command page yet.
- `tests/bun_fmt_contract.test.ts` re-measures the three rows above.

## `bun check` and `bun --check` (re-measured 2026-12-04)

`tests/bun_check_contract.test.ts` re-measures only the rows in the two tables below, on whatever
binary runs the test. `check:staged --no-follow-imports` filters one-line diagnostics itself; that
flag is not part of the re-measured rows.

| Surface                        | Re-measured                                                                                             | Consequence in this repo                                                                                   |
| :----------------------------- | :------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------- |
| `bun check <file…>`            | checks the named files **and what they import**; diagnostics from imported files are reported           | a staged-file check can fail on an unchanged import — the default for `check:staged`                       |
| `bun check <dir>`              | checks the project's files in that directory; outside `include`, every file `exclude` does not rule out | directory checks do not need a matching `include`                                                          |
| `bun check @list`              | a non-empty list checks those files                                                                     | `check:staged` short-circuits an empty set itself                                                          |
| `bun check -p <dir\|tsconfig>` | `-b` reads referenced projects from source and writes no `.d.ts` or `.tsbuildinfo`                      | `typecheck:ws` is source-only; the leading contracts build in the CI chain is for `dist`, not typechecking |

| Invocation                               | Re-measured                                                             |
| :--------------------------------------- | :---------------------------------------------------------------------- |
| `bun --check -e '<code>'`                | the diagnostic is reported at `[eval]` and the process exits 1          |
| `bun --check --tsconfig-override <json>` | the override replaces the nearest `tsconfig.json` options               |
| `bun --check --loader .js:ts`            | `.js` checked as TypeScript; without the loader the file fails `TS8010` |
| `bun build --check`                      | a type error exits before any output is written                         |
| `Bun.build({ check: true })`             | `success` is false and a log message contains the TypeScript error code |

Historical, not re-measured by that test, so not claimed for the 1.4.5 pin: an empty `@list`
falling back to the whole project, `--no-follow-imports`, `bun check --aot`, `bun compile`,
`bun --check` on a file or on stdin, `--watch` re-checks, `--filter` / `--parallel` /
`--sequential` project pre-checks, `--conditions`, HTML page entries and their per-page
`tsconfig.json`, `checkJs`, and AOT package-strictness rules.

## `Bun.YAML` — parse and module loading (measured 2026-12-04)

`tests/bun_yaml_contract.test.ts` re-measures every row; `scripts/lint-yaml-await.ts` covers the
un-awaited hydration footgun.

| Claim                      | Measured on 1.4.5                                                                                                                                          |
| :------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multi-document `---`       | array of documents                                                                                                                                         |
| Anchors / aliases          | shared identity; `parse` may return cycles, but an imported module with a cyclic alias is rejected (`Cyclic aliases are only supported by Bun.YAML.parse`) |
| Merge key `<<`             | shallow; a nested mapping is replaced whole (why `lib/guard/env.ts` deep-merges)                                                                           |
| Tags                       | unquoted scalars only: `!!int 42` → `42`, `!!int '42'` → `"42"`                                                                                            |
| Blocks / directives / dups | `\|` literal, `>` folded, `%YAML` accepted, last duplicate wins                                                                                            |
| Invalid document           | `SyntaxError`                                                                                                                                              |
| Loader                     | `.yaml`/`.yml` default + named exports, `require`, dynamic `import`, `with { type: "yaml" }` on other extensions                                           |
| Bundler                    | inline on `bun` and `browser`; a YAML entrypoint emits `config.js` with default + named top-level exports                                                  |

- Not measured: official-suite conformance and `bun --hot` reloading.
- `${ENV}` interpolation in the docs is userland code; `config/guard.env.yaml` keeps placeholders
  literal and resolves them explicitly.

## `bun repl` (measured 2026-12-04)

`tests/bun_repl_contract.test.ts` re-measures every row. Interactive-only features (tab completion,
syntax highlighting, keybindings, `.copy` clipboard access, `.editor`) are not covered.

| Claim              | Measured on 1.4.5                                                                                                                                                                                                                                |
| :----------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entrypoint/banner  | `bun repl` is native and prints `Welcome to Bun v1.4.5`; `bun repl --help` falls through to `bun run` help, so it is not a REPL command reference                                                                                                |
| `-e` / `-p`        | `-e` evaluates without printing (console output still appears); `-p` prints through `Bun.inspect` to stdout; a bare object is an expression, not a block; `--eval` / `--print` are aliases                                                       |
| TypeScript / await | Type annotations and top-level `await` work                                                                                                                                                                                                      |
| JSX                | the docs claim JSX; bare JSX fails on 1.4.5 with `ReferenceError: jsxDEV_7x81h0kn is not defined`                                                                                                                                                |
| Declarations       | `const` echoes its initializer; `import` / `require` echo the module object (the docs examples show `undefined`); `const`/`let` can be redeclared across evaluations                                                                             |
| Special variables  | `_` and `_error` update after each evaluation; errors still print their stack                                                                                                                                                                    |
| Node globals       | `require` resolves relative to the process cwd; `__dirname` is `""` and `__filename` is `"[repl]"`, not cwd-relative                                                                                                                             |
| Multi-line         | unclosed braces continue input until the closing brace; function definitions evaluate                                                                                                                                                            |
| History            | interactive and piped sessions append `~/.bun_repl_history` (mode 0600, capped at 1000, persisted); `.history` prints it; `.save` writes history with the default umask (measured 0644), not a state snapshot; `.load` replays a file's commands |
| Commands           | `.help`, `.history`, `.save`, `.load` verified; `.copy`, `.editor`, `.break` are TTY/clipboard-dependent and unverified                                                                                                                          |
| Exit/error         | a thrown error under `-p` exits 1; pending timers drain before exit; EOF ends a piped session with 0                                                                                                                                             |

- The page's example banner (`v1.3.3`) and its `undefined` results for `const`/`import` are stale
  against the pinned runtime.
- `bun repl --help` is not a REPL-specific help surface.

## `node:util` (measured 2026-12-04)

`tests/bun_node_util_contract.test.ts` re-measures every row. The page's note that call-site,
system-error and transferable-AbortSignal helpers are missing is partly stale on 1.4.5.

| Claim                  | Measured on 1.4.5                                                                                                                                                                                                                       |
| :--------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What is missing        | `util.diff` is `undefined`; `transferableAbortController` and `transferableAbortSignal` are `undefined`. `getCallSites`, `getSystemErrorMap`, `getSystemErrorMessage` and `getSystemErrorName` **are** present.                         |
| `util.aborted(signal)` | the page shows one argument, but 1.4.5 requires a second resource object: one argument throws `TypeError: The "resource" argument must be of type object`; `aborted(signal, {})` resolves on abort, including an already-aborted signal |
| System errors          | `getSystemErrorName(-2)` → `ENOENT`, `getSystemErrorMessage(-2)` → `no such file or directory`, `getSystemErrorMap()` is a `Map`; a positive errno throws `RangeError`; `convertProcessSignalToExitCode("SIGINT")` → `130`              |
| Formatting             | `format("%s:%d:%j", …)` and `formatWithOptions({colors:false}, …)` follow Node; `inspect` honours `inspect.custom`; `isDeepStrictEqual` is deep-strict                                                                                  |
| Parsers                | `parseArgs` returns `{ values, positionals }`; `parseEnv` parses `export`, quotes and blank-line forms                                                                                                                                  |
| MIME/encoders          | `MIMEType`, `MIMEParams`, `TextEncoder`, `TextDecoder`, `types`, `inspect.custom` and `promisify.custom` exist and work                                                                                                                 |
| `styleText`            | plain text when stdout is piped; ANSI with `{ validateStream: false }`; `stripVTControlCharacters` removes SGR                                                                                                                          |
| Callbacks              | `callbackify`, `promisify` and `inherits` round-trip; `getCallSites` returns caller frames                                                                                                                                              |

- The page lists `util.diff` among the functions; it is not implemented on 1.4.5.
- The repo uses `parseArgs` and `inspect`/`inspect.custom`; neither `diff` nor the transferable helpers is used.

## `BunInspectOptions` — options for `Bun.inspect` (measured 2026-12-04)

The interface has exactly four optional properties; `tests/cli_inspect.test.ts` re-measures each
one, plus the subset Bun forwards to a custom inspector.

| Property / seam | Measured on 1.4.5                                                                                                                                    |
| :-------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| `colors`        | explicit `true` forces ANSI even when piped and overrides `NO_COLOR=1` / `FORCE_COLOR=0`; explicit `false` suppresses ANSI even with `FORCE_COLOR=1` |
| `compact`       | `true` renders one line; `false` or omitted keeps the multiline layout                                                                               |
| `depth`         | `0` collapses nested objects to `[Object ...]`; `1` collapses the next level only; a negative depth throws `TypeError`                               |
| `sorted`        | `true` orders object keys instead of preserving insertion order                                                                                      |

<!-- bun-behavior: bun-test-api -->

## `bun:test` API surface (measured 2026-11-18)

The pinned declaration is
[`packages/bun-types/test.d.ts`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/test.d.ts);
the live reference section is `reference/bun/test`.

- Measured exports (`import * as bunTest from "bun:test"`): `afterAll`, `afterEach`, `beforeAll`,
  `beforeEach`, `default`, `describe`, `expect`, `expectTypeOf`, `it`, `jest`, `mock`,
  `onTestFinished`, `setDefaultTimeout`, `setSystemTime`, `spyOn`, `test`, `vi`, `xdescribe`,
  `xit`, `xtest`.
- `test` statics: `each`, `skipIf`, `todo`, `failing`, `serial`, `only`, `skip`, `if`.
  `describe` statics: `each`, `skipIf`, `only`, `skip`.
- `expect` statics measured: `extend`, `assertions`, `hasAssertions`, `any`, `anything`,
  `closeTo` (`expect.poll` and `expect.soft` are absent on this pin).
- The live reference lists `aroundAll` and `aroundEach`; the 1.4.5 pin (and 1.4.4 before it) does not export
  them, so they are recorded as absent rather than assumed.
- `tests/bun_test_api.test.ts` re-measures the table, including `describe.each`, `test.each`,
  `test.skipIf`, `test.failing` (an expected failure counts as passing), `test.serial`, `test.if`,
  `jest.fn`, asymmetric matchers (`any`, `anything`, `closeTo`), `spyOn`, `setSystemTime`, and
  `onTestFinished` (callbacks run after the body, in registration order).

<!-- bun-behavior: bun-test-runner -->

## `bun test` runner knobs (measured 2026-11-18)

Measured on the pin with throwaway suites (`tests/bun_test_runner_cli.test.ts`):

| Knob                          | Measured                                                                                                                       |
| :---------------------------- | :----------------------------------------------------------------------------------------------------------------------------- |
| filename patterns             | `.test`, `_test`, `.spec`, and `_spec` before `js`, `jsx`, `ts`, `tsx`, `mjs`, `cjs`, `mts`, or `cts` run; `notes.ts` does not |
| path filter                   | `bun test math` runs every path containing `math`; `bun test ./math.test.ts` runs that one file                                |
| glob filter                   | `*.test.ts` matches nothing; the note says to run `bun test ./*.test.ts`                                                       |
| `--test-name-pattern` / `-t`  | only matching test names run; the other files still load                                                                       |
| `--bail=1`                    | exits after the first failure; the second failing case does not run                                                            |
| `--retry=1`                   | retries a failed test and passes when the retry succeeds                                                                       |
| `--rerun-each=2`              | evaluates each file twice                                                                                                      |
| `--shard=1/2` + `--shard=2/2` | four files split disjointly; rerunning a shard yields the same set                                                             |
| default process               | `--preload` runs first; a later file sees the earlier file's global and the same pid                                           |
| `--parallel`                  | the preload still runs; the later file does not see the earlier file's global                                                  |
| `--parallel=2 --no-isolate`   | every file runs in worker processes                                                                                            |
| `--update-timings`            | writes `{version: 1, files: {path: ms}}`; a later run reads it with `--timings`                                                |
| `--reporter=junit`            | writes `<testsuites>`/`<testcase>` to `--reporter-outfile`                                                                     |
| `CLAUDECODE=1`                | hides `(pass)`/`(todo)` lines, keeps failure detail and summary counts                                                         |

The discovery, filter, and process rows were re-measured on 2026-12-04. Not re-measured here:
`--randomize`/`--seed` as CLI flags, `--max-concurrency`, `--aot`, and `--check` (coverage and
snapshot `--update-snapshots --bail=1` safety are measured below under `bun test` coverage
accuracy, LCOV `DA:` counts & snapshot safety). `--concurrent` and bunfig `randomize` / `seed`
are in the `[test]` section.

<!-- bun-behavior: bun-test-writing -->

## Writing tests: timeouts, retries and modifiers (measured 2026-11-18)

Measured with throwaway suites (`tests/bun_test_writing.test.ts`):

| Feature                                          | Measured                                                                                   |
| :----------------------------------------------- | :----------------------------------------------------------------------------------------- |
| per-test timeout (third argument)                | a 100 ms test with `10` fails: `this test timed out after 10ms`                            |
| `--timeout=10`                                   | applies to tests without their own timeout and fails the same way                          |
| `{ retry: 1 }`                                   | retries the failed test, output `(pass) flaky (attempt 2)`                                 |
| `{ repeats: 2 }`                                 | runs the test three times, output `(pass) repeat (run 3)`                                  |
| `done` callback                                  | completing it finishes the async test                                                      |
| `test.only`                                      | runs only the marked test (no `--only` flag needed on this pin)                            |
| `test.todo` + `--todo`                           | plain run reports `(todo)`; `--todo` exits 1 with `this test is marked as todo but passes` |
| `test.todoIf(true)`                              | reported as todo                                                                           |
| `test.each` object row                           | one object argument; `$a`/`$b`/`$expected` interpolate                                     |
| `expect.assertions(2)`, `expect.hasAssertions()` | enforce the assertion count                                                                |

The live writing docs also describe `test.fails`, `test.for`, `test.extend`, `test.override`,
`describe.for`, `expect.soft`, `expect.poll`, `expect.toSatisfy`, `expect.addEqualityTesters`,
`expect.getState` and `expect.setState`; the 1.4.5 pin (and 1.4.4 before it) does **not** expose them, and
the contract asserts their absence. The zombie-process killer and snapshot matchers are not
re-measured here.

<!-- bun-behavior: bun-test-config -->

## Test configuration: `bunfig.toml [test]` (measured 2026-11-18)

Measured with throwaway projects (`tests/bun_test_config.test.ts`):

| Option                                             | Measured                                                                                                                                                    |
| :------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `root = "src"`                                     | only files under `src/` are discovered                                                                                                                      |
| `root = ["src", "lib"]`                            | does not limit discovery; a test at the project root still runs                                                                                             |
| `preload = ["./a.ts", "./b.ts"]`                   | runs `a` then `b`; repeating that list on the CLI does not run it twice; `--preload ./b.ts` is added after a config list that only has `a`                  |
| preload `beforeAll` / `afterAll`                   | the log is `before`, the test, then `after`                                                                                                                 |
| preload `mock.module`                              | the test imports the mocked module value                                                                                                                    |
| `pathIgnorePatterns = ["ignored/**"]`              | matching files are pruned; the CLI `--path-ignore-patterns` replaces the config list                                                                        |
| `pathIgnorePatterns = "vendor/**"`                 | a nested `vendor/deep` test is not run                                                                                                                      |
| `retry = 1`                                        | retries a flaky test (`attempt 2`); `--retry=0` does not disable it                                                                                         |
| `{ retry: 1 }` with `retry = 0`                    | the test passes on attempt 2                                                                                                                                |
| `--retry=1` with `retry = 0`                       | does not retry; the test fails once                                                                                                                         |
| `rerunEach = 2`                                    | each file is evaluated twice                                                                                                                                |
| `randomize = true` + `seed = 42`                   | reruns produce the same file order                                                                                                                          |
| `randomize = true` without `seed`                  | two runs of the same eight files are not in the same order                                                                                                  |
| `seed` without `randomize`                         | bunfig fails to load: `"seed" can only be used when "randomize" is true`                                                                                    |
| `[test.reporter] junit = "junit.xml"`              | writes the JUnit XML and still prints the pass line; a missing parent directory exits 0 with `JUnitReportFailed` and writes no file                         |
| `--reporter=junit --reporter-outfile=./junit.xml`  | writes that file and still prints the pass line; it does not replace a `junit` path already set in `bunfig.toml`                                            |
| `junit` plus `coverageReporter = ["text", "lcov"]` | the text table, `coverage/lcov.info`, and the JUnit file are all produced when the JUnit directory already exists                                           |
| `.env` and `.env.test`                             | both load; `.env.test` wins on a shared key; `NODE_ENV` is `test` even when `.env.test` sets another value                                                  |
| `[install].registry`                               | a missing import fails with `Cannot find package` and does not mention the configured registry                                                              |
| `[install].cafile`                                 | a path to a missing file does not fail a passing test                                                                                                       |
| `concurrentTestGlob`                               | the matching file overlaps `slow` and `fast`; a file outside the glob stays sequential; `--concurrent` makes that file overlap too                          |
| `clearMocks = true`                                | a `mock()` from `"bun:test"` still shows its earlier calls in the next test on 1.4.5                                                                        |
| `mockReset = true`, `restoreMocks = true`          | a `spyOn` still returns `"mock"` and has 2 calls in the next test                                                                                           |
| `coverageThreshold = 0.9`                          | tests pass, the text table shows 50% lines, and the process exits 1                                                                                         |
| `coverageThreshold = { statements = 0.99 }`        | a fully covered file exits 0; beside passing line and function thresholds, `statements` does not fail a half-covered file                                   |
| `coverageDir = "./reports/cov"`                    | `lcov.info` is written there, not under `coverage/`                                                                                                         |
| `coverageSkipTestFiles = true`                     | the text table omits the `cover.test.ts` cell and still lists `lib.ts`                                                                                      |
| `coveragePathIgnorePatterns = ["lib.ts"]`          | `lib.ts` leaves the table and a `0.9` threshold then exits 0                                                                                                |
| `coverageIgnoreSourcemaps = true`                  | the uncovered range changes from `6-8` at 50% lines to `6-7` at 66.67% lines                                                                                |
| `coverage = false`                                 | `bun test --coverage` and `--coverage-reporter=text` do not print the table or write `coverage/lcov.info`; without that line, `--coverage` prints the table |
| `environment = "happy-dom"`                        | with the package absent, the file still runs and exits 0                                                                                                    |
| `smol = true` and `bun test --smol`                | the suite exits 0; after a 12.8 MiB allocation and `Bun.gc(true)`, `heapSize`, `heapCapacity`, and `objectCount` match a run without `smol`                 |

The rows after `.env.test` were re-measured on 2026-12-04. A command-line flag does not always
override `bunfig.toml`: `coverage = false` wins over `bun test --coverage`, and `--retry` does not
change a bunfig `retry` value. LCOV line accounting and snapshot `--update-snapshots --bail=1`
safety stay in the coverage-accuracy section below. Not re-measured here: a real jsdom or happy-dom
install, `globals = "vitest"`, `reactCompiler`, `unstubEnvs` / `unstubGlobals` (`vi` has neither
method), `exact`, and `prefer`.

<!-- bun-behavior: bun-test-runtime -->

## Test runtime integration (measured 2026-11-18)

Measured with throwaway suites (`tests/bun_test_runtime.test.ts`):

| Behavior                                | Measured                                                                                                                     |
| :-------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV` default                      | `"test"`; an explicit `NODE_ENV=development` wins                                                                            |
| `TZ` default                            | UTC (`getTimezoneOffset() === 0`); `TZ=America/New_York` wins                                                                |
| `import.meta.env`                       | passes through `process.env` (`NODE_ENV`, `MODE` when set); `DEV`, `PROD`, `SSR` and `BASE_URL` are **undefined** on the pin |
| per-test timeout `0`                    | disables `--timeout=10`; a 50 ms test passes                                                                                 |
| unhandled error/rejection between tests | exit 1 with `Unhandled error between tests`; the probe ran 0 tests, not the file's tests                                     |
| top-level throw                         | the file fails to load and reports `0 pass`                                                                                  |
| globals                                 | `test`, `describe`, `expect`, `jest`, `vi` are available without imports                                                     |
| `console.timeStamp`                     | **defined** (a function) on the pin, despite the docs saying tests omit it                                                   |
| `--define "process.env.X='v'"`          | the constant is substituted in the test file                                                                                 |

Drift: the live runtime docs describe Vite-style `import.meta.env` variables and an undefined
`console.timeStamp`; the 1.4.5 pin (and 1.4.4 before it) does neither. The unsettled top-level await guard was
not encoded: a probe with `await new Promise(() => {})` did not exit within 120 s, so there is no
bounded failure to assert. Timers, watch/hot mode, signal handling, and the `vitest` unhandled-error
listener difference are also not re-measured here.

<!-- bun-behavior: bun-test-isolate -->

## `bun test --isolate` file isolation (measured 2026-11-23)

A file that sets `process.env.TZ` or leaves `monitorEventLoopDelay()` enabled must not affect the
next file. Measured on the 1.4.5 pin with two throwaway files: file A set
`TZ=Pacific/Kiritimati` and started a monitor without disabling it, file B asserted
`process.env.TZ === undefined` and that A's sentinel file existed.

| Invocation                                     | Measured                                  |
| :--------------------------------------------- | :---------------------------------------- |
| `bun test --isolate 01-a.test.ts 02-b.test.ts` | 2 pass, exit 0, no hang                   |
| `bun test 01-a.test.ts 02-b.test.ts` (no flag) | 2 pass; the leak is also gone on this pin |

Only the documented `--isolate` run is pinned: the repo runs `bun test --parallel`, which implies
`--isolate`, so a regression would leak state between unrelated suites. `tests/bun_test_isolation.test.ts`
owns the row.

<!-- bun-behavior: bun-test-worker-id -->

## `BUN_TEST_WORKER_ID` (measured 2026-12-04)

Contract test: `tests/bun_test_worker_id_contract.test.ts`.

| Invocation on the 1.4.5 pin                            | Measured                                                                                                                                |
| :----------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------- |
| clean `bun test a.test.ts b.test.ts` (no `--parallel`) | all four of `BUN_TEST_WORKER_ID`, `JEST_WORKER_ID`, `VITEST_POOL_ID`, `VITEST_WORKER_ID` unset; both files in the `bun test` process    |
| no `--parallel`, parent sets all four to `99`          | inherited unchanged (`app_test_99`)                                                                                                     |
| `--parallel=1`                                         | `BUN_TEST_WORKER_ID=1`, `JEST_WORKER_ID=1`; no Vitest ids; still the `bun test` process (no overlap)                                    |
| one file under `--parallel=4`                          | stays in the `bun test` process as worker 1                                                                                             |
| `--parallel=2`, two overlapping files                  | worker slots 1 and 2 in child processes (`ppid` = `bun test` pid); `JEST_WORKER_ID` mirrors `BUN_TEST_WORKER_ID`; Vitest ids stay unset |
| `--shard=1/2` + `--parallel=2` (and `2/2`)             | each shard numbers its workers 1..2 again; `BUN_TEST_SHARD` is not set by `--shard`                                                     |
| `--parallel=2` with inherited Vitest ids               | Bun ids are overwritten (1, 2); inherited `VITEST_POOL_ID` / `VITEST_WORKER_ID` are kept                                                |

<!-- bun-behavior: publish-recursive -->

## `bun publish --recursive` (measured 2026-11-18)

The [bun-v1.4.4 release](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4) adds
workspace publishing. Measured against a local mock registry (`tests/bun_publish_recursive.test.ts`,
no network, fake bearer token):

| Claim                                         | Measured                                                              |
| :-------------------------------------------- | :-------------------------------------------------------------------- |
| `--recursive` publishes workspace packages    | public packages uploaded; `private: true` skipped                     |
| `--filter <pattern>` narrows the set          | only matching package names uploaded                                  |
| Versions already on the registry are skipped  | a second run exits 0 and uploads nothing                              |
| Prepack lifecycle markers at the first upload | Linux: both markers; macOS 1.4.5: no markers (re-measured 2026-12-12) |

- Re-running after a failure is safe for the same reason: already-published versions are skipped,
  while the remaining ones are retried.
- In this repo the only publishable workspace is `@sportsdesk-ops/contracts` (`private` unset,
  `publishConfig.access=public`); the other seven manifests are private and are skipped by
  `--recursive`. Publishing needs registry auth — without an `.npmrc`/`NPM_TOKEN` the command exits
  1 with `missing authentication`.
- The restored mock registry test starts a loopback `Bun.serve`, spawns the real CLI asynchronously,
  and records `PUT` order. Its lifecycle assertion follows `tests/bun_pm_pack_contract.test.ts`:
  Linux runs prepack; macOS 1.4.5 does not. Marker ordering therefore does not prove pack ordering
  on macOS. No external registry is contacted.

<!-- bun-behavior: link-paths -->

## `link:` paths (measured 2026-11-18)

The [bun-v1.4.4 release](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4) makes
`link:` accept a path. Measured in a fixture whose `package.json` declares
`"linked": "link:./vendor/linked"`: `bun install` creates
`node_modules/linked -> ../vendor/linked` (a real symlink; `bun link` is not required first).
The path is relative to the `package.json` that declares it. `tests/bun_pm_behaviors.test.ts`
re-measures the symlink target.

<!-- bun-behavior: bunx-cwd-env-file -->

## `bunx --cwd` and `--env-file` (measured 2026-11-18)

The same release adds the package-manager `--env-file` and `bunx` flags. Measured with a local
`node_modules/.bin/probe-cli` shim, invoked from a different working directory:

```
bunx --cwd <fixture> --env-file <fixture>/ci.env probe-cli
→ {"cwd":"<fixture>","token":"abc123"}
```

So both flags reach the executed tool (`process.cwd()` and the loaded variable), not just the
installer. `tests/bunx_flags.test.ts` re-measures it without the network.

<!-- bun-behavior: bunx-minimum-release-age -->

## `bunx --minimum-release-age` (measured 2026-11-18)

Measured against a mock registry whose only version is brand new:

```
bunx --minimum-release-age 3600 age-probe
→ error: Package "age-probe" with tag "latest" not found
  (all versions blocked by minimum-release-age: 3600 seconds), exit 1
bunx --minimum-release-age 0 age-probe
→ runs the bin, exit 0
```

So the flag applies to packages `bunx` downloads, not just `bun install` resolution.
`tests/bunx_download_flags.test.ts` owns both rows.

<!-- bun-behavior: bunx-trust -->

## `bunx --trust` (measured 2026-11-21)

Measured with a package (`trust-probe`) whose `postinstall` writes a marker file: without `--trust`
the bin still runs but the marker is absent; with `--trust` the marker is written. The release
note's dependency claim is measured too: `trust-probe` depends on `trust-dep`, whose own
`postinstall` writes a second marker, and `--trust` runs both scripts while a plain `bunx` runs
neither. `tests/bunx_download_flags.test.ts` owns all four runs.

## Named `bun` exports: `s3`, `$`, and `sql` (measured 2026-11-20)

Declared in `bun-types@1.4.4` (`s3.d.ts`, `shell.d.ts`, and `sql.d.ts` pinned above); the
offline/in-memory contracts below were re-measured on `2026-11-20` on the local Bun binary
(`1.4.5`). Each named export from `"bun"` is identical by reference to the corresponding `Bun.*`
property (`s3 === Bun.s3`, `S3Client === Bun.S3Client`, `$ === Bun.$`, `sql === Bun.sql`,
`SQL === Bun.SQL`).

| Export            | Underlying Primitive                           | Primary Use                                                                 | Bun Env / Config Source                                                             | Repo Adapter / Policy                                                                                                                                                                                                  |
| :---------------- | :--------------------------------------------- | :-------------------------------------------------------------------------- | :---------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `s3` / `S3Client` | Default `Bun.s3` (`S3Client`) / `Bun.S3Client` | S3 / Cloudflare R2 object read, write, presign, stat                        | `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `S3_ENDPOINT` (or `AWS_*`) | [`lib/r2_s3_client.ts`](../lib/r2_s3_client.ts) (`R2S3Client`)                                                                                                                                                         |
| `$`               | `Bun.$`                                        | Cross-platform shell scripting with auto-escaped interpolation & streaming  | Inherits `process.env`; override via `.env({...})` / `.cwd(...)`                    | Tooling-only (`scripts/`, `bin/`, e.g. [`scripts/compute_dump_lag.ts`](../scripts/compute_dump_lag.ts)); argv-only `Bun.spawn` for credentials ([`lib/f402_credentials_policy.ts`](../lib/f402_credentials_policy.ts)) |
| `sql` / `SQL`     | Default `Bun.sql` (`SQL`) / `Bun.SQL`          | Native PostgreSQL, MySQL, and SQLite client with automatic parameterization | `DATABASE_URL` / `POSTGRES_URL` (or `new SQL(url)`)                                 | [`lib/db.ts`](../lib/db.ts) (PostgreSQL TLS/pool) & [`bin/sql-query.ts`](../bin/sql-query.ts) (read-only inspector)                                                                                                    |

<!-- bun-behavior: deprecated-packages -->

## Deprecated packages (measured 2026-11-18)

Measured against a mock registry that serves a deprecated `1.0.0` and a clean `1.0.1`:

| Invocation                                | Result                                                                     |
| :---------------------------------------- | :------------------------------------------------------------------------- |
| `bun add dep-probe@1.0.0`                 | warns once: `warn: deprecated dep-probe@1.0.0: use 1.0.1`; records `1.0.0` |
| `bun add dep-probe` (deprecated `latest`) | resolves `^1.0.1` — the deprecated latest is skipped                       |

The release notes also say `--verbose` lists transitive deprecations and that versions already in
`bun.lock` do not change until `bun update`; those two are not re-measured here.
`tests/bun_deprecated_add.test.ts` owns the measured rows.

<!-- bun-behavior: package-extensions -->

## `packageExtensions` (measured 2026-11-18)

The repo's existing contract test resolves an undeclared import under `--linker=isolated` by
declaring it in the root `packageExtensions` block (`tests/bun_pm_behaviors.test.ts`,
"packageExtensions resolves an undeclared import under isolated installs"). The block uses the
pnpm/Yarn format; the release notes add that Bun copies it across when migrating a
`pnpm-lock.yaml` or `yarn.lock` (not re-measured here).

<!-- bun-behavior: minimum-release-age -->

## `minimumReleaseAge` units and exclusions (measured 2026-11-18)

`tests/bun_pm_behaviors.test.ts` accepts the unit forms and the exclusions flag on the pinned
runtime (`--minimum-release-age`, `--minimum-release-age-excludes`), including a plain number
interpreted as seconds. The per-version exclusion (`typescript@5.9.3`) and the "security fix
today, rest of the package waits" semantics are release-note statements, not re-measured here.

<!-- bun-behavior: bun-shell-builtins -->

## Bun Shell builtins: `seq`, `echo`, `[[ ]]` and `$()` error paths (measured 2026-12-04)

Contract test: `tests/bun_shell_builtins.test.ts`. The fixes landed upstream in Bun 1.3.10; the pin
is 1.4.5, so this asserts the pin and not the fix version.

- **`seq`:** `inf` / `nan` operands fail instead of hanging; `seq -w` with no operands reports a
  usage error.
- **`[[ ]]` file tests:** an empty operand exits 1 instead of panicking.
- **`echo`:** backslash escapes are literal by default; `-e` enables them and `-E` disables them;
  combined flags (`-ne`, `-en`, `-nE`) parse; the documented escapes resolve under `-e`.
- **`$(...)` failures:** a failing builtin inside a command substitution does not take the
  interpreter down.
- **Interpolation markers:** no `__bunstr_N` marker reaches stdout when a spaced value is
  followed by multi-byte text.

## `Bun.file`, `Bun.write`, `BunFile`, and `FileSink` (measured 2026-12-14)

Contract test: `tests/bun_file_io_contract.test.ts` (matching results on `1.4.5+a7733435c`
and direct `1.4.6-canary.1` `e13b16bc7`).

- **Prototype surface:** `BunFile` exposes `19` members (beyond `text`/`stream`/`arrayBuffer`/
  `json`/`bytes`/`writer`/`exists`/`delete`: `formData`, `image`, `lastModified`, `name`,
  `slice`, `stat`, `unlink`, `write`, `size`, `type`, `constructor`); `FileSink` exposes `10`
  (adds `_getFd`, `close`, `sinkId`). `Bun.stdin`, `Bun.stdout`, and `Bun.stderr` all report
  `size: Infinity`, `type: "application/octet-stream"`, and `name: undefined`.
- **Missing files, directories & `Bun.write`:** missing files report `size: 0` with
  extension-inferred `type` and reject `.delete()` with `ENOENT`; directories report
  `stat().isDirectory() === true` and reject `.text()` / `Bun.write()` with `EISDIR`.
  `Bun.write` accepts `SharedArrayBuffer`, `URL("file://...")`, `BunFile`, `Response`, and
  `fd`, creates parent dirs unless `{ createPath: false }` (`ENOENT`), and truncates on
  overwrite. `BunFile.bytes()` returns an independent copy; `BunFile.formData()` throws
  `"Invalid encoding"` without a `boundary=` on the MIME type.
- **Measured traps (both `1.4.5+a7733435c` and `1.4.6-canary.1`):**
  - `BunFile.slice(-3)` returns `""` (whereas `new Blob(["0123456789"]).slice(-3)` returns
    `"789"`). `slice(0, 2, "text/plain").type` returns `"text/plain;charset=utf-8"` on `1.4.5`
    vs `"text/plain"` on `1.4.6-canary.1`.
  - Calling `file.exists()` or reading `file.lastModified` **before** `await file.unlink()`
    causes `await file.exists()` on that same `BunFile` handle to return stale `true` after
    deletion (fresh `Bun.file(path).exists()` and `fs.existsSync(path)` both return `false`).
  - `Bun.write(fd, "hello-fd")` works at runtime (despite `bun-types@1.4.5` omitting `number`
    on `Bun.write`'s destination overload) and leaves the shared kernel offset at EOF, so an
    immediate `Bun.file(fd).text()` returns `""` (a fresh reader fd returns `"hello-fd"`).
  - `FileSink.end()` returns bytes flushed by `end()` itself (`0` after `flush()`).
  - `FileSink.end(new Error("abort"))` does not throw or reject and still flushes all buffered
    bytes to disk (`7` B).
  - `FileSink.write()` after `await sink.end()` returns boolean `true` (not a `number`) and
    silently drops the bytes. `sinkId` and `_getFd()` exist at runtime without `FileSink` TS
    declarations.
  - **Data-loss trap (`1.4.5` & `1.4.6-canary.1`):** `Bun.write(Bun.file(p), Bun.file(p))`
    resolves to the original byte length (`14`) while truncating `p` to `""`. The same wipe
    happens through **hardlinks**, **symlinks**, and **macOS APFS case-insensitive aliases**
    (`realpathSync` misses hardlinks; `scripts/stage_dist.ts` exports `isSameFileInode()`
    using `statSync(..., { bigint: true })` `dev`/`ino` equality, reused by
    `scripts/generate_pipeline_reference_images.ts`).
  - **Docs contradictions:** default MIME for extensionless/unknown paths is
    `"application/octet-stream"` (not `"text/plain;charset=utf-8"`), and binary overrides like
    `{ type: "image/png" }` do not append `;charset=utf-8`; `Bun.write(Bun.stdin, "x")`
    succeeds (`1`) on a tty/writable fd `0` despite docs calling `Bun.stdin` readonly.
  - `FileSink.writer({ highWaterMark: 8 })` did not synchronously flush to disk upon exceeding
    8 bytes (still `0` B until `end()`); `unref()` lets the process exit `0` while flushing
    buffered bytes (`"hi"`). `Bun.file(p).writer()` overwrites from offset `0` **without
    truncating** longer existing files (fixed in `lib/f402_hierarchy_redact_log.ts` via
    `writeFileSync(path, "")`). Consumed `Response` rejects with `"Body already used"`; `204`
    writes `0` B.

---

    1364 docs/bun-upstream-reference.md

<!-- bun-behavior: console-api -->

## MDN Console API on Bun 1.4.5 (measured 2026-12-15)

Contract test: `tests/bun_console_contract.test.ts` (MDN source:
<https://developer.mozilla.org/en-US/docs/Web/API/console>, fetched 2026-12-15).

- **Surface:** MDN lists 24 instance methods; 22 are functions on the pin. `console.context` and
  `console.exception` (MDN: alias of `error`) are `undefined`. Bun adds `Console`, `record`,
  `recordEnd`, `screenshot`, `takeHeapSnapshot` and `write`. `globalThis.console === console` in
  both module scope and an inner function scope.
- **Streams:** `log` / `info` / `debug` write to **stdout**; `warn` / `error` write to **stderr**.
  `time` / `timeLog` / `timeEnd` also write to **stderr** as `[<elapsed>ms] <label>` (not the
  browser's `label: <elapsed> ms`), with extra arguments appended after the label.
- **`assert`:** silent when truthy; when falsy prints the message and the inspected extra argument
  to stderr and exits 0. With no message it prints `Assertion failed`; an explicit message gets no
  browser-style `Assertion failed:` prefix. `console.assert(false, "n=%d", 7)` formats to `n=7`.
- **`count` / `countReset`:** `label: N` lines to stdout; reset restarts at 1; no-argument
  `console.count()` uses the `default` label.
- **`group` / `groupEnd`:** the heading is printed and the body is indented by two spaces.
  **Measured nuance:** `groupCollapsed` prints its heading but does **not** indent the body (a
  browser devtools collapsed group stays indented until expanded).
- **`trace`:** label line then `at …` stack frames on stdout. **`table`:** box-drawing grid with
  an index column (`│`, `─`). **`dir` / `dirxml`:** the inspected object (no XML rendering here).
- **`clear`, `timeStamp`, `profile`, `profileEnd`:** silent and exit 0 when stdout is not a TTY
  and no inspector is attached.
- **Formatting directives (MDN "String substitution and formatting"):** `%s`, `%d` / `%i`
  (integer truncation), `%f`, `%o` / `%O` (inspected object); Bun also supports `%j` (JSON). `%c`
  consumes the CSS argument and prints the rest unstyled when piped. Extra arguments are appended
  after the formatted text; missing arguments leave the directive literal; **`%%` stays literal**
  (Node `util.format` turns it into `%`).
- **Defaults & nesting:** `console.count()` / `console.time()` / `console.timeEnd()` use the label
  `default`; `timeEnd("unknown")` is silent. Each `console.group` level adds two spaces;
  `console.group()` without a label prints no heading; a nested `groupCollapsed` heading uses the
  current indent but its body gets no extra indent. **`console.table` bypasses the group indent**
  (1.4.5): the heading prints but the table grid still starts at column 0.
- **`console.table`:** `console.table(rows, ["a"])` restricts columns; a plain object prints a
  `Values` column. `new Map(...).entries()` on 1.4.5 renders plain 0/1 columns (Bun main's test
  expects the newer `(iteration index)` / `Values` layout); `new Set(...).values()` → `Values`; a
  non-array second argument throws `TypeError` ("properties" argument must be an instance of
  Array); a generator is consumed once; getters and `[Bun.inspect.custom]` cells are called once.
- **`Console` identity & internals (Bun's test/js/node/console):** global `console instanceof
require("node:console").Console`; `console._stdout` / `_stderr` are own, writable,
  non-enumerable, configurable aliases of `process.stdout` / `process.stderr`.
- **`console.dir` depth:** accepts BigInt (`7n` renders like `7`); a negative depth is tolerated
  (`[Object ...]`) whereas `Bun.inspect` throws `TypeError`. 1000-element arrays print
  `... 900 more items`. `console.timeEnd("")` prints `[0.00ms]` with no label space.
- **1.4.5 trap (Bun's Console#table object-cell test is newer than the pin):** the global
  `console.table` renders object cells (`{ x: 1 }`), but
  `new (require("node:console").Console)(...).table([{ a: { x: 1 } }])` throws
  `TypeError: undefined is not a function`. Recursive logging from a getter (a `Map` subclass
  whose `size` getter logs) terminates.

## Upstream doc commit pins

| Pin                                                                                                                      | Tree                               | Use                                                                       |
| :----------------------------------------------------------------------------------------------------------------------- | :--------------------------------- | :------------------------------------------------------------------------ |
| [`a7733435`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/docs/README.md)                | `oven-sh/bun/docs` at `bun-v1.4.5` | Baseline runtime docs for the pinned binary                               |
| [`6cdb3835`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/docs/project/contributing.mdx) | `docs#contributing`                | MDX voice (same audited commit; tag `6cdb3835` is historical metadata)    |
| [`6a380492`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/docs/snippets)                 | `docs/snippets`                    | `guides.jsx` (guide index), `cli/*.mdx` (CLI flag blocks)                 |
| [`b6e7b9cd`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/docs/runtime/s3.mdx)           | `docs/runtime/s3.mdx`              | `Bun.S3Client`, `S3File`, `new Response(s3file)` 302 redirect, `ERR_S3_*` |

The first row's previous label (`38afee6c`, `bun-v1.4.4`) is retired. Its blob URL was already the 1.4.5 pin. The rows under it keep a short historical tag in the label and point the blob at that same audited commit.

## Related runbooks in this repo

- Package manager policy: [`runbooks/bun-pm-policy.md`](./runbooks/bun-pm-policy.md)
- Generated `Bun.*` shape catalog: `bun scripts/bun_shape_contracts.ts --write` renders the gitignored `runbooks/bun_shape_contracts_runbook.md`
- Server & WebView runtime shapes: [`runbooks/bun_server_runtime_shapes_runbook.md`](./runbooks/bun_server_runtime_shapes_runbook.md)
- Eval one-liner pitfalls: [`bun-eval-pitfalls.md`](./bun-eval-pitfalls.md)

## Hardened `Bun.*` refusals confirmed in v1.4.4 (2026-10-22)

The v1.4.4 Bun APIs changelog confirms the refusal behaviour the Pass-2 sweep targeted. The
runtime floor is `>=1.4.4`; [`tests/bun_v144_hardened_surfaces.test.ts`](../tests/bun_v144_hardened_surfaces.test.ts)
and [`tests/bun_runtime_contracts.test.ts`](../tests/bun_runtime_contracts.test.ts) pin it.

| Surface                                                  | Confirmed v1.4.4 behaviour                                                                                                                                    | Refusal class   | Contract                                                                            |
| :------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------- | :---------------------------------------------------------------------------------- |
| `Bun.hash` / `crypto.hash` / `Bun.SHA*` / `CryptoHasher` | `Bun.file()`, S3 file and build-output blobs now throw; `null`, `undefined` and the no-argument call throw instead of hashing `""` / `"undefined"` / `"null"` | `TypeError`     | `bun_v144_hardened_surfaces`, `bun_runtime_contracts`                               |
| `Bun.indexOfLine`                                        | Non-buffer first argument throws                                                                                                                              | `TypeError`     | [`bun_index_of_line.test.ts`](../tests/bun_index_of_line.test.ts)                   |
| `Bun.Glob.match`                                         | `**` inside `{...}` matches recursively; patterns with >10 brace groups or nesting depth now work (the old silent `false` threshold was 10/10)                | —               | `bun_v144_hardened_surfaces`                                                        |
| `Glob.scan` / `scanSync`                                 | Truthy non-`true` options are honoured: `{ dot: 1 }` includes dotfiles, `{ onlyFiles: 1 }` lists files only                                                   | —               | `bun_v144_hardened_surfaces`                                                        |
| `gzipSync` / `deflateSync`                               | `memLevel` (1..9) and `strategy` (0..4) are honoured; out-of-range values throw                                                                               | `RangeError`    | [`bun_compression_contract.test.ts`](../tests/bun_compression_contract.test.ts)     |
| `dns.prefetch`                                           | A `NaN` port throws                                                                                                                                           | `RangeError`    | [`bun_dns.test.ts`](../tests/bun_dns.test.ts)                                       |
| `Bun.CSRF.generate` / `verify`                           | `expiresIn: NaN` / `maxAge: NaN` throw; `generate(undefined, options)` keeps the default secret                                                               | `RangeError`    | [`bun_v144_hardened_surfaces.test.ts`](../tests/bun_v144_hardened_surfaces.test.ts) |
| `Bun.$.escape`                                           | Non-string arguments are coerced: `null` → `"null"`, `true` → `"true"`, boxed strings → contents                                                              | string coercion | `bun_v144_hardened_surfaces`                                                        |
| `Bun.TOML.parse` / `Bun.YAML.parse`                      | Unhydrated `Bun.file()`/S3 file handles throw instead of returning `{}`/`null`                                                                                | `TypeError`     | `bun_runtime_contracts`                                                             |

### Refusal taxonomy

Do not collapse these into one class:

- **`TypeError`** — the argument is the wrong type (hash inputs, parser inputs, `indexOfLine`).
- **`RangeError`** — the type is acceptable but the value is out of range or `NaN` (CSRF options, DNS port, compression levels).
- **String coercion** — `$.escape` guarantees the output is a string; it does **not** validate the input. `$.escape(null)` returns `"null"`, a valid shell token for the wrong value. Validate types first; credentials remain argv-only (`Bun.spawn([argv…])`). The audit emits this taxonomy as `errorClass` on each finding.
- **`SyntaxError`** — JSON5 invalid-input fixes (e.g. `"1\0 2"`, escaped-colon keys) are parser errors, not refusals. `Bun.JSONL.parseChunk().error` is also a `SyntaxError`.
- **`SystemError`** — a failed system call (`errno`, `code`, `path`, `syscall`); an I/O failure, not a refusal. Never let `errorMode: "skip"` swallow it; rethrow it unchanged so its metadata survives.

### Stored-evidence sweeps

Two pre-1.4.4 shapes can poison evidence recorded through the old behaviour:

1. **Blob-input hashes.** A pre-fix blob/S3/build-output hash is the empty-input digest (SHA-256
   `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`; `Bun.hash("")` for the
   no-argument form). Re-derive any stored artifact/evidence hash that matches those values; do
   not treat the digest as proof the blob was read.

   The current repo has three such references: the `getPending` response in
   `docs/evidence/captures/2026-10-31/getPending.post.json` (`bytes: 0`) and two 500 responses in
   `docs/evidence/captures/manifest.json` (`responseBytes: 0`). All three are legitimate empty
   bodies, not blob-handle laundering. The poisoned shape requires a nonzero or unknown byte
   count, or a producer that hashed a handle. Query the digest **and** the byte length; the digest
   alone is insufficient.

2. **Deep brace globs.** Pre-fix scans with more than 10 brace groups, or nesting deeper than 10,
   could miss matches silently. Regenerate machine-generated glob inventories and compare the
   result; the v1.4.4 matcher now handles them.

### Corrections to the earlier ledger

- `Bun.indexOfLine` has **two distinct fixes**: v1.4.3 fixed missed line breaks in invalid UTF-8;
  v1.4.4 added the non-buffer `TypeError`. Both are pinned; neither replaces the other.
- `Bun.JSONL.parseChunk` hardening is **not confirmed** in the v1.4.4 Bun APIs section. The
  blank-line/stray-delimiter behaviour exercised in `jsonl_stream_replay.test.ts` is measured on
  the pinned build, but no fix version is recorded. The API surface is documented; the hardening is not.
- CSRF default `expiresIn` (86,400,000 ms) and `$.escape` prose are doc-cited, not re-measured here.

## Reference symbol baseline (2026-11-18)

[`tests/fixtures/bun-reference-symbols.json`](../tests/fixtures/bun-reference-symbols.json) records the
`data-symbol` inventory from the bun.com reference page data for `bun`, `bun.$` and `node:crypto`
(observed 2026-11-18; runtime pin `Bun 1.4.4`). [`tests/bun_reference_symbols.test.ts`](../tests/bun_reference_symbols.test.ts)
checks every named `node:crypto` import and every `Bun.$` member access in the repo against it.

This is a deliberate one-time pin, not an MCP transport. `.props.json` is Next.js page data, not the
docs MCP protocol; the payloads (264 KB / 178 KB / 161 KB) are not committed and are not fetched in
CI. Refresh the fixture only when the docs surface changes.

The `bun.$` page documents `escape(input: string): string`; non-string coercion is measured runtime
behaviour, not a docs guarantee. Do not use it as an input validator.

## Fetch options that are not W3C

- `fetch(url, { timeout: ms })` is Bun's **idle** timeout, not a whole-request deadline. Use
  `AbortSignal.timeout(ms)` when the deadline must cover connection, headers and body.
- `fetch("s3://…", { s3: { accessKeyId, secretAccessKey } })` places credentials in source. Use
  the environment/secret manager or the repo S3 client; inline `s3` credentials are forbidden by
  the `BUN-FETCH-S3-INLINE-CREDENTIALS` audit rule, while `BUN-FETCH-TIMEOUT-IDLE` flags the
  idle-only timeout.

## When NOT to migrate to `Bun.JSONL` (2026-11-04 audit)

The repo uses `Bun.JSONL.parse()` / `Bun.JSONL.parseChunk()` by default on JSONL inputs. The six sites below intentionally keep hand-rolled per-line `JSON.parse` loops because they require semantics `Bun.JSONL` does not provide. The v1.4.4 Bun APIs section has no JSONL hardening entry; do not attribute the blank-line/stray-delimiter behaviour to a fix version.

| File:line                                        | Pattern                                     | Semantic `Bun.JSONL` does not provide                                                       |
| :----------------------------------------------- | :------------------------------------------ | :------------------------------------------------------------------------------------------ |
| `lib/execution_paper.ts:161`                     | per-line try/catch, skip malformed          | Ledger reads skip malformed lines; `parse()` stops at the first bad line and drops the rest |
| `lib/f402_bet_ticker_jsonl.ts:101` (zst/gz path) | per-line try/catch + `skippedLines` counter | Per-line skip count; `parseChunk` reports one aggregate `error`, not a per-row tally        |
| `scripts/live_positions_cron.ts:355`             | chunked streaming + per-line skip           | Crash-tolerant reader for a 16 MB chunked stream (writer may truncate mid-line on signal)   |
| `scripts/audit_tool_calls.ts:109`                | per-line try/catch                          | DSH session files can have bad **middle** lines, not just a partial trailing one            |
| `scripts/ingestion_replay_xml_golden_gate.ts:45` | strict parse + original-text passthrough    | Gate must throw on malformed; preserves the exact original line text when `xml` is absent   |
| `lib/stale_line_cohort.ts:256`                   | strict parse in a `catch` fallback          | Must throw on malformed input; `parse()` returns the parsed prefix silently                 |

## `Bun.$` — available, but argv-only for credentials (2026-11-04 audit)

[`Bun.$`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/shell.d.ts#L23) is pinned in [`bin/bun_surface.ts`](../bin/bun_surface.ts) and [`tests/bun_capabilities.test.ts`](../tests/bun_capabilities.test.ts), but [`lib/f402_credentials_policy.ts`](../lib/f402_credentials_policy.ts) enforces **argv-only (`Bun.spawn([argv…])`) for anything that touches a credential**:

| Scenario                                                              | Use                                                   | Why                                                                                             |
| :-------------------------------------------------------------------- | :---------------------------------------------------- | :---------------------------------------------------------------------------------------------- |
| Anything reading/writing a credential, API key, cookie, or session ID | `Bun.spawn([argv…], { env: buildMinimalSpawnEnv() })` | Argv array bypasses the shell parser; minimal env allowlist denies `LD_PRELOAD`-class injection |
| Static dev/test command with no untrusted interpolation               | `Bun.$\`…\`.text()`                                   | Safe only when no secrets or untrusted inputs are interpolated                                  |
| Production daemon reading stdout/stderr streams                       | `Bun.spawn(argv, { stdout: "pipe" })`                 | Explicit `proc.exited` / `proc.stdout` / `proc.stderr` lifecycle                                |

`Bun.$.escape()` guarantees a string, not a correct value: `$.escape(null)` is the valid shell
token `"null"`. Validate the type before escaping, and never use escape as a credential sanitizer.

## When to use `Bun.allocUnsafe` (and when NOT to) — 2026-11-04 audit

[`Bun.allocUnsafe(size)`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/bun.d.ts#L4954) returns an unzeroed `Uint8Array`. Every call site must guarantee that only written bytes are exposed to callers (pinned in [`tests/bun_capabilities.test.ts`](../tests/bun_capabilities.test.ts)):

| File:line                            | Fill pattern                                    | Why it is safe                                                                                  |
| :----------------------------------- | :---------------------------------------------- | :---------------------------------------------------------------------------------------------- |
| `lib/f402_bet_ticker_jsonl.ts:169`   | `handle.read(buffer, read, length - read, …)`   | `writtenUint8Prefix(buffer, read)` exposes only the written prefix                              |
| `scripts/live_positions_cron.ts:375` | `bytesRead = readSync(fd, buf, 0, len, offset)` | `decoder.decode(buf.subarray(0, bytesRead))` slices to `bytesRead`                              |
| `lib/gslive_tally_rollup.ts:432-679` | SoA `Uint8Array` columns                        | Only indices `0..groupCount-1` / `0..cellCount-1` are read after insert paths write every field |
