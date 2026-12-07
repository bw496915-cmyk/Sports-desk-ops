# Deployment Lab decision system: operator runbook

Use this instead of reading tabs. It records raw evidence, evaluates six
deployment decisions, and keeps an audit trail. It never deploys.

Design and red-team rationale: [design dossier](../architecture/deployment_lab_decision_system.md).
The installed bin is `sportsdesk-deployment-lab`; the source target is
`scripts/deployment_lab.ts`.

## First command

```sh
bun scripts/deployment_lab.ts matrix
bun scripts/deployment_lab.ts questions
```

`matrix` lists the decisions, signals, freshness SLOs and the red-team case.
`questions` prints only the six questions for a drill.

## Deploy lease and control-plane gate

The signing secret is `SPORTSDESK_DEPLOY_LEASE_SECRET`; it is registered in
`lib/secret_manifest.ts` and must never be printed. Issue a lease only after a
fully green R2 evaluation:

```sh
bun scripts/deployment_lab.ts evaluate \
  --manifest manifests/deployment-lab-evidence/latest \
  --issue-lease --target-sha "$(git rev-parse HEAD)"
```

The lease is bound to that SHA and evidence manifest, expires after the compiled
120 s TTL, and is persisted at `manifests/deployment-lab-lease/latest`. A
DEGRADED, STALE, UNKNOWN or missing-secret evaluation issues nothing.

`dx deploy` and `dx ship` require a valid lease before any deploy step:

```sh
./bin/dx deploy
./bin/dx deploy --lease-id <lease-id>
./bin/dx deploy --override-reason "OPS-123"
```

The last form first writes an immutable R2 override record with actor, reason,
HEAD SHA and time. If that write fails, the deploy aborts. `dx ship` inherits the
same gate through `dx deploy`.

After a successful Pages deployment the producer writes the R2
`DeploymentManifest` with `pages` provenance (git SHA, dist tree hash, Pages
deployment id, UTC time). The deployment id is parsed from Wrangler output or
`CLOUDFLARE_PAGES_DEPLOYMENT_ID`; if neither is available, the producer fails
closed rather than writing an unattested manifest.

Bootstrap note: before any R2 deployment manifest exists, `build_matches=UNKNOWN` blocks lease issuance.
The first live deploy therefore uses `./bin/dx deploy --override-reason "bootstrap-initial-manifest"`; the producer writes the manifest for subsequent lease-bound deploys.

## R2 requirements

Live persistence uses `sportsdesk-ops-reports` through
`lib/r2_manifest_cas.ts`:

- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `CLOUDFLARE_ACCOUNT_ID` (or `R2_ENDPOINT`)
- `R2_BUCKET_NAME` is forced to `sportsdesk-ops-reports`

Use the repository's credential resolver; do not paste keys into commands. If
they are unavailable, record fails closed. Tests use an in-memory CAS client.

Lease and override pointers use the same root convention:
`manifests/deployment-lab-lease/latest` and
`manifests/deployment-lab-override/latest`. Audit chunks use
`chunks/<sha256>.bin`; audit generation descriptors use
`generations/deployment-lab/gen-<u32>-<merkle16>`.

Live CAS smoke: `SPORTSDESK_LIVE_INGEST=1 bun test tests/deployment_lab_r2_live.test.ts`
runs against a scratch key and requires `CLOUDFLARE_R2_API_TOKEN` without
`CLOUDFLARE_API_TOKEN`; it deletes the scratch object in `finally`.

## Record raw evidence

```sh
bun scripts/deployment_lab.ts record --repo .
```

This collects:

- Scalar, docs, R2 graph and R2 OpenAPI raw HTTP responses;
- docs DNS answers;
- raw daemon `/health`;
- raw live-bets `/api/v2/live-bets?source=db&fallback=strict`;
- raw Rex control-plane state;
- local git SHA;
- the deployment manifest read from
  `manifests/deployment-lab/latest` (when a producer has written it);
- raw VPS journal result (SSH may be unreachable; that is recorded);
- raw `./bin/dx status` text.

It writes content-addressed evidence objects and promotes
`manifests/deployment-lab-evidence/latest` with strict If-Match CAS. HTTP
headers/cookies and signed query parameters (including SigV4
`X-Amz-Signature`/`X-Amz-Credential`/`X-Amz-Security-Token`) are redacted before
hashing; the R2 store rejects any unredacted secret header/query as a second
boundary without echoing the value. The
deployment artifact is read from `manifests/deployment-lab/latest`; state and
audit pointers use `manifests/deployment-lab-state/latest` and
`manifests/deployment-lab-audit/latest`. All use the canonical
`manifests/<sink>/latest` root prefix so R2 lifecycle checks cover them.

No request follows a redirect, and no credential or bearer token is sent. There
is no local `--out` path.

## Evaluate

```sh
bun scripts/deployment_lab.ts evaluate \
  --manifest manifests/deployment-lab-evidence/latest \
  --at "$(date -u +%FT%TZ)"
```

- `--at` fixes the evaluation instant for replay; omit it for a live decision.
- `next_action` is an action enum: `PROCEED`, `HOLD_AND_RESOLVE` or
  `COLLECT_EVIDENCE`; it is deliberately not a health state.
- Evaluate loads replay state from `manifests/deployment-lab-state/latest`, updates it with
  CAS, and appends an audit chunk/generation under
  `manifests/deployment-lab-audit/latest` by default.
- `--no-state` and `--no-audit` disable those writes for a read-only evaluation.
- `--no-alert` suppresses Telegram delivery for one evaluation; transitions are
  otherwise deduplicated through the R2 replay state (`alerts.lastKey`).
- Telegram delivery is transition-only and bounded by the compiled
  `telegram_alert_timeout_ms`; a failure is printed as a structured alert code
  and never changes the evaluation or R2 state.
- Audit writes promote `chunks/<sha256>.bin` plus an immutable
  `generations/deployment-lab/...` descriptor; `latest` carries only a bounded
  generation ring.
- `--json` prints the full evaluation.
- `--explain` prints the deterministic Proof Trace: failing predicates, exact
  evidence hashes, and passing gates.
- `--fail-on-blocked` exits 1 when `deploy_now` is not `YES`.

For a one-screen explanation:

```sh
bun scripts/deployment_lab.ts evaluate \
  --manifest manifests/deployment-lab-evidence/latest \
  --at "$(date -u +%FT%TZ)" --explain
```

A test fixture can be evaluated without any R2 write:

```sh
bun scripts/deployment_lab.ts evaluate \
  --fixture tests/fixtures/deployment-lab/baseline.evidence.jsonl \
  --at 2026-12-06T22:00:00Z
```

`--fixture` is test-only; it never persists state or audit.

Build is not verified from the daemon's self-reported SHA. The deployment
manifest contract is read from R2 and must be:

```json
{
  "schemaVersion": 1,
  "gitSha": "e7b2ab75",
  "artifactHash": "sha256:...",
  "source": "vps-systemd",
  "deployedAt": "2026-12-06T21:59:50.000Z",
  "r2GenerationKey": "generations/...",
  "previousEtag": null,
  "surfaces": [
    {
      "surface": "worker",
      "gitSha": "e7b2ab75",
      "artifactHash": "sha256:...",
      "platformDeploymentId": "cf-version/…",
      "deployedAt": "2026-12-06T21:59:50.000Z"
    }
  ]
}
```

`surfaces` is optional in this branch for backward compatibility. When present,
every listed surface must match the manifest git SHA and have a non-empty
platform deployment id; the daemon surface must also match the daemon's
reported SHA. The producer/collector for all four surfaces is the follow-up PR.

Without it, `runtime.build` is `UNKNOWN` and `build_matches` cannot be `YES`.
The producer (`dx deploy` / `dx ship`) is an immediate follow-up PR; this branch
only reads the contract.

## Read the result

```text
deploy_now: YES|NO|UNKNOWN
production_health: HEALTHY|DEGRADED|UNREACHABLE|UNKNOWN
active_failure_domains: signal list
build_matches: YES|NO|UNKNOWN
evidence_fresh: YES|NO|UNKNOWN
next_action: safe next step or explicit missing evidence
```

Rules:

- `NO` means fresh evidence proves a failure.
- `UNKNOWN` means evidence is missing/unparseable; do not treat it as healthy.
- `STALE` means the reading is older than its SLO; do not use it to approve.
- `UNKNOWN` and `STALE` never produce a `YES` deploy.

## Recovery and flapping

A non-OK tier recovers only after:

1. two clean samples spaced by at least 30 seconds, and
2. each sample has a different tier sample hash.

More than three OK/non-OK transitions in a 15-minute window latches
`QUARANTINED_FLAPPING`; deploy stays `NO` for the 15-minute soak. The R2 replay
state carries the sample timestamp/hash and transition ring.

## Replay and prove determinism

```sh
bun scripts/deployment_lab.ts replay \
  --manifest manifests/deployment-lab-evidence/latest \
  --at 2026-12-06T22:00:00Z
```

The command reads the evidence manifest/objects from R2, evaluates twice, checks
the hashes are identical, and prints the evaluation hash. It does not write
state or audit.

A fixture replay uses `--fixture FILE` and is test-only. To pin an expected hash:

```sh
bun scripts/deployment_lab.ts replay \
  --fixture FILE --at ISO --expect <sha256>
```

## Red-team check

```sh
bun scripts/deployment_lab.ts red-team
```

Then evaluate the adversarial fixture:

```sh
bun scripts/deployment_lab.ts evaluate \
  --fixture tests/fixtures/deployment-lab/red-team-access-200.evidence.jsonl \
  --at 2026-12-06T22:00:00Z
```

It must show `deploy_now=NO` even though the edge and daemon returned HTTP 200.
The Access login body/headers and the daemon's `status=degraded`,
`dataStatus=stale` are the guards. For the isolated guard (healthy daemon, only
Access-gated edge), evaluate
`tests/fixtures/deployment-lab/red-team-access-only.evidence.jsonl`; production
must be DEGRADED and deploy NO.

The additional false-green fixtures are:

```sh
for f in red-team-frozen-watermark red-team-edge-cache-hit \
  red-team-silent-truncation red-team-reconciliation-gap \
  red-team-clock-skew \
  red-team-version-skew red-team-access-302-loop; do
  bun scripts/deployment_lab.ts evaluate \
    --fixture "tests/fixtures/deployment-lab/$f.evidence.jsonl" \
    --at 2026-12-06T22:00:00Z --fail-on-blocked
done
```

## Evidence contract

Each JSONL row has:

```json
{
  "schemaVersion": 1,
  "id": "daemon-health",
  "source": "daemon",
  "subject": "sportsdesk-daemon",
  "observedAt": "2026-12-06T21:59:55.000Z",
  "collectedAt": "2026-12-06T21:59:55.010Z",
  "provenance": { "adapter": "daemon-health-http" },
  "payload": {},
  "contentHash": "<sha256>"
}
```

`loadEvidenceJsonl` verifies every hash before evaluation. A tampered or
malformed row fails closed with an error; it does not become an empty signal.

## Failure handling

| Observation                           | Meaning                                     | Operator action                                                    |
| ------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------ |
| `deploy_now=NO` with delivery domains | Pages/R2/docs/Scalar failure                | Fix delivery; do not deploy.                                       |
| `deploy_now=NO` with runtime domains  | daemon/VPS/build failure                    | Inspect daemon causes and build drift.                             |
| `deploy_now=UNKNOWN`                  | evidence missing or ambiguous               | Collect the named evidence; do not guess.                          |
| `evidence_fresh=NO`                   | at least one signal is stale                | Re-record; do not reuse the snapshot.                              |
| `production_health=UNREACHABLE`       | daemon unreachable                          | Check the service before judging data.                             |
| `production_health=UNKNOWN`           | stale/missing daemon evidence               | Re-record; do not call it healthy.                                 |
| Access login page                     | edge is gated, not healthy                  | Use an authorized path or report access failure.                   |
| R2 manifest 412                       | another writer promoted first; zero rebases | Re-read and evaluate again; do not overwrite blindly.              |
| R2 credentials missing                | live persistence cannot start               | Use the repo credential resolver; do not fall back to local JSONL. |

## Adding a signal

A new signal is allowed only if all are true:

1. It changes at least one decision in the matrix.
2. It has a raw source, an explicit freshness SLO, and a content hash.
3. A missing or stale reading maps to `UNKNOWN`/`STALE`, never `OK`.
4. A fixture proves the intended transition and a fault case proves it cannot
   produce a false green.
5. The design dossier's decision inventory and matrix are updated.

## Independent drill

Give a different operator **only** a raw evidence file and the six questions.
Do not let them read the expected outcomes or `evaluate.ts` first. Record:

- all six answers;
- wall-clock time;
- confidence;
- evidence they had to ask for.

Acceptance: 6/6 correct, no false YES, and a recorded time. Run it on baseline,
Access-200 and stale cases.

### Timed blind drill results

Method: raw evidence and the six questions with `answerHint`, allowed
`answerChoices`, and the failure-domain legend; no expected outcomes are
served. Times are wall-clock from case retrieval to answer; all three runs were
server-measured. The operators were independent agents, not humans; the
times include model/tool latency and are not human time-to-answer.

| Scenario     | Wall-clock | Score | Notes           |
| ------------ | ---------- | ----- | --------------- |
| healthy      | 12,385 ms  | 6/6   | server-measured |
| Access-200   | 55,593 ms  | 6/6   | server-measured |
| stale-daemon | 24,895 ms  | 6/6   | server-measured |

All three scenarios now pass 6/6 under the corrected contract:

- `next_action` is `PROCEED` / `HOLD_AND_RESOLVE` / `COLLECT_EVIDENCE`, never a
  health state.
- `active_failure_domains` includes a domain when any signal there is
  `DEGRADED` or `STALE`; the stale daemon therefore maps to `runtime`.
- the stale daemon yields `production_health=UNKNOWN` (not `DEGRADED`) and
  `evidence_fresh=NO`.

A human drill is a tracked post-merge follow-up. The earlier pre-contract run
(9,072 ms healthy 6/6; 166,387 ms Access 5/6; 194,263 ms stale 4/6) is retained
only in the session log, not as a passing result.
