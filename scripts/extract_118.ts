#!/usr/bin/env bun
/**
 * Which root(s) do the `118` agent codes roll up to? — local files only.
 *
 *   bun scripts/extract_118.ts [--needle=118] [--tree=<path>] [--index=<path>]
 *
 * Inputs default to the R2 pull cache (`fixtures/r2/agent-tree__latest.json`,
 * `fixtures/r2/agent-index__latest.json` from `scripts/r2_pull.ts --execute`)
 * and fall back to the locally built `data/agent-tree.json` /
 * `data/agent-index.json`. Override either with `--tree=` / `--index=`.
 *
 * Real shapes (measured on the committed files): the tree is
 * `{ schemaVersion, source, agentCount, roots, collisions, nodes }` with
 * `nodes[code] = { l, p, t }` (`p` = parent code or `null`); the index is
 * `{ schemaVersion, source, agentCount, agents }` with codes as keys.
 *
 * This script never touches the network and writes nothing, so the dry-run
 * mode gate has nothing to gate: it prints the plan line, then always runs
 * the same local analysis. One root across all matches (with no orphans or
 * cycles) is model "A"; more than one root is model "B"; anything unresolved
 * is reported as `"indeterminate"` rather than guessed.
 *
 * Exit: 0 = analysis printed, 1 = an input file is missing or malformed.
 */

import {
  argValue,
  parseDryRunMode,
  planStep,
  type PlanLog,
} from "../lib/dry_run_plan.ts";

export interface AgentTreeNode {
  readonly l?: number;
  readonly p?: string | null;
  readonly t?: string;
}

export interface AgentTreeShape {
  readonly nodes: Readonly<Record<string, AgentTreeNode>>;
  readonly roots: readonly string[];
}

export interface AgentIndexShape {
  /** Agent codes (canonical login keys). */
  readonly codes: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate/normalize a parsed agent-tree document at the file boundary. */
export function asAgentTree(value: unknown): AgentTreeShape {
  if (!isRecord(value) || !isRecord(value.nodes)) {
    throw new Error("agent-tree: expected an object with a `nodes` record");
  }
  const nodes: Record<string, AgentTreeNode> = {};
  for (const [code, raw] of Object.entries(value.nodes)) {
    if (!isRecord(raw)) {
      throw new Error(
        `agent-tree: node ${JSON.stringify(code)} is not an object`,
      );
    }
    const p = raw.p;
    if (p !== undefined && p !== null && typeof p !== "string") {
      throw new Error(
        `agent-tree: node ${JSON.stringify(code)} has a non-string parent`,
      );
    }
    nodes[code] = {
      ...(typeof raw.l === "number" ? { l: raw.l } : {}),
      p: p ?? null,
      ...(typeof raw.t === "string" ? { t: raw.t } : {}),
    };
  }
  const roots = Array.isArray(value.roots)
    ? value.roots.filter((r): r is string => typeof r === "string")
    : [];
  return { nodes, roots };
}

/** Validate/normalize a parsed agent-index document at the file boundary. */
export function asAgentIndex(value: unknown): AgentIndexShape {
  if (!isRecord(value) || !isRecord(value.agents)) {
    throw new Error("agent-index: expected an object with an `agents` record");
  }
  return { codes: Object.keys(value.agents) };
}

/** Index codes containing `needle` as a substring (literal, not regex). */
export function findMatches(index: AgentIndexShape, needle: string): string[] {
  return index.codes.filter((code) => code.includes(needle));
}

export interface ParentChain {
  /** Match first, root last. Stops before repeating a code on a cycle. */
  readonly chain: readonly string[];
  /** Terminal node when the walk reaches a parentless node; else `null`. */
  readonly root: string | null;
  /** Parent code referenced but absent from `nodes`, when that stopped the walk. */
  readonly missingParent: string | null;
  readonly cycle: boolean;
}

/** Walk `p` pointers from `code` to its root, cycle-safe. */
export function parentChain(tree: AgentTreeShape, code: string): ParentChain {
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: string | null = code;
  while (current !== null) {
    if (seen.has(current)) {
      return { chain, root: null, missingParent: null, cycle: true };
    }
    const node: AgentTreeNode | undefined = tree.nodes[current];
    if (node === undefined) {
      return { chain, root: null, missingParent: current, cycle: false };
    }
    seen.add(current);
    chain.push(current);
    current = node.p ?? null;
  }
  return {
    chain,
    root: chain.at(-1) ?? null,
    missingParent: null,
    cycle: false,
  };
}

export type RollupModel = "A" | "B" | "indeterminate" | "none";

export interface RollupSummary {
  readonly needle: string;
  readonly matches: readonly string[];
  readonly roots: Readonly<Record<string, number>>;
  readonly orphans: readonly string[];
  readonly cycles: readonly string[];
  readonly chains: Readonly<Record<string, readonly string[]>>;
  readonly model: RollupModel;
}

/** Summarize which root(s) every match rolls up to. */
export function summarizeRollup(
  tree: AgentTreeShape,
  matches: readonly string[],
  needle: string,
): RollupSummary {
  const roots = new Map<string, number>();
  const orphans: string[] = [];
  const cycles: string[] = [];
  const chains: Record<string, readonly string[]> = {};
  for (const code of matches) {
    const walked = parentChain(tree, code);
    chains[code] = walked.chain;
    if (walked.cycle) cycles.push(code);
    else if (walked.missingParent !== null || walked.root === null) {
      orphans.push(code);
    } else {
      roots.set(walked.root, (roots.get(walked.root) ?? 0) + 1);
    }
  }
  const rootNames = [...roots.keys()];
  const model: RollupModel =
    matches.length === 0
      ? "none"
      : rootNames.length > 1
        ? "B"
        : rootNames.length === 1 && orphans.length === 0 && cycles.length === 0
          ? "A"
          : "indeterminate";
  return {
    needle,
    matches,
    roots: Object.fromEntries(roots),
    orphans,
    cycles,
    chains,
    model,
  };
}

const DEFAULT_TREE_CANDIDATES = [
  "fixtures/r2/agent-tree__latest.json",
  "data/agent-tree.json",
] as const;
const DEFAULT_INDEX_CANDIDATES = [
  "fixtures/r2/agent-index__latest.json",
  "data/agent-index.json",
] as const;

async function firstExisting(
  candidates: readonly string[],
): Promise<string | null> {
  for (const path of candidates) {
    if (await Bun.file(path).exists()) return path;
  }
  return null;
}

export interface MainDeps {
  readonly log?: PlanLog;
  readonly errorLog?: PlanLog;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  deps: MainDeps = {},
): Promise<number> {
  const log: PlanLog = deps.log ?? ((line) => console.log(line));
  const errorLog: PlanLog = deps.errorLog ?? ((line) => console.error(line));
  const mode = parseDryRunMode(argv);
  const needle = argValue(argv, "--needle") ?? "118";

  const treePath =
    argValue(argv, "--tree") ?? (await firstExisting(DEFAULT_TREE_CANDIDATES));
  const indexPath =
    argValue(argv, "--index") ??
    (await firstExisting(DEFAULT_INDEX_CANDIDATES));
  planStep(
    mode,
    "extract-118",
    { tree: treePath, index: indexPath, needle },
    log,
  );

  if (treePath === null || indexPath === null) {
    errorLog(
      `[error] input missing: tree=${treePath ?? "(none)"} index=${indexPath ?? "(none)"}. ` +
        "Pull first (bun scripts/r2_pull.ts agent-tree/latest.json " +
        "agent-index/latest.json --execute) or build locally (bun run build:agent-tree).",
    );
    return 1;
  }

  let tree: AgentTreeShape;
  let index: AgentIndexShape;
  try {
    tree = asAgentTree(await Bun.file(treePath).json());
    index = asAgentIndex(await Bun.file(indexPath).json());
  } catch (err) {
    errorLog(
      `[error] malformed input (${treePath}, ${indexPath}): ` +
        (err instanceof Error ? err.message : String(err)),
    );
    return 1;
  }

  const summary = summarizeRollup(tree, findMatches(index, needle), needle);
  log(JSON.stringify(summary, null, 2));
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
