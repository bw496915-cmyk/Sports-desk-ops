import { describe, expect, test } from "bun:test";
import "./matchers/contrast";
import { FamilyThemes, exportThemesCss } from "./family-themes";

/** Every surface tier text and UI can sit on; status tokens are allowed on all of them. */
const SURFACES = [
  "surfaceSunken",
  "background",
  "surface",
  "surfaceRaised",
] as const;
/** Normal-size text tokens: AA (4.5:1) on every tier. */
const TEXT_TOKENS = [
  "foreground",
  "foregroundSecondary",
  "muted",
  "primary",
  "accent",
  "success",
  "warning",
  "error",
  "info",
] as const;
/** WCAG 1.4.11 non-text tokens: UI (3:1) on every tier. */
const UI_TOKENS = ["border", "borderStrong", "focusRing"] as const;

describe.each(Object.values(FamilyThemes))("$name theme audit", (theme) => {
  const { tokens, mode } = theme;
  const elevationDir = mode === "dark" ? "lighter" : "darker";

  describe("typography & semantic text contrast", () => {
    test("primary foreground meets AAA on every surface tier", () => {
      for (const surface of SURFACES) {
        expect(tokens.foreground).toMeetContrast(tokens[surface], "AAA");
      }
    });

    test.each(SURFACES)("every text token meets AA on %s", (surface) => {
      for (const key of TEXT_TOKENS) {
        expect(tokens[key]).toMeetContrast(tokens[surface], "AA");
      }
    });

    test("on-* badge/button text pairs meet AA+", () => {
      expect(tokens.onPrimary).toMeetContrast(tokens.primary, "AA");
      expect(tokens.onAccent).toMeetContrast(tokens.accent, "AA");
      expect(tokens.onHighlight).toMeetContrast(tokens.highlight, "AAA");
      expect(tokens.onSuccess).toMeetContrast(tokens.success, "AA");
      expect(tokens.onWarning).toMeetContrast(tokens.warning, "AA");
      expect(tokens.onError).toMeetContrast(tokens.error, "AA");
      expect(tokens.onInfo).toMeetContrast(tokens.info, "AA");
    });
  });

  describe("WCAG 1.4.11 non-text UI boundaries & focus", () => {
    test.each(SURFACES)(
      "border, borderStrong and focusRing meet UI 3:1 on %s",
      (surface) => {
        for (const key of UI_TOKENS) {
          expect(tokens[key]).toMeetContrast(tokens[surface], "UI");
        }
      },
    );
  });

  describe("surface & elevation ramp", () => {
    test("monotonic elevation from sunken -> background -> surface -> raised", () => {
      expect(tokens.background).toHaveElevation(tokens.surfaceSunken, {
        minRatio: 1.04,
        direction: elevationDir,
      });
      expect(tokens.surface).toHaveElevation(tokens.background, {
        minRatio: 1.06,
        direction: elevationDir,
      });
      expect(tokens.surfaceRaised).toHaveElevation(tokens.surface, {
        minRatio: 1.03,
        direction: elevationDir,
      });
    });
  });
});

describe("exportThemesCss()", () => {
  const css = exportThemesCss();

  test("guards :root against source-order fragility and scopes [data-theme^='family-']", () => {
    expect(css).toContain(':where(:root:not([data-theme^="family-"]))');
    expect(css).toContain(':root[data-theme="family-auto"]');
    expect(css).toContain("color-scheme: light dark;");
    expect(css).toContain("--family-focus-halo: var(--family-background);");
    expect(css).not.toContain("--family-focus-offset");
  });
});
