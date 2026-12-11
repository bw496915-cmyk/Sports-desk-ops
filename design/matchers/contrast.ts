/**
 * @file design/matchers/contrast.ts
 * @description `bun:test` matchers for colour audits; importing this module registers them.
 *
 * - `expect(fg).toMeetContrast(bg, "AAA" | "AA" | "UI")`: WCAG contrast ratio >= the level.
 * - `expect(tier).toHaveElevation(base, { minRatio, direction })`: `tier` is lighter (or darker)
 *   than `base` and their contrast ratio is at least `minRatio`, so an elevation step is visible.
 * Both fail with the measured ratio, and a non-`#rrggbb` operand fails instead of throwing.
 */

import { expect } from "bun:test";
import {
  CONTRAST_THRESHOLDS,
  contrastRatio,
  isHexColour,
  relativeLuminance,
  type ContrastLevel,
} from "../contrast.ts";

export type ElevationDirection = "lighter" | "darker";

export interface ElevationOptions {
  readonly minRatio: number;
  readonly direction: ElevationDirection;
}

function invalid(received: unknown, other: unknown): string | null {
  if (!isHexColour(received))
    return `received ${JSON.stringify(received)} is not #rrggbb`;
  if (!isHexColour(other))
    return `expected ${JSON.stringify(other)} is not #rrggbb`;
  return null;
}

expect.extend({
  toMeetContrast(received: unknown, background: unknown, level: ContrastLevel) {
    const problem = invalid(received, background);
    if (problem !== null) return { pass: false, message: () => problem };
    const threshold = CONTRAST_THRESHOLDS[level];
    if (threshold === undefined) {
      return {
        pass: false,
        message: () => `unknown contrast level ${String(level)}`,
      };
    }
    const ratio = contrastRatio(received as string, background as string);
    return {
      pass: ratio >= threshold,
      message: () =>
        `${String(received)} on ${String(background)} has contrast ${ratio.toFixed(2)}:1; ${level} needs ${threshold}:1`,
    };
  },

  toHaveElevation(received: unknown, base: unknown, options: ElevationOptions) {
    const problem = invalid(received, base);
    if (problem !== null) return { pass: false, message: () => problem };
    const tier = relativeLuminance(received as string);
    const under = relativeLuminance(base as string);
    const directionOk =
      options.direction === "lighter" ? tier > under : tier < under;
    const ratio = contrastRatio(received as string, base as string);
    return {
      pass: directionOk && ratio >= options.minRatio,
      message: () =>
        `${String(received)} should be ${options.direction} than ${String(base)} by >= ${options.minRatio}:1; it is ${tier > under ? "lighter" : tier < under ? "darker" : "equal"} at ${ratio.toFixed(3)}:1`,
    };
  },
});

declare module "bun:test" {
  interface Matchers<T> {
    toMeetContrast(background: string, level: ContrastLevel): T;
    toHaveElevation(base: string, options: ElevationOptions): T;
  }
}
