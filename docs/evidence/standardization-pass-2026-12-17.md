# 8-axis standardization pass — decisions and evidence (2026-12-17)

This pass adds foundational modules and tests. It intentionally does not switch existing
call-site strictness or exit codes before those policies are reviewed.

## 1. Identity

- `lib/identity/agent_key.ts` owns AgentKey, LeafAgentKey, RawAgentId and `agentKeyOf`.
- Precedence is AgentLogin > Login > AgentID; at least one non-blank field is required.
- 2,276 agent-tree keys, sha256 `518ced16c38dac9bdcf333ee91d2de64f9ceaa2fddeed51aecb28f51a649337d`,
  are unchanged before/after the move. Four roots, one collision (BRANDON).
- LeafAgentKey rejects BILLY666 (and caller-supplied master roots). PaddedCustomerId/Partner 118
  remain separate namespaces.

## 2. Ranking schema

- `lib/ranking/SCHEMA.md` fixes canonical names, cents→USD, exclusions, CSV mapping, snake_case
  CLI exceptions. `agentKey` (not agentId) is the agent bucket key.

## 3. Configuration

- `lib/config/index.ts`: `loadAppConfig(overrides, env = Bun.env)`; section-level partials only.
- Sources are discriminated SourceRef values (r2_manifest | live_api | local_exempt | fixture).
- Secrets stay in env; `runRuntimePreflightAudit()` remains the secret validator.
- DODBIN_PATH report: no environment variable of that name exists in src/lib/scripts. The two
  live local constants (`DEFAULT_DODBIN_PATH` in scripts/live_positions_cron.ts:104 and
  `DODBIN_PATH` in services/reporting_scheduler_service.ts:116) are used; nothing dead to remove.

## 4. CLI

- `lib/cli/parse.ts` (shared long kebab / --no-* / --limit / --help / deny --token flags;
  `cliStatus` to stderr; stdout stays data only).
- CI exit-code confirmation: `.github/workflows/r2-staleness-alert.yml:67-70` says exit 2 is
  intentionally treated as a FAILURE (degraded alerts). CI does NOT accept 2 as success;
  existing scripts still use 0/1. Adopting exit 2 needs a per-job tolerant wrapper first.
- Test renames: tests/agent_key_collision.test.ts → tests/agent_key_collision.integration.test.ts;
  tests/ranking_rollup_uses_agentKey.test.ts → tests/ranking_rollup.integration.test.ts.
  `rg` found no package.json/.github/scripts references to the old paths.
- Existing fixtures keep their current setup; new/updated tests use injected env/overrides rather
  than mutating Bun.env. Fixture name/hash logging is a convention for adopted suites.

## 5. Output envelope

- `lib/output/envelope.ts`: v2 { meta, data } fields plus a v1/v2 `readOutputEnvelope` shim.
- Current flat-JSON producers are NOT mass-migrated; the shim lets consumers read both.

## 6. Load context / diagnostics

- `lib/errors/policy.ts`: STRICT_LOAD_CONTEXT / PROD_LOAD_CONTEXT + onDiagnostic handler;
  warningCount>0 → exitCodeForWarnings=2. No existing call site's strictness was changed.
- Unconditional fatal facts encoded and tested: unresolvedGapCents !== 0n, totalPicks > 64,
  HTTP 412, login HTML-on-200.

## 7. READMEs

- `lib/identity/README.md` and `lib/ranking/README.md` cover Owns, Doesn't own, Contract,
  Config, Source/Window boundary, Failure mode.
