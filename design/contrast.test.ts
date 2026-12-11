import { describe, expect, test } from "bun:test";
import {
  CONTRAST_THRESHOLDS,
  contrastRatio,
  isHexColour,
  meetsContrast,
  relativeLuminance,
} from "./contrast.ts";

describe("WCAG contrast math", () => {
  test("relative luminance spans 0 (black) to 1 (white)", () => {
    expect(relativeLuminance("#000000")).toBe(0);
    expect(relativeLuminance("#ffffff")).toBe(1);
    expect(relativeLuminance("#FFFFFF")).toBe(1);
    expect(relativeLuminance("#808080")).toBeCloseTo(0.2159, 4);
  });

  test("matches the published reference ratios", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 10);
    expect(contrastRatio("#ffffff", "#ffffff")).toBe(1);
    // #767676 is the lightest grey that passes AA on white; #777777 just fails it.
    expect(contrastRatio("#767676", "#ffffff")).toBeCloseTo(4.54, 2);
    expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });

  test("the ratio does not depend on argument order", () => {
    expect(contrastRatio("#1d4ed8", "#f9fafb")).toBe(
      contrastRatio("#f9fafb", "#1d4ed8"),
    );
  });

  test("levels are AAA 7, AA 4.5 and UI 3", () => {
    expect(CONTRAST_THRESHOLDS).toEqual({ AAA: 7, AA: 4.5, UI: 3 });
    expect(meetsContrast("#767676", "#ffffff", "AA")).toBe(true);
    expect(meetsContrast("#777777", "#ffffff", "AA")).toBe(false);
    expect(meetsContrast("#777777", "#ffffff", "UI")).toBe(true);
    expect(meetsContrast("#595959", "#ffffff", "AAA")).toBe(true);
    expect(meetsContrast("#5a5a5a", "#ffffff", "AAA")).toBe(false);
  });

  test("only #rrggbb is accepted", () => {
    for (const bad of ["#fff", "ffffff", "#gggggg", "#ffffff80", "", "red"]) {
      expect(isHexColour(bad)).toBe(false);
      expect(() => relativeLuminance(bad)).toThrow("ERR_CONTRAST_COLOUR");
    }
    expect(isHexColour(0xffffff)).toBe(false);
  });
});
