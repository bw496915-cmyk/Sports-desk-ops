#!/usr/bin/env bun
/**
 * Compile the declarative guard source into the two artifacts that ship:
 *
 *   lib/guard/registry.generated.ts          digest, streams, and typed type maps
 *   apple/UTExportedTypeDeclarations.plist   the Apple UTI adapter, validated before writing
 *
 * Both artifacts carry SOURCE_DIGEST, a SHA-256 over the canonical merged TOML + YAML model. An
 * edit to any stream, SLA, type, or environment overlay therefore changes both artifacts; the
 * drift gate covers the whole source, not just the type registry.
 *
 * Usage:
 *   bun run guard:gen           rewrite both artifacts
 *   bun run guard:gen:check     fail on drift (CI / pre-commit)
 */

import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { GuardStream } from "../lib/guard/config.ts";
import {
  assertUtiPlist,
  buildUtiPlist,
  UTI_PLIST_PATH,
} from "../lib/guard/plist.ts";
import {
  loadGuardSource,
  type GuardSourceSnapshot,
} from "../lib/guard/source.ts";

const REGISTRY_PATH = "lib/guard/registry.generated.ts";

const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Emit the key form `bun fmt` keeps, so regeneration is a no-op in the formatter gate. */
function propertyKey(key: string): string {
  return IDENTIFIER_PATTERN.test(key) ? key : JSON.stringify(key);
}

function mapLiteral(
  name: string,
  rows: ReadonlyArray<readonly [string, string]>,
): string {
  const body = rows
    .map(([key, value]) => `  ${propertyKey(key)}: ${JSON.stringify(value)},`)
    .join("\n");
  return `export const ${name} = {\n${body}\n} as const;\n`;
}

/** Materialize the stream inventory so SLA edits cannot hide behind the type-only registry. */
function streamLiteral(streams: readonly GuardStream[]): string {
  const rows = streams
    .map((stream) =>
      [
        "  {",
        `    name: ${JSON.stringify(stream.name)},`,
        `    source: ${JSON.stringify(stream.source)},`,
        `    slaMin: ${stream.slaMin},`,
        `    emptyOk: ${stream.emptyOk},`,
        `    emptyState: ${JSON.stringify(stream.emptyState)},`,
        "  },",
      ].join("\n"),
    )
    .join("\n");
  return `export const STREAMS = [\n${rows}\n] as const;\n`;
}

function renderRegistry(source: GuardSourceSnapshot): string {
  const types = Object.entries(source.config.types).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const utis = [...source.config.utiTypes].sort((left, right) =>
    left.key.localeCompare(right.key),
  );

  return [
    "// AUTO-GENERATED from config/guard.toml + config/guard.env.yaml by scripts/gen_guard_registry.ts - do not edit.",
    "// Regenerate with `bun run guard:gen`; `bun run guard:gen:check` fails on drift.",
    "",
    `export const SOURCE_DIGEST =\n  ${JSON.stringify(source.digest)};`,
    "",
    mapLiteral(
      "MIME",
      types.map(([key, type]): [string, string] => [key, type.mime]),
    ),
    mapLiteral(
      "SCHEMA",
      types.map(([key, type]): [string, string] => [key, type.schema]),
    ),
    mapLiteral(
      "UTI",
      utis.map((type): [string, string] => [type.key, type.uti]),
    ),
    streamLiteral(source.config.streams),
    "export type TypeKey = keyof typeof MIME;",
    'export type StreamName = (typeof STREAMS)[number]["name"];',
    "",
  ].join("\n");
}

async function readIfExists(path: string): Promise<string | null> {
  const file = Bun.file(path);
  return (await file.exists()) ? await file.text() : null;
}

async function sync(
  path: string,
  content: string,
  check: boolean,
): Promise<boolean> {
  const current = await readIfExists(path);
  if (current === content) return true;
  if (check) {
    console.error(`drift: ${path}`);
    return false;
  }
  await mkdir(dirname(resolve(path)), { recursive: true });
  await Bun.write(path, content);
  console.log(`wrote ${path}`);
  return true;
}

const check = process.argv.includes("--check");
const source = await loadGuardSource();
const registry = renderRegistry(source);
const plist = buildUtiPlist(source.config, source.digest);

// Fail before writing: a malformed or mis-bound declaration never reaches apple/.
assertUtiPlist(plist, source.config, source.digest);

const [registryOk, plistOk] = await Promise.all([
  sync(REGISTRY_PATH, registry, check),
  sync(UTI_PLIST_PATH, plist, check),
]);

if (!registryOk || !plistOk) {
  console.error("guard artifacts are stale; run `bun run guard:gen`");
  process.exitCode = 1;
}
