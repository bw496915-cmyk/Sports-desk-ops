/**
 * @file tests/fixtures/kernel_tokens_macro_entry.ts
 * @description Bundle-time proof for the macro tier: this entry imports
 * `design/tokens.macro.ts` with `{ type: "macro" }`, so `Bun.build` inlines the
 * literals and the output must contain no TOML, parser, or macro reference.
 */

import {
  compileColorLutAABBGGRR,
  compileKernelTokens,
  type CompiledKernelTokens,
} from "../../design/tokens.macro.ts" with { type: "macro" };

export const KERNEL: CompiledKernelTokens = compileKernelTokens();
export const LUT: readonly [number, number, number] = compileColorLutAABBGGRR();
