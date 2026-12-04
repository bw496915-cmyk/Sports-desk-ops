import { describe, expect, test } from "bun:test";
import {
  AGENT_TEXT_BUDGETS,
  AgentText,
  type AgentTextRepo,
} from "../lib/agent_text.ts";

const repo: AgentTextRepo = {
  scripts: new Set(["verify:fast", "check:agent-text"]),
  dxCommands: new Set(["combo", "bridge", "crossdomain"]),
  isTracked: (p) =>
    [
      "lib/real.ts",
      "docs/runbooks/a.md",
      "docs/runbooks",
      "AGENTS.md",
    ].includes(p),
  isIgnored: (p) => p.startsWith("scratch/") || p === "data/live-bets.json",
};

describe("AgentText.classify", () => {
  const vendored = new Set(["nsh"]);
  test("surfaces and loading", () => {
    expect(AgentText.entry("AGENTS.md", 1, vendored)).toMatchObject({
      surface: "root-instructions",
      loading: "always",
      gated: true,
    });
    expect(
      AgentText.entry(".cursor/skills/x/SKILL.md", 1, vendored),
    ).toMatchObject({ surface: "skill", loading: "description", gated: true });
    expect(
      AgentText.entry(".cursor/skills/x/features/a.md", 1, vendored),
    ).toMatchObject({ surface: "skill-reference", gated: true });
    expect(
      AgentText.entry(".agents/skills/nsh/SKILL.md", 1, vendored),
    ).toMatchObject({
      surface: "vendored-skill",
      loading: "description",
      gated: false,
    });
    expect(
      AgentText.entry(".agents/skills/nsh/references/r.md", 1, vendored),
    ).toMatchObject({ loading: "on-demand" });
    expect(AgentText.entry("docs/architecture/x.md", 1, vendored).surface).toBe(
      "architecture",
    );
    expect(AgentText.entry("docs/runbooks/x.md", 1, vendored).surface).toBe(
      "runbook",
    );
    expect(AgentText.entry("market/README.md", 1, vendored).surface).toBe(
      "package-readme",
    );
  });
});

describe("AgentText.references", () => {
  test("live paths, ignored artifacts, scripts and dx commands resolve", () => {
    const text = [
      "Run `bun run verify:fast`, then `./bin/dx combo legs` or `./bin/dx crossdomain`.",
      "See `lib/real.ts:12-40` and [runbook](docs/runbooks/a.md#x); `data/live-bets.json` stays untracked.",
      "`scratch/shots/x.png`, `lib/*.ts`, `<path>`, `bun run scripts/x.ts`, `bun run --filter '@a/b' build`.",
    ].join("\n");
    expect(AgentText.references("AGENTS.md", text, repo)).toEqual([]);
  });

  test("dead paths, unknown scripts and unknown dx commands are reported with their line", () => {
    const text =
      "`lib/gone.ts`\nbun run verify:slow\n./bin/dx doctor\n[x](../../../lib/real.ts)";
    const kinds = AgentText.references(
      ".cursor/skills/s/SKILL.md",
      text,
      repo,
    ).map((i) => [i.kind, i.line]);
    expect(kinds).toEqual([
      ["dead-path", 1],
      ["unknown-script", 2],
      ["unknown-dx-command", 3],
    ]);
  });

  test("relative links resolve from the citing file", () => {
    const issues = AgentText.references(
      ".cursor/skills/s/features/f.md",
      "[x](../../../../lib/real.ts) [y](../../../../lib/nope.ts)",
      repo,
    );
    expect(issues.map((i) => i.detail)).toEqual(["../../../../lib/nope.ts"]);
  });
});

describe("AgentText gates", () => {
  test("budgets apply to root instructions and repo skills only", () => {
    const v = new Set<string>();
    expect(
      AgentText.budget(
        AgentText.entry(
          "AGENTS.md",
          AGENT_TEXT_BUDGETS.rootInstructions + 1,
          v,
        ),
      )?.kind,
    ).toBe("over-budget");
    expect(
      AgentText.budget(
        AgentText.entry("AGENTS.md", AGENT_TEXT_BUDGETS.rootInstructions, v),
      ),
    ).toBeNull();
    expect(
      AgentText.budget(
        AgentText.entry("skills/a/SKILL.md", AGENT_TEXT_BUDGETS.skill + 1, v),
      )?.kind,
    ).toBe("over-budget");
    expect(
      AgentText.budget(AgentText.entry("docs/runbooks/a.md", 10_000_000, v)),
    ).toBeNull();
  });

  test("skill frontmatter: name matches the directory and description is bounded", () => {
    const ok = "---\nname: s\ndescription: >-\n  Does a thing.\n---\n# S\n";
    expect(
      AgentText.skillFrontmatter(".cursor/skills/s/SKILL.md", ok),
    ).toBeNull();
    expect(
      AgentText.skillFrontmatter(".cursor/skills/t/SKILL.md", ok)?.detail,
    ).toContain("name s != directory t");
    expect(
      AgentText.skillFrontmatter("skills/s/SKILL.md", "# no frontmatter")
        ?.detail,
    ).toBe("missing YAML frontmatter");
    expect(
      AgentText.skillFrontmatter(
        "skills/s/SKILL.md",
        "---\nname: s\ndescription: ''\n---\n",
      )?.kind,
    ).toBe("skill-frontmatter");
  });

  test("dx subcommands come from the top-level case labels", () => {
    const dx =
      'case "$1" in\n  help|--help|-h)\n  combo)\n    case x in\n      status) ;;\n  bridge|crossdomain)\n';
    const commands = AgentText.dxCommands(dx);
    for (const c of ["help", "combo", "bridge", "crossdomain"])
      expect(commands.has(c)).toBe(true);
    expect(commands.has("status")).toBe(false);
  });
});

describe("agent text names only real desk MCP tools", () => {
  test("every backticked sportsdesk_* tool in AGENTS.md and skills is served or deliberately closed", async () => {
    const { DESK_MCP_TOOL_NAMES, DESK_MCP_CLOSED_TOOLS } =
      await import("../scripts/mcp_desk_server.ts");
    const known = new Set<string>([
      ...DESK_MCP_TOOL_NAMES,
      ...DESK_MCP_CLOSED_TOOLS,
    ]);
    const files = [
      "AGENTS.md",
      ...["skills", ".cursor/skills", ".agents/skills"].flatMap((root) => [
        ...new Bun.Glob(`${root}/**/*.md`).scanSync({ dot: true }),
      ]),
    ];
    expect(files.length).toBeGreaterThan(1);
    const unknown: string[] = [];
    for (const file of files) {
      const text = await Bun.file(file).text();
      for (const m of text.matchAll(/`(sportsdesk_[a-z_]+)`/g))
        if (!known.has(m[1] as string)) unknown.push(`${file}: ${m[1]}`);
    }
    expect(unknown).toEqual([]);
  });
});
