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
  baselineEvidence,
  degradedEvidence,
  redTeamAccessEvidence,
  redTeamAccessOnlyEvidence,
  staleDaemonEvidence,
  staleEvidence,
  unknownEvidence,
} from "../tests/support/deployment_lab_fixtures.ts";

const out = join(import.meta.dir, "..", "tests", "fixtures", "deployment-lab");
await mkdir(out, { recursive: true });
const scenarios = {
  "baseline.evidence.jsonl": baselineEvidence(),
  "degraded.evidence.jsonl": degradedEvidence(),
  "red-team-access-200.evidence.jsonl": redTeamAccessEvidence(),
  "red-team-access-only.evidence.jsonl": redTeamAccessOnlyEvidence(),
  "stale.evidence.jsonl": staleEvidence(),
  "stale-daemon.evidence.jsonl": staleDaemonEvidence(),
  "unknown.evidence.jsonl": unknownEvidence(),
} as const;
for (const [name, rows] of Object.entries(scenarios)) {
  await writeFile(join(out, name), evidenceJsonl(rows), { mode: 0o644 });
  console.log(`${rows.length} rows -> ${join(out, name)}`);
}
