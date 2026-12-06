#!/usr/bin/env bun
/**
 * Fetches Bun's blog RSS and writes a dated snapshot plus its sha256 sidecar.
 *
 * Usage: bun scripts/record_bun_rss_snapshot.ts [--url URL] [--date YYYY-MM-DD] [--force]
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const url = flag("--url") ?? "https://bun.com/rss.xml";
const date = flag("--date") ?? new Date().toISOString().slice(0, 10);
if (!DATE_RE.test(date)) {
  console.error("record_bun_rss_snapshot: --date must be YYYY-MM-DD");
  process.exit(2);
}

const directory = join(import.meta.dir, "..", "tests", "fixtures");
const xmlPath = join(directory, `bun-rss-channel.${date}.xml`);
const shaPath = join(directory, `bun-rss-channel.${date}.sha256`);
if (
  !process.argv.includes("--force") &&
  (existsSync(xmlPath) || existsSync(shaPath))
) {
  console.error(
    `record_bun_rss_snapshot: ${xmlPath} exists; pass --force to replace`,
  );
  process.exit(2);
}

const response = await fetch(url);
if (!response.ok) {
  console.error(`record_bun_rss_snapshot: ${url} -> HTTP ${response.status}`);
  process.exit(1);
}
const bytes = new Uint8Array(await response.arrayBuffer());
const text = new TextDecoder().decode(bytes);
if (!text.trimStart().startsWith("<?xml")) {
  console.error("record_bun_rss_snapshot: response is not XML");
  process.exit(1);
}

writeFileSync(xmlPath, bytes);
const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
writeFileSync(shaPath, `${sha256}\n`);
console.log(`recorded ${url} -> ${xmlPath}`);
console.log(`sha256 ${sha256}`);
