/**
 * @file design/tokens.macro.ts
 * @description Build-time compiler for the kernel wire, capacity and color tokens.
 *
 * `scripts/generate_tokens.ts` imports this module directly at generation time to
 * emit `packages/contracts/src/tokens.gen.ts` for consumers that never run Bun.
 * No hot path currently imports it as a Bun macro (`with { type: "macro" }`); if
 * one does, the transpiler evaluates it during bundling and inlines plain
 * literals, so no TOML parser or table is shipped.
 *
 * Invariants are checked here — capacities are powers of two, the bitset word
 * count equals `wager_velocity_capacity >>> 5`, delays are ordered, and colors
 * are 8-digit `#RRGGBBAA` packed to `AABBGGRR` unsigned 32-bit. A violation
 * throws, which fails `bun run gen:tokens` and any `bun build` that inlines it.
 *
 * Every exported function carries an explicit return type so the module stays
 * `isolatedDeclarations`-safe.
 */

import tokensToml from "./tokens.toml" with { type: "toml" };

const { wire, limits, bitsets, colors } = tokensToml;

const HEX_RGBA = /^#[0-9A-Fa-f]{8}$/;

export function assertPow2Int32(n: number, name: string): number {
  // Validate the original value before any int32 narrowing: `n | 0` first
  // would wrap out-of-range inputs (e.g. 4294967298 -> 2) past the checks.
  if (!Number.isInteger(n) || n <= 0 || n > 0x7fffffff || (n & (n - 1)) !== 0) {
    throw new Error(
      `design/tokens.toml: ${name} (${n}) must be a positive power-of-2 int32`,
    );
  }
  return n;
}

export function assertPositiveInt32(n: number, name: string): number {
  if (!Number.isInteger(n) || n <= 0 || n > 0x7fffffff) {
    throw new Error(
      `design/tokens.toml: ${name} (${n}) must be a positive int32`,
    );
  }
  return n;
}

function packHexToAABBGGRR(hex: string, name: string): number {
  if (!HEX_RGBA.test(hex)) {
    throw new Error(`design/tokens.toml: ${name} (${hex}) must be #RRGGBBAA`);
  }
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const a = parseInt(hex.slice(7, 9), 16);
  // `>>> 0` keeps the alpha byte from producing a negative signed int.
  return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

/** Kernel constants inlined into hot-path bundles and emitted to contracts. */
export interface CompiledKernelTokens {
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

/** Validates and compiles the integer kernel tokens. */
export function compileKernelTokens(): CompiledKernelTokens {
  const wagerVelocityCapacity = assertPow2Int32(
    limits.wager_velocity_capacity,
    "limits.wager_velocity_capacity",
  );
  const expectedWords = wagerVelocityCapacity >>> 5;
  const sourceBridgeWords = assertPositiveInt32(
    bitsets.source_bridge_words,
    "bitsets.source_bridge_words",
  );
  if (sourceBridgeWords !== expectedWords) {
    throw new Error(
      `design/tokens.toml: bitsets.source_bridge_words (${sourceBridgeWords}) !== wager_velocity_capacity >>> 5 (${expectedWords})`,
    );
  }

  const wireVersion = assertPositiveInt32(
    wire.schema_version,
    "wire.schema_version",
  );
  const supportedWireVersions = wire.supported_versions.map((version: number) =>
    assertPositiveInt32(version, "wire.supported_versions[]"),
  );
  if (!supportedWireVersions.includes(wireVersion)) {
    throw new Error(
      `design/tokens.toml: wire.schema_version (${wireVersion}) is absent from wire.supported_versions`,
    );
  }

  const liveDelayMinSec = assertPositiveInt32(
    bitsets.live_delay_min_sec,
    "bitsets.live_delay_min_sec",
  );
  const liveDelayMaxSec = assertPositiveInt32(
    bitsets.live_delay_max_sec,
    "bitsets.live_delay_max_sec",
  );
  if (liveDelayMaxSec < liveDelayMinSec) {
    throw new Error(
      `design/tokens.toml: bitsets.live_delay_max_sec (${liveDelayMaxSec}) < live_delay_min_sec (${liveDelayMinSec})`,
    );
  }

  return {
    wireMagic: wire.magic >>> 0,
    wireVersion,
    supportedWireVersions,
    wagerVelocityCapacity,
    wagerVelocityMask: (wagerVelocityCapacity - 1) | 0,
    sourceBridgeWords,
    queueCapacity: assertPow2Int32(
      limits.queue_capacity,
      "limits.queue_capacity",
    ),
    casMaxRetries: assertPositiveInt32(
      limits.cas_max_retries,
      "limits.cas_max_retries",
    ),
    pollCircuitBreakerMax: assertPositiveInt32(
      limits.poll_circuit_breaker_max,
      "limits.poll_circuit_breaker_max",
    ),
    liveDelayMinSec,
    liveDelayMaxSec,
  };
}

/** `[bg_base, accent_live, alert_critical]` packed to `AABBGGRR` u32. */
export function compileColorLutAABBGGRR(): readonly [number, number, number] {
  return [
    packHexToAABBGGRR(colors.bg_base, "colors.bg_base"),
    packHexToAABBGGRR(colors.accent_live, "colors.accent_live"),
    packHexToAABBGGRR(colors.alert_critical, "colors.alert_critical"),
  ];
}
