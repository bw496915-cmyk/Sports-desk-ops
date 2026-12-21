# dsh-plugin-sportsdesk-market-roi

Standalone read-only DSH Host plugin wiring `bun.yaml` (`v6.0.0`), `src/lib/rot_color_encoder.ts`, `src/lib/cents_cell.ts`, `src/lib/market_id_bitset.ts`, and `cli/r2_market_roi_watch.ts` (`--once`) without altering the existing 13-view `dsh-plugin` bundle.

## Tool: `market_roi({ view, ... })`

- `validate_yaml`: Validates `bun.yaml` (or `yamlPath`), checking color integrity, namespace bounds, and `odd=away` / `even=home` ROT parity.
- `color_spec`: Returns `{ hex, rgb, hexInt, ansi16m }` for `kind: "micro"` (e.g. `"LIVE"`) or `kind: "team"` (e.g. `301`).
- `encode_badge`: Renders a fixture/ROT/micro-structure line via `encodeWagerRow` (plain or `ansi-16m`).
- `sort_preview`: Filters and sorts rows via `createPpmMarketSortPlugin` and formats USD columns via `CentsCell`.
- `watch_once`: Shells `cli/r2_market_roi_watch.ts --once` with `NO_COLOR=1` (read-only R2 poll; requires `R2_*` env vars).

## Verify

```sh
bun dsh-plugin-market-roi/verify-load.mjs
node dsh-plugin-market-roi/verify-load.mjs
```

## Build note

`src/lib/rot_color_encoder.ts` embeds the default `bun.yaml` via `with { type: "text" }`
(works in `bun run`, `bun test`, `bun -e`, and `bun build`; `cli/r2_market_roi_watch.ts`
bundles cleanly under `bun build --target=bun` into `52.81 KB` / `6` modules). Like `?raw`,
the shared text loader strips a UTF-8 BOM, so `tests/rot_color_encoder.test.ts` hashes the
raw on-disk bytes of `bun.yaml` against `REGISTRY_SHA`.
