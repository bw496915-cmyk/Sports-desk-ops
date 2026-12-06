# Deployment Lab decision system: operator runbook

Use this instead of reading tabs. It records raw evidence, evaluates six
deployment decisions, and keeps an audit trail. It never deploys.

Design and red-team rationale: [design dossier](../architecture/deployment_lab_decision_system.md).

## First command

```sh
bun scripts/deployment_lab.ts matrix
bun scripts/deployment_lab.ts questions
```

`matrix` lists the decisions, signals, freshness SLOs and the red-team case.
`questions` prints only the six questions for a drill.

## Record raw evidence (read-only)

```sh
bun scripts/deployment_lab.ts record \
  --out /tmp/deployment-evidence.jsonl \
  --repo .
```

This collects:

- Scalar, docs, R2 graph and R2 OpenAPI raw HTTP responses;
- docs DNS answers;
- raw daemon `/health`;
- raw live-bets `/api/v2/live-bets?source=db&fallback=strict`;
- raw Rex control-plane state;
- local git SHA;
- deployment manifest, when one exists
  (`deployment-manifest.json`, `.deployment-manifest.json` or
  `scratch/deployment-manifest.json`);
- raw VPS journal result (SSH may be unreachable; that is recorded);
- raw `./bin/dx status` text.

No request follows a redirect, and no credential or bearer token is sent. The
output contains operational data; keep it out of git.

## Evaluate

```sh
bun scripts/deployment_lab.ts evaluate \
  --evidence /tmp/deployment-evidence.jsonl \
  --at "$(date -u +%FT%TZ)" \
  --state /tmp/deployment-lab-state.json \
  --audit /tmp/deployment-lab-audit.jsonl
```

- `--at` fixes the evaluation instant for replay; omit it for a live decision.
- `--state` enables the two-clean-sample recovery rule and carries `okStreak`.
- `--audit` appends one JSONL row containing the evidence hashes, evaluation
  hash and decisions.
- `--json` prints the full evaluation.
- `--fail-on-blocked` exits 1 when `deploy_now` is not `YES`.

Build is not verified from the daemon's self-reported SHA. The manifest must
provide:

```json
{
  "gitSha": "e7b2ab75",
  "artifactHash": "sha256:...",
  "source": "vps-systemd",
  "deployedAt": "2026-12-06T21:59:50.000Z"
}
```

Without it, `runtime.build` is `UNKNOWN` and `build_matches` cannot be `YES`.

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

## Replay and prove determinism

```sh
bun scripts/deployment_lab.ts replay \
  --evidence /tmp/deployment-evidence.jsonl \
  --at 2026-12-06T22:00:00Z
```

The command evaluates twice, checks the hashes are identical, and prints the
evaluation hash. Use the same `--at` as the recorded evaluation when comparing.

To pin an expected hash:

```sh
bun scripts/deployment_lab.ts replay \
  --evidence FILE --at ISO --expect <sha256>
```

## Red-team check

```sh
bun scripts/deployment_lab.ts red-team
```

Then evaluate the adversarial fixture:

```sh
bun scripts/deployment_lab.ts evaluate \
  --evidence tests/fixtures/deployment-lab/red-team-access-200.evidence.jsonl \
  --at 2026-12-06T22:00:00Z
```

It must show `deploy_now=NO` even though the edge and daemon returned HTTP 200.
The Access login body/headers and the daemon's `status=degraded`,
`dataStatus=stale` are the guards. For the isolated guard (healthy daemon, only
Access-gated edge), evaluate
`tests/fixtures/deployment-lab/red-team-access-only.evidence.jsonl`; production
must be DEGRADED and deploy NO.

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

| Observation                           | Meaning                       | Operator action                                  |
| ------------------------------------- | ----------------------------- | ------------------------------------------------ |
| `deploy_now=NO` with delivery domains | Pages/R2/docs/Scalar failure  | Fix delivery; do not deploy.                     |
| `deploy_now=NO` with runtime domains  | daemon/VPS/build failure      | Inspect daemon causes and build drift.           |
| `deploy_now=UNKNOWN`                  | evidence missing or ambiguous | Collect the named evidence; do not guess.        |
| `evidence_fresh=NO`                   | at least one signal is stale  | Re-record; do not reuse the snapshot.            |
| `production_health=UNREACHABLE`       | daemon unreachable            | Check the service before judging data.           |
| `production_health=UNKNOWN`           | stale/missing daemon evidence | Re-record; do not call it healthy.               |
| Access login page                     | edge is gated, not healthy    | Use an authorized path or report access failure. |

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
Access-200 and stale cases. This runbook records the protocol; a human drill is a
separate, explicitly labelled result.
