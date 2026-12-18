/**
 * @file tests/bun_resolve_loaders.test.ts
 * @description Loader-format parity with oven-sh/bun test/js/bun/resolve
 * ({yaml,xml,json5,png} suites at 9749a87), run against byte-identical
 * vendored fixtures under tests/fixtures/bun-resolve-upstream (git blob
 * hashes verified against upstream).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import emptyYaml from "./fixtures/bun-resolve-upstream/yaml/yaml-empty.yaml";
import yamlFromCustomTypeAttribute from "./fixtures/bun-resolve-upstream/yaml/yaml-fixture.yaml.txt" with { type: "yaml" };
import emptyXml from "./fixtures/bun-resolve-upstream/xml/xml-empty.xml";
import xmlFixture, * as xmlNamespace from "./fixtures/bun-resolve-upstream/xml/xml-fixture.xml";
import xmlFromCustomTypeAttribute from "./fixtures/bun-resolve-upstream/xml/xml-fixture.xml.txt" with { type: "xml" };
import emptyJson5 from "./fixtures/bun-resolve-upstream/json5/json5-empty.json5";
import json5FromCustomTypeAttribute from "./fixtures/bun-resolve-upstream/json5/json5-fixture.json5.txt" with { type: "json5" };
import pngPath from "./fixtures/bun-resolve-upstream/png/test-png.png";

const ROOT = import.meta.dir;
const fixture = (rel: string): string =>
  resolve(ROOT, "fixtures/bun-resolve-upstream", rel);

const expectedYamlFixture = {
  framework: "next",
  bundle: { packages: { "@emotion/react": true } },
  array: [
    { entry_one: "one", entry_two: "two" },
    { entry_one: "three", nested: [{ entry_one: "four" }] },
  ],
  dev: { one: { two: { three: 4 } }, foo: 123, "foo.bar": "baz" },
};

const expectedSmallFixture = {
  framework: "next",
  bundle: { packages: { "@emotion/react": true } },
};

const expectedXmlFixture = {
  config: {
    "@framework": "next",
    bundle: {
      package: [
        { "@name": "@emotion/react", "@enabled": "true" },
        { "@name": "lodash", "@enabled": "false" },
      ],
    },
    dev: { "@port": "3000", "#text": "watch ", b: "on" },
    empty: "",
  },
};

describe("YAML loader (upstream resolve/yaml)", () => {
  test("via dynamic import", async () => {
    const yaml = (await import(fixture("yaml/yaml-fixture.yaml"))).default;
    expect(yaml).toEqual(expectedYamlFixture);
  });

  test("via import type yaml", () => {
    expect(
      yamlFromCustomTypeAttribute as unknown as Record<string, unknown>,
    ).toEqual(expectedSmallFixture);
  });

  test("via dynamic import with type attribute", async () => {
    const yaml = (
      await import(fixture("yaml/yaml-fixture.yaml.txt"), {
        with: { type: "yaml" },
      })
    ).default;
    expect(yaml).toEqual(expectedSmallFixture);
  });

  test("empty via import statement yields null", () => {
    expect(emptyYaml).toBe(null);
  });

  test("yml extension works", async () => {
    const yaml = (await import(fixture("yaml/yaml-fixture.yml"))).default;
    expect(yaml).toEqual(expectedSmallFixture);
  });
});

describe("XML loader (upstream resolve/xml)", () => {
  test("via import statement", () => {
    expect(xmlFixture).toEqual(expectedXmlFixture);
  });

  test("the root element is also a named export", () => {
    expect(xmlNamespace.config).toEqual(expectedXmlFixture.config);
    expect(xmlNamespace.default).toEqual(expectedXmlFixture);
  });

  test("via dynamic import and require", async () => {
    const xml = (await import(fixture("xml/xml-fixture.xml"))).default;
    expect(xml).toEqual(expectedXmlFixture);
    const required = require(fixture("xml/xml-fixture.xml")) as {
      config: unknown;
    };
    expect(required.config).toEqual(expectedXmlFixture.config);
  });

  test("via import type xml and dynamic attribute import", async () => {
    expect(
      xmlFromCustomTypeAttribute as unknown as Record<string, unknown>,
    ).toEqual({ note: { "@importance": "high", "#text": "remember" } });
    const xml = (
      await import(fixture("xml/xml-fixture.xml.txt"), {
        with: { type: "xml" },
      })
    ).default;
    expect(xml).toEqual({
      note: { "@importance": "high", "#text": "remember" },
    });
  });

  test("an empty file is an empty object, like the other data loaders", () => {
    expect(emptyXml).toEqual({});
  });

  test("files in the encodings XML requires are decoded before parsing", async () => {
    const expected = { doc: { "@lang": "français", "#text": "café 日本" } };
    expect((await import(fixture("xml/xml-utf16le-bom.xml"))).default).toEqual(
      expected,
    );
    expect((await import(fixture("xml/xml-utf16be-bom.xml"))).default).toEqual(
      expected,
    );
    expect((await import(fixture("xml/xml-utf8-bom.xml"))).default).toEqual(
      expected,
    );
    expect((await import(fixture("xml/xml-latin1.xml"))).default).toEqual({
      doc: { "@lang": "français", "#text": "café" },
    });
  });

  test("a malformed file is a build error with the parser's message and location", async () => {
    let error: unknown;
    try {
      await import(fixture("xml/xml-malformed.xml"));
    } catch (caught) {
      error = caught;
    }
    expect((error as { name?: string })?.name).toBe("BuildMessage");
    expect((error as Error).message).toBe(
      "Expected closing tag </port> but found </bad>",
    );
    expect((error as { position?: unknown }).position).toMatchObject({
      line: 3,
      column: 13,
      lineText: "  <port>8080</bad>",
    });
  });
});

describe("XML loader deep nesting", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "xml-deep-"));
    const depth = 2_000_000;
    writeFileSync(
      join(dir, "deep.xml"),
      "<a>".repeat(depth) + "</a>".repeat(depth),
    );
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a document nested too deeply to parse is a build error, not a crash", async () => {
    let error: unknown;
    try {
      await import(join(dir, "deep.xml"));
    } catch (caught) {
      error = caught;
    }
    expect((error as { name?: string })?.name).toBe("BuildMessage");
    expect((error as Error).message).toBe("Nesting is too deep");
  });
});

describe("JSON5 loader (upstream resolve/json5)", () => {
  test("via dynamic import", async () => {
    const json5 = (await import(fixture("json5/json5-fixture.json5"))).default;
    expect(json5).toEqual(expectedYamlFixture);
  });

  test("via import type json5", () => {
    expect(
      json5FromCustomTypeAttribute as unknown as Record<string, unknown>,
    ).toEqual(expectedSmallFixture);
  });

  test("via dynamic import with type attribute", async () => {
    const json5 = (
      await import(fixture("json5/json5-fixture.json5.txt"), {
        with: { type: "json5" },
      })
    ).default;
    expect(json5).toEqual(expectedSmallFixture);
  });

  test("null value via import statement", () => {
    expect(emptyJson5).toBe(null);
  });
});

describe("PNG loader (upstream resolve/png)", () => {
  test("png import resolves to the fixture path", () => {
    expect(resolve(String(pngPath))).toBe(fixture("png/test-png.png"));
  });
});
