import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_APP_CONFIG,
  dodbinPath,
  loadAppConfig,
  sourceRefPath,
} from "./index.ts";

describe("loadAppConfig", () => {
  test("defaults and section-level overrides merge shallowly", () => {
    const cfg = loadAppConfig({
      ranking: { topLimit: 5 },
      runtime: { strict: true },
    });
    expect(cfg.ranking.topLimit).toBe(5);
    expect(cfg.ranking.windowDays).toBe(DEFAULT_APP_CONFIG.ranking.windowDays);
    expect(cfg.runtime.strict).toBe(true);
    expect(cfg.runtime.environment).toBe(
      DEFAULT_APP_CONFIG.runtime.environment,
    );
  });

  test("reads the injected env object and never mutates it", () => {
    const env = Object.freeze({
      SPORTSDESK_ENV: "test",
      SPORTSDESK_STRICT: "1",
      SPORTSDESK_RANKING_WINDOW_DAYS: "14",
      SPORTSDESK_RANKING_TOP_LIMIT: "25",
      SPORTSDESK_RANKING_MIN_WAGERS: "3",
    });
    const cfg = loadAppConfig({}, env);
    expect(cfg.runtime.environment).toBe("test");
    expect(cfg.runtime.strict).toBe(true);
    expect(cfg.ranking).toEqual({ windowDays: 14, topLimit: 25, minWagers: 3 });
  });

  test("rejects malformed values instead of silently coercing", () => {
    expect(() => loadAppConfig({}, { SPORTSDESK_ENV: "staging" })).toThrow(
      RangeError,
    );
    expect(() =>
      loadAppConfig({}, { SPORTSDESK_RANKING_WINDOW_DAYS: "zero" }),
    ).toThrow(RangeError);
  });

  test("sources are tagged refs, with explicit local_exempt for legacy local paths", () => {
    const cfg = loadAppConfig();
    expect(cfg.sources.agentTree.kind).toBe("r2_manifest");
    expect(cfg.sources.dodbin.kind).toBe("local_exempt");
    const path = sourceRefPath(cfg.sources.dodbin);
    expect(path).toContain("dodbin");
    expect(sourceRefPath(cfg.sources.agentTree)).toBeNull();
  });

  test("bets corpus defaults to the operator path and honors F402_BETS_JSONL", () => {
    expect(sourceRefPath(loadAppConfig().sources.betsCorpus)).toContain(
      "f402-bets.jsonl",
    );
    const overridden = loadAppConfig(
      {},
      { F402_BETS_JSONL: join(tmpdir(), "custom-bets.jsonl") },
    );
    expect(sourceRefPath(overridden.sources.betsCorpus)).toBe(
      join(tmpdir(), "custom-bets.jsonl"),
    );
    const explicit = loadAppConfig(
      {
        sources: {
          betsCorpus: {
            kind: "fixture",
            path: "tests/fixtures/bets.jsonl",
            generation: "test",
          },
        },
      },
      { F402_BETS_JSONL: join(tmpdir(), "custom-bets.jsonl") },
    );
    expect(explicit.sources.betsCorpus.kind).toBe("fixture");
  });

  test("secrets from env do not enter AppConfig", () => {
    const env = {
      F402_AUTH_JWT: "super-secret-jwt",
      R2_SECRET_ACCESS_KEY: "super-secret-r2",
    };
    expect(JSON.stringify(loadAppConfig({}, env))).not.toContain(
      "super-secret",
    );
    for (const section of Object.values(loadAppConfig({}, env))) {
      for (const key of Object.keys(section))
        expect(key).not.toMatch(/token|secret|password|jwt/i);
    }
  });
});

describe("dodbinPath", () => {
  test("resolves the one SourceRef path used by live scripts and services", () => {
    const expected = sourceRefPath(DEFAULT_APP_CONFIG.sources.dodbin);
    if (expected === null) throw new Error("expected a local dodbin SourceRef");
    expect(dodbinPath()).toBe(expected);
    expect(expected.endsWith("sportsdesk_unified_baseline_v54.dodbin")).toBe(
      true,
    );
  });
});
