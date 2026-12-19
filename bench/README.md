# SportsDesk Performance Benchmarks

Domain-scoped benchmarks modeled after `oven-sh/bun/bench` and `sportsdesk-ops-surveillance-dashboard/bench`.

## Layout

| Path                              | Tracking   | Purpose                                             |
| :-------------------------------- | :--------- | :-------------------------------------------------- |
| `bench/<subsystem>/`              | Tracked    | Benchmark harnesses and audits                      |
| `bench/diff.ts`                   | Tracked    | Snapshot diff CLI (`bun diff.b`)                    |
| `bench/dod6/corpus.manifest.json` | Generated  | PII-free pin for the opt-in frozen corpus           |
| `bench/snapshots/*.jsonl`         | Tracked    | Curated baselines (none active; stale ones removed) |
| `Scratch/perf/dod6-corpus.jsonl`  | Gitignored | Frozen login list (customer-derived, do not commit) |
| `Scratch/perf/`                   | Gitignored | Ephemeral local runs and profiles                   |

## Corpus and baselines

The default workload is **live**: `tests/fixtures/dod6-lifetime-sample.csv` plus the current
`data/live-wagers.json` and `data/live-bets.json`. Every row records the corpus digest, so
`bun diff.b <base> live` warns when the workload changes. That warning is expected, not noise to
be silenced.

A frozen corpus is opt-in: `bun run bench:corpus` writes a PII-free manifest plus a gitignored
login list, and `--corpus-manifest=bench/dod6/corpus.manifest.json` selects it. A pinned run is only
comparable to a baseline captured with the **same digest**.

`bun diff.b --fresh` validates every child's JSON before writing, requires all kept rows to share
one corpus digest, and forwards `--corpus-manifest=` to the children. A capture that spans a live
corpus update fails instead of writing a mixed snapshot.

Both historical snapshots were removed as stale: `dod6-main` (471 logins) and `dod6-baseline`
(164 logins) carry no corpus digest or load metadata, and the live corpus cannot reproduce either.
A 2026-11-29 attempt to re-baseline to a 218-login snapshot was rejected because the live corpus
was already 196 logins by the next read and the capture ran at load 5.02.

No baseline snapshot is active. `bun diff.b` requires an explicit base, and a baseline is created
only by an intentional capture plus `--promote`. Treat a cross-corpus diff as `CORPUS_DRIFT`, not
a regression.

## Host load

Each row records `system.loadAvg1` / `cpuCount`, and the diff reports
`Load: COMPARABLE | LOAD_CONFOUNDED | UNKNOWN`. A non-OK gate under materially different load
(1m delta >= 1.5 or a >= 1.5x ratio) is marked `INCONCLUSIVE`, not a regression; missing load
metadata is `UNKNOWN` and leaves the raw gate visible.

Those thresholds are **policy defaults, not measured constants**: override them with
`--load-abs` / `--load-ratio`. Latency status defaults are likewise `--warn-pct=10` /
`--fail-pct=25`; tune both rather than treating the defaults as physics.

Load comparison is necessary, not sufficient. A measured pair ran at `5.02` -> `5.02` load yet
`Lookup Hit` moved `103.8` -> `73.0` ns/op on unchanged code. Treat a single capture as a signal,
not a verdict: use interleaved A/B runs on a quiet host before gate-blocking on a delta.

## Commands

| Command                                        | Action                                                         |
| :--------------------------------------------- | :------------------------------------------------------------- |
| `bun run bench:corpus`                         | Freeze an opt-in corpus from fixtures + live captures          |
| `bun run bench:corpus:check`                   | Verify manifest count + digest; write nothing                  |
| `bun run test:bench`                           | Corpus and diff regression tests                               |
| `bun run bench:dod6 -- --json`                 | Run 1 DOD6 benchmark iteration (live corpus)                   |
| `bun run bench:dod6 -- --corpus-manifest=PATH` | Run against a frozen corpus                                    |
| `bun diff.b <base> live`                       | Diff a chosen baseline vs `live_bench.json`                    |
| `bun diff.b --fresh`                           | Validate + capture 5 iterations; capture-only when no baseline |
| `bun diff.b --fresh --corpus-manifest=PATH`    | Capture against a frozen corpus                                |
| `bun diff.b --fresh --promote`                 | Capture, then create `dod6-main` explicitly                    |
| `bun diff.b <base> live --unified`             | Emit unified diff patch                                        |
| `bun diff.b --matrix`                          | Render multi-snapshot matrix                                   |
| `bun diff.b --promote`                         | Promote `live_bench.json` to `dod6-main` (explicit baseline)   |
