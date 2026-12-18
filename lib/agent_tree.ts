/**
 * @file agent_tree.ts
 * @description Parent/child index over the portal agent forest, keyed by the canonical
 * `agentLoginKey` (trimmed + upper-cased) so a wager's agent always resolves.
 *
 * The wire file is deliberately compact — 2.2k agents in `data/agent-tree.json`:
 * `{ "KEY": { "l": level, "p": parent, "t": agentType } }`.
 *
 * Invariants enforced here rather than trusted from the file:
 *  - no cycles (a malformed parent pointer must fail loudly, not hang a renderer)
 *  - no duplicate children
 *  - a parent that is not itself a node is reported, not silently invented
 */

import {
  agentKeyOf,
  tryAgentKeyOf,
  type AgentKey,
} from "./identity/agent_key.ts";
import type { ListAgentsByAgentGeneralWireRow } from "./f402_list_agents_by_agent.ts";
import type { DiagnosticHandler, LoadContext } from "./errors/policy.ts";

export interface AgentTreeWireNode {
  /** `GENERAL.Level` */
  readonly l: number | null;
  /** Parent key, or null for a root. */
  readonly p: string | null;
  /** `GENERAL.AgentType` */
  readonly t: string | null;
  /** True when several `AgentID`s normalise to this key: no level can be attributed. */
  readonly a?: boolean;
}

export interface AgentTreeFile {
  readonly schemaVersion: 1;
  readonly observedAt?: string;
  readonly _meta?: {
    readonly asOf: string;
    readonly producer: string;
    readonly source: string;
  };
  readonly source: string;
  readonly agentCount: number;
  readonly roots: readonly string[];
  /** Canonical keys owned by more than one `AgentID`; those nodes are flagged, never levelled. */
  readonly collisions?: readonly {
    readonly key: string;
    readonly agentIds: readonly string[];
  }[];
  readonly nodes: Readonly<Record<string, AgentTreeWireNode>>;
}

export interface AgentNode {
  readonly key: AgentKey;
  /**
   * Portal `GENERAL.Level`: a tier, NOT structural depth. The wire convention
   * counts from an implicit root above the top master, so Level = depth + 1
   * for most nodes (measured 1,753 of 2,276 in the committed tree); Level
   * below depth, or more than one above it, is a source divergence reported
   * as `hierarchy.level_depth_mismatch` by `buildAgentTree`. Null when the
   * wire level is missing/non-finite or the key is ambiguous.
   */
  readonly level: number | null;
  readonly agentType: string | null;
  readonly parent: AgentKey | null;
  readonly children: readonly AgentKey[];
  /** Identity is shared by several `AgentID`s; the node renders but carries no level. */
  readonly ambiguous: boolean;
}

export interface AgentTree {
  readonly roots: readonly AgentKey[];
  readonly nodes: ReadonlyMap<AgentKey, AgentNode>;
}

export interface AgentTreeSummary {
  readonly agents: number;
  readonly roots: number;
  readonly leaves: number;
  /** Longest root-to-leaf chain. */
  readonly depth: number;
  /** Childless M nodes — legal leaf masters, not defects (see leafMasterKeys). */
  readonly leafMasters: number;
  /**
   * A-typed nodes that nevertheless have children. Stack-inference over the
   * GENERAL capture never produces these (A was childless in 1839/1839
   * cases); graph-built trees carry some from dual-source merges. Surfaced
   * as a count, deliberately not a tree "problem".
   */
  readonly agentParents: number;
}

/** Structural problems that make the tree untrustworthy. */
export interface AgentTreeProblems {
  readonly cycles: readonly AgentKey[][];
  readonly missingParents: readonly AgentKey[];
}

/**
 * True when the tree was built from scratch graph, tests, or other non-portal inputs.
 * KPI provenance uses this so a fresh mtime cannot masquerade as a live hierarchy capture.
 */
export function isFixtureAgentTreeGraphSource(source: string): boolean {
  const normalized = source.trim().toLowerCase();
  if (normalized === "") return true;
  return (
    normalized.startsWith("scratch/") ||
    normalized.startsWith("tests/") ||
    normalized.includes("fixture")
  );
}

export function readAgentTreeFile(payload: unknown): AgentTreeFile | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Partial<AgentTreeFile>;
  if (record.schemaVersion !== 1) return null;
  if (typeof record.nodes !== "object" || record.nodes === null) return null;
  return {
    schemaVersion: 1,
    source: typeof record.source === "string" ? record.source : "",
    agentCount:
      typeof record.agentCount === "number"
        ? record.agentCount
        : Object.keys(record.nodes).length,
    roots: Array.isArray(record.roots) ? record.roots.map(String) : [],
    // Do not silently discard collision evidence: callers need to see which login keys
    // were ambiguous instead of trusting a node count that may hide two AgentIDs.
    ...(Array.isArray(record.collisions)
      ? { collisions: record.collisions }
      : {}),
    nodes: record.nodes,
  };
}

/**
 * Builds the in-memory tree. Cycles and missing parents are returned rather than thrown so a
 * caller can decide: the server renders what is consistent and reports the rest.
 */
export function buildAgentTree(
  file: AgentTreeFile,
  options?: {
    readonly onDiagnostic?: DiagnosticHandler["onDiagnostic"];
    /** STRICT throws on Level/depth mismatches; PROD (default) collects. */
    readonly loadContext?: LoadContext;
  },
): {
  tree: AgentTree;
  problems: AgentTreeProblems;
} {
  const nodes = new Map<AgentKey, AgentNode>();
  const childrenOf = new Map<AgentKey, AgentKey[]>();
  let ambiguousCount = 0;

  const entries = Object.entries(file.nodes).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  for (const [rawKey, wire] of entries) {
    const key = tryAgentKeyOf({ AgentID: rawKey });
    if (key === null) continue;

    const parent =
      wire.p === null || wire.p === undefined || String(wire.p).trim() === ""
        ? null
        : agentKeyOf({ AgentID: String(wire.p) });

    const ambiguous = wire.a === true;
    if (ambiguous) ambiguousCount += 1;
    nodes.set(key, {
      key,
      level:
        !ambiguous && typeof wire.l === "number" && Number.isFinite(wire.l)
          ? wire.l
          : null,
      agentType: ambiguous ? null : (wire.t ?? null),
      parent,
      children: [],
      ambiguous,
    });
  }

  const missingParents = new Set<AgentKey>();
  for (const node of nodes.values()) {
    if (node.parent === null) continue;
    if (!nodes.has(node.parent)) {
      missingParents.add(node.parent);
      continue;
    }
    const siblings = childrenOf.get(node.parent) ?? [];
    if (!siblings.includes(node.key)) siblings.push(node.key);
    childrenOf.set(node.parent, siblings);
  }

  for (const [parent, children] of childrenOf) {
    const node = nodes.get(parent);
    if (node !== undefined) {
      nodes.set(parent, { ...node, children: [...children].sort() });
    }
  }

  if (ambiguousCount > 0) {
    options?.onDiagnostic?.({
      code: "agent_tree.ambiguous_nodes",
      message: `${ambiguousCount} ambiguous node(s) carry no level`,
    });
  }

  const cycles = findCycles(nodes);

  // Level is a portal tier, not depth: depth and depth+1 are both legal
  // (the +1 is the implicit-root convention above the top master). Anything
  // outside that band means the wire tier and the parent chain disagree —
  // surface it instead of letting consumers silently mix the two numbers.
  const cyclicKeys = new Set(cycles.flat());
  const depthOf = (start: AgentKey): number | null => {
    const seen = new Set<AgentKey>();
    let depth = 0;
    let current: AgentKey | undefined = start;
    while (current !== undefined) {
      if (seen.has(current) || cyclicKeys.has(current)) return null;
      seen.add(current);
      const node = nodes.get(current);
      if (node === undefined) return null;
      depth += 1;
      if (node.parent === null) return depth;
      if (!nodes.has(node.parent)) return null;
      current = node.parent;
    }
    return null;
  };
  const levelMismatches: Array<{
    readonly key: AgentKey;
    readonly level: number;
    readonly depth: number;
    readonly delta: number;
  }> = [];
  for (const node of nodes.values()) {
    if (node.level === null) continue;
    const depth = depthOf(node.key);
    if (depth === null) continue;
    const delta = node.level - depth;
    if (delta < 0 || delta > 1) {
      levelMismatches.push({ key: node.key, level: node.level, depth, delta });
    }
  }
  if (levelMismatches.length > 0) {
    levelMismatches.sort(
      (a, b) => a.delta - b.delta || String(a.key).localeCompare(String(b.key)),
    );
    const worst = levelMismatches[0]!;
    const examples = levelMismatches
      .slice(0, 5)
      .map((m) => `${String(m.key)} L${m.level} depth${m.depth}`)
      .join(", ");
    const message = `${levelMismatches.length} node(s) have Level outside depth..depth+1 (worst delta ${worst.delta}: ${examples})`;
    if (options?.loadContext?.strict === true) {
      throw new Error(
        `[load][fatal] hierarchy.level_depth_mismatch: ${message}`,
      );
    }
    options?.onDiagnostic?.({
      code: "hierarchy.level_depth_mismatch",
      message,
    });
  }

  const roots = [...nodes.values()]
    .filter((node) => node.parent === null)
    .map((node) => node.key)
    .sort();

  return {
    tree: { roots, nodes },
    problems: { cycles, missingParents: [...missingParents].sort() },
  };
}

/**
 * Master-typed nodes with no downline. A childless M is a legal leaf master
 * (its own book, no sub-agents), NOT a tree defect: stack-inference over the
 * 2026-11-05 GENERAL capture (Seq 5193–7661) found A nodes childless in
 * 1839/1839 cases while 124/630 M nodes had no inferred children — whole
 * sibling blocks (e.g. the Level-7 `*CA` run) plus slice-boundary rows.
 * Consumers must not treat these keys as problems.
 */
export function leafMasterKeys(tree: AgentTree): AgentKey[] {
  return [...tree.nodes.values()]
    .filter(
      (node) =>
        node.agentType?.trim().toUpperCase() === "M" &&
        node.children.length === 0,
    )
    .map((node) => node.key)
    .sort();
}

/**
 * A-typed nodes that nevertheless have children in this tree. Under
 * stack-inference over the GENERAL capture this set is empty (A was a leaf
 * in 1839/1839 cases); graph-built trees surface some from dual-source
 * merges (90 in the committed tree). Classification only — not a problem.
 */
export function agentParentKeys(tree: AgentTree): AgentKey[] {
  return [...tree.nodes.values()]
    .filter(
      (node) =>
        node.agentType?.trim().toUpperCase() === "A" &&
        node.children.length > 0,
    )
    .map((node) => node.key)
    .sort();
}

export interface SeqHierarchyRow {
  readonly seq: number;
  readonly level: number;
  readonly agentType: string | null;
  readonly name: string;
  readonly agentId?: string;
}

export interface InferredSeqHierarchyNode extends SeqHierarchyRow {
  readonly parentSeq: number | null;
  readonly children: number;
}

/**
 * Infer parents from Seq-ordered hierarchy rows: sort by Seq, then each
 * row's parent is the nearest preceding row with a strictly lower Level
 * (classic stack walk). This is how the 2026-11-05 GENERAL capture was
 * audited (A childless 1839/1839; M childless 124/630).
 *
 * AUDIT USE ONLY — do not build production trees from this. Measured
 * agreement with the committed tree's explicit parents (2026-12-17):
 * 100% at Levels 1–5 and 7–11, but 0% at Level 6 (0/209) and 37.5% at
 * Level 12 (66/176), so Seq order is not a clean DFS pre-order in those
 * bands. Production trees come from explicit graph parents
 * (`scripts/build_agent_tree.ts`).
 *
 * Rows are validated up front: Seq must be a unique finite integer and
 * Level a finite integer >= 1; anything else throws instead of silently
 * corrupting the walk (NaN levels never pop the stack).
 */
export function inferSeqHierarchy(
  rows: readonly SeqHierarchyRow[],
): InferredSeqHierarchyNode[] {
  const seenSeq = new Set<number>();
  for (const row of rows) {
    if (!Number.isInteger(row.seq)) {
      throw new Error(
        `inferSeqHierarchy: seq must be a finite integer, got ${row.seq} (name=${row.name})`,
      );
    }
    if (!Number.isInteger(row.level) || row.level < 1) {
      throw new Error(
        `inferSeqHierarchy: level must be an integer >= 1, got ${row.level} (seq=${row.seq} name=${row.name})`,
      );
    }
    if (seenSeq.has(row.seq)) {
      throw new Error(
        `inferSeqHierarchy: duplicate seq ${row.seq} (name=${row.name})`,
      );
    }
    seenSeq.add(row.seq);
  }
  const sorted = [...rows].sort((a, b) => a.seq - b.seq);
  const nodes: Array<InferredSeqHierarchyNode & { children: number }> = [];
  const stack: Array<InferredSeqHierarchyNode & { children: number }> = [];
  for (const row of sorted) {
    while (stack.length > 0 && stack[stack.length - 1]!.level >= row.level)
      stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1]! : null;
    const node = {
      ...row,
      parentSeq: parent?.seq ?? null,
      children: 0,
    };
    if (parent) parent.children += 1;
    nodes.push(node);
    stack.push(node);
  }
  return nodes;
}

/** Walks parent pointers from every node; any node revisited within one walk is a cycle. */
function findCycles(nodes: ReadonlyMap<AgentKey, AgentNode>): AgentKey[][] {
  const settled = new Set<AgentKey>();
  const cycles: AgentKey[][] = [];

  for (const start of nodes.keys()) {
    if (settled.has(start)) continue;
    const path: AgentKey[] = [];
    const onPath = new Map<AgentKey, number>();
    let current: AgentKey | null = start;

    while (current !== null) {
      const seenAt = onPath.get(current);
      if (seenAt !== undefined) {
        cycles.push(path.slice(seenAt));
        break;
      }
      if (settled.has(current)) break;
      onPath.set(current, path.length);
      path.push(current);
      current = nodes.get(current)?.parent ?? null;
    }
    for (const key of path) settled.add(key);
  }
  return cycles;
}

export function summarizeTree(
  file: AgentTreeFile | AgentTree,
  options?: { readonly onDiagnostic?: DiagnosticHandler["onDiagnostic"] },
): AgentTreeSummary {
  const tree =
    file instanceof Object && "nodes" in file && file.nodes instanceof Map
      ? (file as AgentTree)
      : buildAgentTree(file as AgentTreeFile, options).tree;

  let leaves = 0;
  for (const node of tree.nodes.values()) {
    if (node.children.length === 0) leaves += 1;
  }

  let depth = 0;
  for (const root of tree.roots) {
    depth = Math.max(depth, longestChain(tree, root));
  }

  return {
    agents: tree.nodes.size,
    roots: tree.roots.length,
    leaves,
    depth,
    leafMasters: leafMasterKeys(tree).length,
    agentParents: agentParentKeys(tree).length,
  };
}

function longestChain(tree: AgentTree, root: AgentKey): number {
  let best = 0;
  const stack: Array<{ key: AgentKey; depth: number }> = [
    { key: root, depth: 1 },
  ];
  const seen = new Set<AgentKey>();

  while (stack.length > 0) {
    const { key, depth } = stack.pop() as { key: AgentKey; depth: number };
    if (seen.has(key)) continue;
    seen.add(key);
    best = Math.max(best, depth);
    for (const child of tree.nodes.get(key)?.children ?? []) {
      stack.push({ key: child, depth: depth + 1 });
    }
  }
  return best;
}

/**
 * Resolve the topmost ancestor by walking `parent` links. This is the value the UI calls
 * `masterAgent`: never alias the starting agent's `AgentLogin` to the master.
 *
 * Accepts a raw AgentID or AgentLogin (trim/uppercase normalization matches the tree).
 * Returns null for unknown ids and missing-parent/cycle chains, so callers can omit the
 * field instead of claiming an unverified hierarchy parent.
 */
export function rootAgentKeyOf(
  tree: AgentTree,
  rawAgentKey: string,
): AgentKey | null {
  if (rawAgentKey.trim() === "") return null;
  const start = agentKeyOf({ AgentID: rawAgentKey });
  const seen = new Set<AgentKey>();
  let current = start;
  while (true) {
    if (seen.has(current)) return null;
    seen.add(current);
    const node = tree.nodes.get(current);
    if (node === undefined) return null;
    if (node.parent === null) return node.key;
    if (!tree.nodes.has(node.parent)) return null;
    current = node.parent;
  }
}

/** The key plus every descendant — the scope "this agent and everyone under them". */
export function subtreeKeys(tree: AgentTree, root: AgentKey): Set<AgentKey> {
  const out = new Set<AgentKey>();
  const stack: AgentKey[] = [root];
  while (stack.length > 0) {
    const key = stack.pop() as AgentKey;
    if (out.has(key)) continue;
    out.add(key);
    for (const child of tree.nodes.get(key)?.children ?? []) stack.push(child);
  }
  return out;
}

/**
 * Case-insensitive search that also returns the ancestors of every hit, so a match stays
 * reachable in a collapsed tree instead of appearing from nowhere.
 */
export function searchTree(tree: AgentTree, query: string): Set<AgentKey> {
  const needle = query.trim().toUpperCase();
  if (needle === "") return new Set(tree.nodes.keys());

  const visible = new Set<AgentKey>();
  for (const node of tree.nodes.values()) {
    if (!String(node.key).includes(needle)) continue;
    visible.add(node.key);
    let parent = node.parent;
    let guard = 0;
    while (parent !== null && guard < 64) {
      visible.add(parent);
      parent = tree.nodes.get(parent)?.parent ?? null;
      guard += 1;
    }
  }
  return visible;
}

/** Applies captured `AgentType` values to a tree that was built without them. */
export function withAgentTypes(
  file: AgentTreeFile,
  rows: readonly ListAgentsByAgentGeneralWireRow[],
): AgentTreeFile {
  const types = new Map<string, string>();
  for (const row of rows) {
    const key = tryAgentKeyOf(row);
    const type = row.AgentType;
    if (key !== null && typeof type === "string" && type !== "") {
      types.set(key, type);
    }
  }
  if (types.size === 0) return file;

  const nodes: Record<string, AgentTreeWireNode> = {};
  for (const [key, wire] of Object.entries(file.nodes)) {
    nodes[key] = { ...wire, t: wire.t ?? types.get(key) ?? null };
  }
  return { ...file, nodes };
}
