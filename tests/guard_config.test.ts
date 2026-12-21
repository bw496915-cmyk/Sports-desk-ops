import { describe, expect, test } from "bun:test";

import {
  GUARD_CONFIG_PATH,
  loadGuardConfig,
  parseGuardConfig,
  type GuardType,
} from "../lib/guard/config.ts";
import { GuardConfigError } from "../lib/guard/errors.ts";
import {
  MIME,
  SCHEMA,
  SOURCE_DIGEST,
  STREAMS,
  UTI,
} from "../lib/guard/registry.generated.ts";
import { loadGuardSource } from "../lib/guard/source.ts";

/** Minimal valid document; individual tests mutate one rule at a time. */
const VALID_TOML = `
[meta]
evaluatedAtTz = "UTC"
ageUnit = "min"
registryUpdatedAt = 2026-12-01T12:34:56Z

[[streams]]
name = "wagers"
source = "f402"
slaMin = 60
emptyOk = false

[types.pointer]
id = "sportsdesk.pointer"
mime = "application/vnd.sportsdesk.pointer+json"
schema = "https://schemas.sportsdesk.com/pointer/v1"
uti = "com.sportsdesk.pointer"
conforms = "public.json"
description = "SportsDesk freshness pointer"
`;

function renderedTypes(
  config: Awaited<ReturnType<typeof loadGuardConfig>>,
): GuardType[] {
  return Object.values(config.types);
}

/** Compare maps independent of insertion order; also avoids toEqual's literal-key inference. */
function canonicalMap(values: Readonly<Record<string, string>>): string {
  return JSON.stringify(
    Object.entries(values).sort(([left], [right]) => left.localeCompare(right)),
  );
}

describe("TOML guard registry", () => {
  test("loads the canonical streams from config/guard.toml", async () => {
    const config = await loadGuardConfig();

    expect(config.streams.length).toBeGreaterThan(0);
    const names = config.streams.map((stream) => stream.name);
    expect(new Set(names).size).toBe(names.length);
    for (const stream of config.streams) {
      expect(stream.slaMin).toBeGreaterThan(0);
      expect(Number.isInteger(stream.slaMin)).toBe(true);
      expect(stream.emptyState === "empty" || stream.emptyState === "ok").toBe(
        true,
      );
    }
  });

  test("id, MIME, UTI and conformance are derived and internally consistent", async () => {
    const config = await loadGuardConfig();
    const types = renderedTypes(config);
    const utis = new Set(config.utiTypes.map((type) => type.uti));

    expect(types.length).toBeGreaterThan(0);
    expect(new Set(types.map((type) => type.id)).size).toBe(types.length);
    expect(new Set(types.map((type) => type.mime)).size).toBe(types.length);

    for (const type of types) {
      expect(type.id).toBe(`sportsdesk.${type.key}`);
      expect(type.mime).toBe(`application/vnd.${type.id}+json`);
      expect(type.schema.startsWith("https://schemas.sportsdesk.com/")).toBe(
        true,
      );
    }

    expect(config.utiTypes.length).toBeGreaterThan(0);
    for (const type of config.utiTypes) {
      expect(type.uti).toBe(`com.${type.id}`);
      expect(type.conforms === "public.json" || utis.has(type.conforms)).toBe(
        true,
      );
      expect((type.description ?? "").length).toBeGreaterThan(0);
    }
  });

  test("TOML offset date-times cross the boundary as ISO strings, not Temporal objects", () => {
    const config = parseGuardConfig(VALID_TOML);

    expect(typeof config.meta.registryUpdatedAt).toBe("string");
    expect(config.meta.registryUpdatedAt).toBe("2026-12-01T12:34:56Z");
    expect(Number.isNaN(Date.parse(config.meta.registryUpdatedAt))).toBe(false);
  });

  test("generated runtime maps, streams and digest match the source", async () => {
    const source = await loadGuardSource();
    const config = source.config;
    const mime = Object.fromEntries(
      Object.entries(config.types).map(([key, type]) => [key, type.mime]),
    );
    const schema = Object.fromEntries(
      Object.entries(config.types).map(([key, type]) => [key, type.schema]),
    );
    const uti = Object.fromEntries(
      config.utiTypes.map((type) => [type.key, type.uti]),
    );

    expect(canonicalMap(MIME)).toBe(canonicalMap(mime));
    expect(canonicalMap(SCHEMA)).toBe(canonicalMap(schema));
    expect(canonicalMap(UTI)).toBe(canonicalMap(uti));
    expect(SOURCE_DIGEST).toBe(source.digest);
    expect(JSON.stringify(STREAMS)).toBe(JSON.stringify(config.streams));
  });

  test("rejects a MIME type that drifted from its canonical id", () => {
    const drifted = VALID_TOML.replace(
      "application/vnd.sportsdesk.pointer+json",
      "application/json",
    );

    expect(() => parseGuardConfig(drifted, "fixture.toml")).toThrow(
      GuardConfigError,
    );
    expect(() => parseGuardConfig(drifted, "fixture.toml")).toThrow(/mime/);
  });

  test("rejects a UTI that conforms to an undeclared UTI", () => {
    const dangling = VALID_TOML.replace(
      'conforms = "public.json"',
      'conforms = "com.example.missing"',
    );

    expect(() => parseGuardConfig(dangling, "fixture.toml")).toThrow(
      /conforms/,
    );
  });

  test("rejects unknown fields instead of silently dropping them", () => {
    const unknown = VALID_TOML.replace(
      'ageUnit = "min"',
      'ageUnit = "min"\nunexpected = true',
    );

    expect(() => parseGuardConfig(unknown, "fixture.toml")).toThrow(
      /unexpected/,
    );
  });

  test("rejects a TOML integer that cannot be represented safely", () => {
    const oversized = VALID_TOML.replace(
      "slaMin = 60",
      "slaMin = 9007199254740993",
    );

    expect(() => parseGuardConfig(oversized, "fixture.toml")).toThrow(
      GuardConfigError,
    );
    expect(() => parseGuardConfig(oversized, "fixture.toml")).toThrow(
      /TOML parse failed/,
    );
  });

  test("a missing named config is an error, never a silent default", async () => {
    expect(
      await loadGuardConfig(`${GUARD_CONFIG_PATH}.does-not-exist`).catch(
        (error: unknown) => error,
      ),
    ).toBeInstanceOf(GuardConfigError);
  });
});
