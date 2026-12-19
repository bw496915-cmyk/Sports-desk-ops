#!/usr/bin/env bun
/**
 * @file scripts/probe-blob.ts
 * @description Manual probe for the lazy-handle rule and coercion fallbacks of Bun's parsers.
 *
 * File-backed Blob (`Bun.file`, incl. `slice(0)` and `new Blob([handle])`) is refused by
 * TOML/YAML/XML/JSON5.parse: TypeError, code ERR_INVALID_ARG_TYPE, "File blob cannot be used here".
 * A missing path also lands here, before IO. JSONC/JSONL do NOT run the guard: "[object Blob]" ->
 * SyntaxError. Hydrate with awaited `.text()`/`.bytes()`/`.arrayBuffer()`; `.json()` returns an
 * object and `.blob()` keeps the lazy tag, so neither hydrates. No static detection: wrapped blobs
 * are syntactically opaque. Separately, un-awaited `.text()`/`.json()` into YAML.parse yields
 * `["object Promise"]` silently — see `scripts/lint-yaml-await.ts`.
 *
 * Run under the exact runtime you ship: `bun scripts/probe-blob.ts` (or `bun run probe:blob`).
 * Measured 2026-12-04 on Bun 1.4.5+a7733435c; the CI contract is
 * `tests/bun_runtime_contracts.test.ts`. Exits 1 when a case drifts.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Expectation =
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "file-blob-error" }
  | {
      readonly kind: "error";
      readonly errorName: string;
      readonly messageIncludes?: string;
    };

interface Probe {
  readonly name: string;
  readonly run: () => unknown;
  readonly expect: Expectation;
}

const FILE_BLOB_MESSAGE = "File blob cannot be used here";

const work = mkdtempSync(join(tmpdir(), "probe-blob-"));
const yamlPath = join(work, "probe.yaml");
const xmlPath = join(work, "probe.xml");
const tomlPath = join(work, "probe.toml");
const jsonPath = join(work, "probe.json");
await Bun.write(yamlPath, "a: 1");
await Bun.write(xmlPath, '<feed><item id="1"/></feed>');
await Bun.write(tomlPath, "a = 1");
await Bun.write(jsonPath, '{"a":1}');

const yamlFile = Bun.file(yamlPath);
const xmlFile = Bun.file(xmlPath);
const tomlFile = Bun.file(tomlPath);
const jsonFile = Bun.file(jsonPath);
const yamlBlob = new Blob(["a: 1"]);
const xmlBlob = new Blob(['<feed><item id="1"/></feed>']);
const yamlBytes = new TextEncoder().encode("a: 1");
const yamlText = await yamlFile.text();
const yamlArrayBuffer = await yamlFile.arrayBuffer();
const tomlArrayBuffer = await tomlFile.arrayBuffer();
const xmlArrayBuffer = await xmlFile.arrayBuffer();
const jsonObject = await jsonFile.json();
const missingFile = Bun.file(join(work, "missing.yaml"));
const domFile = new File(["a: 1"], "probe.yaml", { type: "application/yaml" });
const slicedFile = yamlFile.slice(0);

const XML_TREE = { feed: { item: { "@id": "1" } } };

const probes: readonly Probe[] = [
  {
    name: "TOML.parse(file-backed)",
    // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
    run: () => Bun.TOML.parse(yamlFile),
    expect: { kind: "file-blob-error" },
  },
  {
    name: "TOML.parse(memory Blob)",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.TOML.parse(new Blob(["a = 1"])),
    expect: { kind: "value", value: { a: 1 } },
  },
  {
    name: "TOML.parse(string)",
    run: () => Bun.TOML.parse("a = 1"),
    expect: { kind: "value", value: { a: 1 } },
  },
  {
    name: "TOML.parse(file-backed.slice())",
    // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
    run: () => Bun.TOML.parse(slicedFile),
    expect: { kind: "file-blob-error" },
  },
  {
    name: "TOML.parse(new Blob([file-backed]))",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.TOML.parse(new Blob([yamlFile])),
    expect: { kind: "file-blob-error" },
  },
  {
    name: "TOML.parse(missing handle)",
    // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
    run: () => Bun.TOML.parse(missingFile),
    expect: { kind: "file-blob-error" },
  },
  {
    name: "JSON5.parse(file-backed)",
    run: () => Bun.JSON5.parse(yamlFile as never),
    expect: { kind: "file-blob-error" },
  },
  {
    name: "JSONC.parse(file-backed)",
    run: () => Bun.JSONC.parse(yamlFile as never),
    expect: { kind: "error", errorName: "SyntaxError" },
  },
  {
    name: "JSONL.parse(file-backed)",
    run: () => Bun.JSONL.parse(yamlFile as never),
    expect: { kind: "error", errorName: "SyntaxError" },
  },
  {
    name: "YAML.parse(file-backed)",
    // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE
    run: () => Bun.YAML.parse(yamlFile),
    expect: { kind: "file-blob-error" },
  },
  {
    name: "YAML.parse(memory Blob)",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.YAML.parse(yamlBlob),
    expect: { kind: "value", value: { a: 1 } },
  },
  {
    name: "YAML.parse(Uint8Array)",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.YAML.parse(yamlBytes),
    expect: { kind: "value", value: { a: 1 } },
  },
  {
    name: "YAML.parse(string)",
    run: () => Bun.YAML.parse("a: 1"),
    expect: { kind: "value", value: { a: 1 } },
  },
  {
    name: "YAML.parse(DOM File)",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.YAML.parse(domFile),
    expect: { kind: "value", value: { a: 1 } },
  },
  {
    name: "YAML.parse(un-awaited file.json())",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.YAML.parse(jsonFile.json() as never),
    expect: { kind: "value", value: ["object Promise"] },
  },
  {
    name: "YAML.parse(await file.text())",
    run: () => Bun.YAML.parse(yamlText),
    expect: { kind: "value", value: { a: 1 } },
  },
  {
    name: "YAML.parse(un-awaited file.text())",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.YAML.parse(yamlFile.text() as never),
    expect: { kind: "value", value: ["object Promise"] },
  },
  {
    name: "TOML.parse(await file.arrayBuffer())",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.TOML.parse(tomlArrayBuffer),
    expect: { kind: "value", value: { a: 1 } },
  },
  {
    name: "YAML.parse(await file.arrayBuffer())",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.YAML.parse(yamlArrayBuffer),
    expect: { kind: "value", value: { a: 1 } },
  },
  {
    name: "YAML.parse(DataView)",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.YAML.parse(new DataView(yamlArrayBuffer)),
    expect: { kind: "value", value: { a: 1 } },
  },
  {
    name: "YAML.parse(await file.json())",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.YAML.parse(jsonObject as never),
    expect: { kind: "value", value: ["object Object"] },
  },
  {
    name: "YAML.parse(plain object)",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.YAML.parse({ a: 1 } as never),
    expect: { kind: "value", value: ["object Object"] },
  },
  {
    name: "YAML.parse(ReadableStream)",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.YAML.parse(yamlFile.stream() as never),
    expect: { kind: "value", value: ["object ReadableStream"] },
  },
  {
    name: "TOML.parse(null)",
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING
    run: () => Bun.TOML.parse(null as never),
    expect: {
      kind: "error",
      errorName: "TypeError",
      messageIncludes: "input must be a string",
    },
  },
  {
    name: "XML.parse(Promise)",
    run: () => Bun.XML.parse(Promise.resolve("x") as never),
    expect: { kind: "error", errorName: "SyntaxError" },
  },
  {
    name: "XML.parse(await file.arrayBuffer())",
    run: () => Bun.XML.parse(xmlArrayBuffer),
    expect: { kind: "value", value: XML_TREE },
  },
  {
    name: "XML.parse(file-backed)",
    run: () => Bun.XML.parse(xmlFile),
    expect: { kind: "file-blob-error" },
  },
  {
    name: "XML.parse(memory Blob)",
    run: () => Bun.XML.parse(xmlBlob),
    expect: { kind: "value", value: XML_TREE },
  },
  {
    name: "XML.parse(string)",
    run: () => Bun.XML.parse('<feed><item id="1"/></feed>'),
    expect: { kind: "value", value: XML_TREE },
  },
];

let failures = 0;

try {
  for (const probe of probes) {
    try {
      const value = probe.run();
      if (probe.expect.kind === "file-blob-error") {
        failures += 1;
        console.log(
          `FAIL ${probe.name}: expected TypeError, parsed ${JSON.stringify(value)}`,
        );
      } else if (probe.expect.kind === "error") {
        failures += 1;
        console.log(
          `FAIL ${probe.name}: expected ${probe.expect.errorName}, parsed ${JSON.stringify(value)}`,
        );
      } else if (Bun.deepEquals(value, probe.expect.value)) {
        console.log(`ok   ${probe.name} => ${JSON.stringify(value)}`);
      } else {
        failures += 1;
        console.log(
          `FAIL ${probe.name}: expected ${JSON.stringify(probe.expect.value)}, got ${JSON.stringify(value)}`,
        );
      }
    } catch (error) {
      const failure = error as Error;
      const isFileBlobRefusal =
        probe.expect.kind === "file-blob-error" &&
        failure instanceof TypeError &&
        failure.message.includes(FILE_BLOB_MESSAGE);
      const isExpectedError =
        probe.expect.kind === "error" &&
        failure.name === probe.expect.errorName &&
        (probe.expect.messageIncludes === undefined ||
          failure.message.includes(probe.expect.messageIncludes));
      if (isFileBlobRefusal || isExpectedError) {
        console.log(
          `ok   ${probe.name} => ${failure.name}: ${failure.message}`,
        );
      } else {
        failures += 1;
        console.log(
          `FAIL ${probe.name}: expected ${
            probe.expect.kind === "file-blob-error"
              ? `TypeError("${FILE_BLOB_MESSAGE}")`
              : probe.expect.kind === "error"
                ? probe.expect.errorName
                : JSON.stringify(probe.expect.value)
          }, got ${failure.name}: ${failure.message}`,
        );
      }
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`probe-blob: ${failures}/${probes.length} case(s) drifted`);
  process.exit(1);
}
console.log(`probe-blob: ${probes.length} cases match the 1.4.5 pin`);
