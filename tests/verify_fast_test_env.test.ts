import { describe, expect, test } from "bun:test";

import { spawnsBunTest } from "../scripts/verify_fast.ts";

describe("spawnsBunTest", () => {
  test("recognises direct and scripted bun test invocations", () => {
    expect(spawnsBunTest(["bun", "test", "tests/a.test.ts"])).toBe(true);
    expect(spawnsBunTest(["/Users/x/.bun/bin/bun", "test"])).toBe(true);
    expect(spawnsBunTest(["bun", "run", "test:changed"])).toBe(true);
    // Runtime flags before the subcommand must not hide the test run.
    expect(spawnsBunTest(["bun", "--bun", "run", "test"])).toBe(true);
    expect(spawnsBunTest(["bun", "--no-env-file", "test"])).toBe(true);
    // A flag's value is not the subcommand.
    expect(spawnsBunTest(["bun", "--console-depth", "5", "run", "test"])).toBe(
      true,
    );
    expect(
      spawnsBunTest(["bun", "run", "--filter", "@sportsdesk-ops/ui", "test"]),
    ).toBe(true);
  });

  test("does not claim non-test tasks", () => {
    expect(spawnsBunTest(["bun", "run", "lint:check"])).toBe(false);
    // `tests:render` renders docs; it is not the test runner.
    expect(spawnsBunTest(["bun", "run", "tests:render"])).toBe(false);
    expect(spawnsBunTest(["bun", "check", "-p", "tsconfig.json"])).toBe(false);
    expect(spawnsBunTest(["/x/bun-canary", "lint"])).toBe(false);
    expect(spawnsBunTest(["node", "test"])).toBe(false);
  });
});
