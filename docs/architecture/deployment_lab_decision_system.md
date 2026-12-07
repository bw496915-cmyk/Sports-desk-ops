# Deployment Lab decision system: design dossier

Status: implemented MVP, evidence-labelled. Scope: `lib/deployment_lab/`,
`scripts/deployment_lab.ts`, `tests/deployment_lab.test.ts`, and the sanitized
fixtures in `tests/fixtures/deployment-lab/`.

This is deliberately **not** a tab layout. It is a small decision engine that
starts from raw, timestamped evidence and refuses to call missing or stale
evidence healthy.

## 1. Decision inventory

| ID                       | Question                                                 | Cost of a wrong answer                                                                             |
| ------------------------ | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `deploy_now`             | Can we deploy now?                                       | A false YES ships a bad build; a false NO blocks a good release.                                   |
| `production_health`      | Is production healthy, merely reachable, or unreachable? | HTTP 200 is treated as health and hides Access login pages, degraded daemon state, and stale data. |
| `active_failure_domains` | Which failure domains are active?                        | The operator follows the wrong runbook and lengthens MTTR.                                         |
| `build_matches`          | Is the running build the build we think it is?           | Health and rollback judgements describe the wrong code.                                            |
| `evidence_fresh`         | Is this reading fresh, stale, or unknown?                | A stale snapshot after an incident is worse than no snapshot.                                      |
| `next_action`            | What is the next safe action?                            | Acting on the wrong signal can publish placeholder data or rotate a healthy credential.            |

The inventory is capped at six because additional decisions must first prove a
distinct action or failure domain; a seventh question currently would duplicate
`next_action` or `production_health`.

## 2. Raw material and signal-to-decision matrix

The engine consumes only `RawEvidence` rows with a source, subject, observed and
collected timestamps, adapter provenance, payload, and SHA-256 content hash.

| Signal                | Raw source                                                     | Freshness SLO | Decisions it can change                    |
| --------------------- | -------------------------------------------------------------- | ------------- | ------------------------------------------ |
| `rex.control`         | Rex CLI `whoami`, `client ls`, app `actions`, socket existence | 15 s          | deploy, failure domains, freshness         |
| `delivery.pagesToken` | `./bin/dx status` raw text                                     | 30 s          | deploy, failure domains                    |
| `delivery.scalar`     | Scalar portal response body/headers                            | 30 s          | deploy, production health, failure domains |
| `delivery.docs`       | docs DNS answers + raw HTTP response                           | 30/60 s       | deploy, production health, failure domains |
| `delivery.r2`         | R2 graph and OpenAPI raw HTTP responses                        | 30 s          | deploy, production health, failure domains |
| `runtime.daemon`      | raw `/health` body, status and headers                         | 20 s          | deploy, production health, failure domains |
| `runtime.vps`         | raw `journalctl` result over SSH                               | 30 s          | deploy, failure domains                    |
| `runtime.build`       | local git SHA + daemon `version.gitSha`                        | 60/20 s       | deploy, build match, failure domains       |
| `data.liveBets`       | raw `/api/v2/live-bets` body and provenance                    | 15 s          | deploy, production health, failure domains |

Deliberately discarded or demoted signals:

- **Tab count / native window count.** The Rex API exposes tabs as sessions'
  `windows`; native macOS windows are client-local. Neither changes a deployment
  decision.
- **A bare HTTP 200.** It is only a transport result. The evaluator checks the
  body and headers for Access login markers and parses daemon status/dataStatus.
- **Free-text Board summaries.** They are derived conclusions, not evidence.
- **A green icon without an age.** Every signal carries its observed timestamp and
  freshness SLO.

## 3. Failure-domain / fault tree

```text
deploy_now is unsafe
├── control
│   ├── Rex socket/server missing          -> rex.control DEGRADED
│   ├── Remote Control disabled            -> rex.control DEGRADED
│   └── hosted web client SSO              -> expected; does not imply healthy production
├── delivery
│   ├── Pages token missing                -> delivery.pagesToken DEGRADED
│   ├── Access login page with HTTP 200    -> delivery.scalar/docs DEGRADED
│   ├── docs DNS absent or HTTP failure    -> delivery.docs DEGRADED
│   └── R2 graph/OpenAPI 401               -> delivery.r2 DEGRADED
├── runtime
│   ├── daemon unreachable or 200-degraded -> runtime.daemon DEGRADED/UNREACHABLE
│   ├── daemon dataStatus stale            -> runtime.daemon DEGRADED
│   ├── R2 pipelines stale (>24h)          -> runtime.daemon DEGRADED
│   ├── VPS SSH unreachable                -> runtime.vps DEGRADED
│   ├── local git SHA != deployment artifact -> runtime.build DEGRADED
│   ├── daemon SHA != deployment artifact    -> runtime.build DEGRADED
│   └── no independent deployment artifact   -> runtime.build UNKNOWN
└── data
    ├── no live-bets source                 -> data.liveBets UNKNOWN
    ├── fallback data used                  -> data.liveBets DEGRADED
    └── provenance older than 120 s         -> data.liveBets STALE
```

Dependency notes:

- A reachable Cloudflare edge does not prove R2 object authorization; R2 401 is
  a delivery failure even when Scalar returns 200.
- A daemon HTTP 200 does not prove health; `status`, `dataStatus`, and
  `degradedReasons` are parsed.
- A daemon self-reported SHA is not independent proof. `runtime.build` is
  UNKNOWN until a deployment manifest supplies `{gitSha, artifactHash,
source, deployedAt}`; only then can the local, deployment and daemon SHAs be
  compared.
- A build SHA match does not prove freshness; build and daemon evidence have
  separate ages.
- The hosted Rex web client's Vercel SSO is expected control-plane behavior, not
  a production-health signal.

## 4. State model, transitions and provenance

States, highest precedence last:

| State      | Meaning                                           |
| ---------- | ------------------------------------------------- |
| `OK`       | Fresh evidence supports the decision.             |
| `DEGRADED` | Fresh evidence proves an active failure.          |
| `STALE`    | Evidence exists but is older than its SLO.        |
| `UNKNOWN`  | Evidence is missing, malformed, or contradictory. |

Rules:

- Raw tier state is the worst signal state in the tier (`UNKNOWN` > `STALE` >
  `DEGRADED` > `OK`).
- Degradation or staleness takes effect immediately.
- Recovery from a non-OK state requires **two consecutive clean samples** by
  default. The state file carries `okStreak`; a single clean sample stays in the
  prior state with a recovery note.
- Missing evidence is never converted to zero, OK, or a healthy-looking empty
  collection.
- Evidence hashes are verified before evaluation; a tampered row throws
  `EvidenceIntegrityError` before a decision is produced.
- Every evaluation includes the evidence hash list, the evaluator version, the
  evaluation hash, and the evidence rows used by each decision.

Freshness SLOs are source-specific: Rex 15 s, HTTP 30 s, DNS 60 s, daemon 20 s,
live-bets 15 s, git 60 s, status 30 s, journal 30 s. These are contracts, not
display hints; a reading older than the SLO makes the tier `STALE`.

Provenance fields per evidence row: source, subject, observed time, collected
time, adapter name, command/URL where applicable, HTTP status/headers where
applicable, content hash.

### Anti-flap recovery

Recovery is no longer just "two clean samples":

- **Spacing:** a recovery sample must arrive at least `RECOVERY_MIN_SPACING_MS`
  after the previous sample.
- **Distinctness:** the tier sample hash must advance based on the upstream
  payload/watermark, not the local poll `collectedAt`; a repeated cached
  response cannot count as a second clean sample.
- **Quarantine:** more than the configured flap limit of OK/non-OK transitions
  inside the flap window latches the tier as `QUARANTINED_FLAPPING`. Deploy remains `NO`; the tier clears only
  after the configured quarantine soak and a new clean sequence. The transition
  ring is persisted in replay state. The 30 s spacing, 15-minute window, three
  transitions, 30 s skew tolerance, 60 s edge-cache age and 30-minute watermark
  age live in `DEPLOYMENT_LAB_THRESHOLDS` (`lib/deployment_lab/thresholds.ts`)
  (`[layout]`); the evaluator imports that generated module.

## 5. Placement and packaging

- `lib/deployment_lab/` stays in the root shared `lib/` tree; it is not package-private.
- `scripts/deployment_lab.ts` stays the canonical root target.
- `packages/sportsdesk-ops/bin/sportsdesk-deployment-lab.ts` is a symlink to that
  target, and `sportsdesk-deployment-lab` is registered in both the root and
  package `bin` maps and as the `deployment-lab` package script.
- Verified with `bun run --filter sportsdesk-ops cli:bins`, which listed
  `bun x sportsdesk-deployment-lab` -> `scripts/deployment_lab.ts`.
- `cli/README.md` is regenerated from the root manifest.

## 6. Minimum operator surfaces

The implementation intentionally does not add tabs, panes, or a dashboard. The
smallest useful surfaces are the CLI commands in `scripts/deployment_lab.ts`:

```sh
# Inventory of decisions, signals and SLOs
bun scripts/deployment_lab.ts matrix

# Record live raw evidence into content-addressed R2; prints the evidence manifest
bun scripts/deployment_lab.ts record --repo .

# Evaluate the R2 evidence manifest; CAS-updates state and appends audit by default
bun scripts/deployment_lab.ts evaluate \
  --manifest manifests/deployment-lab-evidence/latest \
  --at 2026-12-06T22:00:00Z

# Deterministic replay against the same R2 evidence (read-only)
bun scripts/deployment_lab.ts replay \
  --manifest manifests/deployment-lab-evidence/latest \
  --at 2026-12-06T22:00:00Z

# Test-fixture-only path; never writes local state or audit JSONL
bun scripts/deployment_lab.ts evaluate \
  --fixture tests/fixtures/deployment-lab/baseline.evidence.jsonl \
  --at 2026-12-06T22:00:00Z

# Red-team case and the guard that catches it
bun scripts/deployment_lab.ts red-team
```

`evaluate --explain` emits a deterministic Proof Trace: verdict, each failing
signal/predicate, and the exact evidence SHA-256 used, followed by the passing
gates. It is generated from the evaluation, not prose.

A surface is only allowed if it changes a decision or proves a state. `matrix`
and `red-team` are documentation/diagnostic surfaces; they do not add a new
monitor.

## 7. Verification plan and evidence

| Check                         | How it is verified                                                                                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Raw evidence integrity        | Every fixture row's SHA-256 is verified; tampered hashes throw.                                                                                                                                                                                         |
| No false green                | A deploy YES requires every tier OK, fresh evidence, and a build match. Property test across all scenarios.                                                                                                                                             |
| Access login with HTTP 200    | Red-team fixture asserts `delivery.scalar/docs` DEGRADED and `deploy_now` NO.                                                                                                                                                                           |
| Daemon 200 with degraded body | Red-team/degraded fixtures assert `runtime.daemon` DEGRADED and `production_health` DEGRADED.                                                                                                                                                           |
| Staleness                     | Stale fixture asserts every signal STALE, `evidence_fresh` NO, `deploy_now` NO.                                                                                                                                                                         |
| Missing evidence              | Unknown fixture asserts UNKNOWN, never OK.                                                                                                                                                                                                              |
| Hysteresis                    | Degrade immediately; one clean sample stays degraded; two clean samples recover.                                                                                                                                                                        |
| Deterministic replay          | Same evidence and `--at` produce the same evaluation hash twice.                                                                                                                                                                                        |
| Audit                         | Audit chunk contains evidence provenance/evaluation hash; generation descriptor + bounded latest ring.                                                                                                                                                  |     |
| R2 persistence                | Evidence objects and state/audit objects are content-addressed; manifests use strict CAS and the fake R2 client proves a stale ETag yields HTTP 412 with zero rebases.                                                                                  |
| Live adapters                 | Before the R2 cutover, `record` captured 11 raw rows against the local services. The live R2 path is implemented and covered by the in-memory CAS client; no live R2 write was performed in this session because R2 credentials are not available here. |

Executed (2026-12-06, Bun 1.4.5):
`bun test tests/deployment_lab.test.ts` → **42 pass, 0 fail**.
`bun test tests/deployment_lab_producer_gate.test.ts` → **17 pass, 0 fail** (lease issuance/verification, R2 lease round-trip, gate, override audit, producer CAS).
`bun test tests/deployment_lab_alerts.test.ts` → **10 pass, 0 fail**.
`bun test tests/deployment_lab_r2_live.test.ts` → **2 pass, 1 skip** by default (the real-R2 case is gated).
Total deployment-lab suite after shared CLI runner: **133 pass, 1 skip, 0 fail, 825 assertions**.
Worker suite: **8 pass, 0 fail**.
The live capture result before the R2 cutover was `deploy_now=NO`,
`production_health=DEGRADED`, failure domains including Pages token, docs
DNS/HTTP, R2 401, daemon degraded/stale and VPS SSH, and
`build_matches=UNKNOWN` because the workspace has no independent deployment
manifest. The daemon's self-reported SHA is not accepted as proof. The local
JSONL path has been removed from live record/evaluate; only test fixtures remain
local.

### Independent operator drill

Protocol: a person who did not write the evaluator receives only a raw evidence
file and the six decision questions. They must answer without reading
`lib/deployment_lab/evaluate.ts` or the expected outcomes. Record:

- answer per decision;
- wall-clock time from question display to final answer;
- confidence per answer;
- any evidence they had to ask for.

Acceptance: **6/6 correct decisions**, no false YES, and a recorded time. The
drill should be repeated for the Access-200 red-team case and a stale case.

Independent-agent drill (not a human), 2026-12-06: the operator given only raw
evidence answered **deploy NO**, **production merely reachable/degraded**, named
the Access auth gate, GSLive expiry, stale backing data and degraded daemon, and
answered **build match only on daemon self-report**. That last answer exposed a
real design gap: the engine originally treated the daemon SHA as independent
proof. The gap is now encoded as `runtime.build=UNKNOWN` without a deployment
manifest, and a regression test covers it.

Timed blind independent-agent runs now pass all three scenarios: healthy
12,385 ms (6/6), Access-200 55,593 ms (6/6) and stale-daemon 24,895 ms (6/6).
The times include agent/tool latency and are **not** human time-to-answer. The
contract fixes were explicit action values for `next_action`, a stale-domain
rule for `active_failure_domains`, and an `answerHint` on every decision. A
human drill is a tracked post-merge follow-up; it is not claimed as run.

## 8. Red-team case

Failure: **HTTP 200 is not health.**

Scenario: Cloudflare Access returns its sign-in page with HTTP 200, and the
daemon returns HTTP 200 with `status=degraded` and `dataStatus=stale`.

False conclusion: the console says production is healthy because both probes
returned 200.

Additional false-green fixtures and predicates:

| Fixture                      | Predicate                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------- |
| `red-team-frozen-watermark`  | fresh HTTP 200 but 45-minute-old data watermark → data `STALE`, freshness `NO`, deploy `NO` |
| `red-team-edge-cache-hit`    | `CF-Cache-Status: HIT` + `Age: 420` → delivery `STALE`, freshness `NO`                      |
| `red-team-silent-truncation` | active slate + zero rows or non-zero reconciliation gap → data `DEGRADED`                   |
| `red-team-clock-skew`        | timestamp >30 s in the future → affected signal `UNKNOWN`, freshness `UNKNOWN`, deploy `NO` |
| `red-team-version-skew`      | per-surface manifest digests disagree → build `DEGRADED`, deploy `NO`                       |
| `red-team-access-302-loop`   | 302 to Cloudflare Access login → delivery `DEGRADED`, deploy `NO`                           |

Guard and proof:

- `evaluate` inspects the response body and headers for
  `cloudflareaccess.com`, the Vercel sign-in marker, and Cloudflare Access login
  text before accepting a 200.
- It parses daemon `status`, `dataStatus`, and `degradedReasons`; a 200 with a
  degraded body is DEGRADED.
- `deploy_now=YES` additionally requires every tier OK, fresh evidence, and
  `build_matches=YES`.
- Fixtures: `tests/fixtures/deployment-lab/red-team-access-200.evidence.jsonl`
  and `red-team-access-only.evidence.jsonl`.
- Tests: `red team: HTTP 200 Access login and degraded daemon are not healthy`
  and `red team: an isolated HTTP 200 Access login makes production DEGRADED`.

## 9. Deploy lease and control-plane gate

The evaluator remains advisory until `dx deploy` / `dx ship` checks a short-lived
`DeployLease`:

- `lease_ttl_ms` is compiled from `design/tokens.toml` into
  `DEPLOYMENT_LAB_THRESHOLDS.leaseTtlMs` (120000).
- `evaluate --manifest ... --issue-lease --target-sha <sha>` issues a lease only
  when `deploy_now=YES`, every tier is `OK`, build/freshness/failure-domain gates
  pass, and `SPORTSDESK_DEPLOY_LEASE_SECRET` is set.
- The lease binds `targetGitSha`, `evidenceManifestHash`, `decision=YES`,
  `issuedAtEpochMs`, `expiresAtEpochMs` and `hmacSha256`.
- Leases are stored in R2 at `manifests/deployment-lab-lease/latest` through the
  same strict CAS path. No local lease files exist.
- `dx deploy` and `dx ship` verify the HMAC in constant time, target HEAD, decision
  and expiry before staging anything. Missing/invalid/expired leases fail closed.
- `--override-reason "<ticket>"` requires a non-empty reason and first writes an
  immutable `manifests/deployment-lab-override/latest` audit record with actor,
  reason, target SHA, evidence hash and wall-clock time. If the audit write fails,
  the deploy aborts.
- After a successful Pages deploy, the producer writes
  `DeploymentManifest` with `SurfaceProvenance` entries through
  `manifests/deployment-lab/latest`; every surface must carry a git SHA, artifact
  hash, platform deployment id and deployment time. A 412 is fail-closed with no
  rebase.

The WallClock boundary is `WallClock.nowMs()`; lease issuance, gate checks and
override timestamps do not call `Date.now()` directly. The signing secret is
registered in `lib/secret_manifest.ts` and never appears in output, errors or
serialized leases.

### Audit generations and 412 reconciliation

Audit writes no longer grow one manifest array. Each evaluation batch becomes
`chunks/<sha256>.bin`; an immutable
`generations/deployment-lab/gen-<u32>-<merkle16>` descriptor records chunk SHA,
parent generation and `WallClock.nowMs()`. The latest manifest is fixed-size:
`generationU32`, `merkle16`, `latestChunkKey`, `latestGenerationKey`, and a ring
bounded by `audit_manifest_max_generations`.

Every deployment-lab CAS promotion attaches `x-amz-meta-write-id` and
`x-amz-meta-sha256` (deterministic write id + canonical manifest digest). On
HTTP 412, one read-only metadata read distinguishes an already-committed retry
from a true conflict. Matching metadata returns idempotent success; a mismatch
raises `ERR_R2_MANIFEST_CAS_REJECTED` with zero rebases. Credentials and signed
headers never appear in these errors.

### Telegram transition alerts

`lib/deployment_lab/alerts.ts` sends only on reportable transitions: `OK` to a
non-OK state, non-OK to `OK`, entering/exiting `QUARANTINED_FLAPPING`, and
`--override-reason` bypasses. The transition key is persisted in the R2 replay
state's `alerts.lastKey`; steady polls and duplicate retries are suppressed.
The body carries the verdict, failing predicates with evidence SHA-256, and the
manifest generation, with no headers or secrets. The Telegram request is bounded
by `telegram_alert_timeout_ms` through an `AbortController`; delivery failure is
structured and never changes `deploy_now` or the persisted R2 state.

## 10. Phase 1 ProbeProof and Witness

Phase 1 Steps 1–2 add the pure contracts and verifiers; endpoints, shadow
`--use-proof` and Pages proof follow in Steps 3–5.

- `ProbeProofPayload` binds a 128-bit nonce, release id, artifact SHA-256,
  surface, active-slate/row scope, watermark, row count, signed conservation gap
  and surface clock. Ed25519 signatures are verified against a versioned
  keyring anchored by `trustRootId`; revoked/expired/wrong-scope keys are FALSE,
  unknown keys are UNKNOWN.
- `BuildAttestation` is signed by a distinct `release-attestation` key role and
  binds git SHA, release id and per-surface artifact digests. Missing
  attestation is UNKNOWN; invalid, expired or mismatched attestation is FALSE.
- The Phase 1 nonce cache is verifier-local, TTL-bound and bounded by
  `probe_nonce_cache_max_entries`. Evicting an unexpired nonce lifts an
  `evictionFloorMs`; a proof issued at or before that floor is UNKNOWN
  (`NONCE_CACHE_SATURATED`), never silently accepted. Atomic Durable Object/R2
  replay protection is a Phase 2 prerequisite.
- `witness.ts` implements strong Kleene `k3And` (min), `k3Or` (max), `k3Not`,
  an explicit `deploy_allowed` root, `pruneNonTrue` for rendering, and
  `FALSE → HOLD_AND_RESOLVE`, `UNKNOWN → INVESTIGATE_VISIBILITY`,
  `TRUE → PROCEED`. Empty AND is UNKNOWN; empty OR is FALSE and cannot be
  inverted by `k3Not` into TRUE. `pruneNonTrue` is copy-on-write and never mutates
  the audit tree. A verifier-supplied `expectedActiveSlate` mismatch is FALSE;
  the source of that expectation is wired in Step 4, never the surface itself.
- The full witness is the audit representation; pruning is render-only.
- Existing Access/cache heuristics remain shadow-only under the eventual
  `--use-proof` flag; Pages has no runtime signer until the Worker proof or
  platform attestation path lands.

### Phase 1 Step 3: `/_proof` endpoints

`POST /_proof` is implemented through `lib/deployment_lab/proof_endpoint.ts` and the
cross-runtime signer `lib/deployment_lab/proof_signer.ts`. The verifier and signer share
`lib/deployment_lab/proof_canonical.ts`; the signer imports Web Crypto lazily and never imports
Node built-ins.

- `405 ERR_PROOF_METHOD_NOT_ALLOWED` for non-POST, before auth or signer loading.
- `401 ERR_PROOF_UNAUTHORIZED` with constant-time bearer comparison.
- `400 ERR_PROOF_BAD_CHALLENGE` for invalid JSON or a nonce outside the 128-bit hex contract.
- `413 ERR_PROOF_BODY_TOO_LARGE` above `probe_proof_max_body_bytes`.
- `503 ERR_PROOF_SIGNER_UNAVAILABLE` for a missing signer/attestation, unreadable state, timeout
  or non-integer clock; there is no unsigned fallback.
- `200` responses always carry `Cache-Control: no-store, no-cache, must-revalidate`; the Worker
  route also uses a bounded `AbortController` around the DO read.

The Bun daemon route reads the live Pending artifact for watermark/row count and fails closed
until a conservation-gap source is available; it will not sign a fabricated zero gap. The Worker
route reads the collector Durable Object flush watermark/counts and signs a Worker-surface proof.

### Phase 1 Step 4: shadow `--use-proof`

`lib/deployment_lab/evaluator.ts` computes a ShadowParityDiff alongside the legacy
evaluation: legacy verdict and next_action stay authoritative, while a ProbeProof POST is verified
through the same K3 witness. The diff carries traceId, surface, legacy verdict, K3 root, witness
action, mismatch class, non-leaf reasons and probe latency; it is emitted as JSON on stderr and
never changes the legacy exit code. `bun scripts/deployment_lab.ts evaluate --use-proof` and
`./bin/dx deploy --use-proof` (including `ship`, which delegates to deploy) use this path.

- Expected active slate is read from the verifier-side evidence manifest
  (`expectedActiveSlateFromEvidence`), never from the displayed surface. Missing or stale snapshots
  leave it undefined.
- The daemon proof state now reads the live Pending artifact's real
  `unresolvedGapCentsTotal`, row count and capture watermark. A missing gap, a gap above the safe
  integer range, or a watermark older than `probe_watermark_max_age_ms` keeps the endpoint
  fail-closed at 503.
- `ERR_DEPLOY_HOLD_AND_RESOLVE` and `ERR_DEPLOY_INVESTIGATE_VISIBILITY` carry distinct exit codes
  40/41 and HTTP 409/503. They are unit-tested but not yet used for enforcement; hard blocking waits
  for the Phase 2 atomic nonce store.
- Red-team parity tests cover spoofed activeSlate, daemon 503, revoked key, nonce replay, cache
  saturation, clock skew and stale watermark.

### Phase 1 Step 5: Pages proof

- `scripts/build_pages_attestation.ts` computes a canonical SHA-256 over the sorted
  `{relative path, file sha256}` Pages dist manifest, then signs a `BuildAttestation` with the
  **release-attestation** key (`PAGES_RELEASE_ATTESTATION_KEY`). This key is CI-only and is never
  present in the Pages Function environment.
- `functions/_proof.ts` implements POST `/_proof` through the shared handler with
  `surface: "pages"`. It embeds the release-signed attestation, signs the nonce challenge with
  `PAGES_PROOF_SIGNING_KEY`, and returns `Cache-Control: no-store, no-cache, must-revalidate`.
- Before signing, the Function rejects a runtime `CF_PAGES_COMMIT_SHA` that differs from the
  attested `releaseId`, a manifest digest that differs from `attestation.artifacts.pages`, or a
  missing signer/attestation with 503. It never self-signs an attestation.
- Pages state semantics: `rowScope = "pages-bundle"`, `rowCount = assetCount`,
  `watermarkMs = builtAtMs`, `activeSlate = true`, `conservationGap = 0`. Pages freshness uses
  the separate `probe_pages_max_age_ms` (90 days); the short live-tick watermark TTL does not apply
  to a static deploy.
- The build script excludes its own `--out` file from the recursive dist hash, so writing the
  attestation inside `dist/` stays deterministic across re-runs.
- Tests cover manifest determinism, build-script attestation verification, Function round-trip,
  embedded attestation, GET 405, tampered digest/commit drift/missing attestation 503, wrong
  surface key FALSE and payload semantics.

### Phase 2A: atomic nonce ledger

`workers/proof-nonce-ledger` is a single-writer SQLite Durable Object plus a bearer endpoint:

- `POST /_nonce/consume { nonce, surface, issuedAtMs, expiresAtMs }`
- One `INSERT OR IGNORE INTO consumed_nonces` statement; `rowsWritten === 1` is `OK`, `0` is
  `REPLAY` (409). The endpoint validates 128-bit hex nonces, known surfaces and expiry bounds.
- `alarm()` deletes expired rows and reschedules to the next minimum expiry; the table stays
  bounded without an eviction-floor saturation window.
- `HttpNonceLedgerClient` maps 200/409 to OK/REPLAY and every transport/auth/5xx fault to
  `UNAVAILABLE`. `verifyProbeProof` uses the ledger when supplied; `UNAVAILABLE` is UNKNOWN with
  `NONCE_LEDGER_UNAVAILABLE`, never TRUE. The verifier-local cache remains the default.
- All deployment-lab CLI entrypoints share `lib/deployment_lab/cli_runner.ts`, which owns shadow
  proof parsing, ledger config resolution, `ShadowParityDiff` stderr emission and diagnostic-only
  failures. `packages/sportsdesk-ops/bin/sportsdesk-deployment-lab.ts` is a symlink to
  `scripts/deployment_lab.ts`, not a second implementation.
- `scripts/deployment_lab.ts --use-proof` uses the ledger when
  `PROOF_NONCE_LEDGER_URL` and `PROOF_NONCE_AUTH_TOKEN` are configured; enforcement stays
  shadow-only until Phase 2C. A partial configuration is `MISCONFIGURED` and resolves to a
  fail-closed UNAVAILABLE ledger, never a silent local-cache downgrade.
- `verifyProbeProof` validates the signature, key role/status/validity and nonce TTL **before**
  calling the ledger, so an unauthenticated caller cannot burn valid nonces or bloat the DO.
- The endpoint rejects `expiresAtMs > now + probe_nonce_ttl_ms + probe_max_clock_skew_ms` with 400.
- `workers/proof-nonce-ledger/wrangler.toml` declares the `ProofNonceLedger` DO binding and
  `new_sqlite_classes = ["ProofNonceLedger"]` in the `v1` migration.

The Durable Object contract is tested where possible under Bun (SQLite state machine, alarm
scheduling, HTTP validation, client mapping), while the actual DO binding is exercised by
Cloudflare in deployment.

## 11. R2 persistence contract

Live persistence is **not local JSONL**:

| Object              | Key                                               | Rule                                                            |
| ------------------- | ------------------------------------------------- | --------------------------------------------------------------- |
| Evidence row        | `deployment-lab/evidence/<sha256>.json`           | Content-addressed, immutable; `If-None-Match: *`                |
| Evidence manifest   | `manifests/deployment-lab-evidence/latest`        | Generation object + strict CAS; 412 fails with zero rebases     |
| Replay state        | `manifests/deployment-lab-state/latest`           | Content-addressed state object + CAS manifest                   |
| Audit chunk         | `chunks/<sha256>.bin`                             | Immutable content-addressed batch; idempotent PUT               |
| Audit generation    | `generations/deployment-lab/gen-<u32>-<merkle16>` | Immutable descriptor: chunk SHA, parent generation, timestamp   |
| Audit manifest      | `manifests/deployment-lab-audit/latest`           | Fixed-size latest pointer + bounded generation ring; strict CAS |
| Deployment manifest | `manifests/deployment-lab/latest`                 | CAS-written by the post-deploy producer                         |
| DeployLease         | `manifests/deployment-lab-lease/latest`           | CAS-written lease rows; no local files                          |
| Override audit      | `manifests/deployment-lab-override/latest`        | Immutable CAS audit row before an override deploy               |

The store locks the bucket to `sportsdesk-ops-reports`. Manifest promotion reuses
`lib/r2_manifest_cas.ts`: a signed PUT with `If-Match` / `If-None-Match`, and an
HTTP 412 fails with zero rebases. Tests use an in-memory `CasR2ClientLike`; no
network or credentials.

All four CAS pointers use the repository's canonical root prefix
`manifests/<sink>/latest`, so existing R2 layout/lifecycle scans see them:
`manifests/deployment-lab/latest` (deployment artifact),
`manifests/deployment-lab-evidence/latest`,
`manifests/deployment-lab-state/latest` and
`manifests/deployment-lab-audit/latest`.

The two error codes used by this path are already canonical:
`ERR_R2_MANIFEST_CAS_REJECTED` (HTTP 412, exit 74) is registered in
`lib/r2_manifest_cas.ts` and `docs/security-plugin-contract.md`;
`ERR_CF_R2_CREDENTIALS_MISSING` (exit 65) is raised by the shared
`createScopedR2S3Client` and listed in the same contract. No new fault code was
added.

Test fixtures under `tests/fixtures/deployment-lab/` stay test-only. The CLI
`--fixture` path is documented as test-only and never persists state or audit.

HTTP evidence is sanitized before hashing: `Authorization`, `Cookie`,
`Set-Cookie`, `CF_Authorization`, `CF-Access-Client-Secret`,
`CF-Access-JWT-Assertion` and `Proxy-Authorization` are replaced with
`REDACTED`, as are signed query parameters. `r2_store.recordEvidence` rejects
any unredacted secret header/query as a second fail-closed boundary.

Deferred producer work: per-surface Cloudflare deployment metadata collection
beyond the Pages producer. Chunked audit generations, 412 idempotency
reconciliation, the gated live R2 smoke test and Telegram transition alerts are
in this branch.

## 12. Limitations and assumptions

- The evaluator is only as good as the raw evidence supplied. Live adapters are
  best-effort; if SSH or a service is unavailable, evidence is recorded as
  unreachable rather than skipped.
- The VPS journal collector requires an SSH alias; it does not contain a
  credential or bypass Cloudflare Access.
- Native macOS window counts are not available from the Rex server API and are
  out of scope.
- There is no deployment manifest producer in this branch, so live
  `build_matches` is UNKNOWN by design. The R2 contract is locked; writing it
  from `dx deploy` / `dx ship` is the immediate follow-up PR.
- The live R2 path was not exercised against real credentials in this session;
  the CAS and content-addressed store are covered with the in-memory client.
- A human time-to-answer number has not been measured; only the protocol and an
  independent-agent check exist.
- `record` is read-only and does not deploy, rotate credentials, or follow
  redirects.
- The fixtures are sanitized raw shapes, not live customer data.
- Human time-to-answer has not been measured yet; the protocol above is the
  gate for claiming that result.

## 13. Provenance

- Rex CLI behavior: measured locally on Rex 1.0.1 (`rex whoami`, `client ls`,
  keymap/actions) and the Rex docs contract for full IDs, JSON output and exit
  statuses.
- Deployment health/daemon/live-bets shapes: captured from the local SportsDesk
  services on 2026-12-06; fixtures retain the raw shape but use synthetic values.
- Tests and live capture timestamps are in the test output and audit rows.
