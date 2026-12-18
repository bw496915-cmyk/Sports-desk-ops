// agent_key_collision.integration.test.ts
// Pins the identity boundary: trailing-dot AgentID variants collapse through Login, and the
// one real login collision is surfaced (never silently assigned a level/type).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildAgentTree, readAgentTreeFile } from "../lib/agent_tree.ts";
import {
  assertNoAgentLoginCollisions,
  detectAgentLoginCollisions,
} from "../lib/f402_hierarchy_agents.ts";
import { agentKeyOf } from "../lib/live_bets.ts";

describe("agentKeyOf: LP1. / LP1", () => {
  test("the real LP1. row collapses to LP1 through its Login key", () => {
    const realRow = {
      AgentID: "LP1.      ",
      Login: "LP1",
      Level: 6,
      AgentType: "A",
    } as never;
    expect(String(agentKeyOf(realRow))).toBe("LP1");
    expect(String(agentKeyOf({ AgentID: "LP1", Login: "LP1" } as never))).toBe(
      "LP1",
    );
  });

  test("documents the trap: AgentID-only input keeps the trailing dot", () => {
    // Do not call agentKeyOf with AgentID alone for a portal alias row. The canonical key
    // is Login-first; only the full (AgentID, Login) pair makes LP1. collapse to LP1.
    expect(String(agentKeyOf({ AgentID: "LP1." } as never))).toBe("LP1.");
    expect(String(agentKeyOf({ AgentID: "LP1" } as never))).toBe("LP1");
  });
});

describe("login collision is surfaced, not silently resolved", () => {
  const snapshot = JSON.parse(
    readFileSync(join(import.meta.dir, "..", "data/agent-tree.json"), "utf8"),
  );
  const treeFile = readAgentTreeFile(snapshot);

  test("the checked-in hierarchy has exactly one collision: BRANDON has two AgentIDs", () => {
    expect(treeFile).not.toBeNull();
    expect(treeFile!.collisions).toHaveLength(1);
    expect(treeFile!.collisions?.[0]?.key).toBe("BRANDON");
    expect([...(treeFile!.collisions?.[0]?.agentIds ?? [])].sort()).toEqual([
      "BRANDON.",
      "BRANDON..",
    ]);
  });

  test("the collided key is flagged ambiguous without a guessed level/type", () => {
    const { tree } = buildAgentTree(treeFile!);
    const node = tree.nodes.get("BRANDON" as never);
    expect(node?.ambiguous).toBe(true);
    expect(node?.level).toBeNull();
    expect(node?.agentType).toBeNull();
  });

  test("a collision-only fixture makes the strict detector throw loudly", () => {
    const rows = [
      {
        AgentID: "BRANDON.  ",
        Login: "BRANDON",
        Level: 6,
        AgentType: "M",
        SeqNumber: 1,
      },
      {
        AgentID: "BRANDON.. ",
        Login: "BRANDON ",
        Level: 10,
        AgentType: "A",
        SeqNumber: 2,
      },
    ] as never;
    expect(detectAgentLoginCollisions(rows)).toHaveLength(1);
    expect(() => assertNoAgentLoginCollisions(rows)).toThrow(/BRANDON/);
  });
});
