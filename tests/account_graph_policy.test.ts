import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import { AccountGraph } from "../lib/account_graph.ts";
import type { PullProjection } from "../lib/f402_analyze_ingest.ts";
import type { AccountCluster, AccountEdge } from "../lib/f402_analyze_link.ts";
import { buildRings, type AccountRing } from "../lib/f402_analyze_rings.ts";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

const BANNED_UNION_FIND_NAMES = new Set([
  "pairUnion",
  "findRoot",
  "unionFind",
  "UnionFind",
  "DisjointSet",
  "disjointSet",
]);

const SKIP_PATH_PATTERNS: readonly RegExp[] = [
  /^lib\/account_graph\.ts$/,
  /^tests\//,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /\.d\.ts$/,
  /^verification\/manager-boot-oracle\/pinned\//,
  /^scratch\//,
  /^Scratch\//,
  /^dist\//,
];

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (
    filePath.endsWith(".js") ||
    filePath.endsWith(".mjs") ||
    filePath.endsWith(".cjs")
  ) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

const UNION_FIND_PREFILTER_RE =
  /\b(?:pairUnion|findRoot|unionFind|UnionFind|DisjointSet|disjointSet)\b|\bconst\s+parent\s*=\s*new\s+Map\b/u;

function findLocalUnionFindViolations(
  source: string,
  filePath: string,
): string[] {
  if (!UNION_FIND_PREFILTER_RE.test(source)) return [];
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const violations: string[] = [];

  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name !== undefined &&
      BANNED_UNION_FIND_NAMES.has(node.name.text)
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      violations.push(`${filePath}:${line + 1} (${node.name.text})`);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      BANNED_UNION_FIND_NAMES.has(node.name.text) &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer) ||
        ts.isClassExpression(node.initializer))
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      violations.push(`${filePath}:${line + 1} (${node.name.text})`);
    } else if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)) &&
      node.body !== undefined
    ) {
      // Detect inline disjoint-set union-find blocks (both `find` and `union`
      // nested locals operating on a `parent` Map).
      const bodyText = node.body.getText(sf);
      if (
        /\bconst\s+parent\s*=\s*new\s+Map\b/u.test(bodyText) &&
        /\bconst\s+find\s*=/u.test(bodyText) &&
        /\bconst\s+union\s*=/u.test(bodyText)
      ) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(`${filePath}:${line + 1} (inline union-find)`);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

function makeEdge(
  a: string,
  b: string,
  score: number,
  evidenceTypes: readonly AccountEdge["evidence"][number]["type"][] = [
    "shared_ip",
  ],
): AccountEdge {
  return {
    a,
    b,
    score,
    label: "evidence-scored guess",
    evidence: evidenceTypes.map((type) => ({
      type,
      score,
      detail: `${type} between ${a} and ${b}`,
      atIso: "2026-11-01T12:00:00.000Z",
    })),
  };
}

describe("AccountGraph union-find and clustering", () => {
  test("unionEdges and findRoot compress transitive paths and isolate disconnected components", () => {
    const parent = AccountGraph.unionEdges([
      makeEdge("A", "B", 0.5),
      makeEdge("B", "C", 0.7),
      makeEdge("D", "E", 0.4),
    ]);
    const rootA = AccountGraph.findRoot(parent, "A");
    const rootB = AccountGraph.findRoot(parent, "B");
    const rootC = AccountGraph.findRoot(parent, "C");
    const rootD = AccountGraph.findRoot(parent, "D");
    const rootE = AccountGraph.findRoot(parent, "E");
    expect(rootA).toBe(rootB);
    expect(rootB).toBe(rootC);
    expect(rootD).toBe(rootE);
    expect(rootA).not.toBe(rootD);
    expect(AccountGraph.findRoot(parent, "Z")).toBe("Z");
  });

  test("clusterEdges merges transitive chains, rounds score to 4 decimals, and orders deterministically", () => {
    const clusters: AccountCluster[] = AccountGraph.clusterEdges([
      makeEdge("C2", "C1", 0.654321),
      makeEdge("A2", "A3", 0.654321),
      makeEdge("A1", "A2", 0.4),
      makeEdge("B1", "B2", 0.9),
    ]);

    expect(clusters.map((c) => c.id)).toEqual([
      "cluster-1",
      "cluster-2",
      "cluster-3",
    ]);
    expect(clusters[0]?.accounts).toEqual(["B1", "B2"]);
    expect(clusters[0]?.score).toBe(0.9);
    // Score tie (0.6543) breaks by lexicographical first account: A1 before C1.
    expect(clusters[1]?.accounts).toEqual(["A1", "A2", "A3"]);
    expect(clusters[1]?.score).toBe(0.6543);
    expect(clusters[2]?.accounts).toEqual(["C1", "C2"]);
    expect(clusters[2]?.score).toBe(0.6543);
    expect(AccountGraph.clusterEdges([])).toEqual([]);
  });
});

describe("buildRings direct clustering and summary contract", () => {
  test("filters by minEdgeScore, computes RingSummary, breaks ties by account count then first account, and extends AccountCluster", () => {
    const edges: AccountEdge[] = [
      makeEdge("U1", "U2", 0.15, ["shared_ip"]), // filtered out (< 0.2)
      makeEdge("B1", "B2", 0.8, ["shared_ip", "transfer"]),
      makeEdge("C1", "C2", 0.8, ["shared_ip"]),
      makeEdge("C2", "C3", 0.5, ["steam_chase"]),
      makeEdge("A1", "A2", 0.8, ["same_entered_by"]),
    ];

    const projection: PullProjection = {
      inDir: join(tmpdir(), "example-projection"),
      accounts: [],
      ledger: [],
      weblog: [],
      wagers: [
        {
          source: "ticker",
          accountId: "C1",
          ticketNumber: "T-1",
          wagerNumber: "1",
          playNumber: "1",
          amountWagered: 120.5,
          toWinAmount: 100,
          acceptedDateTime: "2026-11-01T12:00:00.000Z",
          acceptedMs: Date.parse("2026-11-01T12:00:00.000Z"),
          wagerType: "S",
          sport: "NFL",
          market: "Spread",
          period: "Game",
          description: "KC -3.5",
          legs: [
            {
              eventKey: "NBA:LAL:BOS",
              lineKey: "NBA:LAL:BOS:spread:-3.5",
              sport: "NBA",
              period: "Game",
              team1: "LAL",
              team2: "BOS",
              chosen: "LAL",
              lineType: "spread",
              line: "-3.5",
            },
          ],
          origLine: "-3.5",
          adjLine: "-3.5",
          documentNumber: null,
          gradeNum: null,
        },
        {
          source: "ticker",
          accountId: "C3",
          ticketNumber: "T-2",
          wagerNumber: "1",
          playNumber: "1",
          amountWagered: 79.5,
          toWinAmount: 70,
          acceptedDateTime: "2026-11-01T12:05:00.000Z",
          acceptedMs: Date.parse("2026-11-01T12:05:00.000Z"),
          wagerType: "S",
          sport: "NFL",
          market: "Total",
          period: "Game",
          description: "Over 47.5",
          legs: [],
          origLine: "47.5",
          adjLine: "47.5",
          documentNumber: null,
          gradeNum: null,
        },
      ],
      censusSnapshots: [],
      snapshotIds: [],
      censusSnapshotCount: 0,
    };

    const rings: AccountRing[] = buildRings(edges, {
      minEdgeScore: 0.2,
      projection,
    });
    // AccountRing is structurally assignable to AccountCluster.
    const asClusters: readonly AccountCluster[] = rings;
    expect(asClusters.length).toBe(3);

    // All three rings tie on max score 0.8; 3-account ring C1-C2-C3 ranks first,
    // then 2-account rings break by first account (A1 before B1).
    expect(rings.map((r) => r.id)).toEqual(["ring-1", "ring-2", "ring-3"]);
    expect(rings[0]?.accounts).toEqual(["C1", "C2", "C3"]);
    expect(rings[0]?.summary).toEqual({
      accountCount: 3,
      edgeCount: 2,
      minEdgeScore: 0.5,
      maxEdgeScore: 0.8,
      meanEdgeScore: 0.65,
      tightness: 0.6667,
      evidenceCounts: { shared_ip: 1, steam_chase: 1 },
      sports: ["NBA", "NFL"],
      totalStake: 200,
    });
    expect(rings[1]?.accounts).toEqual(["A1", "A2"]);
    expect(rings[1]?.summary.tightness).toBe(1);
    expect(rings[2]?.accounts).toEqual(["B1", "B2"]);
    expect(rings[2]?.summary.evidenceCounts).toEqual({
      shared_ip: 1,
      transfer: 1,
    });
  });
});

describe("union-find single-source repo policy", () => {
  test("no tracked non-test file defines its own union-find outside lib/account_graph.ts", () => {
    const proc = spawnSyncBounded(["git", "ls-files"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    expect(proc.exitCode).toBe(0);
    const tracked = new TextDecoder()
      .decode(proc.stdout)
      .split(/\r?\n/)
      .filter((p) => /\.[cm]?[jt]sx?$/u.test(p));

    const violations: string[] = [];
    for (const rel of tracked) {
      if (SKIP_PATH_PATTERNS.some((re) => re.test(rel))) continue;
      const abs = resolve(REPO_ROOT, rel);
      if (!existsSync(abs)) continue;
      const source = readFileSync(abs, "utf8");
      violations.push(...findLocalUnionFindViolations(source, rel));
    }

    expect(violations).toEqual([]);
  }, 20_000);
});
