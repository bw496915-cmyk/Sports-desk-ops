# Desk credential registry

`config/desk-credential-registry.json` is a names-only list of the keys and credentials found in
the active desk repos: which repo reads each one, which store holds it, and who may rotate it. It
holds no values. Nothing that reads it touches the keychain, the environment or any secret store.

**Coverage is partial.** `coverage.status` in the file is `partial`, and each repo's `method` and
`gaps` say what was and was not scanned. The check rejects `complete` while any gap is listed. The
`lib/secret_manifest.ts` entries (35) and the document-proxy manifest (11 names) are complete; the
rest comes from name scans of each repo and can miss names (see "Known gaps").

## Who owns what

- **Brenda owns every secret store.** No bot owns the keychain, 1Password, the browser sign-in
  vault, GitHub Actions secrets, the VPS env files or the box environment. Bots may use a
  credential only for the job Brenda gave them. They may not rotate, copy, move or delete one.
- `rotation: "owner-only"` marks every credential and identifier. `"not-applicable"` marks
  config flags that sit in `lib/secret_manifest.ts` but are not secrets.
- Browser sign-in for Fantasy402, PLIVE and Manager Tools stays vault-only (`vault:browser-sign-in`).

## Owner updates for the Mac collectors

The owner page at `keys.bookdeskops.com` accepts a replacement password for
one of the two configured collectors. Only the owner can submit an update.
Sign in with the one-time PIN sent to the approved email address. Enter the
PIN only on the Cloudflare Access sign-in page. Anyone with access to that
inbox can sign in to production. Never enter the Mac login password, PIN or
a session token in the collector form. The page cannot display a stored
password, change accounts, rotate a provider password or edit the browser vault.

Wait for the connection check before entering the current password twice.
Select **Save replacement on Mac** and wait for the result. If the connection
drops, reconnect and check the latest save before retrying. The owner page
keeps the collector name, result code and time in memory for up to 15 minutes
or until the service restarts. It never stores the password in the receipt.

- GSLive uses the existing Keychain username and tests report access before
  persisting a verified session and then the supplied password. After a
  confirmed save the service requests an immediate check from the dedicated
  GSLive LaunchAgent. Its five-minute schedule remains the fallback. Check
  the report status separately. A failed Keychain write can leave a verified
  session in place with the previous password.
- Fantasy402 uses the current LaunchAgent's private 0600 materialized
  `f402-session.env`. The owner can replace its password without interrupting
  an active session. The service validates the file with Bun and checks the
  saved value. The provider checks it at the next login. Rebuilding the file
  from 1Password will replace this local change, so keep that source current.
  Avoid simultaneous manual edits or reinstallation during an update.

The dedicated local service uses a private Unix socket in
`~/.local/state/sportsdesk/collector-access` and a separate Cloudflare Tunnel.
Configure separate staging and production Access applications. Both allow
one owner email, use only the one-time PIN identity provider, enforce a
15-minute session and reject service tokens. Keep biometric MFA on staging.
Disable independent MFA only on the production Access application for
`keys.bookdeskops.com`. Leave organization settings unchanged.
Each mode's private JSON configuration holds `hostname`, `issuer`, `audience`,
`owner`, `staging` and the absolute `f402Journal` path. Install the launchd
template once for each mode. Configure tunnel ingress per hostname with
Access required and the matching audience, then finish with a 404 rule.
Staging is read-only. A change uses a one-minute, single-use encrypted request
bound to the signed session and collector. There is no notification path.

If access is in doubt, disable the new Access applications with a deny policy
and boot out the dedicated `com.sportsdesk.collector-access-tunnel` job. Leave
the session refreshers running. Do not remove Access protection while routing
traffic to an origin. Verify unsigned requests cannot reach status or updates.

## Stores

| Store id                                                                          | What it is                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `keychain:com.bookdeskops.sportsdesk`                                             | Canonical SDO `Bun.secrets` service since #558                                                                                                                                                                                                                                                                                       |
| `keychain:sportsdesk-ops`                                                         | Legacy SDO service, read-only fallback. Still holds `f402-agent-id` and `f402-password`                                                                                                                                                                                                                                              |
| `keychain:com.bookdeskops.document-proxy`                                         | Canonical document-proxy service. Holds every name in its manifest (`SYNC_TOKEN`, `TOKEN_SIGNING_KEY`, `TLS_KEY_PASSPHRASE`, `DOCS_UPSTREAM_COOKIE`, `R2_*`, `F402_*`); `secrets:f402-refresh` writes `F402_INITIAL_COOKIE` and `F402_INITIAL_TOKEN` here. Lookups read env first. Intended home for F402 API/CLI session automation |
| `keychain:com.bookdeskops.sportsdesk.verify`                                      | bookdeskops verify service (`F402_AUTH_JWT`, `F402_BEARER_TOKEN`, `F402_COOKIE`, `R2_*`)                                                                                                                                                                                                                                             |
| `keychain:dotfiles.github`                                                        | dotfiles GitHub token, entry `token`                                                                                                                                                                                                                                                                                                 |
| `dev-vars:bookdeskops`                                                            | Gitignored `.dev.vars` file in bookdeskops                                                                                                                                                                                                                                                                                           |
| `cloudflare-secrets-store:bookdeskops`                                            | Secrets Store binding from bookdeskops `alchemy.run.ts`                                                                                                                                                                                                                                                                              |
| `keychain:io.github.bw496915-cmyk.document-proxy`, `keychain:document-proxy.f402` | Legacy document-proxy services, read-only                                                                                                                                                                                                                                                                                            |
| `keychain:com.sportsdesk.telegram`                                                | `surveillance-bot-token`, read by document-proxy                                                                                                                                                                                                                                                                                     |
| `1password:SportsDesk`                                                            | `op://` refs in `.env.op`; `.1password/environments.toml` mounts `.env`                                                                                                                                                                                                                                                              |
| `actions-secret:<repo>`                                                           | Repository Actions secrets; `updatedAt` is GitHub's last-updated time                                                                                                                                                                                                                                                                |
| `vps:/opt/sportsdesk-ops/.env`                                                    | Hostinger VPS env file                                                                                                                                                                                                                                                                                                               |
| `worker-secret:<worker>`                                                          | Cloudflare Worker secret (`wrangler secret put`)                                                                                                                                                                                                                                                                                     |
| `box-env`                                                                         | Grok Bot box environment                                                                                                                                                                                                                                                                                                             |
| `env-only`                                                                        | Process environment only, never stored by the repo                                                                                                                                                                                                                                                                                   |

## Repos covered

brendadeeznuts1111: 4c-odds-integration, bookdeskops, deepseek-chat, dotfiles, platform,
sharp-crossref, turbo-cap-valley-lion. bw496915-cmyk: Sports-desk-ops, document-proxy,
sportsdesk-cloudflare-ops. Names come from env reads, workflow `secrets.*`, `.env*` example keys,
`wrangler secret put`, and `Bun.secrets` service/name pairs on each default branch, excluding tests
and fixtures. Sports-desk-ops, document-proxy, sportsdesk-cloudflare-ops, 4c-odds-integration,
platform, sharp-crossref and turbo-cap-valley-lion were scanned from local checkouts. bookdeskops,
deepseek-chat and dotfiles were scanned through the GitHub contents API, names only.

## Known gaps

- Only names ending in a credential suffix (`_TOKEN`, `_SECRET`, `_PASSWORD`, `_PASSPHRASE`,
  `_COOKIE`, `_SESSION`, `_API_KEY`, `_KEY`, `_KEY_ID`, `_JWT`, `_CLIENT_ID` and similar) were matched
  in the remote scans.
- Bun.secrets entries live on the operator machine. The registry records where code says a name is
  stored, not that the entry exists.
- Several Bun.secrets services seen in Sports-desk-ops and sportsdesk-cloudflare-ops were not
  enumerated name by name; the file lists them per repo under `coverage`.
- dotfiles: one file could not be fetched, and the archived shell file under `shell/config/archive`
  was not scanned (`HOSTINGER_API_TOKEN` comes from an earlier search hit on it).
- 4c-odds-integration, platform, sharp-crossref and turbo-cap-valley-lion were scanned once.
- Cloudflare Worker and Secrets Store contents were not listed for any repo.
- Sports-desk-ops repo links: a text search for names the registry lists under other repos found 14.
  Sports-desk-ops was added for the three with real use: `F402_API_TOKEN` (env read in
  `lib/f402_document_proxy_client.ts`), `F402_AUTH_JWT` (env and `Bun.secrets` in
  `scripts/verify-gslive-tickets.ts`) and `GITHUB_TOKEN` (keychain entry `github-token` in
  `lib/github_token.ts`). The other 11 are not counted as Sports-desk-ops use: `API_TOKEN` and
  `F402_TOKEN` are local constants in a capture script and tests, `GH_TOKEN` appears only in usage
  examples in `scripts/secrets_github.ts` comments, and `DOCS_UPSTREAM_COOKIE`, `F402_INITIAL_COOKIE`,
  `F402_INITIAL_TOKEN`, `HOSTINGER_API_TOKEN`, `SYNC_TOKEN`, `TLS_KEY_PASSPHRASE`, `TOKEN_SIGNING_KEY`
  and `surveillance-bot-token` are named in Sports-desk-ops only by this registry and this runbook.
  The Sports-desk-ops entry under `coverage` lists them.

## Excluded candidates

Seen by a scan but not recorded, because they are not credentials used by that repo:

- **Demo or example text:** bookdeskops `ACCESS_KEY` and `SECRET_KEY` (a `bun --define` demo),
  `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `PARTNER_API_KEY` (comments in docs only),
  dotfiles `SUPER_SECRET` and `NEW_TOKEN` (docs and template examples), `CSRF_SECRET` in bookdeskops
  and dotfiles (a probe note and a skill reference), deepseek-chat `STUB_KEY`.
- **Placeholders and redaction:** `REDACTED_SECRET`, `REDACTED_KEY`, `REDACTED_JWT`.
- **Not a credential:** bookdeskops `SESSION_COOKIE` and `CORS_ALLOW_CREDENTIALS`; dotfiles
  `SESSION_COOKIE`, `SERVER_KEY`, `BUN_REF_FETCH_SESSION`, `BUN_CLI_COLOR_PASS`, `SHELL_PROTON_PASS`,
  `SUBCOMMAND_BY_TOKEN`, `SURFACE_META_KEY`, `API_KIND_TOKEN`, `PROBE_LEVEL_TOKEN`,
  `ONE_PASSWORD_TOKEN` (schema and UI words) and `REX_SESSION` (blanked, not read); bookdeskops
  `API_TOKEN` and `TELEGRAM_BOT_TOKEN` (a local variable and a product label); deepseek-chat
  `HISTORY_DELETED_KEY`, `HISTORY_SNAPSHOT_KEY`, `LEGACY_API_KEY_STORAGE_KEY`, `ORG_TREE_KEY`,
  `SIDEBAR_MODE_KEY` and `SYNC_ETAG_KEY` (browser storage keys); the `ops-app` and `partner` service
  labels in bookdeskops (not `Bun.secrets` services).
- **Pattern lists:** deepseek-chat `ACCESS_KEY`, `SECRET_ACCESS_KEY`, `SECRET_KEY`, `SESSION_TOKEN`
  and `SECURITY_TOKEN` (an AWS-shaped name filter in `preflight.ts`); dotfiles `API_KEY`, `API_TOKEN`
  and `AUTH_TOKEN` (`lib/cli/secret-patterns.ts`; `API_KEY` in `bin/claude-bench.ts` is a local
  variable).
- **Vendored or documentation-only mentions:** deepseek-chat `GITHUB_TOKEN`, `NODE_AUTH_TOKEN` and
  `MYSQL_PASSWORD` (vendored Bun docs); dotfiles `NODE_AUTH_TOKEN`, `BUILDKITE_API_TOKEN` (a doc
  table, nothing reads it) and `TENNIS_NPM_TOKEN` (a README convention example).
- **Generated cross-project inventory:** dotfiles `cursor/templates/code-projects.surface.toml`
  lists names inferred from many projects, and its dotfiles section holds only
  `OP_SERVICE_ACCOUNT_TOKEN` as a credential. Names found only there were left out:
  `ANTHROPIC_API_KEY` (not in the current tree outside it), `GEMINI_API_KEY`,
  `FOURCODDS_SESSION_TOKEN`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CLIENT_ID`, `APPLE_CLIENT_ID`,
  `OPTICODDS_API_KEY`, `ODDS_API_KEY`, `S3_SECRET_ACCESS_KEY`, `S3_ACCESS_KEY_ID`, `KALSHI_*`,
  `BETFAIR_*`, `APPLE_*`, `TURNSTILE_*`, `CATALOG_*_KEY`, `CRON_SECRET`, `HEALTH_DIGEST_CRON_SECRET`,
  `SESSION_SECRET`, `TICKET_SECRET`, `PROXY_AUTH_TOKEN`, `QUANT_MODEL_TOKEN`, `UPSTREAM_FEED_TOKEN`,
  `GENIUS_SPORTS_KEY`, `NPM_PASSWORD`, `BOT_TOKEN`, `TELEGRAM_TEST_BOT_TOKEN`,
  `DESK_LOGINS_SEED_PASSWORD`, `HOUSE_AGENTS_SEED_PASSWORD`, `FANTASY402_SESSION_COOKIE`,
  `CUA_EXPECTED_BUILD_KEY` and `EDGE_IMAGE_TLS_KEY`. They belong to projects outside this set or were
  not confirmed in code.

## The check

```sh
bun run check:credential-registry
bun test tests/credential_registry.test.ts
```

It fails with `CredentialRegistryDriftError` when any `envName` or `keychainName` in
`lib/secret_manifest.ts` is missing or different in the registry, when an entry claims the manifest
but is not in it, when a store is undeclared, when an active repo has no `coverage` entry, when a repo outside the
active set is used, when `coverage.status` is `complete` while gaps remain, when one credential lists the same store twice (reported as
`CredentialRegistryDuplicateStoreError`), when keys or lists are not sorted, or when a property
named `value`, `secret`, `token` or `password` appears. `bun run verify:fast` runs it when
`lib/secret_manifest.ts`, `lib/credential_registry.ts` or the registry changes.

Adding a secret: add it to `lib/secret_manifest.ts` as AGENTS.md says, then add the same name here
with its stores. Keep keys and lists sorted by code unit.

## Env reference scan

`bun run check:env-refs` (`scripts/check_env_refs.ts`) uses `Bun.Glob` to scan source files and
compares the env names it finds with this registry. It is a static scan of file text and never reads
a live environment value. It reports (a) credential-like names missing from the registry, which
fails with `EnvRefUnregisteredError`, (b) registry names listed for this repo with no reference, and
(c) `Bun.secrets` services that are not declared stores. `--json`, `--all`, `--root`, `--glob` and
`--report-only` are supported. It is not wired into `verify:fast`.

## Open owner actions (Brenda only)

These cannot be resolved in code.

1. **`TELEGRAM_BOT_TOKEN` rotation (#672).** The bot API has returned 401 since 2026-12-05. The
   Actions secret on Sports-desk-ops was last updated 2026-11-04. Copies to update together: the
   Actions secret, the Mac keychain entry, 1Password, `/opt/sportsdesk-ops/.env`, and any other VPS
   env copies.
2. **Q004 F402 keychain.** Set `f402-password` (and confirm `f402-agent-id`) in the Mac keychain,
   then remove `F402_PASSWORD` and `F402_AGENT_ID` from the box environment.
3. **Fork PR #1 (`cursor/f402-bun-secrets`)** stays held for Brenda; it moves F402 session storage
   to `Bun.secrets`.
4. **`PLATFORM_DEPLOY_KEY`.** AGENTS.md says it left SDO CI on 2026-11-09, but the Actions secret is
   still on Sports-desk-ops (and on 4c-odds-integration, dotfiles and turbo-cap-valley-lion).
   Deleting it is Brenda's decision.
5. **`NPM_TOKEN`.** `publish-contracts.yml` references `secrets.NPM_TOKEN`, but Sports-desk-ops has
   no such Actions secret.
