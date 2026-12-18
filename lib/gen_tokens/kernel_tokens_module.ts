/**
 * @file lib/gen_tokens/kernel_tokens_module.ts
 * @description Renders `packages/contracts/src/tokens.gen.ts` from the compiled
 * kernel tokens. The emitted module contains plain literals only, so the
 * contracts package can ship it under its `types`/`bun` `src/*.ts` conditions
 * without resolving `design/` or a TOML loader.
 */

import type { CompiledKernelTokens } from "../../design/tokens.macro.ts";

function renderKernelEntry(
  name: string,
  value: number | readonly number[],
): string {
  if (Array.isArray(value)) {
    return `  ${name}: [${value.join(", ")}],`;
  }
  return `  ${name}: ${value},`;
}

export function renderKernelTokensModule(
  kernel: CompiledKernelTokens,
  colorLutAABBGGRR: readonly number[],
): string {
  const entries: ReadonlyArray<readonly [string, number | readonly number[]]> =
    [
      ["wireMagic", kernel.wireMagic],
      ["wireVersion", kernel.wireVersion],
      ["supportedWireVersions", kernel.supportedWireVersions],
      ["wagerVelocityCapacity", kernel.wagerVelocityCapacity],
      ["wagerVelocityMask", kernel.wagerVelocityMask],
      ["sourceBridgeWords", kernel.sourceBridgeWords],
      ["queueCapacity", kernel.queueCapacity],
      ["casMaxRetries", kernel.casMaxRetries],
      ["pollCircuitBreakerMax", kernel.pollCircuitBreakerMax],
      ["liveDelayMinSec", kernel.liveDelayMinSec],
      ["liveDelayMaxSec", kernel.liveDelayMaxSec],
    ];

  return [
    "// AUTO-GENERATED FROM design/tokens.toml — DO NOT EDIT",
    "// Regenerate with: bun run gen:tokens",
    "// Compiler: design/tokens.macro.ts. No TOML is parsed at runtime.",
    "",
    "export const KERNEL_TOKENS = {",
    ...entries.map(([name, value]) => renderKernelEntry(name, value)),
    "} as const;",
    "",
    "export type KernelTokens = typeof KERNEL_TOKENS;",
    "",
    "export const COLOR_LUT_AABBGGRR = [",
    ...colorLutAABBGGRR.map((value) => `  ${value},`),
    "] as const;",
    "",
    "export function colorLutU32(): Uint32Array {",
    "  return Uint32Array.from(COLOR_LUT_AABBGGRR);",
    "}",
    "",
  ].join("\n");
}
