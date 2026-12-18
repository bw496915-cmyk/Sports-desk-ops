import { describe, expect, test } from "bun:test";
import {
  buildLintArgs,
  isTargetRuleId,
  parseLintBaselineConfig,
  RULE_NAME,
} from "../scripts/check_lint_baseline.ts";

const VALID_BUNFIG = `
[lint]
config = "./config/oxlintrc.json"

[[lint.overrides]]
files = [
  "lib/legacy_a.ts",
  "lib/legacy_b.ts",
]

[lint.overrides.rules]
"@typescript-eslint/no-floating-promises" = "off"
`;

describe("parseLintBaselineConfig", () => {
  test("locates the off override and returns its literal file list", () => {
    const parsed = parseLintBaselineConfig(VALID_BUNFIG);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.files).toEqual(["lib/legacy_a.ts", "lib/legacy_b.ts"]);
    }
  });

  test("fails closed without an overrides array", () => {
    const parsed = parseLintBaselineConfig("[lint]\n");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain("no [[lint.overrides]]");
  });

  test("rejects glob entries in the baseline list", () => {
    const parsed = parseLintBaselineConfig(`
[[lint.overrides]]
files = ["lib/**"]

[lint.overrides.rules]
"@typescript-eslint/no-floating-promises" = "off"
`);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain("glob");
  });

  test("fails closed on invalid TOML", () => {
    const parsed = parseLintBaselineConfig("[[lint.overrides]\n");
    expect(parsed.ok).toBe(false);
  });
});

describe("isTargetRuleId", () => {
  test("matches the scoped, wrapped, and bare spellings", () => {
    expect(isTargetRuleId(RULE_NAME)).toBe(true);
    expect(isTargetRuleId("typescript(no-floating-promises)")).toBe(true);
    expect(isTargetRuleId("no-floating-promises")).toBe(true);
    expect(isTargetRuleId("no-console")).toBe(false);
    expect(isTargetRuleId("typescript/no-floating-promises ")).toBe(true);
  });
});

describe("buildLintArgs", () => {
  test("targets the baseline rule in JSON format over the given files", () => {
    const args = buildLintArgs(["lib/a.ts", "lib/b.ts"]);
    expect(args).toContain(`${RULE_NAME}:error`);
    expect(args).toContain("json");
    expect(args.slice(-2)).toEqual(["lib/a.ts", "lib/b.ts"]);
  });
});
