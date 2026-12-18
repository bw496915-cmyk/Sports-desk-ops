import { describe, expect, test } from "bun:test";
import {
  PROD_LOAD_CONTEXT,
  STRICT_LOAD_CONTEXT,
  UnconditionalFatalError,
  assertNoUnconditionalFatal,
  createDiagnosticHandler,
  exitCodeForWarnings,
  unconditionalFatalReasons,
} from "./policy.ts";

describe("load context policy", () => {
  test("strict and prod presets are explicit and distinct", () => {
    expect(STRICT_LOAD_CONTEXT.strict).toBe(true);
    expect(PROD_LOAD_CONTEXT.strict).toBe(false);
    expect(STRICT_LOAD_CONTEXT).not.toBe(PROD_LOAD_CONTEXT);
  });

  test("diagnostics write to stderr, increment warningCount and imply exit 2", () => {
    const lines: string[] = [];
    const handler = createDiagnosticHandler((line) => lines.push(line));
    expect(exitCodeForWarnings(handler)).toBe(0);
    handler.onDiagnostic({ code: "LAGGED", message: "window is 4m late" });
    expect(handler.warningCount()).toBe(1);
    expect(lines).toEqual(["[load][warn] LAGGED: window is 4m late\n"]);
    expect(exitCodeForWarnings(handler)).toBe(2);
  });
});

describe("unconditional fatal facts", () => {
  const clean = {
    unresolvedGapCents: 0n,
    totalPicks: 64,
    httpStatus: 200,
    loginHtmlOn200: false,
  };

  test("clean input passes even in prod", () => {
    expect(unconditionalFatalReasons(clean)).toEqual([]);
    expect(() => assertNoUnconditionalFatal(clean)).not.toThrow();
    expect(PROD_LOAD_CONTEXT.strict).toBe(false);
  });

  test("unresolvedGapCents !== 0n is always fatal", () => {
    expect(() =>
      assertNoUnconditionalFatal({ ...clean, unresolvedGapCents: 1n }),
    ).toThrow(UnconditionalFatalError);
  });

  test("totalPicks > 64 is always fatal (64 itself is allowed)", () => {
    expect(unconditionalFatalReasons({ ...clean, totalPicks: 65 })).toContain(
      "totalPicks=65>64",
    );
    expect(() =>
      assertNoUnconditionalFatal({ ...clean, totalPicks: 65 }),
    ).toThrow(UnconditionalFatalError);
  });

  test("HTTP 412 and login HTML-on-200 are always fatal", () => {
    expect(unconditionalFatalReasons({ ...clean, httpStatus: 412 })).toContain(
      "httpStatus=412",
    );
    expect(
      unconditionalFatalReasons({ ...clean, loginHtmlOn200: true }),
    ).toContain("loginHtmlOn200");
    expect(() =>
      assertNoUnconditionalFatal({ ...clean, httpStatus: 412 }),
    ).toThrow(UnconditionalFatalError);
  });
});
