import { describe, expect, test } from "bun:test";
import {
  AGENT_GUARD_ALLOWLIST,
  AgentGuards,
  ClosingKeywords,
  type AgentGuardFile,
  type AgentGuardRule,
} from "../lib/agent_guards.ts";

const BINS = new Set(["dx", "sportsdesk-fraud", "wrangler"]);

function rules(files: AgentGuardFile[]): AgentGuardRule[] {
  return AgentGuards.scan(files, BINS, []).violations.map((v) => v.rule);
}

function pkg(scripts: Record<string, string>): AgentGuardFile {
  return { path: "package.json", text: JSON.stringify({ scripts }, null, 2) };
}

describe("AgentGuards", () => {
  test("semver range floors are rejected; order-based floors pass", () => {
    expect(
      rules([
        {
          path: "lib/a.ts",
          text: 'Bun.semver.satisfies(Bun.version, ">=1.4.4-0")',
        },
      ]),
    ).toEqual(["semver-range-floor"]);
    expect(
      rules([
        { path: "lib/a.ts", text: "Bun.semver.satisfies(v, `>=${MIN}`)" },
      ]),
    ).toEqual(["semver-range-floor"]);
    expect(
      rules([
        {
          path: "lib/a.ts",
          text: 'Bun.semver.order(v, "1.4.4-0") >= 0; Bun.semver.satisfies(v, "^1.0.0")',
        },
      ]),
    ).toEqual([]);
  });

  test("the npm semver package is rejected in code, including createRequire aliases", () => {
    expect(
      rules([{ path: "lib/a.ts", text: 'import semver from "semver";' }]),
    ).toEqual(["npm-semver-import"]);
    expect(
      rules([{ path: "tests/a.test.ts", text: 'const s = req("semver");' }]),
    ).toEqual(["npm-semver-import"]);
    expect(
      rules([{ path: "lib/a.ts", text: 'const name = "semver.satisfies";' }]),
    ).toEqual([]);
  });

  test("verbose fetch may be read but not set outside tests", () => {
    expect(
      rules([
        {
          path: "scripts/a.ts",
          text: "Bun.env.BUN_CONFIG_VERBOSE_FETCH = 'curl';",
        },
      ]),
    ).toEqual(["verbose-fetch-assignment"]);
    expect(
      rules([
        {
          path: "scripts/a.sh",
          text: "BUN_CONFIG_VERBOSE_FETCH=1 bun run x.ts",
        },
      ]),
    ).toEqual(["verbose-fetch-assignment"]);
    expect(
      rules([
        {
          path: "scripts/a.ts",
          text: "if (env.BUN_CONFIG_VERBOSE_FETCH === '1') {}",
        },
      ]),
    ).toEqual([]);
    expect(
      rules([
        {
          path: "tests/a.test.ts",
          text: "check({ BUN_CONFIG_VERBOSE_FETCH: '1' })",
        },
      ]),
    ).toEqual([]);
  });

  test("shell reads of .env are rejected, other env files are not", () => {
    for (const text of [
      "source .env",
      "set -a; . ./.env; set +a",
      "cat .env | grep X",
    ]) {
      expect(rules([{ path: "scripts/a.sh", text }])).toEqual([
        "dotenv-shell-read",
      ]);
    }
    expect(
      rules([{ path: "docs/x.md", text: "```sh\nsource .env\n```" }]),
    ).toEqual(["dotenv-shell-read"]);
    expect(
      rules([
        {
          path: "scripts/a.sh",
          text: '. "${credentials}"; source .env.op.example',
        },
      ]),
    ).toEqual([]);
  });

  test("runtime-only flags after the entrypoint are rejected", () => {
    expect(rules([pkg({ a: "bun run scripts/x.ts --smol" })])).toEqual([
      "bun-runtime-flag-after-entry",
    ]);
    expect(rules([pkg({ a: "bun --smol run scripts/x.ts --watch" })])).toEqual(
      [],
    );
    expect(rules([pkg({ a: "bun run x.ts -- --inspect" })])).toEqual([]);
    expect(
      rules([
        pkg({ a: "bun ci --no-env-file && bun prune --check --no-env-file" }),
      ]),
    ).toEqual([]);
  });

  test("bun --check with several files is rejected; bun check and fmt --check are not", () => {
    expect(rules([pkg({ a: "bun --check a.ts b.ts" })])).toEqual([
      "bun-check-multi-entry",
    ]);
    expect(rules([pkg({ a: "bun check a.ts b.ts" })])).toEqual([]);
    expect(rules([pkg({ a: "bun --cwd .. fmt --check a.ts b.ts" })])).toEqual(
      [],
    );
  });

  test("bun x on a declared bin is rejected in executed surfaces only", () => {
    expect(rules([pkg({ a: "bun x sportsdesk-fraud cross-ref A B" })])).toEqual(
      ["bun-x-declared-bin"],
    );
    expect(
      rules([
        {
          path: ".github/workflows/ci.yml",
          text: "      - run: bunx --bun wrangler deploy",
        },
      ]),
    ).toEqual(["bun-x-declared-bin"]);
    expect(rules([pkg({ a: "bun x stryker run" })])).toEqual([]);
    expect(
      rules([
        { path: "bin/wrangler", text: 'echo "`bun x wrangler` re-enters"' },
      ]),
    ).toEqual([]);
    expect(
      rules([{ path: "docs/a.md", text: "bun x sportsdesk-fraud cross-ref" }]),
    ).toEqual([]);
  });

  test("--profile-cpu is a dx flag, not a Bun flag", () => {
    expect(rules([pkg({ a: "bun --profile-cpu run x.ts" })])).toEqual([
      "bun-profile-cpu-flag",
    ]);
    expect(rules([pkg({ a: "./bin/dx run --profile-cpu x.ts" })])).toEqual([]);
  });

  test("a slash inside a Glob brace alternative is rejected, because scan() then yields nothing", () => {
    const bad =
      '[...new Bun.Glob("{skills,.agents/skills}/*/SKILL.md").scanSync()]';
    expect([...new Bun.Glob("{lib,tests/x}/*.ts").scanSync(".")]).toEqual([]);
    expect(rules([{ path: "lib/a.ts", text: bad }])).toEqual([
      "bun-glob-brace-slash",
    ]);
    expect(
      rules([
        { path: "lib/a.ts", text: "new Glob(`${root}/**/*.{ts,tsx}`)" },
        { path: "lib/b.ts", text: "new Bun.Glob('src/{a,b}/*.md')" },
        { path: "docs/a.md", text: bad },
      ]),
    ).toEqual([]);
  });

  test("an allowance suppresses only its rule/file and goes stale when the hit disappears", () => {
    const allow = [
      { rule: "npm-semver-import" as const, path: "lib/a.ts", reason: "t" },
    ];
    const hit = AgentGuards.scan(
      [{ path: "lib/a.ts", text: 'import s from "semver"' }],
      BINS,
      allow,
    );
    expect(hit.violations).toEqual([]);
    expect(hit.staleAllowances).toEqual([]);
    const gone = AgentGuards.scan(
      [{ path: "lib/a.ts", text: "" }],
      BINS,
      allow,
    );
    expect(gone.staleAllowances).toEqual(allow);
  });

  test("every allowance carries a reason", () => {
    for (const a of AGENT_GUARD_ALLOWLIST)
      expect(a.reason.length).toBeGreaterThan(20);
  });
});

describe("ClosingKeywords", () => {
  test("a keyword paired with a reference anywhere but its own line is accidental", () => {
    expect(
      ClosingKeywords.accidental("This does not close #248 yet."),
    ).toHaveLength(1);
    expect(
      ClosingKeywords.accidental("Explain why `fixes #12` was wrong"),
    ).toHaveLength(1);
    expect(ClosingKeywords.accidental("resolved GH-9 elsewhere")).toHaveLength(
      1,
    );
    expect(
      ClosingKeywords.accidental(
        "see https://x\nCloses https://github.com/o/r/issues/7 too",
      ),
    ).toHaveLength(1);
  });

  test("a deliberate close on its own line and plain references pass", () => {
    expect(
      ClosingKeywords.accidental("Body.\n\nCloses #248\nFixes o/r#3"),
    ).toEqual([]);
    expect(
      ClosingKeywords.accidental("Part of #248; see #12. Fixed the parser."),
    ).toEqual([]);
    expect(ClosingKeywords.accidental("# git comment: fixes #1")).toEqual([]);
  });
});
