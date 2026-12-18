/**
 * @file scripts/live_positions_cron.test.ts
 * @description The cron must omit the hierarchy index for unsupported or
 * garbage agent-tree payloads instead of casting whatever JSON is present.
 */
import { describe, expect, test } from "bun:test";

import { hierarchyIndexFromAgentTreePayload } from "./live_positions_cron.ts";

const validTree = {
  schemaVersion: 1,
  source: "test",
  agentCount: 3,
  roots: ["ROOT"],
  nodes: {
    ROOT: { l: 1, p: null, t: "M" },
    LEAF: { l: 2, p: "ROOT", t: "A" },
    AMBIG: { l: 9, p: "ROOT", t: "A", a: true },
  },
};

describe("hierarchyIndexFromAgentTreePayload", () => {
  test("indexes a schema-v1 tree and skips ambiguous keys", () => {
    const index = hierarchyIndexFromAgentTreePayload(validTree);
    expect(index).toBeDefined();
    const entries = [...(index?.values() ?? [])].map((entry) => ({
      id: entry.id,
      level: entry.level,
    }));
    expect(entries).toContainEqual({ id: "ROOT", level: 1 });
    expect(entries).toContainEqual({ id: "LEAF", level: 2 });
    expect(entries.map((entry) => entry.id)).not.toContain("AMBIG");
  });

  test("omits the index for a schema-v2 payload", () => {
    expect(
      hierarchyIndexFromAgentTreePayload({ ...validTree, schemaVersion: 2 }),
    ).toBeUndefined();
  });

  test("omits the index for garbage payloads", () => {
    expect(hierarchyIndexFromAgentTreePayload("nope")).toBeUndefined();
    expect(hierarchyIndexFromAgentTreePayload(null)).toBeUndefined();
    expect(hierarchyIndexFromAgentTreePayload({ nodes: {} })).toBeUndefined();
    expect(
      hierarchyIndexFromAgentTreePayload({ schemaVersion: 1 }),
    ).toBeUndefined();
  });
});
