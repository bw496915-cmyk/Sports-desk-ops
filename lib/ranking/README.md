# lib/ranking — canonical ranking contract

## Owns

- [SCHEMA.md](./SCHEMA.md): canonical names, cents→USD export, exclusions, CSV mapping.
- `bun_runtime.ts` timing helpers; the ranking field contract consumed by `scripts/`.

## Doesn't own

- Identity keys (`lib/identity`), config/source refs (`lib/config`), output wrapping (`lib/output`).
- Settlement, wager posting, or customer-write identity (`PaddedCustomerId`).

## Contract

- Canonical fields: `customerId`, `agentKey`, `handleUsd`, `wagerCount`, `settledCount`.
- Accumulators are integer cents; USD is exported as cents / 100 exactly once.
- `agentKey` is the bucket key; `masterAgent` is the hierarchy root walked from it.
- ALERT/BLOCKED rows count handle/wagers but carry no seat/buy evidence; null ≠ 0.

## Config

- `loadAppConfig()` sections `ranking` + `sources` (SourceRef) and command `--limit`.
- No secrets in this layer; no `DODBIN_PATH` env — local exemption needs a SourceRef reason.

## Source / window boundary

- Ranking window is the caller's trailing window (default 30d) over `f402-bets.jsonl`;
  filter before accumulation. Report the window start/end and input stamp with any export.

## Failure mode

- Missing measurement → null / `INSUFFICIENT`, never zero; source errors → diagnostic + exit 2.
- No top-level fallback truth: if the window is partial, `dataStatus` must say `partial`.
