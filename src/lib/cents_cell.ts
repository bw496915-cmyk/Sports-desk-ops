/**
 * @file src/lib/cents_cell.ts
 * @description Shared exact-`bigint` USD formatter and `CentsCell` wrapper
 * implementing `[Symbol.for("nodejs.util.inspect.custom")]` and `toJSON()`
 * for `Bun.inspect` and 3-arg `Bun.inspect.table`.
 */

import { styleText, type InspectColor } from "node:util";

/**
 * The subset of Bun.inspect's custom-callback options this module reads. Defined locally
 * because the repo's 1.4.5 node:util typings don't export Node's InspectOptionsStylized.
 */
export interface InspectOptionsStylized {
  readonly colors?: boolean;
}

export const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");

/** Formats signed integer cents as a comma-grouped USD string (e.g. `-$1,234.05`). */
export function formatCentsUsd(cents: bigint, showPlus = false): string {
  const isNeg = cents < 0n;
  const abs = isNeg ? -cents : cents;
  const whole = abs / 100n;
  const frac = abs % 100n;
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fracStr = frac < 10n ? `0${frac.toString()}` : frac.toString();
  const sign = isNeg ? "-" : showPlus && cents > 0n ? "+" : "";
  return `${sign}$${wholeStr}.${fracStr}`;
}

/**
 * Applies `node:util` `styleText` gated strictly on `enabled === true`.
 * Passes `{ validateStream: false }` because Bun 1.4.5's `styleText` checks
 * `stdout.isTTY` / `NO_COLOR` even when `inspect(..., { colors: true })` is explicit.
 */
export function colorize(
  text: string,
  color: InspectColor | readonly InspectColor[],
  enabled: boolean | undefined,
): string {
  if (enabled !== true) return text;
  if (Array.isArray(color)) {
    return styleText([...color], text, { validateStream: false });
  }
  return styleText(color, text, { validateStream: false });
}

export interface CentsCellOptions {
  readonly colorSign?: boolean;
  readonly showPlus?: boolean;
}

/**
 * Preserves an exact `bigint` cents value on `.value` while rendering formatted,
 * color-aware USD strings under `Bun.inspect` and `Bun.inspect.table`, and
 * serializing as a decimal string via `toJSON()`.
 */
export class CentsCell {
  public readonly value: bigint;
  public readonly colorSign: boolean;
  public readonly showPlus: boolean;

  constructor(cents: bigint, opts: CentsCellOptions | boolean = {}) {
    this.value = cents;
    if (typeof opts === "boolean") {
      this.colorSign = opts;
      this.showPlus = false;
    } else {
      this.colorSign = opts.colorSign ?? true;
      this.showPlus = opts.showPlus ?? false;
    }
  }

  public format(): string {
    return formatCentsUsd(this.value, this.showPlus);
  }

  public [INSPECT_CUSTOM](
    _depth: number | null,
    options?: InspectOptionsStylized,
  ): string {
    const formatted = this.format();
    if (!this.colorSign || options?.colors !== true) {
      return formatted;
    }
    if (this.value < 0n) {
      return colorize(formatted, ["bold", "redBright"], true);
    }
    if (this.value > 0n) {
      return colorize(formatted, "greenBright", true);
    }
    return colorize(formatted, "dim", true);
  }

  public toString(): string {
    return this.format();
  }

  /** Keeps snapshot JSON contract: stringified integer cents (no BigInt throw). */
  public toJSON(): string {
    return this.value.toString();
  }
}
