/**
 * @file tests/gen_profiles.test.ts
 * @description The build-time profile gate: the domain is the file, `domain = "BOTH"`
 * cannot compile, a cross-domain channel is a leak, and the committed generated
 * module is byte-for-byte what the TOMLs produce.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  PROFILES_GENERATED_PATH,
  renderProfilesModule,
} from "../lib/gen_profiles/emit.ts";
import {
  PROFILE_SOURCES,
  ProfileBuildError,
  compileProfileDocs,
  parseDomainDoc,
  type DomainKey,
} from "../lib/gen_profiles/schema.ts";

const ROOT = resolve(import.meta.dir, "..");

function sourceText(key: DomainKey): string {
  const entry = PROFILE_SOURCES.find(([candidate]) => candidate === key);
  if (entry === undefined) throw new Error(`no source for ${key}`);
  return readFileSync(resolve(ROOT, entry[1]), "utf8");
}

function compileWith(overrides: Partial<Record<DomainKey, string>> = {}) {
  const docs = PROFILE_SOURCES.map(([key, file]) =>
    parseDomainDoc(key, file, overrides[key] ?? sourceText(key)),
  );
  return compileProfileDocs(docs);
}

function buildError(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ProfileBuildError) return error.code;
    throw error;
  }
  throw new Error("expected a ProfileBuildError");
}

describe("profile sources", () => {
  test("one domain per file, and no row carries a domain field", () => {
    for (const [key, file] of PROFILE_SOURCES) {
      const text = sourceText(key);
      expect(text).toContain(`[${key}]`);
      expect(text).not.toMatch(/^\s*domain\s*=/m);
      expect(file.startsWith("design/")).toBe(true);
      expect(file).toContain(`profiles.${key}.toml`);
    }
  });

  test("compiles into contiguous CSR slices", () => {
    const compiled = compileWith();
    expect(compiled.profiles.length).toBe(6);
    expect(compiled.domains.f402).toMatchObject({ offset: 0, length: 2 });
    expect(compiled.domains.gslive).toMatchObject({ offset: 2, length: 4 });
    expect(compiled.domains.pm).toMatchObject({ offset: 6, length: 0 });
    // Within a domain, priority order is the match order.
    const gslive = compiled.profiles.slice(2, 6).map((p) => p.priority);
    expect(gslive).toEqual([...gslive].sort((a, b) => a - b));
  });

  test("the committed module matches the TOMLs", () => {
    const rendered = renderProfilesModule(compileWith());
    const committed = readFileSync(
      resolve(ROOT, PROFILES_GENERATED_PATH),
      "utf8",
    );
    expect(committed).toBe(rendered);
  });
});

describe("domain bans", () => {
  test('domain = "BOTH" is rejected with ERR_PROFILE_DOMAIN_BOTH', () => {
    const text = sourceText("f402").replace(
      'code = "F402_SENTINEL_MIRROR"',
      'code = "F402_SENTINEL_MIRROR"\ndomain = "BOTH"',
    );
    expect(buildError(() => compileWith({ f402: text }))).toBe(
      "ERR_PROFILE_DOMAIN_BOTH",
    );
  });

  test("any other domain field is rejected with ERR_PROFILE_DOMAIN_FIELD", () => {
    const text = sourceText("f402").replace(
      'code = "F402_SENTINEL_MIRROR"',
      'code = "F402_SENTINEL_MIRROR"\ndomain = "f402"',
    );
    expect(buildError(() => compileWith({ f402: text }))).toBe(
      "ERR_PROFILE_DOMAIN_FIELD",
    );
  });

  test("a channel from another domain is ERR_PROFILE_DOMAIN_LEAK", () => {
    const text = sourceText("gslive").replace(
      'channel_allow = ["GSBUILDER", "GSLIVE"]',
      'channel_allow = ["GSBUILDER", "Internet"]',
    );
    expect(buildError(() => compileWith({ gslive: text }))).toBe(
      "ERR_PROFILE_DOMAIN_LEAK",
    );
  });

  test("a file holding another domain's table is a leak", () => {
    const text = `${sourceText("f402")}\n[gslive]\nactive_window_days = 1\n`;
    expect(buildError(() => compileWith({ f402: text }))).toBe(
      "ERR_PROFILE_DOMAIN_LEAK",
    );
  });
});

describe("profile rows", () => {
  test("an undefined market bit is ERR_PROFILE_MARKET_MASK", () => {
    const text = sourceText("gslive").replace(
      "required_market_mask = 2",
      "required_market_mask = 64",
    );
    expect(buildError(() => compileWith({ gslive: text }))).toBe(
      "ERR_PROFILE_MARKET_MASK",
    );
  });

  test("required and forbidden masks may not overlap", () => {
    const text = sourceText("gslive").replace(
      "forbidden_market_mask = 1",
      "forbidden_market_mask = 16",
    );
    expect(buildError(() => compileWith({ gslive: text }))).toBe(
      "ERR_PROFILE_MARKET_MASK",
    );
  });

  test("duplicate ids are rejected per domain", () => {
    const text = sourceText("gslive").replace("id = 2", "id = 1");
    expect(buildError(() => compileWith({ gslive: text }))).toBe(
      "ERR_PROFILE_DUPLICATE",
    );
  });

  test("a domain cannot exceed max_profiles_per_domain", () => {
    const text = sourceText("f402").replace(
      "max_profiles_per_domain = 32",
      "max_profiles_per_domain = 1",
    );
    expect(buildError(() => compileWith({ f402: text }))).toBe(
      "ERR_PROFILE_TOO_MANY",
    );
  });
});
