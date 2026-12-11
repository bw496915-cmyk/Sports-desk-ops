import { describe, expect, test } from "bun:test";
import "./contrast.ts";

describe("toMeetContrast", () => {
  test("passes at or above the level and fails below it with the measured ratio", () => {
    expect("#767676").toMeetContrast("#ffffff", "AA");
    expect("#000000").toMeetContrast("#ffffff", "AAA");
    expect(() => expect("#777777").toMeetContrast("#ffffff", "AA")).toThrow(
      "contrast 4.48:1; AA needs 4.5:1",
    );
    expect(() => expect("#999999").toMeetContrast("#ffffff", "UI")).toThrow(
      "contrast 2.85:1; UI needs 3:1",
    );
  });

  test("supports .not", () => {
    expect("#777777").not.toMeetContrast("#ffffff", "AA");
    expect(() =>
      expect("#000000").not.toMeetContrast("#ffffff", "AAA"),
    ).toThrow();
  });

  test("a non-#rrggbb operand fails instead of passing", () => {
    expect(() => expect("#fff").toMeetContrast("#000000", "AA")).toThrow(
      "is not #rrggbb",
    );
    expect(() => expect("#000000").toMeetContrast("white", "AA")).toThrow(
      "is not #rrggbb",
    );
  });
});

describe("toHaveElevation", () => {
  test("requires the stated direction and the minimum step", () => {
    expect("#1e293b").toHaveElevation("#0f172a", {
      minRatio: 1.06,
      direction: "lighter",
    });
    expect("#e5e7eb").toHaveElevation("#f9fafb", {
      minRatio: 1.06,
      direction: "darker",
    });
    expect(() =>
      expect("#0f172a").toHaveElevation("#1e293b", {
        minRatio: 1.06,
        direction: "lighter",
      }),
    ).toThrow("it is darker");
    expect(() =>
      expect("#f3f4f6").toHaveElevation("#f9fafb", {
        minRatio: 1.06,
        direction: "darker",
      }),
    ).toThrow("it is darker at 1.053:1");
  });

  test("an identical colour is not an elevation step", () => {
    expect(() =>
      expect("#1e293b").toHaveElevation("#1e293b", {
        minRatio: 1,
        direction: "lighter",
      }),
    ).toThrow("it is equal");
  });
});
