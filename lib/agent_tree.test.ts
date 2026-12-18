import { describe, expect, test } from "bun:test";
import { ensureAgentTree } from "./agent_tree_matcher.ts";
import { PROD_LOAD_CONTEXT, STRICT_LOAD_CONTEXT } from "./errors/policy.ts";
import {
  agentParentKeys,
  buildAgentTree,
  inferSeqHierarchy,
  isFixtureAgentTreeGraphSource,
  leafMasterKeys,
  readAgentTreeFile,
  rootAgentKeyOf,
  searchTree,
  subtreeKeys,
  summarizeTree,
  withAgentTypes,
  type AgentTreeFile,
} from "./agent_tree.ts";

/** Shape mirrors a real slice of `data/agent-tree.json` (BILLY666's four children). */
const file: AgentTreeFile = {
  schemaVersion: 1,
  source: "scratch/agent-graph.json",
  agentCount: 6,
  roots: ["BILLY667", "NOLAWOLF"],
  nodes: {
    BILLY667: { l: 1, p: null, t: "A" },
    NOLAWOLF: { l: 1, p: null, t: "M" },
    BOTMASTER: { l: 2, p: "NOLAWOLF", t: "A" },
    RO337: { l: 3, p: "BOTMASTER", t: "A" },
    HRGROUP: { l: 6, p: "NOLAWOLF", t: "A" },
    DEEP: { l: 12, p: "RO337", t: "A" },
  },
};

describe("buildAgentTree", () => {
  test("links children to parents without inventing any", () => {
    const { tree, problems } = buildAgentTree(file);
    expect(problems).toEqual({ cycles: [], missingParents: [] });
    expect(tree.roots.map(String)).toEqual(["BILLY667", "NOLAWOLF"]);
    expect(tree.nodes.get("NOLAWOLF" as never)?.children.map(String)).toEqual([
      "BOTMASTER",
      "HRGROUP",
    ]);
    expect(tree.nodes.get("BILLY667" as never)?.children).toEqual([]);
  });

  test("reports ambiguous nodes through the diagnostic channel", () => {
    const seen: string[] = [];
    const ambiguousFile: AgentTreeFile = {
      ...file,
      nodes: {
        ...file.nodes,
        AMBIG: { l: 5, p: "NOLAWOLF", t: "A", a: true },
      },
    };
    const { tree } = buildAgentTree(ambiguousFile, {
      onDiagnostic: (d) => seen.push(`${d.code}:${d.message}`),
    });
    expect(seen).toEqual([
      "agent_tree.ambiguous_nodes:1 ambiguous node(s) carry no level",
      "hierarchy.level_depth_mismatch:2 node(s) have Level outside depth..depth+1 (worst delta 4: HRGROUP L6 depth2, DEEP L12 depth4)",
    ]);
    expect(tree.nodes.get("AMBIG" as never)?.level).toBeNull();
    expect(tree.nodes.get("AMBIG" as never)?.ambiguous).toBe(true);
  });

  test("classifies childless M nodes as legal leaf masters, not problems", () => {
    // Mirrors the 2026-11-05 capture audit: sibling blocks of childless
    // masters are legal; A nodes are leaves; only M receives the label.
    const leafFile: AgentTreeFile = {
      schemaVersion: 1,
      source: "test",
      agentCount: 6,
      roots: ["ROOTM"],
      nodes: {
        ROOTM: { l: 1, p: null, t: "M" },
        CHILD: { l: 2, p: "ROOTM", t: "M" },
        GRAND: { l: 3, p: "CHILD", t: "A" },
        LEAFM1: { l: 2, p: "ROOTM", t: "M" },
        LEAFM2: { l: 2, p: "ROOTM", t: "M" },
        LEAFA: { l: 3, p: "ROOTM", t: "A" },
      },
    };
    const { tree, problems } = buildAgentTree(leafFile);
    expect(problems).toEqual({ cycles: [], missingParents: [] });
    expect(leafMasterKeys(tree).map(String)).toEqual(["LEAFM1", "LEAFM2"]);
  });

  test("summarizeTree forwards diagnostics when rebuilding from a file", () => {
    const seen: string[] = [];
    const ambiguousFile: AgentTreeFile = {
      ...file,
      nodes: {
        ...file.nodes,
        AMBIG: { l: 5, p: "NOLAWOLF", t: "A", a: true },
      },
    };
    const summary = summarizeTree(ambiguousFile, {
      onDiagnostic: (d) => seen.push(d.code),
    });
    // The shared fixture also carries HRGROUP (L6 at depth 2) and DEEP
    // (L12 at depth 4), so the Level/depth diagnostic fires alongside.
    expect(seen).toEqual([
      "agent_tree.ambiguous_nodes",
      "hierarchy.level_depth_mismatch",
    ]);
    expect(summary.agents).toBe(7);
  });

  test("flags Level outside depth..depth+1 in prod and throws in strict", () => {
    const levelFile: AgentTreeFile = {
      schemaVersion: 1,
      source: "test",
      agentCount: 5,
      roots: ["ROOT"],
      nodes: {
        ROOT: { l: 1, p: null, t: "M" },
        MID: { l: 3, p: "ROOT", t: "M" },
        MID2: { l: 4, p: "MID", t: "M" },
        SKEW: { l: 1, p: "MID2", t: "A" },
        OKPLUS: { l: 4, p: "MID2", t: "A" },
      },
    };
    const seen: Array<{ code: string; message: string }> = [];
    const { tree } = buildAgentTree(levelFile, {
      loadContext: PROD_LOAD_CONTEXT,
      onDiagnostic: (d) => seen.push(d),
    });
    expect(tree.nodes.get("SKEW" as never)?.level).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.code).toBe("hierarchy.level_depth_mismatch");
    expect(seen[0]?.message).toContain("SKEW L1 depth4");
    expect(seen[0]?.message).not.toContain("OKPLUS");
    expect(() =>
      buildAgentTree(levelFile, { loadContext: STRICT_LOAD_CONTEXT }),
    ).toThrow(/hierarchy\.level_depth_mismatch/);

    // The +1 implicit-root convention (and exact depth) stay silent.
    const cleanSeen: string[] = [];
    buildAgentTree(
      {
        schemaVersion: 1,
        source: "test",
        agentCount: 3,
        roots: ["ROOT"],
        nodes: {
          ROOT: { l: 1, p: null, t: "M" },
          CHILD: { l: 3, p: "ROOT", t: "A" },
          GRAND: { l: 3, p: "CHILD", t: "A" },
        },
      },
      { onDiagnostic: (d) => cleanSeen.push(d.code) },
    );
    expect(cleanSeen).toEqual([]);
  });

  test("keeps level separate from nesting depth", () => {
    // The portal's Level is a tier; a level-12 agent can sit five edges down.
    const { tree } = buildAgentTree(file);
    const deep = tree.nodes.get("DEEP" as never);
    expect(deep?.level).toBe(12);
    expect(deep?.parent).toBe("RO337" as never);
  });

  test("normalizes keys exactly like the hierarchy index", () => {
    const { tree } = buildAgentTree({
      ...file,
      nodes: { " billy667 ": { l: 1, p: null, t: "A" } },
      roots: [" billy667 "],
    });
    expect([...tree.nodes.keys()].map(String)).toEqual(["BILLY667"]);
  });

  test("reports a parent that is not a node instead of inventing one", () => {
    const { problems } = buildAgentTree({
      ...file,
      nodes: { LOST: { l: 4, p: "GHOSTPARENT", t: "A" } },
      roots: [],
    });
    expect(problems.missingParents.map(String)).toEqual(["GHOSTPARENT"]);
  });

  test("detects a cycle rather than recursing forever", () => {
    const { problems } = buildAgentTree({
      ...file,
      nodes: {
        A: { l: 1, p: "B", t: "A" },
        B: { l: 2, p: "A", t: "A" },
      },
      roots: [],
    });
    expect(problems.cycles.length).toBe(1);
    expect(problems.cycles[0]?.map(String).sort()).toEqual(["A", "B"]);
  });
});

describe("isFixtureAgentTreeGraphSource", () => {
  test("flags scratch and fixture paths", () => {
    expect(isFixtureAgentTreeGraphSource("scratch/agent-graph.json")).toBe(
      true,
    );
    expect(isFixtureAgentTreeGraphSource("tests/fixtures/foo.json")).toBe(true);
    expect(
      isFixtureAgentTreeGraphSource("out/capture/f402-hierarchy.json"),
    ).toBe(false);
  });
});

describe("readAgentTreeFile", () => {
  test("accepts the committed shape", () => {
    expect(readAgentTreeFile(file)?.agentCount).toBe(6);
  });

  test("rejects foreign payloads", () => {
    expect(readAgentTreeFile(null)).toBeNull();
    expect(readAgentTreeFile({ nodes: {} })).toBeNull();
    expect(readAgentTreeFile({ schemaVersion: 2, nodes: {} })).toBeNull();
  });
});

describe("tree queries", () => {
  const { tree } = buildAgentTree(file);

  test("summarizeTree counts leaves and structural depth", () => {
    const summary = summarizeTree(tree);
    expect(summary.agents).toBe(6);
    expect(summary.roots).toBe(2);
    expect(summary.leaves).toBe(3);
    expect(summary.depth).toBe(4);
    // Fixture: the only M (NOLAWOLF) has children; two A nodes parent others.
    expect(summary.leafMasters).toBe(0);
    expect(summary.agentParents).toBe(2);
    expect(agentParentKeys(tree).map(String)).toEqual(["BOTMASTER", "RO337"]);
  });

  test("inferSeqHierarchy reproduces the capture audit patterns", () => {
    const nodes = inferSeqHierarchy([
      { seq: 103, level: 2, agentType: "M", name: "LEAFM2" },
      { seq: 100, level: 1, agentType: "M", name: "ROOT" },
      { seq: 101, level: 2, agentType: "M", name: "MASTER_A" },
      { seq: 102, level: 3, agentType: "A", name: "LEAF_A1" },
      { seq: 104, level: 2, agentType: "M", name: "LEAFM1" },
      { seq: 105, level: 1, agentType: "M", name: "LAST_ROOT" },
    ]);
    const byName = new Map(nodes.map((n) => [n.name, n]));
    // A nodes are always leaves under stack inference.
    expect(byName.get("LEAF_A1")?.children).toBe(0);
    expect(byName.get("LEAF_A1")?.parentSeq).toBe(101);
    // Sibling-block masters + the boundary final row are childless.
    const childlessMasters = nodes
      .filter((n) => n.agentType === "M" && n.children === 0)
      .map((n) => n.name)
      .sort();
    expect(childlessMasters).toEqual(["LAST_ROOT", "LEAFM1", "LEAFM2"]);
    expect(byName.get("ROOT")?.children).toBe(3);
    expect(byName.get("MASTER_A")?.children).toBe(1);
  });

  test("inferSeqHierarchy rejects duplicate seq and invalid levels", () => {
    const root = { seq: 1, level: 1, agentType: "M", name: "ROOT" };
    expect(() => inferSeqHierarchy([root, { ...root, name: "DUP" }])).toThrow(
      /duplicate seq 1/,
    );
    expect(() => inferSeqHierarchy([{ ...root, seq: 2, level: 0 }])).toThrow(
      /level must be an integer >= 1/,
    );
    expect(() =>
      inferSeqHierarchy([{ ...root, seq: 3, level: Number.NaN }]),
    ).toThrow(/level must be an integer >= 1/);
    expect(() => inferSeqHierarchy([{ ...root, seq: 1.5 }])).toThrow(
      /seq must be a finite integer/,
    );
    expect(() =>
      inferSeqHierarchy([{ ...root, seq: Number.POSITIVE_INFINITY }]),
    ).toThrow(/seq must be a finite integer/);
  });

  test("ensureAgentTree surface carries the classification counts", () => {
    const { tree, problems } = buildAgentTree(file);
    const result = ensureAgentTree(tree, problems);
    expect(result.summary.leafMasters).toBe(summarizeTree(tree).leafMasters);
    expect(result.summary.agentParents).toBe(2);
    expect(result.summary.agentParents).toBe(agentParentKeys(tree).length);
  });

  test("subtreeKeys includes every descendant and nothing else", () => {
    const scope = subtreeKeys(tree, "NOLAWOLF" as never);
    expect([...scope].map(String).sort()).toEqual([
      "BOTMASTER",
      "DEEP",
      "HRGROUP",
      "NOLAWOLF",
      "RO337",
    ]);
  });

  test("searchTree keeps ancestors of a match visible", () => {
    const visible = [...searchTree(tree, "deep")].map(String).sort();
    expect(visible).toEqual(["BOTMASTER", "DEEP", "NOLAWOLF", "RO337"]);
  });

  test("empty search reveals everything", () => {
    expect(searchTree(tree, "   ").size).toBe(6);
  });

  test("no match reveals nothing", () => {
    expect(searchTree(tree, "ZZZZ").size).toBe(0);
  });
});

describe("rootAgentKeyOf", () => {
  const { tree } = buildAgentTree(file);

  test("walks parent links to the top ancestor instead of returning the input", () => {
    expect(String(rootAgentKeyOf(tree, "DEEP"))).toBe("NOLAWOLF");
    expect(String(rootAgentKeyOf(tree, "  billy667  "))).toBe("BILLY667");
  });

  test("returns null for unknown ids and broken parent chains", () => {
    expect(rootAgentKeyOf(tree, "NOT-AN-AGENT")).toBeNull();
    expect(rootAgentKeyOf(tree, "")).toBeNull();
    const orphan = buildAgentTree({
      ...file,
      nodes: { CHILD: { l: 2, p: "MISSING-PARENT", t: "A" } },
    }).tree;
    expect(rootAgentKeyOf(orphan, "CHILD")).toBeNull();
  });

  test("returns null on a cycle rather than looping", () => {
    const cyclic = buildAgentTree({
      ...file,
      nodes: {
        A: { l: 2, p: "B", t: "A" },
        B: { l: 2, p: "A", t: "A" },
      },
    }).tree;
    expect(rootAgentKeyOf(cyclic, "A")).toBeNull();
  });
});

describe("withAgentTypes", () => {
  test("fills AgentType from hierarchy rows without overwriting known values", () => {
    const patched = withAgentTypes(
      {
        ...file,
        nodes: {
          HRGROUP: { l: 6, p: null, t: null },
          BILLY667: { l: 1, p: null, t: "M" },
        },
      },
      [
        { AgentID: "HRGROUP ", Login: "HRGROUP", Level: 6, AgentType: "A" },
        { AgentID: "BILLY667", Login: "BILLY667", Level: 1, AgentType: "A" },
      ],
    );
    expect(patched.nodes.HRGROUP?.t).toBe("A");
    expect(patched.nodes.BILLY667?.t).toBe("M");
  });
});
