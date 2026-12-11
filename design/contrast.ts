/**
 * @file design/contrast.ts
 * @description WCAG 2.x relative luminance and contrast ratio over `#rrggbb` colours.
 *
 * Levels: `AAA` (7:1) and `AA` (4.5:1) are the normal-text thresholds of SC 1.4.6 / 1.4.3;
 * `UI` (3:1) is SC 1.4.11 non-text contrast (borders, focus indicators) and equals the
 * large-text AA threshold.
 */

export const CONTRAST_THRESHOLDS = {
  AAA: 7,
  AA: 4.5,
  UI: 3,
} as const;

export type ContrastLevel = keyof typeof CONTRAST_THRESHOLDS;

const HEX_COLOUR = /^#[0-9a-f]{6}$/i;

export function isHexColour(value: unknown): value is string {
  return typeof value === "string" && HEX_COLOUR.test(value);
}

function channel(hex: string, offset: number): number {
  const srgb = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return srgb <= 0.040_45 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance (0..1) of `#rrggbb`; throws on any other format. */
export function relativeLuminance(hex: string): number {
  if (!isHexColour(hex)) {
    throw new TypeError(`ERR_CONTRAST_COLOUR: expected #rrggbb, got '${hex}'`);
  }
  return (
    0.2126 * channel(hex, 1) +
    0.7152 * channel(hex, 3) +
    0.0722 * channel(hex, 5)
  );
}

/** Contrast ratio (1..21) between two colours, independent of argument order. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function meetsContrast(
  foreground: string,
  background: string,
  level: ContrastLevel,
): boolean {
  return contrastRatio(foreground, background) >= CONTRAST_THRESHOLDS[level];
}
