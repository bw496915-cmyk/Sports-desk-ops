# Bun docs & `bun-types` (upstream canonical index)

Canonical commit links for the pinned runtime (`Bun 1.4.5`, `a7733435cf40429e3b35c36072769df2052b80f1`) and its TypeScript declarations. Features first shipped in the [bun-v1.4.4](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4) release (and notes at bun.com/blog/bun-v1.4.4) are still cited below as historical provenance; the pin itself is 1.4.5. Do not hand-maintain symbol counts or API prose here — derive them from the binary and `bun-types` with `./bin/dx bun`, `./bin/dx bun --strict`, `bun run probe:bun`, and `bun scripts/bun_shape_contracts.ts --check`. `--types` is a slow compiler inventory, not that check.

## Runtime & `bun-types` SSOT

| Surface           | Canonical pin                                                                                                                                   | Local verification                                                                 |
| :---------------- | :---------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------- |
| Release tag       | [`bun-v1.4.5`](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5) (`2026-11-19`)                                                           | `package.json` `engines.bun` / `.bun-version`                                      |
| Release commit    | [`a7733435cf40429e3b35c36072769df2052b80f1`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/package.json)         | `Bun.revision` (`bun run probe:bun` vs `tests/bun_baseline.json`)                  |
| `bun-types` root  | [`packages/bun-types` @ `a7733435`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/index.d.ts) | `@types/bun@1.4.5` (`./bin/dx bun --strict`)                                       |
| Shape catalog     | [`docs/runbooks/bun_shape_contracts_runbook.md`](./runbooks/bun_shape_contracts_runbook.md)                                                     | `bun scripts/bun_shape_contracts.ts --check` (`tests/bun_shapes_coverage.test.ts`) |
| Docs MCP baseline | `bun.sh/docs/mcp` (scheme-less; transport endpoint, not a `bun-types` blob)                                                                     | `bun run bun:docs-mcp surfaces --check tests/bun_docs_surface_baseline.json`       |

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

### Declaration vs runtime drift (`./bin/dx bun`)

Do not hardcode member counts. `./bin/dx bun` reports the runtime surface and does not load the TypeScript compiler. It reads the installed `bun.d.ts` for `dns-resolve`. `./bin/dx bun --json` is that report as JSON. `./bin/dx bun --strict` exits 1 when `@types/bun` does not match `Bun.version`. `--types` remains a slow compiler inventory; it is not the check. The two drift IDs below are asserted in [`tests/bun_surface_cli.test.ts`](../tests/bun_surface_cli.test.ts). The `#L` fragments were carried onto the pinned commit and were not re-audited.

- **`dns-resolve`**: the installed [`dns` namespace](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/bun.d.ts#L2503) declares `lookup`, `prefetch`, and `getCacheStats`. On Bun 1.4.5 the own runtime functions that declaration omits are `getServers`, `lookupService`, `resolve`, `resolveAny`, `resolveCaa`, `resolveCname`, `resolveMx`, `resolveNaptr`, `resolveNs`, `resolvePtr`, `resolveSoa`, `resolveSrv`, `resolveTxt`, `reverse`, and `setServers`. `resolve4` and `resolve6` are not own functions. `types/bun_dns.d.ts` declares those 15 functions locally; `./bin/dx bun` still reads the installed declaration and reports the gap.
- **`websocket-global`**: [`WebSocket`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/bun.d.ts#L5178) and [`Worker`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/packages/bun-types/bun.d.ts#L714) are filed under the `bun` module page, but `Bun.WebSocket` and `Bun.Worker` are `undefined` at runtime — the constructors live on `globalThis`.

## `Bun.XML`, `bun x` and package catalogs (measured 2026-11-18)

Three Bun 1.4.4 surfaces that a `Bun.*` shape row cannot express on its own. Local claims were
read from the pinned tree; the release-note claims are external and dated, not re-measured here.
Each subsection below carries a `<!-- bun-behavior: <id> -->` marker, its contract test carries a
`// @bun-behavior: <id>` tag, and `lib/bun_release_behaviors.ts` derives the registry from both —
so this list is not maintained by hand.

<!-- bun-behavior: xml-parse -->

### `Bun.XML` — parse only; validate the tree yourself

| Surface               | Where                                           | What it does                                                                                                     |
| :-------------------- | :---------------------------------------------- | :--------------------------------------------------------------------------------------------------------------- |
| `Bun.XML.parse`       | `src/lib/xml_ingest_preflight.ts`               | HTML-on-200 rejection and entity-bomb classification, then the compact tree                                      |
| `XML.stringify`       | `packages/sportsdesk-ops/src/bin/xml-ingest.ts` | Serializes the hydrated SoA feed into the canonical `chunks/<sha256>.bin` XML                                    |
| `POST /api/parse-xml` | `services/sportsdesk_webview_server.ts`         | Parses one body with `Bun.XML.parse`; the daemon's 1 MiB `maxRequestBodySize` bounds it, and OpenAPI declares it |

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
- Re-measured on Bun 1.4.5 (2026-12-04), `tests/bun_xml_contract.test.ts`. `<paid/>` and
  `<paid></paid>` are both `""`. Hand-formatted text keeps its whitespace; whitespace that is
  only layout between elements is dropped. Values stay strings, and `\r\n` in text becomes `\n`.
  An undeclared entity with no DTD throws `Entity '…' is not declared`. A `SYSTEM` or `PUBLIC`
  external DTD is not fetched, so `&nbsp;` stays `&nbsp;`, unless `standalone="yes"`, which
  throws. `#FIXED` and enumeration mismatches are accepted. `version="1.1"` parses and `&#1;`
  is still rejected. `version="2.0"` throws `Unsupported XML version '2.0' (this is an XML 1.0 parser)`.
  A broken internal subset, an undeclared entity, and the amplification limit are `SyntaxError`s.
  A `SYSTEM` entity whose replacement is `file:///etc/passwd` stays the characters `&e;`.
  `tests/fixtures/bun-rss-channel.synthetic.xml` is the bun.com RSS shape: a repeated `item` is an
  array, one `atom:link` stays an object, `@xmlns:atom` is an ordinary attribute, `ttl` stays the
  string `"60"`, and `&#x27;` / `&amp;` / `&lt;&gt;` expand into the description text. It is a
  synthetic shape/entity fixture, not a feed snapshot: its v1.4.5 description is invented to carry
  those entities. The faithful dated snapshot is `tests/fixtures/bun-rss-channel.2026-12-06.xml`
  with a `.sha256` sidecar (182 items; v1.4.5 is the latest; its description is the security-release
  text). Layout whitespace
  survives in the tree and in `XML.stringify` of that tree; the compact object drops it. The
  default import and the named `rss` import both equal `Bun.XML.parse` of the file.
  `scripts/reconcile_bun_rss_versions.ts` joins the blog feed to release tags: GitHub releases are
  authoritative, versions normalize (`Bun 1.4` ↔ `bun-v1.4.0`), and releases without a version post
  are reported but tolerated (45 on 2026-12-06, including 1.0.35 / 1.1.12 / 1.1.15 / 1.1.20 / 1.1.24 /
  1.1.36). A blog version with no release, or a duplicate version, exits 1. Blog descriptions are
  prose and mutable — v1.4.5 was updated to the security-release text — so never use them as version
  identity; join on the link/tag. The committed 2026-12-06 pair is `bun-rss-channel.2026-12-06.xml`
  plus `bun-releases.2026-12-06.json` (the `{tag_name, published_at, prerelease}` projection of
  `gh api repos/oven-sh/bun/releases --paginate`); `tests/bun_rss_reconcile.test.ts` pins 182 items /
  211 version tags / 45 releases without posts / 0 blog-only. Refresh the feed and hash with
  `bun scripts/record_bun_rss_snapshot.ts --date YYYY-MM-DD` (it refuses to overwrite without
  `--force`).
  The translated suite at `a7733435` (`test/js/bun/xml/xml-test-suite.test.ts`) was run on this
  binary: 1,995 tests, 0 failures, 5,581 expects. That file's own scope is 927 must-reject plus
  752 must-accept (the page's 1,679) plus 316 cases whose verdict depends on processor class.
  It does not include 1 XML 1.1 case, 310 edition 1–4 cases, or 6 large `japanese/pr-xml-*`
  samples. Its canonical check drops comments and keeps processing instructions.

Two serialization traps, measured 2026-12-06 on 1.4.5 and 1.4.6-canary: a node's `children` must
be an array (the documented type's single `NodeInput`/`Comment`/`ProcessingInstruction` form throws
`XML.stringify: a node's children must be an array`; a lone scalar does too), and a node with
neither `attributes` nor `children` is read as a compact document (`{ name: "a" }` → `<name>a</name>`;
pass `attributes: null` or `children: null` for `<a/>`).
The `{ compact: false }` overload returns `{ name, attributes, children }` for every declared input:
string, `ArrayBuffer`, `SharedArrayBuffer`, `Blob`, `DataView`, and any `TypedArray` view. A view's
`byteOffset`/`byteLength` are honored whatever its element size, so a UTF-16LE `Uint16Array` decodes
correctly (measured 2026-12-06, 1.4.5 and 1.4.6-canary). `compact` must be a boolean
(`TypeError: The "compact" property must be of type boolean, got number`); unknown option keys are
ignored, and malformed input throws `SyntaxError` in both shapes.
Fixture validation can hand an R2 `arrayBuffer()` window (or a `Blob` from `get`) straight to
`Bun.XML.parse`: a `DataView`/`Uint8Array` with `byteOffset`/`byteLength` is parsed as-is, so no slice
and no string intermediate is needed on the validation side. That removes a copy, not a source of
truth: a parsed tree is not byte-stable, so snapshot gates still need the original bytes. The
two-point record across the canary boundary lives in `bench/snapshots/bun-xml-window-parse.json`
(`1.4.5+a7733435c` and `1.4.6-canary.1+fc61a737b`); the keys are the CLI's `--revision` output,
because `Bun.version` and `process.versions.bun` are `package_json_version` and drop the canary tag.
The contract test spawns `process.execPath --revision` once, asserts a recorded version, and skips an
unrecorded one, so a mismatch on a recorded pin is attributable rather than ambient. The snapshot
holds 14 probes — the window matrix, UTF-16 and `SharedArrayBuffer` trees, compact key order, CDATA
merge, attribute normalization, an empty PI, the compact-document and single-child traps, and the
strict-boolean and BOM-conflict errors — and `bun scripts/record_bun_xml_snapshot.ts` writes the
running build's entry, so adding a new pin is one command. Three tests guard the record itself: the
repo `.bun-version` must have an entry, every entry must carry the full probe shape, and every key
must be a CLI identity (never `Bun.version`).
<!-- bun-behavior: bun-x-catalog -->

### `bun x` — the bin catalogue

`bun x <bin>` resolves workspace bins declared in `packages/sportsdesk-ops/package.json`;
`./bin/dx scripts --bins` renders the full `bun x` ↔ `bun run` ↔ target catalog, and
`cli/README.md` carries the operator-facing table.

| `bun x`                    | `bun run`           | Target                          |
| :------------------------- | :------------------ | :------------------------------ |
| `bun x xml-parse`          | `bun run xml:parse` | `bin/xml-parse.ts`              |
| `bun x sportsdesk-catalog` | `bun run catalog`   | `cli/sportsdesk_catalog_cli.ts` |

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

## Environment variables and Bun Shell (measured 2026-12-06)

`tests/bun_environment_contract.test.ts` re-measures the `.env` page; `tests/bun_shell_contract.test.ts`
re-measures the shell rows below.

| Environment probe         | Measured                                                                                                                                                                                                                                                                                                                                                     |
| :------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| automatic order           | `.env` < `.env.<NODE_ENV>` < `.env.local` < `.env.<NODE_ENV>.local`; with `NODE_ENV` unset Bun behaves like `development`, and `NODE_ENV=test` skips `.env.local`                                                                                                                                                                                            |
| precedence                | a variable already in the shell environment wins over every `.env` file                                                                                                                                                                                                                                                                                      |
| `NODE_ENV` fallback       | any value other than `production` or `test` selects the development files; `.env.staging` is ignored, and an empty `NODE_ENV` behaves like unset                                                                                                                                                                                                             |
| `--env-file`              | replaces the default set (not additive); with repeated flags the later file wins                                                                                                                                                                                                                                                                             |
| `--no-env-file`           | disables defaults; an explicit `--env-file` still loads                                                                                                                                                                                                                                                                                                      |
| relative paths            | resolved against the directory after `--cwd`                                                                                                                                                                                                                                                                                                                 |
| non-files                 | a pipe (`--env-file=/dev/stdin`) and a FIFO are both read to EOF                                                                                                                                                                                                                                                                                             |
| quotes                    | single, double and backtick forms all expand `$VAR` (Bun expands inside single quotes too); `\$VAR` is literal; `${VAR}` works; an undefined `$VAR` becomes empty                                                                                                                                                                                            |
| file syntax               | a later `export NAME=…` line wins; `#` comments and surrounding whitespace are stripped; a quoted value can span lines                                                                                                                                                                                                                                       |
| aliases                   | `Bun.env` and `process.env` are the same object (assignment and `delete` are visible both ways); in scripts `import.meta.env` is also `process.env`, but under `bun test` 1.4.6-canary exposes a separate env object with Vite's `MODE: "test"`, `DEV: true`, `PROD: false`, `SSR: true`, `BASE_URL: "/"` (91 keys against 84), while 1.4.5 has no Vite keys |
| node mode                 | invoked through a `node` symlink, automatic `.env` loading is disabled                                                                                                                                                                                                                                                                                       |
| `bun install --env-file`  | loads the file; `.npmrc` `$VAR`/`${VAR}` substitution works (mock registry request), bunfig `[install.scopes]` `token = "$TOKEN"` sends `Authorization: Bearer …`, and a trusted dependency's postinstall sees the value. A bunfig `[install] registry` URL is not substituted: `$PORT`/`${PORT}` stay literal and fail as `InvalidURL`                      |
| registry precedence       | `BUN_CONFIG_REGISTRY` overrides bunfig/`.npmrc`; `--registry` overrides the environment. On this machine the global bunfig sets `[install] ignoreScripts = true`, so lifecycle scripts stay blocked unless the config is isolated                                                                                                                            |
| `bun test --parallel`     | workers reuse a value loaded from a piped `--env-file` (both files printed `PARVAR=from-pipe`)                                                                                                                                                                                                                                                               |
| programmatic assignment   | `process.env.X = 42`/`true`/`undefined`/`null` stores the strings `"42"`/`"true"`/`"undefined"`/`"null"`; a default `Bun.spawn` child keeps the launch snapshot and sees none of them, while `env: process.env` does                                                                                                                                         |
| empty values              | `EMPTY=` and a whitespace-only value are both the empty string                                                                                                                                                                                                                                                                                               |
| `bun run` / `bun test`    | both load `.env` automatically; a package script sees the file's variables                                                                                                                                                                                                                                                                                   |
| `BUN_OPTIONS`             | prepends arguments: `--env-file=.env.opt` and `--print` both took effect                                                                                                                                                                                                                                                                                     |
| bunfig `env = false`      | disables automatic loading; an explicit `--env-file` still loads                                                                                                                                                                                                                                                                                             |
| transpiler cache          | files over 4 KB create a `.pile` under `BUN_RUNTIME_TRANSPILER_CACHE_PATH`; identical content under another filename adds no second entry (content-addressed), `"0"` writes none, and files at or below 4 KB are not cached                                                                                                                                  |
| `bun --print process.env` | prints an inspected `ProcessEnv { … }` object, not the `KEY=value` lines the page shows                                                                                                                                                                                                                                                                      |
| worker threads            | a `Worker` started by a process using a piped `--env-file` sees the loaded values                                                                                                                                                                                                                                                                            |
| watch reload              | `--watch` with a piped `--env-file` prints the value on the first run and `undefined` after reload: the pipe is read once                                                                                                                                                                                                                                    |
| TypeScript                | interface merging (`declare module "bun" { interface Env { X: string } }`) makes both `process.env.X` and `Bun.env.X` `string`; `bun check` and `tsc` 7 both accept it                                                                                                                                                                                       |

The pinned page at `a7733435` has 15 configuration rows; the current page adds `NODE_USE_SYSTEM_CA`,
`BUN_CONFIG_HTTP_IDLE_TIMEOUT` and `BUN_CONFIG_CONNECT_ATTEMPT_DELAY_MS`. `--use-system-ca` and
`--use-openssl-ca` exist on both builds (the help text differs). `BUN_CONFIG_HTTP_IDLE_TIMEOUT=1`
did not fire against a server that never sent headers on 1.4.5 or 1.4.6-canary — the client
`AbortSignal.timeout(4000)` ended the request instead — so that row is ahead of both builds. The
other two rows were not measured. Not inspected: sourcemap content inside `.pile`; the security scanner path was not exercised.

| Shell probe     | Measured                                                                                                                                                                |
| :-------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| redirection     | `>`, `>>`, `2>`, `&>`, `2>&1` and `1>&2` all route as documented                                                                                                        |
| JS redirection  | `>` accepts `Buffer`/typed arrays and `Bun.file`; `<` accepts `Response`; the target buffer keeps its trailing NUL bytes after a short write                            |
| substitution    | `$(…)` inserts text; backticks stay literal (the page's note is correct)                                                                                                |
| output          | `.json()` parses stdout; `.blob()` size is byte-exact, but its `type` is `""`, not `text/plain` as the page's comment shows                                             |
| builtins        | `pwd`, `cd`, `which`, `true`, `false` work; a `cd` inside `cd … && pwd` persists for that command                                                                       |
| utilities       | `$.braces("echo {1,2,3}")` returns the three strings; `$.escape(…)` returns escaped text wrapped in double quotes (the quotes are content); `{ raw: … }` skips escaping |
| `.sh`           | `bun ./script.sh` executes through Bun Shell; a script's `$(pwd)` resolves the real path of a symlinked temp dir, while `.cwd(dir)` `pwd` echoes the path as given      |
| `bun exec`      | runs one string through Bun Shell (inline `FOO=… cmd`, redirection); `false` exits 1, `exit 7` exits 7, and bash-only `[[ … ]]` / `$(( … ))` fail with exit 1           |
| `bun run` shell | on POSIX it uses the system shell (`[[ … ]]` and `$(( … ))` work); the page's Windows claim that `bun run` scripts use Bun Shell was not testable here                  |

## Scopes and registries (measured 2026-12-06)

Measured with isolated HOME/XDG and local mock registries, so the operator's
`BUN_CONFIG_REGISTRY` and global bunfig cannot interfere.

| Probe                     | Measured                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| :------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| default registry          | `[install] registry` accepts a string, a `{ url, token }` object and `https://user:password@…` URL credentials; the object/URL credential wins over a `//host/` `.npmrc` line                                                                                                                                                                                                                                                                                        |
| scope keys                | `[install.scopes]` accepts both `"@test" = …` and `test = …`; the scoped registry is used for `@test/*`                                                                                                                                                                                                                                                                                                                                                              |
| scope credential env refs | `token = "$MISSING_TOKEN"`, `username = "$MISSING_USER"` and `password = "$MISSING_PASS"` warn with `registry <field> references unset variable $NAME, ignoring credential`; the whole credential is dropped, then `.npmrc` credentials for that registry are used if present                                                                                                                                                                                        |
| URL encoding              | credentials written in a URL are percent-decoded before sending: `u:p%40ss` → Basic `u:p@ss`, `u%40x:p` → Basic `u@x:p`; the `username`/`password`/`token` fields are sent as written                                                                                                                                                                                                                                                                                |
| precedence                | a credential configured beside the registry URL (bunfig `token`/URL userinfo, or `BUN_CONFIG_TOKEN` / `NPM_CONFIG_TOKEN`) beats a `//host/` `.npmrc` line                                                                                                                                                                                                                                                                                                            |
| scope URL credentials     | a scope string like `"@test" = "http://u:p@host/"` sends Basic `u:p`; `username`/`password` env refs expand (`$SUSER`/`$SPASS` → Basic `u2:p2`)                                                                                                                                                                                                                                                                                                                      |
| missing basic field       | a missing scope password warns and drops the whole credential, then uses `.npmrc` `username` + base64 `_password` for that host (Basic `nu:np`)                                                                                                                                                                                                                                                                                                                      |
| multiple scopes           | two scopes in one `[install.scopes]` route their packages to their own registries independently                                                                                                                                                                                                                                                                                                                                                                      |
| `publishConfig.registry`  | `bun publish` targets it, but over HTTP a matching `.npmrc` credential is not used (`missing authentication`, no request); over HTTPS the `//host/` line sends `Bearer`. Environment variables in that URL are not expanded                                                                                                                                                                                                                                          |
| tarball routing           | a same-origin tarball gets the registry's credentials; a cross-origin registry tarball over HTTP gets none even with a host line, and over HTTPS its own `//host/` line is sent. A **project-listed** tarball URL got no credential even with a matching HTTPS `//host/` line (the page's "as above" did not hold), and a tarball listed only by another package got none, including when a `@test` scope token was configured for its registry (no-scope-name rule) |

Not measured: `:443` normalization (port 443 was in use; `:80` was measured).

## `.npmrc` support (measured 2026-12-06)

`tests/bun_npmrc_contract.test.ts` runs isolated installs against in-process mock registries
(isolated HOME/XDG and cache, so a global `BUN_CONFIG_REGISTRY` cannot leak in).

| Probe                           | Measured                                                                                                                                                                                                                                                                                                                        |
| :------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| load order                      | user `.npmrc` < project `.npmrc` < `bunfig.toml` < `BUN_CONFIG_REGISTRY` < `--registry`; `NPM_CONFIG_USERCONFIG` replaces `~/.npmrc`, and a project `.npmrc` still beats it                                                                                                                                                     |
| substitution                    | `${NAME}` expands when set and stays literal when unset; `${NAME?}` becomes an empty value (the request then carries no `Authorization`)                                                                                                                                                                                        |
| parsing                         | an unquoted value ends at `#`; `\#` and `\;` keep the character; surrounding whitespace is trimmed                                                                                                                                                                                                                              |
| credentials                     | `_authToken` → `Bearer`; `_auth` → `Basic` as written; `username` + base64 `_password` → `Basic base64(user:password)`                                                                                                                                                                                                          |
| matching                        | credentials are looked up by dropping path segments: `/team/a/` → `/team/` → `/`                                                                                                                                                                                                                                                |
| precedence                      | `bunfig` `token`, `BUN_CONFIG_TOKEN` / `NPM_CONFIG_TOKEN` beat a `//host/` line; a matching `//host/` line replaces credentials embedded in a `.npmrc` `registry=` URL                                                                                                                                                          |
| scopes                          | `@scope:registry` wins for that scope; an empty scope registry falls back to the default                                                                                                                                                                                                                                        |
| options                         | `omit=dev` drops dev dependencies and `include=dev` restores them; `dry-run=true` leaves no `node_modules` or `bun.lock`; `node-linker=isolated` creates `node_modules/.bun` and symlinks; `cache=./relcache` is relative to the project `.npmrc`; `ignore-scripts` treats `true`/`1`/`True`/empty as on and `false`/`0` as off |
| `save-exact`                    | `bun add` wrote `^1.0.0` by default and with `save-exact=false`; `save-exact=true` wrote `1.0.0`                                                                                                                                                                                                                                |
| `link-workspace-packages`       | default/true symlinked the workspace package; false resolved the registry copy into `.bun/wsdep@1.0.0`, even when the workspace version did not satisfy the range; `bunfig` `install.linkWorkspacePackages=false` matched                                                                                                       |
| `cafile`                        | a self-signed HTTPS registry failed with `DEPTH_ZERO_SELF_SIGNED_CERT` without it, and installed with an absolute or `.npmrc`-relative `cafile`                                                                                                                                                                                 |
| inline `ca`                     | a certificate written into `.npmrc` (escaped `\n` or a quoted multiline value) was trusted; an invalid `ca` alone failed with `HTTPThread: the CA is invalid`, and with a valid `cafile` present the bad `ca` was ignored                                                                                                       |
| `disableManifest`               | an `.npmrc` `disableManifest=true` was ignored; `bunfig` `[install.cache] disableManifest = true` refetched metadata and installed `1.0.1`, while the default reused the cached manifest (zero requests, `1.0.0`) after the registry advertised `1.0.1`                                                                         |
| `NPM_CONFIG_IGNORE_SCRIPTS`     | `=1` skipped the trusted postinstall; `=0` ran it                                                                                                                                                                                                                                                                               |
| linker aliases                  | `node-linker=pnpm` / `install-strategy=linked` produced `.bun` + symlinks; `node-modules` / `hoisted` produced a flat `node_modules`                                                                                                                                                                                            |
| `public-hoist-pattern`          | under `node-linker=isolated`, `public-hoist-pattern=*depb*` exposed the transitive `depb` as a root `node_modules/depb` symlink; without it the root entry stayed absent                                                                                                                                                        |
| `hoist=false` / `hoist-pattern` | with registry packages under `node-linker=isolated`, the default `.bun/node_modules` held `depa`, `depc` and `deproot`, so an undeclared `depc` resolved. `hoist=false` emptied it and `require("depa")` failed `MODULE_NOT_FOUND`; `hoist-pattern=*depc*` hoisted only `depc` and the require succeeded                        |
| auto-install                    | `bun` auto-installed a missing import from the `.npmrc` default registry, sending its `//host/:_authToken` on both metadata and tarball; a scoped `@test:registry` plus token was also used. No project `node_modules` was created                                                                                              |
| `:80` normalization             | registry `http://127.0.0.1/` (no port) plus `//127.0.0.1:80/:_authToken=…` sent `Bearer` on metadata and tarball; `:443` was not testable because the port was in use                                                                                                                                                           |

Not measured: `:443` normalization (port 443 was in use; `:80` was measured).

## Global package cache (measured 2026-12-06)

Measured on a mock registry serving a packed tarball; installs used isolated HOME/XDG paths.

| Probe             | Measured                                                                                                                                                                                                                                            |
| :---------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| location          | `BUN_INSTALL_CACHE_DIR` wins; otherwise the observed default was `$XDG_CACHE_HOME/.bun/install/cache` (the page says `~/.bun/install/cache`). A set `BUN_INSTALL` also shifts the default; the sandbox could not write the operator's real cache    |
| directory name    | `name@version@@host__hash@@@1` plus a metadata `.npm` file. The page's `${name}@${version}` is only the prefix: the registry and a content hash follow. A prerelease/build suffix becomes a 16-hex hash (`1.0.0-beta.0` → `1.0.0-f904297ec5ea90bd`) |
| reuse             | after deleting `node_modules`, a second install made zero registry requests: the cached manifest and package satisfied it                                                                                                                           |
| `disableManifest` | `[install.cache] disableManifest = true` bypassed the cached manifest and installed the newly advertised `1.0.1`; the default reused the cached `1.0.0` with zero registry requests after the fixture advertised `1.0.1`                            |
| macOS copying     | the default backend gave different cache/node_modules inodes (`clonefile`); `--backend hardlink` gave the same inode; `--backend symlink` made `node_modules/<pkg>/<file>` a symlink into the cache                                                 |
| `cache=false`     | extracted under `node_modules/.cache/<same cache dir name>` and added no new global-cache entries                                                                                                                                                   |
| `file:` folders   | a source edit followed by `bun install` updated the installed copy (the page's reinstall-on-change rule)                                                                                                                                            |

Not measured: Linux/Windows hardlinks, `clonefile_each_dir` speed, cross-device
fallback, `--preserve-symlinks` in the runtime, and the default path when `XDG_CACHE_HOME` is unset.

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
- `scripts/bun-probe.sh` (P8) deliberately exercises the rejection and asserts the error
  text; do not "fix" that invocation.
- Evidence: `tests/bun_pm_behaviors.test.ts` covers unknown-flag rejection, `--immutable` against
  a dirty lockfile, the ignored `--network-timeout` value, `--env-file`, and the `--save-dev`
  dependency-group move.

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

`tests/bun_check_contract.test.ts` re-measures the rows in the two tables below and in the
2026-12-06 subsection, on whatever binary runs the test. `check:staged --no-follow-imports` filters
one-line diagnostics itself; that flag is not part of the re-measured rows.

| Surface                        | Re-measured                                                                                             | Consequence in this repo                                                                                   |
| :----------------------------- | :------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------- |
| `bun check <file…>`            | checks the named files and what they import; diagnostics from imported files are reported               | a staged-file check can fail on an unchanged import — the default for `check:staged`                       |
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

### Parity, counts and platform probes (measured 2026-12-06)

Measured on the 1.4.5 pin, macOS arm64 (M4) unless marked; `typescript@7.0.2` is npm's `latest`,
the version `process.versions.typescript` reports.

| Probe                                                   | Measured                                                                                                                                                                                                                                                                                                                                                                                    |
| :------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bun check` vs `tsc --noEmit -p .`, 15 option scenarios | identical diagnostics: `checkJs`, `resolveJsonModule`, `paths`, `verbatimModuleSyntax`, `noPropertyAccessFromIndexSignature`, `noUncheckedSideEffectImports`, `moduleSuffixes`, `allowImportingTsExtensions`, `isolatedModules`, `erasableSyntaxOnly`, `useUnknownInCatchVariables`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noImplicitThis`, and `allowUnreachableCode: false` |
| `bun check` vs `tsc` on this repo                       | the same 89 errors in the same order; 0.72 s against 5.20 s for `tsc`                                                                                                                                                                                                                                                                                                                       |
| `--threads=1` against `--threads=10`                    | byte-identical output, same order                                                                                                                                                                                                                                                                                                                                                           |
| "checked N files" with a `tsconfig.json`                | includes the bundled `lib.*.d.ts`: 2 source files report 84 files, while the same project without a tsconfig reports 2                                                                                                                                                                                                                                                                      |
| `--check index.html`                                    | checks the module(s) named by `<script src>` and reports their paths                                                                                                                                                                                                                                                                                                                        |
| `--check --conditions=custom`                           | resolves the `custom` export condition and reports errors from its `types` target                                                                                                                                                                                                                                                                                                           |
| `--watch --check` and `--hot --check`                   | re-check before each restart; only the entrypoint's import graph is watched, and editing `tsconfig.json` does not trigger a check                                                                                                                                                                                                                                                           |
| Windows 1.4.5 on `windows-latest`                       | forward-slash and backslash file arguments both resolve; exit codes and the empty-project failure match macOS                                                                                                                                                                                                                                                                               |
| Yarn PnP project                                        | unsupported: `TS2307` for a PnP-installed package; `nodeLinker: node-modules` resolves it                                                                                                                                                                                                                                                                                                   |

Canary-only rows (`Unknown flag` on 1.4.5; measured on 1.4.6-canary): `--no-follow-imports`,
`--aot`, `--explain`, and the slowest-files list from `--timing`.

| Canary probe                           | Measured                                                                                                         |
| :------------------------------------- | :--------------------------------------------------------------------------------------------------------------- |
| `--aot` with package TypeScript errors | one `TS100308` warning and exit 0; `--aot --all` lists them and exits 1                                          |
| `--aot` package `compilerOptions`      | the package is checked under its own options; a `strict` mismatch produces no warning                            |
| `--aot` package `.d.ts` errors         | not checked; plain `bun check` reports them only when `skipLibCheck` is false                                    |
| `--define`                             | prunes the removed code; `--define` without `--aot` errors                                                       |
| `--no-follow-imports`                  | named file's errors only; ambient errors in that file are still reported                                         |
| `--explain`                            | accepts `text`, `json`, `guards`, `guards-json`, `trim`, `allocations`, `forms`, `statistics`; `slow` is invalid |

On the 1.4.5 pin, `tests/bun_check_contract.test.ts` skips the tsc-parity and canary rows; they run
when the workspace `typescript` matches `process.versions.typescript` and the binary ships the
flags. (Encoded 2026-12-06: `--aot --all` lists package errors and exits 1; only the warning path
exits 0.)

Editor: the VS Code on this machine bundles TypeScript 6.0.3, which accepts all eight removed options
(`baseUrl`, `moduleResolution: node`, `target: es5`, `module: amd`, `downlevelIteration`, `outFile`,
`esModuleInterop: false`, `alwaysStrict: false`) that `bun check` rejects. The editor and the gate
disagree until the workspace TypeScript matches `process.versions.typescript`.

Historical, not re-measured, so not claimed for the 1.4.5 pin: an empty `@list` falling back to the
whole project, `bun compile`, `bun --check` on stdin, `--filter` / `--parallel` / `--sequential`
project pre-checks, and a per-page `tsconfig.json` for HTML entries.

<!-- bun-behavior: bun-subprocess -->

## `Bun.Subprocess` members (measured 2026-12-04)

The reference lists `[Symbol.asyncDispose]`, `disconnect`, `exitCode`, `exited`, `kill`, `killed`,
`pid`, `readable`, `ref`, `resourceUsage`, `send`, `signalCode`, `stderr`, `stdin`, `stdio`,
`stdout`, `terminal`, and `unref`. Measured on 1.4.5 with `tests/bun_subprocess_contract.test.ts`.

| Member                  | Measured                                                                                                                                                              |
| :---------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[Symbol.asyncDispose]` | returns after the process has been reaped; a running `sleep` ends with `signalCode` `"SIGTERM"`                                                                       |
| `disconnect`            | with no IPC channel, returns `undefined` and does not throw. After `disconnect()`, `send` throws                                                                      |
| `exitCode`              | `null` while running and after a signal. A normal exit stores that code                                                                                               |
| `exited`                | a `Promise`. A normal exit resolves to the code. `SIGTERM` resolves to `143` and `SIGKILL` to `137`, while `exitCode` stays `null`                                    |
| `kill`                  | returns `undefined`. `killed` is still `false` on the next line                                                                                                       |
| `killed`                | `false` while the process is running. `true` after every exit, including exit code `0`. It does not mean "this process was killed"                                    |
| `pid`                   | a number                                                                                                                                                              |
| `readable`              | the same object as `stdout`                                                                                                                                           |
| `ref`                   | returns `undefined`. Called after `unref()`, the parent waits for the child again                                                                                     |
| `resourceUsage`         | `undefined` until exit. Afterwards `cpuTime.user`, `cpuTime.system`, and `cpuTime.total` are bigint microseconds and `total` is the sum. `maxRSS` is a number         |
| `send`                  | with no IPC channel, throws `Subprocess.send() can only be used if an IPC channel is open.` With IPC, returns `true` and the child receives the message               |
| `signalCode`            | `null` for a normal exit. `"SIGTERM"` or `"SIGKILL"` after that signal reaps the process                                                                              |
| `stderr`                | `undefined` by default. A `ReadableStream` when `stderr` is `"pipe"`                                                                                                  |
| `stdin`                 | `undefined` by default. A `FileSink` when `stdin` is `"pipe"`                                                                                                         |
| `stdio`                 | `[null, null, null]` for the three standard streams, even when they are pipes. An extra `"pipe"` slot is a number, and a second read returns the same number          |
| `stdout`                | a `ReadableStream` by default                                                                                                                                         |
| `terminal`              | `undefined` unless the process was spawned with `terminal`. Then it is a `Terminal`, and `stdin`, `stdout`, `stderr`, and `readable` are `null`. The child sees a TTY |
| `unref`                 | returns `undefined`. The parent exits without waiting for the child                                                                                                   |

The prototype also has `connected` and `writable`, which that list does not show. `connected` is
`true` while an IPC channel is open. `writable` is the same object as `stdin`.
`Symbol.toStringTag` is `"Subprocess"`.

`Bun.spawnSync` exposes `resourceUsage` as an object, not a function. Passing `terminal` to
`spawnSync` throws `terminal option is only supported for Bun.spawn, not Bun.spawnSync`.

On macOS, `cgroup: "/no/such/cgroup"` is ignored and the child still runs. Linux was not
re-measured.

### `Bun.spawn` option semantics (measured 2026-12-06)

| Probe                                      | Measured                                                                                                                                                                                       |
| :----------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stdout`/`stderr` omitted or `undefined`   | a `ReadableStream` (pipe); `stdin` omitted or `undefined` is `undefined` (ignore)                                                                                                              |
| `stdout: new Uint8Array(…)`                | throws before the child starts: `TypeError: ArrayBufferView cannot be used for stdout/stderr yet`; `stderr` is the same                                                                        |
| pre-aborted `signal`                       | synchronous throw: `name` `AbortError`, message `The operation was aborted`, `cause` is `signal.reason`. Aborting after the call resolves `exited` with `143` / `SIGTERM` instead              |
| `env`                                      | launch-time snapshot: a runtime `process.env` mutation is invisible unless passed (`env: process.env`). `lib/spawn_sync_bounded.ts` now defaults to the current environment                    |
| `maxBuffer` overflow                       | the child is killed with `killSignal` (default `SIGTERM`): `exited` `143`, `exitCode` `null`, `killed` `true`; output is not truncated                                                         |
| `spawnSync` with `onExit` / `onDisconnect` | accepted and never delivered (0 calls)                                                                                                                                                         |
| callback arguments                         | `onExit(subprocess, exitCode, signalCode, null)` — four; `ipc(message, subprocess, null)` — three. The published signatures hide the trailing `null`                                           |
| IPC serialization                          | `"json"` round-trips with a real `node` child in both directions; `"advanced"` delivers to a Bun child but a `node` child silently receives nothing. Without `ipc`, `serialization` is ignored |
| `argv0`                                    | overrides the child's `argv[0]` (`fake-bun`)                                                                                                                                                   |
| `Bun.file`                                 | works as `stdin` and as `stdout` (writes the file)                                                                                                                                             |
| `socket-fd` at `stdio[3]`                  | returns a numeric fd (4 on macOS)                                                                                                                                                              |
| `uid`                                      | the current uid works; `uid: 0` as non-root throws `EPERM` from `posix_spawn`. macOS is POSIX; `ENOTSUP` is the non-POSIX path                                                                 |
| `terminal`                                 | not re-measured here: this sandbox refuses PTYs (`Failed to open PTY`). The PTY claims (null streams, `isTTY`) remain unverified by this test file                                             |
| `lazy`                                     | `pid` is a number, `stdin` is `undefined`, the child exits normally; deferred-spawn semantics were not measured                                                                                |
| `cmd`                                      | required, even though the published interface dumps omit it                                                                                                                                    |

`serialization: "json"` is the Node-compatible path; the "only compatible with other bun instances"
JSDoc applies to `"advanced"`.

<!-- bun-behavior: publish-recursive -->

## `bun publish --recursive` (measured 2026-11-18)

The [bun-v1.4.4 release](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4) adds
workspace publishing. Measured against a local mock registry (`tests/bun_publish_recursive.test.ts`,
no network, fake bearer token):

| Claim                                           | Measured                                                    |
| :---------------------------------------------- | :---------------------------------------------------------- |
| `--recursive` publishes workspace packages      | public packages uploaded; `private: true` skipped           |
| `--filter <pattern>` narrows the set            | only matching package names uploaded                        |
| Versions already on the registry are skipped    | a second run exits 0 and uploads nothing                    |
| Every package is packed before the first upload | both `prepack` markers existed when the first `PUT` arrived |

- Re-running after a failure is safe for the same reason: already-published versions are skipped,
  while the remaining ones are retried.
- In this repo the only publishable workspace is `@sportsdesk-ops/contracts` (`private` unset,
  `publishConfig.access=public`); the other seven manifests are private and are skipped by
  `--recursive`. Publishing needs registry auth — without an `.npmrc`/`NPM_TOKEN` the command exits
  1 with `missing authentication`.
- The mock registry test is the evidence: it starts `Bun.serve`, spawns the real CLI asynchronously,
  and records the `PUT` order, so the pack-before-publish claim is checked rather than assumed.

<!-- bun-behavior: link-paths -->

## `link:` paths (measured 2026-11-18)

The [bun-v1.4.4 release](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4) makes
`link:` accept a path. Measured in a fixture whose `package.json` declares
`"linked": "link:./vendor/linked"`: `bun install` creates
`node_modules/linked -> ../vendor/linked` (a real symlink; `bun link` is not required first).
The path is relative to the `package.json` that declares it. `tests/bun_link_paths.test.ts`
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

<!-- bun-behavior: install-resolution-and-lockb -->

## `bun install` version-selection edge cases and mutated `bun.lockb` resilience (measured 2026-11-19)

- **Release-note statements (external, not re-run at upstream scale here):** the
  [`bun-v1.4.4` release notes (`#133-bun-install-issues-closed`)](https://bun.com/blog/release-notes/bun-v1.4.4#133-bun-install-issues-closed)
  and [`bun-v1.4.4` release tag](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4) report
  133 `bun install` issues closed, equivalence testing across 600 generated projects (all
  dependency types, both linkers, both lockfile formats), 7 commands across 90,000 mutated
  `bun.lockb` files without a crash or hang, and 200,000 generated `npm-pick-manifest`
  version-selection comparisons differing in two cases: a `latest` tag pointing to a missing
  version, and `^1.0.0-a.0`.
- **Measured locally** (`tests/bun_install_resolution_resilience.test.ts`, measured 2026-11-19
  against an in-process `Bun.serve` mock registry and mutated binary `bun.lockb` fixtures):

| Surface / Case                                                                         | Input / Packument                                                                                                         | Measured Result                                                                                                                   |
| :------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------- |
| Missing `latest` dist-tag target (`latest`, `*`, `^1.0.0`)                             | `dist-tags.latest = "9.9.9"`, `versions = ["1.0.0", "1.0.1"]`                                                             | Exit `0`, resolves fallback highest version `"1.0.1"`                                                                             |
| `^1.0.0` vs `dist-tags.latest` (control)                                               | `dist-tags.latest = "1.0.0"`, `versions = ["1.0.0-a.0", "1.0.0", "1.0.1"]`                                                | Exit `0`, installs `"1.0.0"` (`dist-tags.latest` honored)                                                                         |
| `^1.0.0-a.0` with stable `latest`                                                      | `dist-tags.latest = "1.0.0"`, `versions = ["1.0.0-a.0", "1.0.0", "1.0.1"]`                                                | Exit `0`, skips `latest = "1.0.0"` and installs `"1.0.1"`                                                                         |
| `^1.0.0-a.0` on prerelease-only packument                                              | `dist-tags.latest = "1.0.0-a.1"`, `versions = ["1.0.0-a.0", "1.0.0-a.1", "1.0.0-b.0"]`                                    | Exit `0`, skips `latest = "1.0.0-a.1"` and installs `"1.0.0-b.0"`                                                                 |
| `^1.0.0-a.0` with exact lower-bound `latest`                                           | `dist-tags.latest = "1.0.0-a.0"`, `versions = ["1.0.0-a.0", "1.0.0-a.1", "1.0.0", "1.0.1"]`                               | Exit `0`, installs `"1.0.0-a.0"`                                                                                                  |
| `^1.0.0-a.0` tuple-bound exclusion                                                     | `dist-tags.latest = "2.0.0"`, `versions = ["1.0.1-a.0", "2.0.0"]`                                                         | Exit `1`, `No version matching "^1.0.0-a.0"`                                                                                      |
| Synthetic & real mutated `bun.lockb` (`install --frozen-lockfile`, `pm ls`, `pm hash`) | Empty, truncated magic, garbage, zeroed 4 KiB, half-truncated, header byte-40 XOR, plus 12 deterministic slices/bit-flips | Zero crash signals (`signalCode === null`) and bounded clean exits (`InvalidLockfile`, `EndOfStream`, `Lockfile is missing data`) |

<!-- bun-behavior: serve-static-vs-file-routes -->

## `Bun.serve` static buffered (`.bytes()`) vs file-backed (`Bun.file()`) routes (measured 2026-11-19)

`tests/bun_serve_static_vs_file_routes.test.ts` measures the differences between passing a
startup-buffered `new Response(await Bun.file(p).bytes())` vs a lazy `new Response(Bun.file(p))`
in `Bun.serve({ routes })`:

| Behavior                 | Static buffered (`new Response(await Bun.file(p).bytes())`)          | File-backed (`new Response(Bun.file(p))`)                                                                                     |
| :----------------------- | :------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------- |
| `Content-Type`           | Omitted (`null`) unless explicitly passed in `Response` headers      | Inferred from extension (e.g. `application/zip` for `.zip`)                                                                   |
| `ETag` & `If-None-Match` | Strong quoted `ETag`; matching `If-None-Match` returns `304`         | No `ETag` (`null`)                                                                                                            |
| `Range` requests         | Ignored (`200` full payload, no `Accept-Ranges` / `Content-Range`)   | `206` with `Accept-Ranges: bytes` + `Content-Range`; `416` (`bytes */len`) when out of range                                  |
| `HEAD` & `POST`          | `200` (`HEAD` empty body with `Content-Length`; `POST` returns body) | `200` (`HEAD` empty body with `Content-Length`; `POST` returns body)                                                          |
| Live disk edit           | Serves original startup-buffered bytes and unchanged `ETag`          | Serves updated bytes, updated `Content-Length`, and updated `Range` slices                                                    |
| File deletion (`unlink`) | Continues serving `200` from memory                                  | Falls through to `fetch()` if configured (returning `fetch()`'s response), or returns `404` when no `fetch()` fallback exists |

- For `/static/*` directories needing strong `ETag`, `Range`, and symlink containment, this repo uses
  `lib/serve_file.ts` (see [`docs/runbooks/bun_server_runtime_shapes_runbook.md`](./runbooks/bun_server_runtime_shapes_runbook.md)).

<!-- bun-behavior: serve-directory-routes -->

## `Bun.serve` directory routes (`{ dir, statCache }`) (measured 2026-11-19)

Reference: [`bun.sh/docs/runtime/http/routing#directory-routes`](https://bun.sh/docs/runtime/http/routing#directory-routes).
`tests/bun_serve_directory_routes.test.ts` measures `{ dir }` and `{ dir, statCache: false }` on
the active runtime (`darwin` and `linux` branches):

| Surface / Case                                         | Input / Probe                                                                                                                                         | Measured Behavior                                                                                                                                                                                                                                                                                          |
| :----------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mount path constraint                                  | `routes: { "/static": { dir } }`                                                                                                                      | Throws `TypeError`: `To mount a directory, make sure the path ends in \`/*\``                                                                                                                                                                                                                              |
| Decoded path, MIME, `ETag` & `Last-Modified`           | `GET /static/hello.txt`, `GET /static/my%20file.txt`                                                                                                  | `200`, extension `Content-Type`, weak `ETag` (`W/"<size>-<mtime>"`), `Last-Modified`, `Accept-Ranges: bytes`                                                                                                                                                                                               |
| Non-canonical wire paths                               | `/static/./hello.txt`, `/static/../outside.txt`, `/static//hello.txt`, `/static/sub%2Findex.html`, `/static/%68ello.txt`                              | Rejected with `404` on raw wire requests                                                                                                                                                                                                                                                                   |
| Directory without/with `/` & missing files             | `GET /static/sub`, `GET /static/sub/`, `GET /static/missing.txt`                                                                                      | `301` (`Location: /static/sub/`), `200` (`sub/index.html`), and `404`                                                                                                                                                                                                                                      |
| Conditional GET (`304`)                                | `If-None-Match: <weak ETag>` or `If-Modified-Since: <Last-Modified>`                                                                                  | `304 Not Modified` with empty body                                                                                                                                                                                                                                                                         |
| `Range` & `If-Range`                                   | `Range: bytes=0-4`, `bytes=999-1000`, `If-Range` (`Last-Modified` vs stale date vs weak `ETag`)                                                       | `206` (`bytes 0-4/21`), `416` (`bytes */21`); `If-Range` matches `Last-Modified` (`206`) and falls back to full `200` on stale dates or weak `ETag`                                                                                                                                                        |
| `statCache: false`                                     | `routes: { "/nocache/*": { dir, statCache: false } }` + disk edit                                                                                     | Serves `200` and reflects live edits with updated weak `ETag`                                                                                                                                                                                                                                              |
| Case-sensitive routing vs FS                           | `/static/admin/*` (`403`) + `/static/*` (`{ dir }`), requesting `/static/Admin/secret.txt`                                                            | Route match is case-sensitive (`Admin` misses `/static/admin/*`), returning `200` on case-insensitive APFS (`darwin`) or `404` on case-sensitive FS                                                                                                                                                        |
| Symlink containment (`RESOLVE_IN_ROOT` drift on macOS) | `rel-escape.txt -> ../outside.txt`, `abs-escape.txt -> <outsidePath>`, `rel-clamp.txt -> ../../../inside.txt`, `abs-inroot.txt -> /var/data/logo.txt` | **Measured macOS drift:** contrary to the docs' macOS `RESOLVE_IN_ROOT` claim, `darwin` follows escaping symlinks (`200` `"SECRET-OUTSIDE"`) and returns `404` on in-root-clamped targets; `lib/asset_path.ts` (`containedAssetPath`) + `lib/serve_file.ts` enforce `realpath` containment for `/static/*` |

<!-- bun-behavior: websocket-client-options -->

## `WebSocket` client options (`Bun.WebSocketOptions`) (measured 2026-11-19)

Reference: [`bun.sh/reference/bun/WebSocketOptions`](https://bun.sh/reference/bun/WebSocketOptions).
`tests/bun_websocket_options.test.ts` measures the second-argument options object against local
`ws://`/`wss://` echo servers and HTTP/HTTPS `CONNECT` tunnel proxies (targeting
`ws-target.local` via local proxies so host `NO_PROXY="localhost,127.0.0.1,::1"` does not bypass
explicit proxy tests):

| Option / Surface                                              | Probe / Input                                                                                                                                          | Measured Behavior                                                                                                                                                                                                                           |
| :------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `protocols` / `protocol`                                      | `new URL(wsUrl)` + `{ protocols: ["p1", "p2"] }`, `{ protocols: "single-p" }`, `{ protocol: "solo-p" }`, `{ protocols: ["arr-p"], protocol: "str-p" }` | Sends `Sec-WebSocket-Protocol` and populates `ws.protocol`; when both are supplied at runtime, `protocols` wins (`"arr-p"`)                                                                                                                 |
| `headers`                                                     | Plain object (`OutgoingHttpHeaders` incl. string arrays), `Headers` instance, and `[string, string][]` tuple list                                      | All three forward on the upgrade request (`X-Arr` joins with `,`, duplicate tuple names join with `, `)                                                                                                                                     |
| `perMessageDeflate`                                           | Omitted, `{}`, `true` vs falsy `false`, `null`, `0`, `""`, and explicit `undefined`                                                                    | Default/`{}`/`true` send `Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits`; all five falsy values omit `Sec-WebSocket-Extensions` entirely                                                                             |
| `tls` (`ca`, `rejectUnauthorized`, `servername`/`serverName`) | `Bun.file()`, `Buffer`, PEM string, `rejectUnauthorized: false`, and SAN-mismatched cert with `servername` / `serverName`                              | Rejects untrusted cert (`unable to verify the first certificate`) and SAN mismatch (`does not match certificate's altnames`); both `servername` and `serverName` pass SNI verification                                                      |
| `tls.checkServerIdentity`                                     | Sync `undefined`, `new Error(...)`, `async () => undefined`, and `rejectUnauthorized: false` + valid `ca`                                              | Receives `(hostname, leafCert)` with `subject`/`subjectaltname` and **no** `issuerCertificate`; async Promise return is truthy and rejects; with `rejectUnauthorized: false` it still runs but its error is not enforced                    |
| HTTP `proxy` (`CONNECT`)                                      | String URL, `new URL(...)`, `http://<user>:<pass>@...`, and `{ url, headers }` (`OutgoingHttpHeaders` / `Headers`) for `ws://` & `wss://`              | Issues `CONNECT host:port HTTP/1.1` with `Proxy-Connection: Keep-Alive`; emits Basic `Proxy-Authorization` or custom `headers` to proxy only (not leaked to origin); host `NO_PROXY` overrides explicit `proxy` for matching loopback hosts |
| HTTPS `proxy.tls` isolation                                   | Separate `proxy.tls` + `tls`, omitted `proxy.tls` + shared `tls.ca` array, and `proxy.tls: {}` or `true`                                               | Separate `proxy.tls` runs proxy `checkServerIdentity` before target; omitted `proxy.tls` shares `tls.ca` across both hops while running top-level `checkServerIdentity` only for target; `{}`/`true` isolates proxy from top-level `tls.ca` |

<!-- bun-behavior: terminal-write-buffer-source -->

## `Bun.Terminal.write` & `BufferSource` (measured 2026-11-20)

References: [`bun.sh/reference/bun/BufferSource`](https://bun.sh/reference/bun/BufferSource) and [`bun.sh/reference/bun/Terminal/write`](https://bun.sh/reference/bun/Terminal/write). Covered by `tests/bun_terminal_write_buffer_source.test.ts` and `lib/bun_terminal.ts` (`terminalInputByteLength`, `requireSubprocessTerminal`):

| Input / Surface                         | Probe / Input                                                                           | Measured Behavior                                                                                                                                                          |
| :-------------------------------------- | :-------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Strings (UTF-8 byte length)             | `""`, `"hello"`, `"€🚀"` (`.length === 3`), lone surrogate `"\uD800"` (`.length === 1`) | Returns UTF-8 byte count (`0`, `5`, `7`, and `3` for U+FFFD replacement), not UTF-16 `.length`                                                                             |
| `ArrayBufferView` & `Buffer` slices     | `Uint8Array` / `Buffer` `.subarray(offset, end)` and `DataView(ab, 2, 3)`               | Returns exact `view.byteLength` and writes only `[byteOffset, byteOffset + byteLength)` with zero adjacent sentinel leakage                                                |
| Raw `ArrayBuffer` & `SharedArrayBuffer` | `ArrayBuffer`, `SharedArrayBuffer`, `Uint8Array(sab)`, and `DataView(sab, 1, 2)`        | All four are accepted and return exact `byteLength`                                                                                                                        |
| Multi-byte `TypedArray`s                | `Uint16Array`, `Int32Array`, `Float64Array`, `BigInt64Array`                            | Return `byteLength` (not element `.length`) and transmit raw native-endian bytes                                                                                           |
| Internal buffering & `drain`            | Single 128 KiB (`131072` B) write exceeding kernel PTY ring capacity                    | Returns full `131072` immediately (no partial write), buffers internally, invokes `drain`, and delivers all 131,072 bytes with matching SHA-256 in raw mode                |
| Detached buffers                        | Transferred `ArrayBuffer` and `Uint8Array` view over detached buffer                    | Both return `0` without throwing                                                                                                                                           |
| Invalid inputs & closed terminal        | `null`/`undefined`, `42`/`{}`, and `write()` after `close()`                            | Throws `Error: write() requires data argument` (`null`/`undefined`), `Error: write() argument must be a string or ArrayBuffer` (`42`/`{}`), or `Error: Terminal is closed` |

<!-- bun-behavior: formats-and-utilities -->

## Built-in Formats & 40+ Utilities (measured 2026-11-20)

Reference: [`bun.sh/#:~:text=Formats,40+%20utilities`](https://bun.sh/#:~:text=Formats,40+%20utilities). Covered by `tests/bun_formats_and_utilities.test.ts`:

| Area / Surface                          | Probe / Input                                                                                                               | Measured Behavior                                                                                                                                                                           |
| :-------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Bun.YAML`                              | Multi-doc `---`, anchors (`&b` / `<<: *b`), `stringify(v)` vs `stringify(v, null, 2)`                                       | Multi-doc `parse()` returns an array; anchors/merge keys resolve; `stringify(v)` defaults to flow syntax (`{a: 1,b: [2,3]}`), while `space: 2` emits block YAML                             |
| `Bun.TOML` & native config imports      | `Bun.TOML.parse` / `stringify`; `import()` on `.yaml`, `.toml`, `.json5`, `.jsonc`                                          | `Bun.TOML` parses and serializes tables; dynamic `import()` resolves all four formats onto `.default`                                                                                       |
| `Bun.JSON5` / `Bun.JSONC` / `Bun.JSONL` | Comments, trailing commas, unquoted keys, hex `0x10`, `Infinity`, `-Infinity`, `NaN`; partial JSONL chunk                   | `JSON5` parses extended literals (`Infinity`/`-Infinity`/`NaN`/`0x10`); `JSONL.parseChunk` returns complete objects with `{ done: false, error: null }` on trailing incomplete line         |
| `Bun.markdown`                          | GFM (`tables`, `strikethrough`, `tasklists`, `autolinks`), raw `<script>` default vs `{ tagFilter: true }`, `render()`      | Raw `<script>` passes through verbatim by default unless `{ tagFilter: true }` escapes it (`&lt;script>`); `render()` invokes AST callbacks                                                 |
| `Bun.escapeHTML`, ANSI & `Bun.color`    | HTML chars, emoji width, SGR strip/slice/wrap, `rgb(...)` → `hex` / `ansi-16m`                                              | `escapeHTML` escapes 5 chars (`'` → `&#x27;`); `stringWidth` counts wide emoji as `2` ignoring ANSI; `sliceAnsi`/`wrapAnsi` close/reopen SGR across cuts                                    |
| `Bun.deepEquals` & `Bun.deepMatch`      | `{ a: 1, b: undefined }` vs `{ a: 1 }` (`strict` false/true); subset/object/array order                                     | `deepEquals` distinguishes `strict: true`; `deepMatch(subset, object)` expects `(subset, object)` (reversing returns `false`), and arrays require equal length                              |
| `Bun.peek` & `Bun.peek.status`          | Fulfilled, pending, rejected promises + primitive value                                                                     | Synchronous state (`fulfilled`/`pending`/`rejected`) and value/`Error` access without `await`; non-promises pass through unchanged                                                          |
| `Bun.randomUUIDv7` & `Bun.randomUUIDv5` | Fixed timestamp repeated `hex`/`base64url`/`buffer`; `dns`/`url`/custom UUID namespace                                      | UUIDv7 is lexicographically monotonic within the same millisecond (`buffer` = 16 bytes); UUIDv5 is deterministic per namespace                                                              |
| Zstd, Binary & Stream helpers           | `zstdCompressSync`/`zstdCompress`, `concatArrayBuffers`, `ArrayBufferSink`, `readableStreamTo*`, `readableStreamToFormData` | Zstd roundtrips losslessly; `readableStreamToFormData(stream, boundary)` expects raw boundary token (full `Content-Type` header throws `boundary is too long`), omitting parses URL-encoded |
| URL, Cookies & Timing                   | `pathToFileURL`/`fileURLToPath`, `Cookie`/`CookieMap`, `nanoseconds()`, `hash.crc32`                                        | Spaces percent-encode and roundtrip cleanly; `Cookie`/`CookieMap` parse & serialize flags; `nanoseconds()` is monotonic numeric                                                             |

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

<!-- bun-behavior: bun-test-coverage-and-snapshots -->

## `bun test` coverage accuracy, LCOV `DA:` counts & snapshot safety (measured 2026-11-19)

Reference: [`bun.com/blog/release-notes/bun-v1.4.4#bun-test`](https://bun.com/blog/release-notes/bun-v1.4.4#bun-test).
`tests/bun_test_coverage_and_snapshots.test.ts` measures the v1.4.4 fixes against throwaway
projects with `bunfig.toml` / CLI coverage options and isolated git worktrees:

| Behavior / Case                                                        | Probe / Input                                                                                        | Measured Behavior                                                                                                                           |
| :--------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| `--update-snapshots --bail=1` on early failure                         | Pre-populated 2-snapshot file; 2nd test fails under `--update-snapshots --bail=1`                    | Exits non-zero while preserving the prior `.snap` contents byte-for-byte instead of truncating the file                                     |
| `--changed=HEAD` module graph scoping                                  | Isolated git repo with `a.ts` -> `a.test.ts` and `b.ts` -> `b.test.ts`; touch only `a.ts`            | Runs `a.test.ts` and skips `b.test.ts`                                                                                                      |
| Skipped short-circuit, optional, logical-assign, default & break lines | Multiline `\|\|`, `&&`, `??`, `?:`, `?.`, `\|\|=`, `&&=`, `??=`, unused default, untaken `break`     | Every skipped subexpression line stays uncovered (`65.62%` lines; `DA:<line>,0` in `lcov.info`)                                             |
| Lines after unresumed `await` / `yield`                                | Rejected `await`, never-resolving pending `await`, and single-stepped generator `yield`              | Statements after the suspension point remain uncovered (`50.00%` lines; `3-4,8-9,13-14`)                                                    |
| Uncalled function `Uncovered Line #s` bounds                           | Uncalled function after a `//` comment and immediately adjacent to a called function                 | Reports exact declaration-to-body lines (`5-8` skipping comment line 4; `4-6` with no two-line lead-in shift)                               |
| Executed block `break` & `import` above `class extends`                | `import { Base }` above `export class Derived extends Base() {}` plus `{ count += 1; break; }`       | Reports `100.00%` lines with `DA:1,1` and `DA:8,1`                                                                                          |
| Switch `default:` and multiline `case` value lines                     | Executed and unexecuted `case\n  1:` and standalone `default:` branches                              | Executed branch lines record `DA:<line>,1`; unexecuted `case`/value/`default:` lines show uncovered (`6-10` / `3-5`)                        |
| Allman-style `else` on its own line                                    | `else` on line 6, `{` on line 7, body on line 8                                                      | Uncovered `else` is attributed to line `6` and body `8` (`Uncovered Line #s`: `6,8`), not `{` on line 7                                     |
| Top-of-file comments with non-empty `--define` object/array            | Leading `//` and `/* */` comments plus `--define CFG_OBJ={"mode":"prod"}` / `--define CFG_ARR=[...]` | Top comments and `declare` lines are excluded from `LF`/`LH`; `defined.ts` reports `100.00%` (`LF:2`/`LH:2`) and `def_top.ts` `LF:1`/`LH:1` |
| Class `% Funcs` accounting                                             | Class with implicit constructor, field initializers, `static {}`, `async`, and generator methods     | Counts only explicit methods (`FNF:2`/`FNH:2` for 2 methods, `FNF:1`/`FNH:1` for 1 method), reporting `100.00%` `% Funcs`                   |
| `lcov.info` `DA:` execution counts                                     | Multi-op single-shot line (`once.ts`), inline `.map()` line (`complex_hit.ts`), and 4x `for` loop    | Single-execution multi-op line records `DA:2,1`; loop body records `DA:5,4`; inline 3-element `.map()` callback records `DA:2,3`            |
| `coverageThreshold` enforcement & defaults                             | Numeric `0.5`/`0.51`, `{ lines = 0.5 }`/`0.8`, typo `{ line = 0.8 }`, and partial `{ functions }`    | Enforces exact bounds (`0.5` pass / `0.51` fail), silently ignores unknown keys (`line`), and defaults omitted keys in a table to `0.90`    |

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

<!-- bun-behavior: bun-s3-globals -->

### `s3` and `S3Client` — S3 / Cloudflare R2

The default `s3` export reads credentials from `S3_*` / `AWS_*` environment variables; instantiate
`new S3Client(...)` when targeting multiple buckets or explicit R2 endpoints.

```ts
import { s3, S3Client } from "bun";

// Default client (reads S3_* / AWS_* env vars)
const file = s3.file("snapshots/latest.json");
const exists = await file.exists();
const data = exists ? await file.json() : null;

// Explicit Cloudflare R2 client
const r2 = new S3Client({
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  bucket: "sportsdesk-ops-reports",
  endpoint: process.env.S3_ENDPOINT,
});

await r2.write("manifests/2026-11-20.yaml", Bun.YAML.stringify({ ok: true }), {
  type: "application/yaml",
});

// Presigned URL (offline SigV4 signing, no network call)
const url = r2.presign("manifests/2026-11-20.yaml", { expiresIn: 300 });
```

- **Lazy `S3File` handle:** Like `Bun.file()`, `s3.file()` performs no I/O until `.text()`,
  `.bytes()`, `.json()`, `.exists()`, `.stat()`, `.write()`, or `.delete()` is awaited.
  Synchronous `file.size` on an unhydrated `S3File` is `NaN` (not `0`); only `stat()` / `bytes()`
  resolves object length.
- **Repo adapter ([`lib/r2_s3_client.ts`](../lib/r2_s3_client.ts)):** Production R2 I/O uses
  `resolveR2S3Options` / `resolveR2CredentialsAsync` and `R2S3Client`. Credential precedence is
  `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` → `CLOUDFLARE_R2_TOKEN_ID`/`CLOUDFLARE_R2_API_TOKEN`
  (secret derived as `sha256Hex`) → `S3_*` → `AWS_*` → `Bun.secrets` (`com.bookdeskops.sportsdesk`
  with legacy `sportsdesk-ops` fallback); bucket precedence is `R2_BUCKET_NAME` → `S3_BUCKET` →
  `AWS_BUCKET`; endpoint precedence is `S3_ENDPOINT` → `AWS_ENDPOINT` → `AWS_ENDPOINT_URL_S3` →
  derived `https://<accountId>.r2.cloudflarestorage.com` from `CLOUDFLARE_ACCOUNT_ID` /
  `R2_ACCOUNT_ID` (`R2_ENDPOINT` in [`runbooks/cloudflare_r2_and_api_runbook.md`](./runbooks/cloudflare_r2_and_api_runbook.md)
  is an operator reference value and is not read by `resolveR2S3Options`).
- **R2-specific edges:** `R2S3Client.writeWithMetadata` signs direct PUT requests for `x-amz-meta-*`
  headers that Bun's writer does not expose, and `R2S3Client.stat` recovers `size` via a body read
  when R2 HEAD omits `Content-Length`. Inline `fetch("s3://...", { s3: { accessKeyId, secretAccessKey } })`
  credentials are forbidden (`BUN-FETCH-S3-INLINE-CREDENTIALS`).
- **Evidence:** [`tests/bun_s3client_contract.test.ts`](../tests/bun_s3client_contract.test.ts),
  [`tests/r2_s3_client.test.ts`](../tests/r2_s3_client.test.ts),
  [`tests/bun_runtime_contracts.test.ts`](../tests/bun_runtime_contracts.test.ts).

<!-- bun-behavior: bun-shell-globals -->

### `$` (`Bun.$`) — Bun Shell

`$` (`Bun.$`) is lazy (starts no process until awaited). Interpolated expressions are escaped
automatically to prevent shell injection. Output methods (`.text()`, `.json()`, `.bytes()`,
`.arrayBuffer()`, `.blob()`, `.lines()`) implicitly quiet echoing, whereas a bare `await` echoes to
parent stdout; use `.quiet()` when discarding output and `.nothrow()` to inspect non-zero exits
without throwing `ShellError` (`exitCode` + `Buffer` `stdout`/`stderr`).

```ts
import { $ } from "bun";

const branch = "main";
const sha = (await $`git rev-parse ${branch}`.quiet().text()).trim();

// Stream directly from JS objects (Response, Buffer, Blob) without temp files
const input = new Response("alpha\nbeta\ngamma\n");
const lines = await $`grep beta < ${input}`.quiet().text();

// Non-throwing exit inspection
const res = await $`git diff --quiet`.nothrow().quiet();
if (res.exitCode !== 0) {
  console.error("Working tree dirty");
}

// Raw interpolation for intentional flags (never pass untrusted input here)
const flags = "-n hello";
const out = await $`echo ${{ raw: flags }}`.quiet().text();
```

- **Gotchas:** Passing a multi-token string as `${flags}` quotes the entire string as one argument;
  wrap intentional flags or raw shell syntax with `${{ raw: "..." }}` (never with untrusted
  input). `Bun.$.escape()` coerces non-strings (`null` → `"null"`, `true` → `"true"`) and is not
  an input validator.
- **Repo policy:** `Bun.$` / `$` is **tooling-only** (`scripts/`, `bin/`, e.g.
  [`scripts/compute_dump_lag.ts`](../scripts/compute_dump_lag.ts)) and every call site must capture
  output or call `.quiet()`. Library and daemon code (`lib/`, `services/`, `cli/`) and any code path
  touching credentials, cookies, or sessions must use argv-only `Bun.spawn([argv…])` — see
  [`lib/f402_credentials_policy.ts`](../lib/f402_credentials_policy.ts) and the credential audit
  section below.
- **Evidence:** [`tests/bun_shell_contract.test.ts`](../tests/bun_shell_contract.test.ts),
  [`tests/bun_capabilities.test.ts`](../tests/bun_capabilities.test.ts).

<!-- bun-behavior: bun-sql-globals -->

### `sql` and `SQL` — Native SQL client

`sql` (`Bun.sql`) resolves `DATABASE_URL` with a `POSTGRES_URL` fallback (both verified against
`sqlite://:memory:` on Bun `1.4.5`); `new SQL(url)` connects explicitly to PostgreSQL, MySQL, or
SQLite. Tagged template interpolation binds `${val}` as a prepared-statement parameter—never string
concatenation.

```ts
import { sql, SQL } from "bun";

// Default connection (DATABASE_URL / POSTGRES_URL)
const active = await sql`
  SELECT id, status FROM wagers
  WHERE status = ${"OPEN"} AND stake_cents >= ${10000}
`;

// Explicit connection + transaction + dynamic identifier / bulk insert
const db = new SQL(process.env.DATABASE_URL ?? "sqlite://:memory:");
const col = "status";
await db`INSERT INTO wagers ${db([{ id: 1, status: "OPEN", stake_cents: 15000 }])}`;
const rows = await db`SELECT id, ${db(col)} FROM wagers`;
await db.begin(async (tx) => {
  await tx`UPDATE balances SET cents = cents - ${500} WHERE id = ${1}`;
  await tx`UPDATE balances SET cents = cents + ${500} WHERE id = ${2}`;
});
```

- **Gotcha (`sql(ident)` vs `${val}`):** Standard `${val}` interpolation is always bound as a
  parameter (preventing SQL injection); use `db(columnName)` for table/column identifiers or
  `INSERT INTO t ${db(rows)}` for bulk row objects, and allowlist any dynamic identifier before
  passing it to `db(...)`.
- **Repo adapters:** Application PostgreSQL queries import `sql` from [`lib/db.ts`](../lib/db.ts)
  rather than raw `import { sql } from "bun"`. `lib/db.ts` reads `DATABASE_URL` (reusing default
  `Bun.sql` only for local plaintext when `SPORTSDESK_DB_TLS !== "1"`) or `PGHOST`/`PGPORT`/
  `PGUSER`/`PGPASSWORD`/`PGDATABASE` (it does **not** read `POSTGRES_URL`), rejects empty passwords
  on non-local hosts, enforces TLS 1.3 only (`rejectUnauthorized: true`, optional
  `SPORTSDESK_DB_CERT_FINGERPRINT` and `SPORTSDESK_DB_CA_FILE`), channel binding (`prefer`), pool
  limits, and connect timeout (`10 s` default). Operator ad-hoc inspection uses
  [`bin/sql-query.ts`](../bin/sql-query.ts) (`bun x sql-query` / `bun run sql:query`), which
  enforces single-statement read-only `SELECT`/`WITH`/`EXPLAIN` queries and `--timeout` query
  cancellation via `query.cancel()`.
- **Evidence:** [`tests/bun_sql_contract.test.ts`](../tests/bun_sql_contract.test.ts),
  [`tests/sql_query_cli.test.ts`](../tests/sql_query_cli.test.ts),
  [`tests/db_tls_options.test.ts`](../tests/db_tls_options.test.ts),
  [`tests/db_pool_options.test.ts`](../tests/db_pool_options.test.ts),
  [`tests/db_connection_timeout.test.ts`](../tests/db_connection_timeout.test.ts).

<!-- bun-behavior: blob-image-pipeline -->

## `FileBlob.image()` — lazy decode, resize, encode, write (measured 2026-11-21)

`Bun.file(path).image()` wraps the file in a `Bun.Image` pipeline. The reference documents the
constructor as synchronous with the read deferred to an awaited terminal; measured here, the
undecoded fields confirm it: `image.width` and `image.height` report `-1` until `metadata()` (or
another terminal) decodes, after which they report the real dimensions.

Measured on the pinned `Bun 1.4.5+a7733435c`:

- **Chain:** `Bun.file(src).image().resize(400).webp().write(dest)` writes a WebP and returns a
  positive byte count; the target is `image/webp` with the resized dimensions
  ([`tests/bun_capabilities.test.ts`](../tests/bun_capabilities.test.ts),
  [`tests/bun_file_blob_contract.test.ts`](../tests/bun_file_blob_contract.test.ts)).
- **Shape:** a one-dimension resize preserves aspect ratio (measured: 10×5 at width 4 → 4×2);
  `write()` returns the encoded byte count, equal to the target's size and `bytes().byteLength`;
  an existing target is replaced, missing parent directories are created, and a regular file in
  the path rejects `ENOTDIR`.
- **Laziness:** deleting the source after `image()` but before a terminal rejects `ENOENT` — the
  deferred read happens at the terminal, not at construction.
- **Terminals:** `bytes()` returns the encoded `Uint8Array` when the caller needs the payload — a
  `Response` or a content ETag (`services/sportsdesk_webview_server.ts`, `scripts/optimize_assets.ts`) —
  while `write(path)` is the file terminal and needs no separate `Bun.write`.
- **Surface:** the twenty-one instance methods (`resize`, `webp`, `png`, `jpeg`, `avif`, `bytes`,
  `write`, `metadata`, `placeholder`, …) are snapshotted under `prototypes` in
  [`tests/bun_shape_members.json`](../tests/bun_shape_members.json) and drift-checked by
  [`tests/bun_shapes_coverage.test.ts`](../tests/bun_shapes_coverage.test.ts); `WebView` is the one
  platform-excluded prototype surface.
- **Failure:** a non-image body rejects with a `Bun.Image` code, classified as `AvatarImageError` at
  the boundary ([`src/lib/terminal_avatar.ts`](../src/lib/terminal_avatar.ts),
  [`tests/terminal_avatar.test.ts`](../tests/terminal_avatar.test.ts),
  [`lib/image_errors.test.ts`](../lib/image_errors.test.ts)).

- **Evidence:** [`tests/bun_file_blob_contract.test.ts`](../tests/bun_file_blob_contract.test.ts),
  [`tests/bun_capabilities.test.ts`](../tests/bun_capabilities.test.ts).

## `"bun"` module types — "Types 82" (measured 2026-12-02)

The [`bun` module reference](https://bun.com/reference/bun) lists **82** type aliases (Functions 49,
Classes 28, Interfaces 124, Types 82, Variables 22, Namespaces 26 on `oven-sh/bun` `main`). The
pinned `@types/bun@1.4.5` (`bun-types@1.4.5`) is older than that page, so the two are tracked
separately in `BunModuleBindings` ([`lib/bun_module_bindings.ts`](../lib/bun_module_bindings.ts):
`UPSTREAM_TYPES`, `UPSTREAM_ONLY_TYPES`, `INSTALLED_ONLY_TYPES`, `ADOPTED_TYPES`) and re-derived from
the installed `declare module "bun"` blocks by the TypeScript checker in
[`tests/bun_module_types.test.ts`](../tests/bun_module_types.test.ts). A bump of `@types/bun` that
adds or removes an alias fails that test instead of leaving this section stale.

- **Installed (80 of 82):** `$`, `ArchiveCompression`, `ArchiveInput`, `ArrayBufferView`, `ArrayType`, `BeforeExitListener`, `BinaryType`, `BlobOrStringOrBuffer`, `BlobPart`, `BodyInit`, `BufferSource`, `BunLockFile`, `BunLockFileBasePackageInfo`, `BunLockFilePackageArray`, `BunLockFilePackageInfo`, `BunLockFileWorkspacePackage`, `ColorInput`, `CompressionFormat`, `CookieSameSite`, `CronWithAutocomplete`, `CSRFAlgorithm`, `DigestEncoding`, `DisconnectListener`, `DOMHighResTimeStamp`, `Encoding`, `EventListenerOrEventListenerObject`, `ExitListener`, `FetchProxyOption`, `FFIFunctionCallable`, `FormDataEntryValue`, `HeadersInit`, `HMREvent`, `HMREventNames`, `ImportKind`, `JavaScriptLoader`, `Loader`, `MacroMap`, `MaybePromise`, `MessageEvent`, `MessageEventSource`, `MessageListener`, `MultipleResolveType`, `NullSubprocess`, `NullSyncSubprocess`, `OnBeforeParseCallback`, `OnEndCallback`, `OnLoadCallback`, `OnLoadResult`, `OnResolveCallback`, `OnStartCallback`, `PathLike`, `PipedSubprocess`, `ReadableStreamController`, `ReadableStreamDefaultReadResult`, `ReadableStreamReader`, `ReadableSubprocess`, `ReadableSyncSubprocess`, `RejectionHandledListener`, `ServerWebSocketSendStatus`, `ShellExpression`, `SignalsListener`, `StringLike`, `StringOrBuffer`, `SupportedCryptoAlgorithms`, `Target`, `TimerHandler`, `Transferable`, `UncaughtExceptionOrigin`, `WarningListener`, `WebSocketCompressor`, `WebSocketOptions`, `WebSocketOptionsCompression`, `WebSocketOptionsHeaders`, `WebSocketOptionsProtocolsOrProtocol`, `WebSocketOptionsProxy`, `WebSocketOptionsTLS`, `WebSocketReadyState`, `WorkerType`, `WritableSubprocess`, `XMLHttpRequestBodyInit`
- **Upstream-only (2 of 82):** `AotReport`, `int32` — neither is exported by `@types/bun@1.4.5`.
  `AotReport` is the `aotExplain` build option's report names (`bun.d.ts` on `main`,
  `type AotReport = "text" | "json" | "guards" | …`); it is **not** shimmed, because nothing here uses it,
  and `import type { AotReport } from "bun"` fails `bun check` until the pin exports it. `int32` is
  shimmed locally in [`types/bun-int32.d.ts`](../types/bun-int32.d.ts) (see
  [`engineering-standards.md`](./engineering-standards.md)).
- **Installed but not on the page's Types list (13):** `Platform`, `Architecture`, `UncaughtExceptionListener`, `UnhandledRejectionListener`, `MultipleResolveListener`, `ServeOptions`, `SQLQuery`, `SQLTransactionContextCallback`, `SQLSavepointContextCallback`, `SQLOptions`, `Errorlike`, `ShellFunction`, `ReadableIO`. They are exported by the
  installed `declare module "bun"` today (deprecated names, SQL and shell helper types, process-event
  listener aliases), so the 82 is a floor for the installed side, not its size: `@types/bun@1.4.5`
  exports **93** type aliases in total.

The `"bun"` module's aliases erase at compile time, so the shape scanner
([`lib/bun_shapes.ts`](../lib/bun_shapes.ts)) records an `import type { X } from "bun"` as a named
member but never as a runtime read; `SHIM_TYPES` (`int32`) is the one name it skips outright.

### Sleeper types this repo now imports

| Type                                           | Where                                                                                                | What it replaced                                                                                                                                                                            |
| :--------------------------------------------- | :--------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ServerWebSocketSendStatus` (`number`)         | [`lib/ws_send_status.ts`](../lib/ws_send_status.ts) (`WsSendStatus`), the NSH codec, token-watch hub | Bare `number` results and hand-written `=== -1` / `=== 0` ladders. `> 0` is sent, `-1` is backpressure (queued), `0` is dropped, **and** a delivered empty payload, which the caller names. |
| `CompressionFormat`                            | [`lib/compression_stream.ts`](../lib/compression_stream.ts) (`StreamCompression`), `DeskCompression` | A copied `"gzip" \| … \| "zstd"` union and `as never` casts on `DecompressionStream` / `CompressionStream` constructors.                                                                    |
| `ReadableSubprocess`, `ReadableSyncSubprocess` | [`lib/spawn_output.ts`](../lib/spawn_output.ts) (`SpawnOutput`), `bun_compile`, `bridge_rollup_cron` | `proc.stdout?.toString() ?? ""`, `proc.stdout!.text()` and a hand-rolled child type with nullable pipes.                                                                                    |
| `BufferSource`                                 | `StreamCompression` stream parameters                                                                | The stream constructors' writable side is `WritableStream<BufferSource>`; a `ReadableStream<Uint8Array>` parameter does not type-check against it.                                          |

Measured on stable Bun `1.4.5+a7733435c`:

- **`CompressionStream("zstd")` / `("brotli")` work at runtime and are typed.** The constructors take
  `Bun.CompressionFormat` and Bun's `{ highWaterMark?, level? }` strategy (`level` 1–22 for zstd, 0–11
  for brotli, 0–9 for the zlib formats). Output is a real stream: the first compressed chunk is
  readable after one input chunk, with the source still producing. A frame written by the stream is a
  standard zstd frame for `Bun.zstdDecompress`, and `Bun.zstdCompress` output decodes through
  `DecompressionStream("zstd")`. `CaptureEnvelopePack.writeFile` (`--zstd-out` in
  `scripts/capture/f402_hierarchy_probe.ts`) streams to disk this way.
- **What stays buffered, on purpose.** `Bun.gzipSync` / `Bun.zstdCompressSync` (`scripts/build_dashboard.ts`
  writes `.zst` and `.gz` next to each artifact and needs the sizes synchronously);
  `Bun.Archive` (`ArchiveCompression` is `"gzip"` only and `archive.bytes()` returns the whole archive,
  so `lib/udp_archive_blob.ts` and `lib/eod_archive.ts` keep their documented `.tar.gz` wire format);
  `compressDeskPayload`, which returns bytes by contract.
- **`ServerWebSocketSendStatus` is just `number`.** The type documents the contract and does not
  narrow it, so the classification lives in `WsSendStatus.classify`. Against a real `Bun.serve`
  socket: a 5-byte frame returns `5`, an empty frame `0`, a 32 MiB frame `-1`, the next frame past the
  default 16 MiB `backpressureLimit` `0`, and any frame after `close()` `0`
  (`tests/ws_send_status.test.ts`).
- **`ReadableSubprocess` is `Subprocess<any, "pipe", "pipe">`; `ReadableSyncSubprocess` is
  `SyncSubprocess<"pipe", "pipe">`.** `Bun.spawn` / `Bun.spawnSync` already infer piped output when
  `stdout` / `stderr` are `"pipe"` (and `Bun.spawnSync` pipes by default), so the guards removed here were
  dead under strict TS; the annotation makes a child without piped output a compile error at the
  wrapper instead of an empty string at runtime.

## Upstream doc commit pins

| Pin                                                                                                                      | Tree                               | Use                                                                       |
| :----------------------------------------------------------------------------------------------------------------------- | :--------------------------------- | :------------------------------------------------------------------------ |
| [`38afee6c`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/docs/README.md)                | `oven-sh/bun/docs` at `bun-v1.4.4` | Baseline runtime docs for the pinned binary                               |
| [`6cdb3835`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/docs/project/contributing.mdx) | `docs#contributing`                | MDX voice (same audited commit; tag `6cdb3835` is historical metadata)    |
| [`6a380492`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/docs/snippets)                 | `docs/snippets`                    | `guides.jsx` (guide index), `cli/*.mdx` (CLI flag blocks)                 |
| [`b6e7b9cd`](https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/docs/runtime/s3.mdx)           | `docs/runtime/s3.mdx`              | `Bun.S3Client`, `S3File`, `new Response(s3file)` 302 redirect, `ERR_S3_*` |

## Related runbooks in this repo

- Package manager policy: [`runbooks/bun-pm-policy.md`](./runbooks/bun-pm-policy.md)
- Generated `Bun.*` shape catalog: [`runbooks/bun_shape_contracts_runbook.md`](./runbooks/bun_shape_contracts_runbook.md)
- Server & WebView runtime shapes: [`runbooks/bun_server_runtime_shapes_runbook.md`](./runbooks/bun_server_runtime_shapes_runbook.md)
- Eval one-liner pitfalls: [`bun-eval-pitfalls.md`](./bun-eval-pitfalls.md)

## Hardened `Bun.*` refusals confirmed in v1.4.4 (2026-10-22)

The v1.4.4 Bun APIs changelog confirms the refusal behaviour the Pass-2 sweep targeted. The
runtime floor is `>=1.4.4`; [`tests/bun_v144_hardened_surfaces.test.ts`](../tests/bun_v144_hardened_surfaces.test.ts)
and [`tests/bun_runtime_contracts.test.ts`](../tests/bun_runtime_contracts.test.ts) pin it.

| Surface                                                  | Confirmed v1.4.4 behaviour                                                                                                                                           | Refusal class   | Contract                                                                        |
| :------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------- | :------------------------------------------------------------------------------ |
| `Bun.hash` / `crypto.hash` / `Bun.SHA*` / `CryptoHasher` | `Bun.file()`, S3 file and build-output blobs now throw; `null`, `undefined` and the no-argument call throw instead of hashing `""` / `"undefined"` / `"null"`        | `TypeError`     | `bun_v144_hardened_surfaces`, `bun_runtime_contracts`                           |
| `Bun.indexOfLine`                                        | Non-buffer first argument throws                                                                                                                                     | `TypeError`     | [`bun_index_of_line.test.ts`](../tests/bun_index_of_line.test.ts)               |
| `Bun.Glob.match`                                         | `**` inside `{...}` matches recursively; patterns with >10 brace groups or nesting depth now work (the old silent `false` threshold was 10/10)                       | —               | `bun_v144_hardened_surfaces`                                                    |
| `Glob.scan` / `scanSync`                                 | Truthy non-`true` options are honoured: `{ dot: 1 }` includes dotfiles, `{ onlyFiles: 1 }` lists files only                                                          | —               | `bun_v144_hardened_surfaces`                                                    |
| `gzipSync` / `deflateSync`                               | `memLevel` (1..9) and `strategy` (0..4) are honoured; out-of-range values throw                                                                                      | `RangeError`    | [`bun_compression_contract.test.ts`](../tests/bun_compression_contract.test.ts) |
| `dns.prefetch`                                           | A `NaN` port throws                                                                                                                                                  | `RangeError`    | [`bun_dns.test.ts`](../tests/bun_dns.test.ts)                                   |
| `Bun.CSRF.generate` / `verify`                           | `expiresIn: NaN` / `maxAge: NaN` throw; `generate(undefined, options)` keeps the default secret                                                                      | `RangeError`    | [`bun_csrf_contract.test.ts`](../tests/bun_csrf_contract.test.ts)               |
| `Bun.$.escape`                                           | Non-string arguments are coerced: `null` → `"null"`, `true` → `"true"`, boxed strings → contents                                                                     | string coercion | `bun_v144_hardened_surfaces`                                                    |
| `Bun.TOML.parse` / `Bun.YAML.parse` / `Bun.XML.parse`    | A file-backed `Bun.file()` throws `File blob cannot be used here` before a document exists. An in-memory `Blob` is parsed. `YAML` and `XML` are not globals on 1.4.5 | `TypeError`     | `bun_runtime_contracts`                                                         |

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

<!-- bun-behavior: bun-test-changed-gate -->

## `bun test --changed` gate semantics (measured 2026-12-06)

Measured on the 1.4.5 pin in throwaway git repos. `--changed` filters the **working tree** against
`HEAD`; it does not read the CI diff. A clean checkout therefore selects nothing, and the gate must
name a base. `scripts/ci/test-changed.sh` does that and adds deletion recovery.

| Case                                   | Invocation                                                | Measured                                                                                                                  |
| :------------------------------------- | :-------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------ |
| Clean checkout                         | `bun test --changed`                                      | `--changed: no changed files, nothing to run`; 0 files, exit 0                                                            |
| Clean checkout, base = HEAD            | `bun test --changed=HEAD`                                 | 0 files, exit 0                                                                                                           |
| Committed change, base = previous head | `bun test --changed=HEAD~1`                               | Runs the changed module's importer (`tests/a.test.ts`), skips the unrelated test                                          |
| Deleted imported module                | `bun test --changed`                                      | 0 files, exit 0 — the import graph has no edge left for the deleted file                                                  |
| Deleted module through the gate script | `CI_BASE_REF=origin/main bash scripts/ci/test-changed.sh` | Locates the deleted module's importer tests from the diff and runs them; with no importer it falls back to the full suite |

Watch mode is a different contract: the graph is built once at startup, so a new test file is
invisible (creation and later edits produce no rerun) until restart, an edit to an unimported source
produces nothing, and reverting a change reruns the previous selection instead of clearing it. The
one-shot rows are encoded in `tests/bun_test_changed_gate.test.ts`; the watch rows were measured by
hand and are not encoded because they depend on filesystem event timing.

```sh
# CI: name the base, or the job runs zero tests
CI_BASE_REF=origin/main bash scripts/ci/test-changed.sh
```

<!-- bun-behavior: bun-154-api-deltas -->

## WebCrypto, `Blob` and `ws+unix://` deltas on 1.4.5 (measured 2026-12-06)

Release-note prose is external and dated; these are the 1.4.5 behaviors worth encoding. Measured in
child processes on the pin and cross-checked against node:crypto where an independent value exists.

| Surface                    | Measured on 1.4.5                                                                                                                                                                                                |
| :------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SHA3-224 in `node:crypto`  | `createHash` / `createHmac` produce correct digests and `getHashes()` lists it                                                                                                                                   |
| SHA3-224 in Web Crypto     | `subtle.digest` and an HMAC key hashed with it throw `NotSupportedError` (not a WebCrypto algorithm; Node rejects it too)                                                                                        |
| SHA3-256/384/512           | `subtle.digest` and `subtle.sign`/`verify` agree byte-for-byte with `createHash` / `createHmac`                                                                                                                  |
| X25519 `deriveBits` length | `256` and `null` → 32 bytes; `0` → 0 bytes; `1` → 1 byte; `255` → 32 bytes; `264` → `OperationError`                                                                                                             |
| X25519 small-order keys    | all-zero and order-8 public keys derive to `OperationError`; a 31-byte key fails import with `DataError`                                                                                                         |
| ML-KEM                     | `ML-KEM-768` / `ML-KEM-1024` generate, encapsulate and decapsulate (ciphertext 1088/1568 B, secret 32 B); a tampered ciphertext returns a different secret without throwing; `ML-KEM-512` is `NotSupportedError` |
| ML-DSA                     | `ML-DSA-44/65/87` sign and verify (signature 2420/3309/4627 B); `raw` export is unsupported, `spki` works                                                                                                        |
| `Blob` parts               | Accepts only a real Array; `Set`, generator and Proxy throw `TypeError: new Blob() expects an Array`; a part appended by a getter or `toString` during conversion is not included                                |
| `Blob` typed-array part    | `new Blob(new Uint8Array([97]))` → size 1 (`"a"`), not the 2-byte `"97"` Node produces                                                                                                                           |
| `ws+unix://`               | `ws+unix:///abs.sock` defaults to path `/`, Host `localhost`; `:/path?x=1` splits on the first colon; a relative socket path or `#fragment` throws `SyntaxError`; a socket path containing `:` is unaddressable  |
| `wss+unix://`              | Completes a TLS handshake over the socket; a self-signed server needs `{ tls: { rejectUnauthorized: false } }`                                                                                                   |

```ts
import crypto from "node:crypto";

// SHA3-224 has no WebCrypto implementation; use node:crypto for all four variants.
const hasher = crypto
  .createHash("sha3-224")
  .update("Hello, world!")
  .digest("hex");

// X25519: null means "full secret"; 0 means "zero bits".
const bits = await crypto.subtle.deriveBits(
  { name: "X25519", public: remoteKeyPair.publicKey },
  keyPair.privateKey,
  null,
);

// Blob takes an Array, not any iterable.
const blob = new Blob(["a", new Uint8Array([98])]);
```
