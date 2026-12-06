#!/usr/bin/env bun
/**
 * Regenerate the sanitized raw-evidence fixtures used by the deployment decision tests.
 * This is a fixture writer, not a live collector; `deployment_lab.ts record` records live
 * evidence. Run: bun scripts/deployment_lab_fixtures.ts
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { evidenceJsonl } from "../lib/deployment_lab/replay.ts";
import {
  access302LoopEvidence,
  baselineEvidence,
  clockSkewEvidence,
  degradedEvidence,
  edgeCacheHitEvidence,
  frozenWatermarkEvidence,
  reconciliationGapEvidence,
  redTeamAccessEvidence,
  redTeamAccessOnlyEvidence,
  silentTruncationEvidence,
  staleDaemonEvidence,
  staleEvidence,
  unknownEvidence,
  versionSkewEvidence,
} from "../tests/support/deployment_lab_fixtures.ts";

const out = join(import.meta.dir, "..", "tests", "fixtures", "deployment-lab");
await mkdir(out, { recursive: true });
const scenarios = {
  "baseline.evidence.jsonl": baselineEvidence(),
  "degraded.evidence.jsonl": degradedEvidence(),
  "red-team-access-200.evidence.jsonl": redTeamAccessEvidence(),
  "red-team-access-only.evidence.jsonl": redTeamAccessOnlyEvidence(),
  "red-team-frozen-watermark.evidence.jsonl": frozenWatermarkEvidence(),
  "red-team-edge-cache-hit.evidence.jsonl": edgeCacheHitEvidence(),
  "red-team-silent-truncation.evidence.jsonl": silentTruncationEvidence(),
  "red-team-reconciliation-gap.evidence.jsonl": reconciliationGapEvidence(),
  "red-team-clock-skew.evidence.jsonl": clockSkewEvidence(),
  "red-team-version-skew.evidence.jsonl": versionSkewEvidence(),
  "red-team-access-302-loop.evidence.jsonl": access302LoopEvidence(),
  "stale.evidence.jsonl": staleEvidence(),
  "stale-daemon.evidence.jsonl": staleDaemonEvidence(),
  "unknown.evidence.jsonl": unknownEvidence(),
} as const;
for (const [name, rows] of Object.entries(scenarios)) {
  await writeFile(join(out, name), evidenceJsonl(rows), { mode: 0o644 });
  console.log(`${rows.length} rows -> ${join(out, name)}`);
}
