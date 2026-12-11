import { describe, expect, test } from "bun:test";
import familyThemesToml from "./family-themes.toml";
import tokensToml from "./tokens.toml";
import {
  buildFamilyThemes,
  exportThemesCss,
  FAMILY_THEME_TOKEN_KEYS,
  FamilyThemes,
  type FamilyThemeTokenName,
} from "./family-themes.ts";

const toml = {
  family_themes: familyThemesToml as Record<string, Record<string, string>>,
  palette: (tokensToml as { palette: Record<string, string> }).palette,
};
const TOKEN_NAMES = Object.keys(
  FAMILY_THEME_TOKEN_KEYS,
) as FamilyThemeTokenName[];

function withLight(edit: (light: Record<string, unknown>) => void) {
  const light: Record<string, unknown> = { ...toml.family_themes["light"] };
  edit(light);
  return { ...toml.family_themes, light };
}

describe("buildFamilyThemes", () => {
  test("resolves every token of both modes to the palette hex it names", () => {
    expect(Object.keys(FamilyThemes)).toEqual(["light", "dark"]);
    for (const theme of Object.values(FamilyThemes)) {
      expect(theme.name).toBe(`family-${theme.mode}`);
      expect(Object.keys(theme.tokens).sort()).toEqual([...TOKEN_NAMES].sort());
      for (const name of TOKEN_NAMES) {
        expect(theme.tokens[name]).toBe(
          toml.palette[theme.paletteNames[name]]!.toLowerCase(),
        );
        expect(theme.paletteNames[name]).toBe(
          toml.family_themes[theme.mode]![FAMILY_THEME_TOKEN_KEYS[name]]!,
        );
      }
    }
  });

  test("fails closed on a missing, unknown or mis-valued key", () => {
    expect(() =>
      buildFamilyThemes(
        withLight((light) => delete light["muted"]),
        toml.palette,
      ),
    ).toThrow(
      "ERR_FAMILY_THEME_MISSING_KEY: design/family-themes.toml [light] lacks muted",
    );
    expect(() =>
      buildFamilyThemes(
        withLight((light) => (light["glow"] = "white")),
        toml.palette,
      ),
    ).toThrow(
      'ERR_FAMILY_THEME_UNKNOWN_KEY: design/family-themes.toml [light] "glow"',
    );
    expect(() =>
      buildFamilyThemes(
        withLight((light) => (light["muted"] = "#475569")),
        toml.palette,
      ),
    ).toThrow("ERR_FAMILY_THEME_PALETTE");
    expect(() =>
      buildFamilyThemes(
        withLight((light) => (light["muted"] = "slate-9999")),
        toml.palette,
      ),
    ).toThrow("ERR_FAMILY_THEME_PALETTE");
  });

  test("fails closed on a missing or unknown mode", () => {
    expect(() =>
      buildFamilyThemes({ light: toml.family_themes["light"] }, toml.palette),
    ).toThrow("ERR_FAMILY_THEME_MISSING: design/family-themes.toml [dark]");
    expect(() =>
      buildFamilyThemes({ ...toml.family_themes, sepia: {} }, toml.palette),
    ).toThrow(
      "ERR_FAMILY_THEME_UNKNOWN_MODE: design/family-themes.toml [sepia]",
    );
    expect(() => buildFamilyThemes(undefined, toml.palette)).toThrow(
      "ERR_FAMILY_THEME_MISSING",
    );
  });
});

describe("exportThemesCss structure", () => {
  const css = exportThemesCss();

  function blockAfter(selectorLine: string): string {
    const start = css.indexOf(selectorLine);
    expect(start).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf("}", start));
  }

  test("is deterministic", () => {
    expect(exportThemesCss()).toBe(css);
  });

  test("the auto block and both explicit blocks declare every token with the right values", () => {
    const auto = blockAfter(':root[data-theme="family-auto"] {');
    const media = css.slice(css.indexOf("@media (prefers-color-scheme: dark)"));
    const light = blockAfter(':root[data-theme="family-light"] {');
    const dark = blockAfter(':root[data-theme="family-dark"] {');
    for (const name of TOKEN_NAMES) {
      const property = `--family-${FAMILY_THEME_TOKEN_KEYS[name]}`;
      expect(auto).toContain(
        `${property}: ${FamilyThemes.light.tokens[name]};`,
      );
      expect(media).toContain(
        `${property}: ${FamilyThemes.dark.tokens[name]};`,
      );
      expect(light).toContain(
        `${property}: ${FamilyThemes.light.tokens[name]};`,
      );
      expect(dark).toContain(`${property}: ${FamilyThemes.dark.tokens[name]};`);
    }
    expect(light).toContain("color-scheme: light;");
    expect(dark).toContain("color-scheme: dark;");
  });

  test("the default :root is a zero-specificity guard sharing the auto rule, inside and outside the media query", () => {
    const guardedAuto =
      ':where(:root:not([data-theme^="family-"])),\n:root[data-theme="family-auto"] {';
    expect(css).toContain(guardedAuto);
    expect(css).toContain(
      '@media (prefers-color-scheme: dark) {\n  :where(:root:not([data-theme^="family-"])),\n  :root[data-theme="family-auto"] {',
    );
    expect(css.match(/(?<!:where\():root:not\(/g)).toBeNull();
    expect(
      css.match(
        /:root(?!:not\(\[data-theme\^="family-"\]\)|\[data-theme="family-(?:auto|light|dark)"\])/g,
      ),
    ).toBeNull();
  });

  test("every themed block carries the focus halo", () => {
    expect(
      css.match(/--family-focus-halo: var\(--family-background\);/g),
    ).toHaveLength(3);
  });
});
