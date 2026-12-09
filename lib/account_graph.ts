/**
 * @file lib/account_graph.ts
 * @description Shared union-find (disjoint-set) and connected-component primitives
 * for evidence-scored account clustering (`f402_analyze_link`) and ring building
 * (`f402_analyze_rings`).
 */

interface AccountGraphEdge {
  readonly a: string;
  readonly b: string;
  readonly score: number;
}

export interface AccountComponent<
  TEdge extends AccountGraphEdge = AccountGraphEdge,
> {
  readonly id: string;
  readonly accounts: readonly string[];
  readonly score: number;
  readonly label: "evidence-scored guess";
  readonly edges: readonly TEdge[];
}

interface ConnectedEdgeComponent<TEdge extends AccountGraphEdge> {
  readonly accounts: readonly string[];
  readonly score: number;
  readonly edges: readonly TEdge[];
}

/** Static-only union-find and connected-component helpers for account graphs. */
export class AccountGraph {
  private constructor() {}

  /** Find the canonical root of `id` in `parent` with path compression. */
  static findRoot(parent: Map<string, string>, id: string): string {
    const cur = parent.get(id) ?? id;
    if (cur !== id) {
      const root = AccountGraph.findRoot(parent, cur);
      parent.set(id, root);
      return root;
    }
    parent.set(id, cur);
    return cur;
  }

  /** Build a disjoint-set forest connecting `edge.a` and `edge.b` for every edge. */
  static unionEdges<TEdge extends AccountGraphEdge>(
    edges: readonly TEdge[],
  ): Map<string, string> {
    const parent = new Map<string, string>();
    for (const edge of edges) {
      const ra = AccountGraph.findRoot(parent, edge.a);
      const rb = AccountGraph.findRoot(parent, edge.b);
      if (ra !== rb) parent.set(ra, rb);
    }
    return parent;
  }

  /** Partition `edges` into connected components with sorted unique accounts and max score. */
  static connectedEdgeComponents<TEdge extends AccountGraphEdge>(
    edges: readonly TEdge[],
  ): ConnectedEdgeComponent<TEdge>[] {
    const parent = AccountGraph.unionEdges(edges);
    const groups = new Map<string, TEdge[]>();
    for (const edge of edges) {
      const root = AccountGraph.findRoot(parent, edge.a);
      const list = groups.get(root) ?? [];
      list.push(edge);
      groups.set(root, list);
    }
    const components: ConnectedEdgeComponent<TEdge>[] = [];
    for (const groupEdges of groups.values()) {
      const accounts = [
        ...new Set(groupEdges.flatMap((edge) => [edge.a, edge.b])),
      ].sort();
      const maxScore = groupEdges.reduce(
        (max, edge) => Math.max(max, edge.score),
        0,
      );
      components.push({
        accounts,
        score: Number(maxScore.toFixed(4)),
        edges: groupEdges,
      });
    }
    return components;
  }

  /** Build deterministic `cluster-N` components sorted by score desc, then first account asc. */
  static clusterEdges<TEdge extends AccountGraphEdge>(
    edges: readonly TEdge[],
  ): AccountComponent<TEdge>[] {
    const components = AccountGraph.connectedEdgeComponents(edges);
    components.sort(
      (a, b) =>
        b.score - a.score ||
        (a.accounts[0] ?? "").localeCompare(b.accounts[0] ?? ""),
    );
    return components.map((component, index) => ({
      id: `cluster-${index + 1}`,
      accounts: component.accounts,
      score: component.score,
      label: "evidence-scored guess",
      edges: component.edges,
    }));
  }
}
