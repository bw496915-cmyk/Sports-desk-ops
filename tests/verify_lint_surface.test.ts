import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  auditBunfigLintRules,
  DOMAIN_TARGETS,
  EXIT_UNAVAILABLE,
  findDoctorUnsupportedLines,
  isRuleActive,
  parsePrintConfigJson,
  parseRuleCatalog,
  REQUIRED_ACTIVE_RULES,
} from "../scripts/verify_lint_surface.ts";

import {
  baselineResultJson,
  buildLintArgs,
  EXIT_DATAERR as BASELINE_EXIT_DATAERR,
  EXIT_OK as BASELINE_EXIT_OK,
  EXIT_STALE as BASELINE_EXIT_STALE,
  EXIT_UNAVAILABLE as BASELINE_EXIT_UNAVAILABLE,
  formatHumanResult,
  isTargetRuleId,
  parseCliArgs,
  parseLintBaselineConfig,
  parseLintOutput,
  RULE_NAME as BASELINE_RULE,
  resolveNativeLintBinary,
  runBaselineCheck,
  type BaselineCheckDeps,
  type LintBinaryProbe,
  type LintRunner,
} from "../scripts/check_lint_baseline.ts";

const ROOT = resolve(import.meta.dir, "..");

async function configuredRuleNames(): Promise<string[]> {
  const bunfig = Bun.TOML.parse(
    await Bun.file(resolve(ROOT, "bunfig.toml")).text(),
  ) as {
    lint?: {
      rules?: Record<string, unknown>;
      overrides?: Array<{ rules?: Record<string, unknown> }>;
    };
  };
  return [
    ...new Set([
      ...Object.keys(bunfig.lint?.rules ?? {}),
      ...(bunfig.lint?.overrides ?? []).flatMap((entry) =>
        Object.keys(entry.rules ?? {}),
      ),
    ]),
  ];
}

function makeFakeCanary(catalog: string): {
  readonly dir: string;
  readonly bin: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "fake-bun-canary-"));
  const bin = join(dir, "bun");
  const script = `#!/bin/sh
DIR="@D@(dirname "@D@0")"
case "@D@*" in
  *"lint --help"*) echo "Usage: bun lint";;
  *"--rules -f json"*) cat "@D@DIR/catalog.json";;
  *"--explain"*) echo "rule docs";;
  *"--print-config"*) cat "@D@DIR/print-config.json";;
  *"--doctor"*) echo "bun lint doctor: clean";;
  *) echo "ok";;
esac
exit 0
`.replaceAll("@D@", "$");
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, "catalog.json"), catalog);
  writeFileSync(
    join(dir, "print-config.json"),
    JSON.stringify({
      rules: Object.fromEntries(REQUIRED_ACTIVE_RULES.map((rule) => [rule, 2])),
    }),
  );
  return { dir, bin };
}

function runFakePreflight(catalog: string): {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  const fake = makeFakeCanary(catalog);
  try {
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", "scripts/verify_lint_surface.ts"],
      {
        cwd: ROOT,
        env: { ...process.env, BUN_LINT_BIN: fake.bin },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      code: result.exitCode,
      stdout: result.stdout.toString("utf8"),
      stderr: result.stderr.toString("utf8"),
    };
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
}

describe("verify_lint_surface preflight helpers", () => {
  test("all DOMAIN_TARGETS exist in sportsdesk-ops and all REQUIRED_ACTIVE_RULES are active in bunfig.toml", async () => {
    for (const target of DOMAIN_TARGETS) {
      expect(existsSync(resolve(ROOT, target)), target).toBe(true);
    }
    const bunfig = Bun.TOML.parse(
      await Bun.file(resolve(ROOT, "bunfig.toml")).text(),
    ) as { lint?: { rules?: Record<string, unknown> } };
    const rules = bunfig.lint?.rules ?? {};
    for (const rule of REQUIRED_ACTIVE_RULES) {
      expect(isRuleActive(rules[rule]), rule).toBe(true);
    }
  });

  test("no-floating-promises baseline paths are unique, sorted, and existing", async () => {
    const bunfig = Bun.TOML.parse(
      await Bun.file(resolve(ROOT, "bunfig.toml")).text(),
    ) as {
      lint?: {
        overrides?: Array<{
          files?: string[];
          rules?: Record<string, unknown>;
        }>;
      };
    };
    const baseline = (bunfig.lint?.overrides ?? []).find(
      (entry) =>
        entry.rules?.["@typescript-eslint/no-floating-promises"] === "off",
    );
    expect(baseline).toBeDefined();
    const files = baseline?.files ?? [];
    expect(files.length).toBeGreaterThan(0);
    expect(new Set(files).size).toBe(files.length);
    expect(files).toEqual([...files].sort());
    for (const path of files) {
      expect(existsSync(resolve(ROOT, path)), path).toBe(true);
    }
    expect(files).not.toContain("scripts/fetch_manual_agent_pdf.ts");
  });

  test("parseRuleCatalog accepts metadata objects and strings and fails closed on malformed JSON", () => {
    expect(
      parseRuleCatalog('["eqeqeq", {"name":"no-console"}, {"rule":"eqeqeq"}]'),
    ).toEqual(["eqeqeq", "no-console", "eqeqeq"]);
    expect(parseRuleCatalog("not json")).toBeNull();
    expect(parseRuleCatalog("{}")).toBeNull();
    expect(parseRuleCatalog("[]")).toBeNull();
  });

  test("package and canary CI wire verify:lint-surface into the preflight job", async () => {
    const pkg = (await Bun.file(resolve(ROOT, "package.json")).json()) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.["verify:lint-surface"]).toBe(
      "bun run scripts/verify_lint_surface.ts",
    );
    const ci = await Bun.file(resolve(ROOT, ".github/workflows/ci.yml")).text();
    expect(ci).toContain("run: bun run verify:lint-surface");
  });

  test("isRuleActive distinguishes active warn/error severities from off/0", () => {
    expect(isRuleActive(1)).toBe(true);
    expect(isRuleActive(2)).toBe(true);
    expect(isRuleActive("warn")).toBe(true);
    expect(isRuleActive("error")).toBe(true);
    expect(isRuleActive(["error", "smart"])).toBe(true);
    expect(isRuleActive(0)).toBe(false);
    expect(isRuleActive([0])).toBe(false);
    expect(isRuleActive("off")).toBe(false);
    expect(isRuleActive(["off"])).toBe(false);
    expect(isRuleActive(undefined)).toBe(false);
  });

  test("parsePrintConfigJson slices trailing note: lines cleanly (#47174)", () => {
    const raw =
      '{"rules":{"eqeqeq":[2,"smart"]}}\nnote: --print-config does not validate rule options\n';
    expect(parsePrintConfigJson(raw)).toEqual({
      rules: { eqeqeq: [2, "smart"] },
    });
    expect(parsePrintConfigJson("not json")).toBeNull();
  });

  test("auditBunfigLintRules checks both [lint.rules] and [[lint.overrides]] and flags no-restricted-imports shadowing", () => {
    const sample = `
[lint.rules]
"eqeqeq" = ["error", "smart"]
"no-restricted-imports" = ["error", { paths = ["fs"] }]

[[lint.overrides]]
files = ["packages/**"]
[lint.overrides.rules]
"no-restricted-imports" = ["error", { paths = ["bun:sqlite"] }]
"bogus/made-up-rule" = "error"
`;
    const valid = new Set(["eqeqeq", "no-restricted-imports"]);
    const audit = auditBunfigLintRules(sample, valid);
    expect(audit.unknownRules).toEqual(["bogus/made-up-rule"]);
    expect(audit.shadowsRestrictedImports).toBe(true);
  });

  test("findDoctorUnsupportedLines flags unsupported and JS-hosted rules (#49393)", () => {
    const output = [
      "bun lint doctor: ok",
      "warning: 2 unsupported rules skipped",
      "note: custom/foo is js-hosted and ignored",
    ].join("\n");
    expect(findDoctorUnsupportedLines(output)).toHaveLength(2);
    expect(findDoctorUnsupportedLines("bun lint doctor: clean")).toEqual([]);
  });

  test("four-stage preflight passes against a deterministic fake canary", async () => {
    const names = await configuredRuleNames();
    const result = runFakePreflight(
      JSON.stringify(names.map((name) => ({ name }))),
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("=== Bun Lint Surface");
  });

  test("preflight returns EXIT_DATAERR (65) when bunfig references a rule missing from the catalog", async () => {
    const names = await configuredRuleNames();
    const missing = names[0]!;
    const result = runFakePreflight(
      JSON.stringify(
        names.filter((name) => name !== missing).map((name) => ({ name })),
      ),
    );
    expect(result.code).toBe(65);
    expect(result.stderr).toContain("ERR_LINT_UNKNOWN_RULE");
    expect(result.stderr).toContain(missing);
  });

  test("preflight returns EXIT_SOFTWARE (70) for malformed catalog output", () => {
    const result = runFakePreflight("not json");
    expect(result.code).toBe(70);
    expect(result.stderr).toContain("ERR_LINT_CATALOG_FAILED");
  });

  test("CLI fails closed with EXIT_UNAVAILABLE (69) when no native bun lint binary is present", () => {
    const res = Bun.spawnSync(
      [process.execPath, "--no-env-file", "scripts/verify_lint_surface.ts"],
      {
        cwd: ROOT,
        env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent-home-no-canary" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(res.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(res.stderr.toString("utf8")).toContain("ERR_OPS_BINARY_MISSING");
  });
});

// ---------------------------------------------------------------------------------------------
// scripts/check_lint_baseline.ts — stale no-floating-promises baseline entries.
// Every test injects the parser/runner/binary seams, so no canary is required here.
// ---------------------------------------------------------------------------------------------

const BASELINE_CWD = "/repo";

function baselineBunfig(files: readonly string[], extra = ""): string {
  return [
    "[lint.rules]",
    `"${BASELINE_RULE}" = "error"`,
    "",
    "[[lint.overrides]]",
    `files = [${files.map((file) => JSON.stringify(file)).join(", ")}]`,
    "[lint.overrides.rules]",
    `"${BASELINE_RULE}" = "off"`,
    extra,
  ].join("\n");
}

interface FakeBaselineOptions {
  readonly baselineFiles?: readonly string[];
  readonly findingsFor?: readonly string[];
  readonly exists?: (path: string) => boolean;
  readonly configText?: string;
  readonly binary?: string | null;
  readonly runner?: LintRunner;
}

interface FakeBaselineHarness {
  readonly deps: BaselineCheckDeps;
  readonly calls: string[][];
}

function fakeBaseline(options: FakeBaselineOptions = {}): FakeBaselineHarness {
  const baselineFiles = options.baselineFiles ?? ["a.ts", "b.ts"];
  const diagnostics = (options.findingsFor ?? baselineFiles).map(
    (filename) => ({ filename, code: "typescript(no-floating-promises)" }),
  );
  const calls: string[][] = [];
  const runner: LintRunner = (bin, args, cwd) => {
    calls.push([bin, ...args]);
    if (options.runner !== undefined) return options.runner(bin, args, cwd);
    return {
      code: diagnostics.length > 0 ? 1 : 0,
      stdout: JSON.stringify({ diagnostics }),
      stderr: "",
    };
  };
  const deps: BaselineCheckDeps = {
    cwd: BASELINE_CWD,
    env: {},
    readText: async () => options.configText ?? baselineBunfig(baselineFiles),
    fileExists: options.exists ?? (() => true),
    resolveBinary: () =>
      options.binary === undefined ? "/fake/bun-canary" : options.binary,
    runLint: runner,
  };
  return { deps, calls };
}

function fakeProbe(options: {
  readonly native?: readonly string[];
  readonly existing?: readonly string[];
  readonly which?: (name: string) => string | null;
  readonly execPath?: string;
}): LintBinaryProbe {
  const native = options.native ?? [];
  const existing = options.existing ?? [];
  return {
    which: options.which ?? (() => null),
    exists: (path) => existing.includes(path),
    isNative: (path) => native.includes(path),
    execPath: options.execPath ?? "/exec/bun",
  };
}

describe("check_lint_baseline parser seams", () => {
  test("parseLintBaselineConfig locates the off override in the real bunfig.toml", async () => {
    const text = await Bun.file(resolve(ROOT, "bunfig.toml")).text();
    const parsed = parseLintBaselineConfig(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const raw = Bun.TOML.parse(text) as {
      lint?: {
        overrides?: Array<{
          files?: string[];
          rules?: Record<string, unknown>;
        }>;
      };
    };
    const expected =
      (raw.lint?.overrides ?? []).find(
        (entry) => entry.rules?.[BASELINE_RULE] === "off",
      )?.files ?? [];
    expect(parsed.files).toEqual(expected);
    expect(parsed.files.length).toBeGreaterThan(0);
    for (const file of parsed.files) {
      expect(existsSync(resolve(ROOT, file)), file).toBe(true);
    }
  });

  test("parseLintBaselineConfig scans past unrelated overrides", () => {
    const text = [
      "[lint.rules]",
      'eqeqeq = "error"',
      "",
      "[[lint.overrides]]",
      'files = ["ignored.ts"]',
      "[lint.overrides.rules]",
      'eqeqeq = "error"',
      "",
      "[[lint.overrides]]",
      'files = ["a.ts", "b.ts"]',
      "[lint.overrides.rules]",
      `"${BASELINE_RULE}" = "off"`,
    ].join("\n");
    expect(parseLintBaselineConfig(text)).toEqual({
      ok: true,
      files: ["a.ts", "b.ts"],
    });
  });

  test("parseLintBaselineConfig fails closed with a reason", () => {
    const cases: Array<{ text: string; message: string }> = [
      { text: "[lint.overrides", message: "not valid TOML" },
      {
        text: '[lint.rules]\neqeqeq = "error"\n',
        message: "no [[lint.overrides]]",
      },
      {
        text: baselineBunfig([]),
        message: "has no files list",
      },
      {
        text: baselineBunfig(["tests/**"]),
        message: "is a glob",
      },
    ];
    for (const { text, message } of cases) {
      const parsed = parseLintBaselineConfig(text);
      expect(parsed.ok, message).toBe(false);
      if (!parsed.ok) expect(parsed.message).toContain(message);
    }
  });

  test("isTargetRuleId matches Bun and ESLint rule spellings only for the target rule", () => {
    expect(isTargetRuleId("typescript(no-floating-promises)")).toBe(true);
    expect(isTargetRuleId("@typescript-eslint/no-floating-promises")).toBe(
      true,
    );
    expect(isTargetRuleId("no-floating-promises")).toBe(true);
    expect(isTargetRuleId("typescript(await-thenable)")).toBe(false);
    expect(isTargetRuleId("eslint(no-unused-vars)")).toBe(false);
  });

  test("parseLintOutput counts target-rule diagnostics and normalizes paths", () => {
    const raw = JSON.stringify({
      diagnostics: [
        { filename: "./a.ts", code: "typescript(no-floating-promises)" },
        { filename: "a.ts", code: "typescript(no-floating-promises)" },
        { filename: "b.ts", code: "eslint(no-unused-vars)" },
        { filename: "sub/c.ts", code: "typescript(no-floating-promises)" },
      ],
      number_of_files: 3,
    });
    const parsed = parseLintOutput(
      `${raw}\nnote: trailing formatter note\n`,
      BASELINE_CWD,
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.count).toBe(3);
    expect([...(parsed?.files ?? [])].sort()).toEqual([
      "/repo/a.ts",
      "/repo/sub/c.ts",
    ]);
  });

  test("parseLintOutput accepts the eslint-style array formatter", () => {
    const raw = JSON.stringify([
      {
        filePath: "/repo/a.ts",
        messages: [
          { ruleId: "@typescript-eslint/no-floating-promises" },
          { ruleId: null },
        ],
      },
    ]);
    const parsed = parseLintOutput(raw, BASELINE_CWD);
    expect(parsed?.count).toBe(1);
    expect(parsed?.files.has("/repo/a.ts")).toBe(true);
  });

  test("parseLintOutput returns null for malformed output", () => {
    expect(parseLintOutput("", BASELINE_CWD)).toBeNull();
    expect(parseLintOutput("not json", BASELINE_CWD)).toBeNull();
    expect(parseLintOutput("{}", BASELINE_CWD)).toBeNull();
    expect(
      parseLintOutput(JSON.stringify({ diagnostics: "nope" }), BASELINE_CWD),
    ).toBeNull();
    expect(
      parseLintOutput(JSON.stringify({ diagnostics: [{}] }), BASELINE_CWD),
    ).toBeNull();
    expect(
      parseLintOutput(JSON.stringify([{ filePath: "a.ts" }]), BASELINE_CWD),
    ).toBeNull();
  });
});

describe("check_lint_baseline check seam", () => {
  test("buildLintArgs forces the rule back on with --type-aware JSON output", () => {
    expect(buildLintArgs(["a.ts"])).toEqual([
      "lint",
      "--no-script",
      "--type-aware",
      "--rule",
      `${BASELINE_RULE}:error`,
      "-f",
      "json",
      "a.ts",
    ]);
  });

  test("runBaselineCheck passes when every baseline file still produces a finding", async () => {
    const { deps, calls } = fakeBaseline({ baselineFiles: ["a.ts", "b.ts"] });
    const result = await runBaselineCheck(deps);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(BASELINE_EXIT_OK);
    expect(result.staleFiles).toEqual([]);
    expect(result.missingFiles).toEqual([]);
    expect(result.lintedFiles).toEqual(["a.ts", "b.ts"]);
    expect(result.filesWithFindings).toBe(2);
    expect(result.findingCount).toBe(2);
    expect(calls).toHaveLength(1);
    const argv = calls[0]!;
    expect(argv[0]).toBe("/fake/bun-canary");
    expect(argv).toContain("--no-script");
    expect(argv).toContain("--type-aware");
    expect(argv[argv.indexOf("--rule") + 1]).toBe(`${BASELINE_RULE}:error`);
    expect(argv.slice(-2)).toEqual(["a.ts", "b.ts"]);
  });

  test("runBaselineCheck fails with exit 1 and lists stale entries", async () => {
    const { deps } = fakeBaseline({
      baselineFiles: ["a.ts", "b.ts"],
      findingsFor: ["a.ts"],
    });
    const result = await runBaselineCheck(deps);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(BASELINE_EXIT_STALE);
    expect(result.staleFiles).toEqual(["b.ts"]);
    expect(result.filesWithFindings).toBe(1);
    const report = formatHumanResult(result);
    expect(report).toContain("stale baseline entries (1)");
    expect(report).toContain("  b.ts");
    expect(report).toContain(`Remove them from the ${BASELINE_RULE}`);
    const json = baselineResultJson(result);
    expect(json.ok).toBe(false);
    expect(json.exitCode).toBe(BASELINE_EXIT_STALE);
    expect(json.staleFiles).toEqual(["b.ts"]);
    expect(json.baselineCount).toBe(2);
    expect(json.error).toBeNull();
  });

  test("runBaselineCheck treats deleted baseline paths as stale and skips them when linting", async () => {
    const { deps, calls } = fakeBaseline({
      baselineFiles: ["a.ts", "gone.ts"],
      exists: (path) => !path.endsWith("gone.ts"),
    });
    const result = await runBaselineCheck(deps);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(BASELINE_EXIT_STALE);
    expect(result.missingFiles).toEqual(["gone.ts"]);
    expect(result.staleFiles).toEqual([]);
    expect(calls[0]).not.toContain("gone.ts");
    expect(formatHumanResult(result)).toContain("missing baseline files (1)");
  });

  test("runBaselineCheck never lints the whole repo when every baseline path is missing", async () => {
    const { deps, calls } = fakeBaseline({
      baselineFiles: ["gone-a.ts", "gone-b.ts"],
      exists: () => false,
    });
    const result = await runBaselineCheck(deps);
    expect(calls).toHaveLength(0);
    expect(result.exitCode).toBe(BASELINE_EXIT_STALE);
    expect(result.missingFiles).toEqual(["gone-a.ts", "gone-b.ts"]);
  });

  test("runBaselineCheck returns EXIT_DATAERR (65) on unparseable lint output", async () => {
    const { deps } = fakeBaseline({
      runner: () => ({ code: 1, stdout: "not json", stderr: "" }),
    });
    const result = await runBaselineCheck(deps);
    expect(result.exitCode).toBe(BASELINE_EXIT_DATAERR);
    expect(result.error?.code).toBe("ERR_LINT_BASELINE_OUTPUT");
  });

  test("runBaselineCheck returns EXIT_DATAERR (65) when the linter invocation fails", async () => {
    const failed = await runBaselineCheck(
      fakeBaseline({
        runner: () => ({ code: 2, stdout: "", stderr: "fatal: no tsconfig" }),
      }).deps,
    );
    expect(failed.exitCode).toBe(BASELINE_EXIT_DATAERR);
    expect(failed.error?.message).toContain("exited 2");
    expect(failed.error?.message).toContain("fatal: no tsconfig");

    const threw = await runBaselineCheck(
      fakeBaseline({
        runner: () => {
          throw new Error("spawn ENOENT");
        },
      }).deps,
    );
    expect(threw.exitCode).toBe(BASELINE_EXIT_DATAERR);
    expect(threw.error?.message).toContain("spawn ENOENT");
  });

  test("runBaselineCheck returns EXIT_UNAVAILABLE (69) when no native lint binary resolves", async () => {
    const { deps } = fakeBaseline({ binary: null });
    const result = await runBaselineCheck(deps);
    expect(result.exitCode).toBe(BASELINE_EXIT_UNAVAILABLE);
    expect(result.error?.code).toBe("ERR_OPS_BINARY_MISSING");
    expect(result.bunBin).toBeNull();
  });

  test("runBaselineCheck returns EXIT_DATAERR (65) when bunfig.toml is unreadable or has no baseline", async () => {
    const unreadable = await runBaselineCheck({
      ...fakeBaseline().deps,
      readText: async () => null,
    });
    expect(unreadable.exitCode).toBe(BASELINE_EXIT_DATAERR);
    expect(unreadable.error?.code).toBe("ERR_LINT_BASELINE_CONFIG");
    expect(unreadable.error?.message).toContain("missing or unreadable");

    const noBaseline = await runBaselineCheck({
      ...fakeBaseline().deps,
      readText: async () => '[lint.rules]\neqeqeq = "error"\n',
    });
    expect(noBaseline.exitCode).toBe(BASELINE_EXIT_DATAERR);
    expect(noBaseline.error?.code).toBe("ERR_LINT_BASELINE_CONFIG");
  });

  test("runBaselineCheck wires the real bunfig baseline through injected seams", async () => {
    const text = await Bun.file(resolve(ROOT, "bunfig.toml")).text();
    const parsed = parseLintBaselineConfig(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const diagnostics = parsed.files.map((filename) => ({
      filename,
      code: "typescript(no-floating-promises)",
    }));
    const result = await runBaselineCheck({
      cwd: ROOT,
      env: {},
      readText: async () => text,
      resolveBinary: () => "/fake/bun-canary",
      runLint: () => ({
        code: 1,
        stdout: JSON.stringify({ diagnostics }),
        stderr: "",
      }),
    });
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(BASELINE_EXIT_OK);
    expect(result.baselineFiles).toEqual(parsed.files);
    expect(result.lintedFiles).toHaveLength(parsed.files.length);
    expect(result.findingCount).toBe(parsed.files.length);
  });
});

describe("check_lint_baseline binary and CLI seams", () => {
  test("resolveNativeLintBinary probes BUN_LINT_BIN, PATH bun-canary, ~/.local/bin, then bun", () => {
    expect(
      resolveNativeLintBinary(
        {
          BUN_LINT_BIN: "/explicit/bun",
          HOME: "/home/operator",
          PATH: "/usr/bin",
        },
        fakeProbe({
          native: ["/explicit/bun", "/path/bun-canary"],
          existing: ["/explicit/bun", "/path/bun-canary"],
          which: (name) => (name === "bun-canary" ? "/path/bun-canary" : null),
        }),
      ),
    ).toBe("/explicit/bun");

    expect(
      resolveNativeLintBinary(
        {
          BUN_LINT_BIN: "/stable/bun",
          HOME: "/home/operator",
          PATH: "/usr/bin",
        },
        fakeProbe({
          native: ["/path/bun-canary"],
          existing: ["/stable/bun", "/path/bun-canary"],
          which: (name) => (name === "bun-canary" ? "/path/bun-canary" : null),
        }),
      ),
    ).toBe("/path/bun-canary");

    expect(
      resolveNativeLintBinary(
        { HOME: "/home/operator" },
        fakeProbe({
          native: ["/home/operator/.local/bin/bun-canary"],
          existing: ["/home/operator/.local/bin/bun-canary"],
        }),
      ),
    ).toBe("/home/operator/.local/bin/bun-canary");

    expect(
      resolveNativeLintBinary(
        { HOME: "/home/operator" },
        fakeProbe({
          native: ["/usr/local/bin/bun"],
          existing: ["/usr/local/bin/bun"],
          which: (name) => (name === "bun" ? "/usr/local/bin/bun" : null),
        }),
      ),
    ).toBe("/usr/local/bin/bun");

    expect(
      resolveNativeLintBinary(
        { HOME: "/home/operator" },
        fakeProbe({
          native: ["/exec/bun"],
          existing: ["/exec/bun"],
          execPath: "/exec/bun",
        }),
      ),
    ).toBe("/exec/bun");

    expect(
      resolveNativeLintBinary(
        { HOME: "/home/operator" },
        fakeProbe({ native: [], existing: [] }),
      ),
    ).toBeNull();
  });

  test("resolveNativeLintBinary resolves a bare BUN_LINT_BIN through PATH", () => {
    expect(
      resolveNativeLintBinary(
        { BUN_LINT_BIN: "my-lint", HOME: "/home/operator" },
        fakeProbe({
          native: ["/opt/my-lint"],
          existing: ["/opt/my-lint"],
          which: (name) => (name === "my-lint" ? "/opt/my-lint" : null),
        }),
      ),
    ).toBe("/opt/my-lint");
  });

  test("parseCliArgs accepts --json/--help and rejects unknown flags", () => {
    expect(parseCliArgs([])).toEqual({ json: false, help: false });
    expect(parseCliArgs(["--json"])).toEqual({ json: true, help: false });
    expect(parseCliArgs(["--help"])).toEqual({ json: false, help: true });
    expect(parseCliArgs(["-h"])).toEqual({ json: false, help: true });
    expect(parseCliArgs(["--bogus"])).toBeNull();
  });

  test("--help exits 0 without requiring a native lint binary", () => {
    const res = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "scripts/check_lint_baseline.ts",
        "--help",
      ],
      {
        cwd: ROOT,
        env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent-home-no-canary" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(res.exitCode).toBe(BASELINE_EXIT_OK);
    const stdout = res.stdout.toString("utf8");
    expect(stdout).toContain("USAGE");
    expect(stdout).toContain("bun scripts/check_lint_baseline.ts");
  });

  test("an unknown argument exits 65 with a usage error", () => {
    const res = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "scripts/check_lint_baseline.ts",
        "--bogus",
      ],
      {
        cwd: ROOT,
        env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent-home-no-canary" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(res.exitCode).toBe(BASELINE_EXIT_DATAERR);
    expect(res.stderr.toString("utf8")).toContain("unknown argument");
  });
});
