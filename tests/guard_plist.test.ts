import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GuardConfig } from "../lib/guard/config.ts";
import { GuardPlistError } from "../lib/guard/errors.ts";
import {
  assertUtiPlist,
  buildUtiPlist,
  SOURCE_DIGEST_KEY,
  UTI_PLIST_PATH,
} from "../lib/guard/plist.ts";
import {
  loadGuardSource,
  type GuardSourceSnapshot,
} from "../lib/guard/source.ts";

async function fixture(): Promise<{
  source: GuardSourceSnapshot;
  config: GuardConfig;
  xml: string;
}> {
  const source = await loadGuardSource();
  return {
    source,
    config: source.config,
    xml: buildUtiPlist(source.config, source.digest),
  };
}

describe("generated Apple UTI plist", () => {
  test("is well-formed XML with a plist root and a source digest", async () => {
    const { source, config, xml } = await fixture();

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain("<!DOCTYPE plist");
    expect(xml).toContain(
      `<key>${SOURCE_DIGEST_KEY}</key><string>${source.digest}</string>`,
    );
    const root = assertUtiPlist(xml, config, source.digest);
    expect(root.name).toBe("plist");
    expect(root.attributes["version"]).toBe("1.0");
  });

  test("declares every UTI type exactly once", async () => {
    const { source, config, xml } = await fixture();
    const declarations =
      xml.match(/<key>UTTypeIdentifier<\/key>/g)?.length ?? 0;

    expect(declarations).toBe(config.utiTypes.length);
    expect(config.utiTypes.length).toBeGreaterThan(0);
    for (const type of config.utiTypes) {
      expect(xml).toContain(`<string>${type.uti}</string>`);
      expect(xml).toContain(`<string>${type.mime}</string>`);
      expect(xml).toContain(`<string>${type.conforms}</string>`);
    }
    expect(source.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test("committed artifact matches the generated source model", async () => {
    const { xml } = await fixture();
    const committed = await Bun.file(UTI_PLIST_PATH).text();

    expect(committed).toBe(xml);
  });

  test("escapes XML metacharacters in descriptions", async () => {
    const { source, config } = await fixture();
    const first = config.utiTypes[0];
    if (first === undefined) throw new Error("registry has no UTI types");

    const withAmpersand: GuardConfig = {
      ...config,
      utiTypes: config.utiTypes.map((type, index) =>
        index === 0 ? { ...type, description: "A & B < C" } : type,
      ),
    };
    const xml = buildUtiPlist(withAmpersand, source.digest);

    expect(xml).toContain("A &amp; B &lt; C");
    expect(xml).not.toContain("A & B < C");
    expect(() =>
      assertUtiPlist(xml, withAmpersand, source.digest),
    ).not.toThrow();
  });

  test("rejects malformed XML", async () => {
    const { source, config } = await fixture();

    expect(() =>
      assertUtiPlist("<plist><dict></plist>", config, source.digest),
    ).toThrow(GuardPlistError);
  });

  test("rejects a declaration whose MIME type drifted from the registry", async () => {
    const { source, config, xml } = await fixture();
    const first = config.utiTypes[0];
    if (first === undefined) throw new Error("registry has no UTI types");

    const tampered = xml.replace(first.mime, "application/json");

    expect(() => assertUtiPlist(tampered, config, source.digest)).toThrow(
      /public\.mime-type/,
    );
  });

  test("rejects a plist bound to a different source digest", async () => {
    const { source, config, xml } = await fixture();
    const otherDigest = `sha256:${"0".repeat(64)}`;
    const tampered = xml.replace(source.digest, otherDigest);

    expect(() => assertUtiPlist(tampered, config, source.digest)).toThrow(
      /source digest/,
    );
  });

  test("passes Apple's plutil when available", async () => {
    const plutil = Bun.which("plutil");
    if (plutil === null) return;

    const { xml } = await fixture();
    const dir = mkdtempSync(join(tmpdir(), "guard-plist-"));
    const path = join(dir, "UTExportedTypeDeclarations.plist");
    try {
      writeFileSync(path, xml);
      const result = Bun.spawnSync([plutil, "-lint", path]);
      expect(result.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
