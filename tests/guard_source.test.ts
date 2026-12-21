import { describe, expect, test } from "bun:test";

import type { GuardConfig } from "../lib/guard/config.ts";
import { GuardConfigError } from "../lib/guard/errors.ts";
import { loadGuardSource, computeSourceDigest } from "../lib/guard/source.ts";

function withFirstSla(config: GuardConfig, slaMin: number): GuardConfig {
  const [first, ...rest] = config.streams;
  if (first === undefined) throw new Error("source has no streams");
  return { ...config, streams: [{ ...first, slaMin }, ...rest] };
}

describe("guard source digest", () => {
  test("is deterministic and well-formed", async () => {
    const first = await loadGuardSource();
    const second = await loadGuardSource();

    expect(first.digest).toBe(second.digest);
    expect(first.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test("covers stream inventory and SLAs, not just the type registry", async () => {
    const source = await loadGuardSource();
    const first = source.config.streams[0];
    if (first === undefined) throw new Error("source has no streams");

    const changed = computeSourceDigest({
      config: withFirstSla(source.config, first.slaMin + 1),
      envs: source.envs,
    });

    expect(changed).not.toBe(source.digest);
  });

  test("covers every environment overlay, not only the selected one", async () => {
    const source = await loadGuardSource();

    const changed = computeSourceDigest({
      config: source.config,
      envs: {
        ...source.envs,
        production: {
          ...source.envs.production,
          r2: { ...source.envs.production.r2, bucket: "another-bucket" },
        },
      },
    });

    expect(changed).not.toBe(source.digest);
  });

  test("is canonical over object key insertion order", async () => {
    const source = await loadGuardSource();
    const reordered: GuardConfig = {
      ...source.config,
      types: Object.fromEntries(Object.entries(source.config.types).reverse()),
    };

    expect(computeSourceDigest({ config: reordered, envs: source.envs })).toBe(
      source.digest,
    );
  });

  test("a missing source file fails closed", async () => {
    expect(
      await loadGuardSource({ configPath: "config/guard.toml.missing" }).catch(
        (error: unknown) => error,
      ),
    ).toBeInstanceOf(GuardConfigError);
  });
});
