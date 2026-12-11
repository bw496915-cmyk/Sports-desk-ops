import { describe, expect, test } from "bun:test";
import "./matchers/contrast";
import { FamilyThemes, exportThemesCss } from "./family-themes";

describe.each(Object.values(FamilyThemes))("$name theme audit", (theme) => {
  const { tokens, mode } = theme;
  const elevationDir = mode === "dark" ? "lighter" : "darker";

  describe("typography & semantic text contrast", () => {
    test("primary foreground meets AAA on background and surface", () => {
      expect(tokens.foreground).toMeetContrast(tokens.background, "AAA");
      expect(tokens.foreground).toMeetContrast(tokens.surface, "AAA");
      expect(tokens.foreground).toMeetContrast(tokens.surfaceRaised, "AAA");
    });

    test("secondary & muted text meet AA on background and surface", () => {
      expect(tokens.foregroundSecondary).toMeetContrast(
        tokens.background,
        "AA",
      );
      expect(tokens.foregroundSecondary).toMeetContrast(tokens.surface, "AA");
      expect(tokens.muted).toMeetContrast(tokens.background, "AA");
      expect(tokens.muted).toMeetContrast(tokens.surface, "AA");
    });

    test("status foreground tokens meet AA on background and surface", () => {
      for (const key of [
        "primary",
        "success",
        "warning",
        "error",
        "info",
      ] as const) {
        expect(tokens[key]).toMeetContrast(tokens.background, "AA");
        expect(tokens[key]).toMeetContrast(tokens.surface, "AA");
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
    test("interactive border and borderStrong meet UI 3:1 on surface", () => {
      expect(tokens.border).toMeetContrast(tokens.surface, "UI");
      expect(tokens.borderStrong).toMeetContrast(tokens.surface, "UI");
      expect(tokens.borderStrong).toMeetContrast(tokens.background, "UI");
    });

    test("focusRing meets UI 3:1 on background and surface", () => {
      expect(tokens.focusRing).toMeetContrast(tokens.background, "UI");
      expect(tokens.focusRing).toMeetContrast(tokens.surface, "UI");
    });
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
    expect(css).toContain(':root:not([data-theme^="family-"])');
    expect(css).toContain('[data-theme="family-auto"]');
    expect(css).toContain("color-scheme: light dark;");
    expect(css).toContain("--family-focus-halo: var(--family-background);");
    expect(css).not.toContain("--family-focus-offset");
  });
});
