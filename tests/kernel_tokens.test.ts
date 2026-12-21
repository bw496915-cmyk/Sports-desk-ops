/**
 * @file tests/kernel_tokens.test.ts
 * @description Pins the compiled kernel tokens (design/tokens.macro.ts →
 * packages/contracts/src/tokens.gen.ts) to design/tokens.toml and proves the
 * generated module carries no runtime TOML parse or file reference.
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  compileColorLutAABBGGRR,
  compileKernelTokens,
} from "../design/tokens.macro.ts";
import {
  COLOR_LUT_AABBGGRR,
  colorLutU32,
  KERNEL_TOKENS,
} from "../packages/contracts/src/index.ts";
import { GEN_TOKEN_EMISSION_PATHS } from "../lib/gen_tokens/emission_targets.ts";

const ROOT = resolve(import.meta.dir, "..");
const KERNEL_TOKENS_PATH = "packages/contracts/src/tokens.gen.ts";

/** Literal types from `as const` are widened once so matchers take numbers. */
interface KernelTokenValues {
  readonly wireMagic: number;
  readonly wireVersion: number;
  readonly supportedWireVersions: readonly number[];
  readonly wagerVelocityCapacity: number;
  readonly wagerVelocityMask: number;
  readonly sourceBridgeWords: number;
  readonly queueCapacity: number;
  readonly casMaxRetries: number;
  readonly pollCircuitBreakerMax: number;
  readonly liveDelayMinSec: number;
  readonly liveDelayMaxSec: number;
}

const KERNEL: KernelTokenValues = KERNEL_TOKENS;
const LUT: readonly number[] = COLOR_LUT_AABBGGRR;

interface KernelSections {
  readonly wire: {
    readonly magic: number;
    readonly schema_version: number;
    readonly supported_versions: readonly number[];
  };
  readonly limits: {
    readonly wager_velocity_capacity: number;
    readonly queue_capacity: number;
    readonly cas_max_retries: number;
    readonly poll_circuit_breaker_max: number;
  };
  readonly bitsets: {
    readonly source_bridge_words: number;
    readonly live_delay_min_sec: number;
    readonly live_delay_max_sec: number;
  };
  readonly colors: {
    readonly bg_base: string;
    readonly accent_live: string;
    readonly alert_critical: string;
  };
}

async function readKernelSections(): Promise<KernelSections> {
  const text = await Bun.file(resolve(ROOT, "design/tokens.toml")).text();
  return Bun.TOML.parse(text) as KernelSections;
}

function packHexToAABBGGRR(hex: string): number {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const a = parseInt(hex.slice(7, 9), 16);
  return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

describe("kernel tokens", () => {
  test("compiled values match design/tokens.toml", async () => {
    const toml = await readKernelSections();

    expect(KERNEL).toEqual({
      wireMagic: toml.wire.magic >>> 0,
      wireVersion: toml.wire.schema_version,
      supportedWireVersions: [...toml.wire.supported_versions],
      wagerVelocityCapacity: toml.limits.wager_velocity_capacity,
      wagerVelocityMask: toml.limits.wager_velocity_capacity - 1,
      sourceBridgeWords: toml.bitsets.source_bridge_words,
      queueCapacity: toml.limits.queue_capacity,
      casMaxRetries: toml.limits.cas_max_retries,
      pollCircuitBreakerMax: toml.limits.poll_circuit_breaker_max,
      liveDelayMinSec: toml.bitsets.live_delay_min_sec,
      liveDelayMaxSec: toml.bitsets.live_delay_max_sec,
    });
  });

  test("keeps the power-of-two and derived-word invariants", () => {
    for (const capacity of [
      KERNEL.wagerVelocityCapacity,
      KERNEL.queueCapacity,
    ]) {
      expect(Number.isInteger(capacity)).toBe(true);
      expect(capacity).toBeGreaterThan(0);
      expect(capacity & (capacity - 1)).toBe(0);
    }
    expect(KERNEL.sourceBridgeWords).toBe(KERNEL.wagerVelocityCapacity >>> 5);
    expect(KERNEL.wagerVelocityMask).toBe(KERNEL.wagerVelocityCapacity - 1);
    expect(KERNEL.liveDelayMaxSec).toBeGreaterThanOrEqual(
      KERNEL.liveDelayMinSec,
    );
    expect(KERNEL.supportedWireVersions).toContain(KERNEL.wireVersion);
  });

  test("packs the color LUT as unsigned AABBGGRR", async () => {
    const { colors } = await readKernelSections();
    const expected = [
      packHexToAABBGGRR(colors.bg_base),
      packHexToAABBGGRR(colors.accent_live),
      packHexToAABBGGRR(colors.alert_critical),
    ];

    expect([...LUT]).toEqual(expected);
    for (const packed of LUT) {
      expect(Number.isInteger(packed)).toBe(true);
      expect(packed).toBeGreaterThanOrEqual(0);
      expect(packed).toBeLessThanOrEqual(0xffffffff);
    }
  });

  test("macro compiler output equals the generated literals", () => {
    expect(compileKernelTokens()).toEqual(KERNEL);
    expect([...compileColorLutAABBGGRR()]).toEqual([...LUT]);
  });

  test("colorLutU32 hands out a private typed array", () => {
    const first = colorLutU32();
    expect(first).toBeInstanceOf(Uint32Array);
    expect([...first]).toEqual([...LUT]);

    first[0] = 0;
    expect(colorLutU32()[0]).toBe(LUT[0]);
  });

  test("generated module is TOML- and macro-free", async () => {
    const source = await Bun.file(resolve(ROOT, KERNEL_TOKENS_PATH)).text();
    const code = source
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");

    expect(code).not.toContain(".toml");
    expect(code).not.toContain("TOML.parse");
    expect(code).not.toContain("macro");
    expect(code).toContain("export const KERNEL_TOKENS");
  });

  test("bundles with zero TOML parses and zero TOML references", async () => {
    const result = await Bun.build({
      entrypoints: [resolve(ROOT, KERNEL_TOKENS_PATH)],
      target: "bun",
      minify: false,
    });

    expect(result.success).toBe(true);
    const bundle = result.outputs[0];
    expect(bundle).toBeDefined();
    const js = await bundle!.text();

    expect(js.match(/TOML\.parse/g) ?? []).toHaveLength(0);
    expect(js.match(/tokens\.toml/g) ?? []).toHaveLength(0);
    expect(js).toContain("wagerVelocityCapacity: 65536");
  });

  test("macro import inlines literals with zero runtime TOML", async () => {
    const result = await Bun.build({
      entrypoints: [
        resolve(ROOT, "tests/fixtures/kernel_tokens_macro_entry.ts"),
      ],
      target: "bun",
      minify: false,
    });

    expect(result.success).toBe(true);
    const js = await result.outputs[0]!.text();

    expect(js).not.toContain("tokens.toml");
    expect(js).not.toContain("TOML.parse");
    expect(js).not.toContain("tokens.macro");
    expect(js).toContain("wagerVelocityCapacity: 65536");
  });

  test("gen:tokens owns the emission path", () => {
    expect(GEN_TOKEN_EMISSION_PATHS).toContain(KERNEL_TOKENS_PATH);
  });
});
