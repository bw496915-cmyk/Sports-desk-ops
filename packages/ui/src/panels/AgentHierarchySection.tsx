import React, { useEffect, useMemo, useState } from "react";
import { trackedFetch } from "../api_usage.ts";
import { styles } from "../dashboard_styles.ts";
import { flexColumn, flexRow, textTone, tint } from "../style_primitives.ts";

interface AgentTreeNodeEntry {
  readonly l?: number | null;
  readonly p?: string | null;
  readonly t?: string | null;
  readonly a?: boolean | undefined;
}

interface AgentTreeCollisionEntry {
  readonly key?: string;
  readonly agentIds?: readonly string[];
}

interface AgentTreeResponse {
  readonly schemaVersion?: number;
  readonly source?: string;
  readonly agentCount?: number;
  readonly roots?: readonly string[];
  readonly collisions?: readonly AgentTreeCollisionEntry[];
  readonly nodes?: Readonly<Record<string, AgentTreeNodeEntry>>;
}

type TypeFilter = "ALL" | "A" | "M" | "UNTYPED" | "COLLISIONS";

interface DirectoryRow {
  readonly id: string;
  readonly level: number | null;
  readonly parent: string | null;
  readonly typeCode: string | null;
  readonly typeLabel: string;
  readonly isAlias: boolean;
  readonly childCount: number;
  readonly collisionIds: readonly string[];
}

export interface AgentHierarchySectionProps {
  readonly onSelectAgent?: ((agentId: string) => void) | undefined;
}

const PAGE_SIZE = 50;

function formatTypeLabel(typeCode: string | null, isAlias: boolean): string {
  if (typeCode === "A") return "Agent";
  if (typeCode === "M") return "Master";
  if (typeCode === null) return isAlias ? "Alias (untyped)" : "Untyped";
  return typeCode;
}

export function AgentHierarchySection({
  onSelectAgent,
}: AgentHierarchySectionProps): React.ReactElement {
  const [tree, setTree] = useState<AgentTreeResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("ALL");
  const [levelFilter, setLevelFilter] = useState<string>("ALL");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    trackedFetch("/api/agent-tree")
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as AgentTreeResponse;
      })
      .then((json) => {
        if (!active) return;
        if (!json || typeof json !== "object" || typeof json.nodes !== "object") {
          throw new Error("Malformed /api/agent-tree payload");
        }
        setTree(json);
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const derived = useMemo(() => {
    const nodes = tree?.nodes ?? {};
    const childCounts = new Map<string, number>();
    const collisionMap = new Map<string, readonly string[]>();

    for (const c of tree?.collisions ?? []) {
      if (typeof c?.key !== "string" || !Array.isArray(c.agentIds)) continue;
      collisionMap.set(
        c.key.trim().toUpperCase(),
        c.agentIds.filter((x): x is string => typeof x === "string"),
      );
    }

    for (const entry of Object.values(nodes)) {
      if (typeof entry?.p === "string" && entry.p.trim() !== "") {
        const parentKey = entry.p.trim().toUpperCase();
        childCounts.set(parentKey, (childCounts.get(parentKey) ?? 0) + 1);
      }
    }

    const rows: DirectoryRow[] = [];
    let countA = 0;
    let countM = 0;
    let countUntyped = 0;
    let countAlias = 0;
    const otherTypes = new Map<string, number>();
    const levelBuckets = new Map<number, { a: number; m: number; u: number }>();

    for (const [rawId, entry] of Object.entries(nodes)) {
      const id = rawId.trim().toUpperCase();
      const rawType =
        typeof entry?.t === "string" && entry.t.trim() !== ""
          ? entry.t.trim().toUpperCase()
          : null;
      const isAlias = entry?.a === true;
      const level = typeof entry?.l === "number" ? entry.l : null;
      const parent =
        typeof entry?.p === "string" && entry.p.trim() !== ""
          ? entry.p.trim().toUpperCase()
          : null;

      if (rawType === "A") countA += 1;
      else if (rawType === "M") countM += 1;
      else if (rawType === null) countUntyped += 1;
      else otherTypes.set(rawType, (otherTypes.get(rawType) ?? 0) + 1);

      if (isAlias) countAlias += 1;

      if (level !== null) {
        const bucket = levelBuckets.get(level) ?? { a: 0, m: 0, u: 0 };
        if (rawType === "A") bucket.a += 1;
        else if (rawType === "M") bucket.m += 1;
        else bucket.u += 1;
        levelBuckets.set(level, bucket);
      }

      rows.push({
        id,
        level,
        parent,
        typeCode: rawType,
        typeLabel: formatTypeLabel(rawType, isAlias),
        isAlias,
        childCount: childCounts.get(id) ?? 0,
        collisionIds: collisionMap.get(id) ?? [],
      });
    }

    rows.sort((x, y) => {
      const lx = x.level ?? 999;
      const ly = y.level ?? 999;
      if (lx !== ly) return lx - ly;
      if (y.childCount !== x.childCount) return y.childCount - x.childCount;
      return x.id.localeCompare(y.id);
    });

    const levels = [...levelBuckets.entries()]
      .sort(([la], [lb]) => la - lb)
      .map(([level, counts]) => ({
        level,
        ...counts,
        total: counts.a + counts.m + counts.u,
      }));
    const maxLevelTotal = levels.reduce((m, l) => Math.max(m, l.total), 1);

    return {
      rows,
      total: rows.length,
      countA,
      countM,
      countUntyped,
      countAlias,
      otherTypes: [...otherTypes.entries()],
      roots: (tree?.roots ?? []).slice().sort(),
      collisionCount: collisionMap.size,
      levels,
      maxLevelTotal,
    };
  }, [tree]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return derived.rows.filter((r) => {
      if (typeFilter === "A" && r.typeCode !== "A") return false;
      if (typeFilter === "M" && r.typeCode !== "M") return false;
      if (
        typeFilter === "UNTYPED" &&
        r.typeCode !== null &&
        !r.isAlias
      ) {
        return false;
      }
      if (typeFilter === "COLLISIONS" && r.collisionIds.length === 0) {
        return false;
      }
      if (levelFilter !== "ALL") {
        if (levelFilter === "NULL") {
          if (r.level !== null) return false;
        } else if (String(r.level) !== levelFilter) {
          return false;
        }
      }
      if (!q) return true;
      return (
        r.id.toLowerCase().includes(q) ||
        (r.parent?.toLowerCase().includes(q) ?? false) ||
        r.collisionIds.some((c) => c.toLowerCase().includes(q))
      );
    });
  }, [derived.rows, typeFilter, levelFilter, search]);

  useEffect(() => {
    setPage(0);
  }, [typeFilter, levelFilter, search]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const paged = filtered.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const pct = (n: number) =>
    derived.total > 0 ? `${((n / derived.total) * 100).toFixed(1)}%` : "—";

  const pillBtn = (active: boolean): React.CSSProperties => ({
    padding: "4px 10px",
    borderRadius: "6px",
    fontSize: "11px",
    fontWeight: 600,
    cursor: "pointer",
    backgroundColor: active
      ? tint("--sd-state-accent", 18)
      : tint("--sd-palette-slate-800", 85),
    border: active
      ? `1px solid ${tint("--sd-state-accent", 55)}`
      : "1px solid var(--sd-palette-slate-700)",
    color: active ? "var(--sd-state-accent)" : "var(--sd-text-secondary)",
  });

  const renderAgentLink = (id: string) =>
    onSelectAgent ? (
      <button
        type="button"
        onClick={() => onSelectAgent(id)}
        style={{
          background: "none",
          border: "none",
          padding: 0,
          font: "inherit",
          fontWeight: 600,
          color: "var(--sd-state-accent)",
          cursor: "pointer",
          textDecoration: "underline",
          textDecorationColor: tint("--sd-state-accent", 40),
        }}
      >
        {id}
      </button>
    ) : (
      <span>{id}</span>
    );

  return (
    <div style={styles.tableCard} data-agent-hierarchy-section="true">
      <div style={styles.tableHeader}>
        <div style={flexRow("10px", { center: true, wrap: true })}>
          <h3 style={styles.tableTitle}>
            🌳 Agent Hierarchy &amp; Type Explorer (/api/agent-tree)
          </h3>
          {tree?.source ? (
            <span
              style={{
                padding: "2px 8px",
                borderRadius: "999px",
                fontSize: "10px",
                fontWeight: 700,
                backgroundColor: tint("--sd-palette-amber-500", 14),
                border: `1px solid ${tint("--sd-palette-amber-500", 35)}`,
                color: "var(--sd-palette-amber-400)",
              }}
            >
              source: {tree.source}
            </span>
          ) : null}
        </div>
        <div style={textTone("--sd-text-muted", "12px")}>
          {loading
            ? "Loading agent hierarchy…"
            : error
              ? `Unavailable (${error})`
              : `${derived.total.toLocaleString()} nodes · ${derived.levels.length} levels`}
        </div>
      </div>

      {error ? (
        <div style={{ padding: "16px", ...textTone("--sd-palette-red-300", "12px") }}>
          Failed to load GET /api/agent-tree: {error}
        </div>
      ) : tree ? (
        <div style={{ padding: "16px", ...flexColumn("14px") }}>
          {/* Type distribution KPIs */}
          <div style={styles.kpiGrid}>
            <div style={styles.kpiCard}>
              <div style={styles.kpiLabel}>Total Hierarchy Nodes</div>
              <div style={styles.kpiVal}>{derived.total.toLocaleString()}</div>
              <div style={{ ...styles.kpiSub, ...flexRow("6px", { wrap: true }), marginTop: "4px" }}>
                <span>Roots ({derived.roots.length}):</span>
                {derived.roots.map((rootId) => (
                  <React.Fragment key={rootId}>
                    {renderAgentLink(rootId)}
                  </React.Fragment>
                ))}
              </div>
            </div>
            <div style={styles.kpiCard}>
              <div style={styles.kpiLabel}>Type A · Agents</div>
              <div style={{ ...styles.kpiVal, color: "var(--sd-state-accent)" }}>
                {derived.countA.toLocaleString()}
              </div>
              <div style={styles.kpiSub}>{pct(derived.countA)} of tree</div>
            </div>
            <div style={styles.kpiCard}>
              <div style={styles.kpiLabel}>Type M · Masters</div>
              <div style={{ ...styles.kpiVal, color: "var(--sd-state-ok)" }}>
                {derived.countM.toLocaleString()}
              </div>
              <div style={styles.kpiSub}>{pct(derived.countM)} of tree</div>
            </div>
            <div style={styles.kpiCard}>
              <div style={styles.kpiLabel}>Untyped / Alias &amp; Collisions</div>
              <div style={{ ...styles.kpiVal, color: "var(--sd-palette-amber-400)" }}>
                {derived.countUntyped.toLocaleString()}
              </div>
              <div style={styles.kpiSub}>
                {derived.countAlias} alias · {derived.collisionCount} collision
                {derived.collisionCount === 1 ? "" : "s"}
                {derived.otherTypes.length > 0
                  ? ` · other: ${derived.otherTypes.map(([k, v]) => `${k}=${v}`).join(", ")}`
                  : ""}
              </div>
            </div>
          </div>

          {/* Interactive Level x Type distribution */}
          {derived.levels.length > 0 && (
            <div
              style={{
                padding: "12px",
                borderRadius: "8px",
                backgroundColor: tint("--sd-palette-slate-950", 45),
                border: "1px solid var(--sd-palette-slate-800)",
                ...flexColumn("8px"),
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  fontSize: "11px",
                  color: "var(--sd-text-muted)",
                  flexWrap: "wrap",
                  gap: "6px",
                }}
              >
                <span>Level × Agent Type distribution (click a level to filter)</span>
                <span>
                  <span style={{ color: "var(--sd-state-accent)" }}>■ A (Agent)</span>{" "}
                  ·{" "}
                  <span style={{ color: "var(--sd-state-ok)" }}>■ M (Master)</span>
                </span>
              </div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: `repeat(${derived.levels.length}, minmax(36px, 1fr))`,
                  gap: "6px",
                  alignItems: "end",
                }}
              >
                {derived.levels.map((b) => {
                  const active = levelFilter === String(b.level);
                  const heightPx = Math.max(
                    8,
                    Math.round((b.total / derived.maxLevelTotal) * 64),
                  );
                  const mPct = b.total > 0 ? (b.m / b.total) * 100 : 0;
                  const aPct = b.total > 0 ? (b.a / b.total) * 100 : 0;
                  return (
                    <button
                      key={b.level}
                      type="button"
                      onClick={() =>
                        setLevelFilter((prev) =>
                          prev === String(b.level) ? "ALL" : String(b.level),
                        )
                      }
                      title={`Level ${b.level}: ${b.total} total (${b.a} Agent, ${b.m} Master)`}
                      style={{
                        background: active
                          ? tint("--sd-state-accent", 12)
                          : "transparent",
                        border: active
                          ? `1px solid ${tint("--sd-state-accent", 55)}`
                          : "1px solid transparent",
                        borderRadius: "6px",
                        padding: "4px 2px",
                        cursor: "pointer",
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        gap: "3px",
                      }}
                    >
                      <span style={{ fontSize: "10px", color: "var(--sd-text-muted)" }}>
                        {b.total}
                      </span>
                      <div
                        style={{
                          width: "100%",
                          maxWidth: "34px",
                          height: `${heightPx}px`,
                          borderRadius: "3px",
                          overflow: "hidden",
                          display: "flex",
                          flexDirection: "column",
                          justifyContent: "flex-end",
                          backgroundColor: tint("--sd-palette-slate-800", 80),
                        }}
                      >
                        <div
                          style={{
                            height: `${mPct}%`,
                            backgroundColor: "var(--sd-state-ok)",
                          }}
                        />
                        <div
                          style={{
                            height: `${aPct}%`,
                            backgroundColor: "var(--sd-state-accent)",
                          }}
                        />
                      </div>
                      <span
                        style={{
                          fontSize: "10px",
                          fontWeight: active ? 700 : 500,
                          color: active
                            ? "var(--sd-state-accent)"
                            : "var(--sd-text-secondary)",
                        }}
                      >
                        L{b.level}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Filter pills + search */}
          <div style={flexRow("8px", { center: true, wrap: true })}>
            <button
              type="button"
              style={pillBtn(typeFilter === "ALL")}
              onClick={() => setTypeFilter("ALL")}
            >
              All ({derived.total.toLocaleString()})
            </button>
            <button
              type="button"
              style={pillBtn(typeFilter === "A")}
              onClick={() => setTypeFilter("A")}
            >
              A · Agent ({derived.countA.toLocaleString()})
            </button>
            <button
              type="button"
              style={pillBtn(typeFilter === "M")}
              onClick={() => setTypeFilter("M")}
            >
              M · Master ({derived.countM.toLocaleString()})
            </button>
            <button
              type="button"
              style={pillBtn(typeFilter === "UNTYPED")}
              onClick={() => setTypeFilter("UNTYPED")}
            >
              Alias / Untyped ({derived.countUntyped})
            </button>
            <button
              type="button"
              style={pillBtn(typeFilter === "COLLISIONS")}
              onClick={() => setTypeFilter("COLLISIONS")}
            >
              Collisions ({derived.collisionCount})
            </button>
            <select
              aria-label="Filter hierarchy by level"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value)}
              style={{
                ...styles.input,
                padding: "4px 8px",
                minWidth: "108px",
              }}
            >
              <option value="ALL">All Levels</option>
              {derived.levels.map((b) => (
                <option key={b.level} value={String(b.level)}>
                  Level {b.level} ({b.total})
                </option>
              ))}
              {derived.countUntyped > 0 ? (
                <option value="NULL">Level — (untyped)</option>
              ) : null}
            </select>
            <input
              type="search"
              placeholder="Search agent, parent, or colliding ID…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{
                ...styles.input,
                padding: "4px 10px",
                minWidth: "220px",
                flex: "1 1 220px",
              }}
            />
          </div>

          {/* Directory table */}
          <div style={{ overflowX: "auto" }}>
            <table style={styles.table}>
              <thead>
                <tr>
                  <th style={styles.th}>Agent ID</th>
                  <th style={styles.th}>Type</th>
                  <th style={styles.th}>Level</th>
                  <th style={styles.th}>Master / Parent</th>
                  <th style={styles.th}>Direct Children</th>
                  <th style={styles.th}>Notes</th>
                </tr>
              </thead>
              <tbody>
                {paged.map((r) => (
                  <tr key={r.id}>
                    <td style={styles.td}>{renderAgentLink(r.id)}</td>
                    <td style={styles.td}>
                      <span
                        style={{
                          padding: "2px 7px",
                          borderRadius: "4px",
                          fontSize: "11px",
                          fontWeight: 700,
                          backgroundColor:
                            r.typeCode === "M"
                              ? tint("--sd-state-ok", 14)
                              : r.typeCode === "A"
                                ? tint("--sd-state-accent", 14)
                                : tint("--sd-palette-amber-500", 14),
                          color:
                            r.typeCode === "M"
                              ? "var(--sd-state-ok)"
                              : r.typeCode === "A"
                                ? "var(--sd-state-accent)"
                                : "var(--sd-palette-amber-400)",
                        }}
                      >
                        {r.typeCode ? `${r.typeCode} · ${r.typeLabel}` : r.typeLabel}
                      </span>
                    </td>
                    <td style={styles.td}>{r.level ?? "—"}</td>
                    <td style={styles.td}>
                      {r.parent ? renderAgentLink(r.parent) : "—"}
                    </td>
                    <td style={styles.td}>{r.childCount.toLocaleString()}</td>
                    <td style={styles.td}>
                      {r.collisionIds.length > 0 ? (
                        <span style={textTone("--sd-palette-amber-400", "11px")}>
                          collision: {r.collisionIds.join(", ")}
                        </span>
                      ) : r.isAlias ? (
                        <span style={textTone("--sd-palette-amber-400", "11px")}>
                          alias
                        </span>
                      ) : (
                        <span style={textTone("--sd-text-muted", "11px")}>—</span>
                      )}
                    </td>
                  </tr>
                ))}
                {paged.length === 0 && (
                  <tr>
                    <td
                      colSpan={6}
                      style={{
                        ...styles.td,
                        textAlign: "center",
                        color: "var(--sd-text-muted)",
                      }}
                    >
                      No agents match the active filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              fontSize: "12px",
              color: "var(--sd-text-muted)",
              flexWrap: "wrap",
              gap: "8px",
            }}
          >
            <span>
              Showing{" "}
              {filtered.length === 0
                ? 0
                : `${(safePage * PAGE_SIZE + 1).toLocaleString()}–${Math.min(
                    (safePage + 1) * PAGE_SIZE,
                    filtered.length,
                  ).toLocaleString()}`}{" "}
              of {filtered.length.toLocaleString()} filtered agents
            </span>
            <div style={flexRow("6px", { center: true })}>
              <button
                type="button"
                className="sd-page-btn"
                disabled={safePage === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                style={pillBtn(false)}
              >
                ← Prev
              </button>
              <span>
                Page {safePage + 1} / {totalPages}
              </span>
              <button
                type="button"
                className="sd-page-btn"
                disabled={safePage + 1 >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                style={pillBtn(false)}
              >
                Next →
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
