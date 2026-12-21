import { describe, expect, test } from "bun:test";

import { loadGuardEnv, parseGuardEnv } from "../lib/guard/env.ts";
import { GuardConfigError } from "../lib/guard/errors.ts";

const FIXTURE = `
defaults: &defaults
  evaluatedAtTz: UTC
  ageUnit: min
  strictness:
    falseFreshAlarm: page
    requireSkewZero: false
  r2:
    bucket: base-bucket
    endpoint: https://account.r2.cloudflarestorage.com

development:
  <<: *defaults
  strictness:
    falseFreshAlarm: warn
  r2:
    bucket: dev-bucket
`;

describe("YAML environment overlays", () => {
  test("deep merge keeps sibling fields that YAML's shallow << drops", () => {
    const env = parseGuardEnv(FIXTURE, "development", "fixture.yaml");

    // The merge key replaced both nested mappings wholesale...
    // ...and the loader restores the defaults the shallow merge discarded.
    expect(env.strictness.falseFreshAlarm).toBe("warn");
    expect(env.strictness.requireSkewZero).toBe(false);
    expect(env.r2.bucket).toBe("dev-bucket");
    expect(env.r2.endpoint).toBe("https://account.r2.cloudflarestorage.com");
  });

  test("loads the committed development overlay", async () => {
    const env = await loadGuardEnv();

    expect(env.name).toBe("development");
    expect(env.strictness.falseFreshAlarm).toBe("warn");
    expect(env.r2.bucket).toContain("dev");
    expect(env.r2.endpoint.startsWith("https://")).toBe(true);
  });

  test("production requires zero skew without losing the shared alarm policy", async () => {
    const env = await loadGuardEnv({ env: "production" });

    expect(env.name).toBe("production");
    expect(env.strictness.requireSkewZero).toBe(true);
    expect(env.strictness.falseFreshAlarm).toBe("page");
    expect(env.r2.endpoint.startsWith("https://")).toBe(true);
  });

  test("reads GUARD_ENV from an injected environment source", async () => {
    const env = await loadGuardEnv({ source: { GUARD_ENV: "staging" } });

    expect(env.name).toBe("staging");
    expect(env.r2.bucket).toContain("staging");
  });

  test("rejects a multi-document YAML stream instead of treating it as config", () => {
    const multiDocument = `${FIXTURE}\n---\nstray: document\n`;

    expect(() =>
      parseGuardEnv(multiDocument, "development", "fixture.yaml"),
    ).toThrow(/one YAML document|stray/);
  });

  test("rejects a cyclic YAML alias instead of looping in the merge", () => {
    const cyclic = `
defaults: &defaults
  evaluatedAtTz: UTC
  ageUnit: min
  strictness:
    falseFreshAlarm: page
    requireSkewZero: false
  r2:
    bucket: base
    endpoint: https://account.r2.cloudflarestorage.com
  self: *defaults

development:
  <<: *defaults
`;

    expect(() => parseGuardEnv(cyclic, "development", "fixture.yaml")).toThrow(
      /cyclic/,
    );
  });

  test("rejects an unknown environment name", async () => {
    expect(
      await loadGuardEnv({ env: "qa" }).catch((error: unknown) => error),
    ).toBeInstanceOf(GuardConfigError);
  });

  test("rejects an unknown nested field after the merge", () => {
    const typo = `
defaults: &defaults
  evaluatedAtTz: UTC
  ageUnit: min
  strictness:
    falseFreshAlarm: page
    requireSkewZero: false
  r2:
    bucket: base
    endpoint: https://account.r2.cloudflarestorage.com

development:
  <<: *defaults
  strictness:
    requireSkewZero: true
    requireSkewZer0: true
`;

    expect(() => parseGuardEnv(typo, "development", "fixture.yaml")).toThrow(
      GuardConfigError,
    );
  });
});
