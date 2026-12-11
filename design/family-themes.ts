/**
 * @file design/family-themes.ts
 * @description The family themes (`family-light`, `family-dark`, `family-auto`): `--family-*`
 * custom properties resolved from `design/family-themes.toml`.
 *
 * Each `[<mode>]` table there maps every token below to a `design/tokens.toml` `[palette]`
 * primitive name; the palette stays the only tier that holds hex (the family tables live in their
 * own file because `check:hotspot-ssot` keeps feature sections out of `tokens.toml`). `buildFamilyThemes` fails closed on a missing
 * or unknown mode, a missing or unknown token key, and a value that is not a palette primitive.
 *
 * `exportThemesCss()` emits:
 * - `:where(:root:not([data-theme^="family-"]))` and `:root[data-theme="family-auto"]`:
 *   `color-scheme: light dark`, the light values, and the dark values under
 *   `prefers-color-scheme: dark`. The default is wrapped in `:where()` (specificity 0,0,0) so it
 *   only supplies `--family-*` fallbacks and can never out-rank the desk's own `color-scheme`
 *   rules (`:root` dark default 0,1,0; `:root[data-theme="light"]` and
 *   `:root[data-theme="high-contrast"]` 0,2,0), whatever the stylesheet order;
 * - `:root[data-theme="family-light"]` and `:root[data-theme="family-dark"]`: one mode each.
 * Every explicit family selector is `:root[data-theme="family-*"]` (0,2,0): it out-ranks the
 * `:root` dark default and shares no `data-theme` value with `light` / `high-contrast`, so no two
 * equal-specificity `color-scheme` rules ever match the same element.
 * Every block sets `--family-focus-halo: var(--family-background)`, the gap colour between a
 * focus ring and its control.
 */

import familyThemesToml from "./family-themes.toml";
import tokensToml from "./tokens.toml";
import { isHexColour } from "./contrast.ts";

/** Token name -> its `design/family-themes.toml` key and `--family-<key>` property. */
export const FAMILY_THEME_TOKEN_KEYS = {
  surfaceSunken: "surface-sunken",
  background: "background",
  surface: "surface",
  surfaceRaised: "surface-raised",
  foreground: "foreground",
  foregroundSecondary: "foreground-secondary",
  muted: "muted",
  primary: "primary",
  onPrimary: "on-primary",
  accent: "accent",
  onAccent: "on-accent",
  highlight: "highlight",
  onHighlight: "on-highlight",
  success: "success",
  onSuccess: "on-success",
  warning: "warning",
  onWarning: "on-warning",
  error: "error",
  onError: "on-error",
  info: "info",
  onInfo: "on-info",
  border: "border",
  borderStrong: "border-strong",
  focusRing: "focus-ring",
} as const;

export type FamilyThemeTokenName = keyof typeof FAMILY_THEME_TOKEN_KEYS;

/** Resolved `#rrggbb` per token. */
export type FamilyThemeTokens = {
  readonly [K in FamilyThemeTokenName]: string;
};

export const FAMILY_THEME_MODES = ["light", "dark"] as const;
export type FamilyThemeMode = (typeof FAMILY_THEME_MODES)[number];

export interface FamilyTheme {
  readonly name: `family-${FamilyThemeMode}`;
  readonly mode: FamilyThemeMode;
  readonly tokens: FamilyThemeTokens;
  /** Palette primitive behind each token, for audits and docs. */
  readonly paletteNames: { readonly [K in FamilyThemeTokenName]: string };
}

export type FamilyThemeSet = { readonly [M in FamilyThemeMode]: FamilyTheme };

const TOKEN_NAMES = Object.keys(
  FAMILY_THEME_TOKEN_KEYS,
) as FamilyThemeTokenName[];
const KEY_TO_TOKEN = new Map<string, FamilyThemeTokenName>(
  TOKEN_NAMES.map((name) => [FAMILY_THEME_TOKEN_KEYS[name], name]),
);

function isTable(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildTheme(
  mode: FamilyThemeMode,
  table: unknown,
  palette: Record<string, unknown>,
): FamilyTheme {
  if (!isTable(table)) {
    throw new Error(
      `ERR_FAMILY_THEME_MISSING: design/family-themes.toml [${mode}] must be a table`,
    );
  }
  const tokens: Partial<Record<FamilyThemeTokenName, string>> = {};
  const paletteNames: Partial<Record<FamilyThemeTokenName, string>> = {};
  for (const [key, value] of Object.entries(table)) {
    const name = KEY_TO_TOKEN.get(key);
    if (name === undefined) {
      throw new Error(
        `ERR_FAMILY_THEME_UNKNOWN_KEY: design/family-themes.toml [${mode}] "${key}"`,
      );
    }
    const hex = typeof value === "string" ? palette[value] : undefined;
    if (typeof value !== "string" || !isHexColour(hex)) {
      throw new Error(
        `ERR_FAMILY_THEME_PALETTE: design/family-themes.toml [${mode}] "${key}" = ${JSON.stringify(value)} is not a [palette] primitive`,
      );
    }
    tokens[name] = hex.toLowerCase();
    paletteNames[name] = value;
  }
  const missing = TOKEN_NAMES.filter((name) => tokens[name] === undefined).map(
    (name) => FAMILY_THEME_TOKEN_KEYS[name],
  );
  if (missing.length > 0) {
    throw new Error(
      `ERR_FAMILY_THEME_MISSING_KEY: design/family-themes.toml [${mode}] lacks ${missing.join(", ")}`,
    );
  }
  return {
    name: `family-${mode}`,
    mode,
    tokens: tokens as FamilyThemeTokens,
    paletteNames: paletteNames as FamilyTheme["paletteNames"],
  };
}

/** Resolve the family tables against `[palette]`; throws on any malformed input. */
export function buildFamilyThemes(
  familyThemes: unknown,
  palette: unknown,
): FamilyThemeSet {
  if (!isTable(familyThemes)) {
    throw new Error(
      "ERR_FAMILY_THEME_MISSING: design/family-themes.toml must be a table",
    );
  }
  if (!isTable(palette)) {
    throw new Error("ERR_FAMILY_THEME_PALETTE: [palette] must be a table");
  }
  for (const mode of Object.keys(familyThemes)) {
    if (!(FAMILY_THEME_MODES as readonly string[]).includes(mode)) {
      throw new Error(
        `ERR_FAMILY_THEME_UNKNOWN_MODE: design/family-themes.toml [${mode}]`,
      );
    }
  }
  return {
    light: buildTheme("light", familyThemes["light"], palette),
    dark: buildTheme("dark", familyThemes["dark"], palette),
  };
}

export const FamilyThemes: FamilyThemeSet = buildFamilyThemes(
  familyThemesToml,
  (tokensToml as { palette?: unknown }).palette,
);

const AUTO_SELECTORS = [
  ':where(:root:not([data-theme^="family-"]))',
  ':root[data-theme="family-auto"]',
];

function declarations(theme: FamilyTheme, indent: string): string[] {
  return TOKEN_NAMES.map(
    (name) =>
      `${indent}--family-${FAMILY_THEME_TOKEN_KEYS[name]}: ${theme.tokens[name]};`,
  );
}

function block(
  selectors: readonly string[],
  lines: readonly string[],
  indent = "",
): string {
  return [
    `${indent}${selectors.join(`,\n${indent}`)} {`,
    ...lines,
    `${indent}}`,
  ].join("\n");
}

/** The family-theme stylesheet; deterministic for a given theme set. */
export function exportThemesCss(themes: FamilyThemeSet = FamilyThemes): string {
  const halo = "--family-focus-halo: var(--family-background);";
  return (
    [
      "/* Family themes: generated by design/family-themes.ts from design/family-themes.toml. */",
      block(AUTO_SELECTORS, [
        "  color-scheme: light dark;",
        ...declarations(themes.light, "  "),
        `  ${halo}`,
      ]),
      [
        "@media (prefers-color-scheme: dark) {",
        block(AUTO_SELECTORS, declarations(themes.dark, "    "), "  "),
        "}",
      ].join("\n"),
      ...FAMILY_THEME_MODES.map((mode) =>
        block(
          [`:root[data-theme="family-${mode}"]`],
          [
            `  color-scheme: ${mode};`,
            ...declarations(themes[mode], "  "),
            `  ${halo}`,
          ],
        ),
      ),
    ].join("\n\n") + "\n"
  );
}
