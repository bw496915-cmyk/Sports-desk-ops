#!/usr/bin/env bun
/**
 * Records the Bun.XML snapshot for the running build, keyed by the CLI's `--revision` output.
 * Usage: bun scripts/record_bun_xml_snapshot.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  bunVersionKey,
  currentSnapshot,
} from "../tests/support/bun_xml_snapshot";

const path = join(
  import.meta.dir,
  "..",
  "bench",
  "snapshots",
  "bun-xml-window-parse.json",
);
const doc = JSON.parse(readFileSync(path, "utf8")) as {
  versions: Record<string, unknown>;
};
const key = bunVersionKey();
doc.versions[key] = currentSnapshot();
writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
console.log(`recorded ${key} -> ${path}`);
