/**
 * @file tests/gen_profiles.test.ts
 * @description The build-time profile gate: the domain is the file, `domain = "BOTH"`
 * cannot compile, a cross-domain channel is a leak, and the committed generated
 * module is byte-for-byte what the TOMLs produce. The compiler is brand-generic:
 * these tests drive it through the SportsDesk registry.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  SPORTSDESK_PROFILE_DOMAINS,
  SPORTSDESK_PROFILE_VOCABULARY,
} from "../lib/gen_profiles/brands/sportsdesk.ts";
import {
  PROFILES_GENERATED_PATH,
  renderProfilesModule,
} from "../lib/gen_profiles/emit.ts";
import {
  createProfileDomainRegistry,
  type ProfileDomainRegistry,
} from "../lib/gen_profiles/registry.ts";
import {
  ProfileBuildError,
  compileProfileDocs,
  parseDomainDoc,
} from "../lib/gen_profiles/schema.ts";

const ROOT = resolve(import.meta.dir, "..");
const REGISTRY: ProfileDomainRegistry = createProfileDomainRegistry(
  SPORTSDESK_PROFILE_DOMAINS,
);

function sourceText(key: string): string {
  const spec = REGISTRY.byKey(key);
  if (spec === null) throw new Error(`no source for ${key}`);
  return readFileSync(resolve(ROOT, spec.sourceFile), "utf8");
}

function compileWith(overrides: Record<string, string> = {}) {
  const docs = REGISTRY.specs.map((spec) =>
    parseDomainDoc(
      spec,
      overrides[spec.key] ?? sourceText(spec.key),
      SPORTSDESK_PROFILE_VOCABULARY,
    ),
  );
  return compileProfileDocs(docs, SPORTSDESK_PROFILE_VOCABULARY);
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
    for (const spec of REGISTRY.specs) {
      const text = sourceText(spec.key);
      expect(text).toContain(`[${spec.key}]`);
      expect(text).not.toMatch(/^\s*domain\s*=/m);
      expect(spec.sourceFile).toBe(`design/profiles.${spec.key}.toml`);
    }
  });

  test("compiles into contiguous CSR slices", () => {
    const compiled = compileWith();
    expect(compiled.profiles.length).toBe(6);
    expect(compiled.domains.f402).toMatchObject({ offset: 0, length: 2 });
    expect(compiled.domains.gslive).toMatchObject({ offset: 2, length: 4 });
    expect(compiled.domains.pm).toMatchObject({ offset: 6, length: 0 });
    const gslive = compiled.profiles.slice(2, 6).map((p) => p.priority);
    expect(gslive).toEqual([...gslive].sort((a, b) => a - b));
  });

  test("the committed module matches the TOMLs", () => {
    const rendered = renderProfilesModule(
      compileWith(),
      REGISTRY,
      SPORTSDESK_PROFILE_VOCABULARY,
    );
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

describe("parser and field validation", () => {
  test("schema_version must be 2", () => {
    const text = sourceText("f402").replace(
      "schema_version = 2",
      "schema_version = 1",
    );
    expect(buildError(() => compileWith({ f402: text }))).toBe(
      "ERR_PROFILE_SCHEMA_VERSION",
    );
  });

  test("malformed TOML and a missing meta table are rejected", () => {
    expect(buildError(() => compileWith({ f402: "nope = [toml" }))).toBe(
      "ERR_PROFILE_TOML",
    );
    const noMeta = sourceText("f402").replace("[meta]", "[not-meta]");
    expect(buildError(() => compileWith({ f402: noMeta }))).toBe(
      "ERR_PROFILE_FIELD",
    );
  });

  test("an unknown action flag or channel is ERR_PROFILE_UNKNOWN_SYMBOL", () => {
    const badFlag = sourceText("f402").replace("SORT_BOTTOM", "SORT_SIDEWAYS");
    expect(buildError(() => compileWith({ f402: badFlag }))).toBe(
      "ERR_PROFILE_UNKNOWN_SYMBOL",
    );
    const badChannel = sourceText("f402").replace(
      'channel_allow = ["Internet"]',
      'channel_allow = ["Modem"]',
    );
    expect(buildError(() => compileWith({ f402: badChannel }))).toBe(
      "ERR_PROFILE_UNKNOWN_SYMBOL",
    );
  });

  test("numeric fields are integers inside their ranges", () => {
    const notInteger = sourceText("f402").replace(
      "min_tickets = 1",
      "min_tickets = 1.5",
    );
    expect(buildError(() => compileWith({ f402: notInteger }))).toBe(
      "ERR_PROFILE_FIELD",
    );
    const outOfRange = sourceText("f402").replace(
      "min_clv_bps = -32768",
      "min_clv_bps = -40000",
    );
    expect(buildError(() => compileWith({ f402: outOfRange }))).toBe(
      "ERR_PROFILE_RANGE",
    );
  });

  test("duplicate codes and priorities are rejected per domain", () => {
    const duplicateCode = sourceText("gslive").replace(
      'code = "GSLIVE_MICRO_MARKET_SNIPER"',
      'code = "GSLIVE_INPLAY_SHARP"',
    );
    expect(buildError(() => compileWith({ gslive: duplicateCode }))).toBe(
      "ERR_PROFILE_DUPLICATE",
    );
    const duplicatePriority = sourceText("gslive").replace(
      "priority = 15",
      "priority = 5",
    );
    expect(buildError(() => compileWith({ gslive: duplicatePriority }))).toBe(
      "ERR_PROFILE_DUPLICATE",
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

describe("registry", () => {
  test("rejects duplicate keys and codes, and non-design paths", () => {
    expect(() =>
      createProfileDomainRegistry([
        {
          key: "a",
          code: 1,
          sourceFile: "design/profiles.a.toml",
          channelAllowlist: ["X"],
        },
        {
          key: "a",
          code: 2,
          sourceFile: "design/profiles.a.toml",
          channelAllowlist: ["X"],
        },
      ]),
    ).toThrow("duplicate domain key");
    expect(() =>
      createProfileDomainRegistry([
        {
          key: "a",
          code: 1,
          sourceFile: "design/profiles.a.toml",
          channelAllowlist: ["X"],
        },
        {
          key: "b",
          code: 1,
          sourceFile: "design/profiles.b.toml",
          channelAllowlist: ["X"],
        },
      ]),
    ).toThrow("duplicate domain code");
    expect(() =>
      createProfileDomainRegistry([
        {
          key: "a",
          code: 1,
          sourceFile: "profiles.a.toml",
          channelAllowlist: ["X"],
        },
      ]),
    ).toThrow("must live under design/");
  });
});
