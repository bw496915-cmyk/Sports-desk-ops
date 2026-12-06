#!/usr/bin/env bun
/**
 * Records the Bun.XML snapshot for the running build, keyed by the CLI's `--revision` output.
 * Usage: bun scripts/record_bun_xml_snapshot.ts [--dry-run]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  bunVersionKey,
  currentSnapshot,
} from "../tests/support/bun_xml_snapshot";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Usage: bun scripts/record_bun_xml_snapshot.ts [--dry-run]

Options:
  --dry-run Print the build key and path without writing the snapshot

Examples:
  bun scripts/record_bun_xml_snapshot.ts
  bun scripts/record_bun_xml_snapshot.ts --dry-run`);
  process.exit(0);
}

const path = join(
  import.meta.dir,
  "..",
  "bench",
  "snapshots",
  "bun-xml-window-parse.json",
);
const doc = JSON.parse(readFileSync(path, "utf8")) as {
  versions?: Record<string, unknown>;
};
if (!doc.versions || typeof doc.versions !== "object") {
  throw new Error("record_bun_xml_snapshot: snapshot has no versions object");
}
const key = bunVersionKey();
doc.versions[key] = currentSnapshot();
if (process.argv.includes("--dry-run")) {
  console.log(`would record ${key} -> ${path}`);
  process.exit(0);
}
writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
console.log(`recorded ${key} -> ${path}`);
