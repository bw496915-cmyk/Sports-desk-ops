// AUTO-GENERATED FROM design/tokens.toml — DO NOT EDIT
// Regenerate with: bun run gen:tokens
// Compiler: design/tokens.macro.ts. No TOML is parsed at runtime.

export const KERNEL_TOKENS = {
  wireMagic: 1396984625,
  wireVersion: 1,
  supportedWireVersions: [1],
  wagerVelocityCapacity: 65536,
  wagerVelocityMask: 65535,
  sourceBridgeWords: 2048,
  queueCapacity: 4096,
  casMaxRetries: 3,
  pollCircuitBreakerMax: 5,
  liveDelayMinSec: 10,
  liveDelayMaxSec: 12,
} as const;

export type KernelTokens = typeof KERNEL_TOKENS;

export const COLOR_LUT_AABBGGRR = [4279504651, 4284400930, 4282664175] as const;

export function colorLutU32(): Uint32Array {
  return Uint32Array.from(COLOR_LUT_AABBGGRR);
}
