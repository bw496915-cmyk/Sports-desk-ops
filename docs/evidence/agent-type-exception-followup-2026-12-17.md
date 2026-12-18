# Leaf-M exception follow-up — WCBHR and depth gaps (2026-12-17)

Queries run against `scratch/raw-f402-list-agents.json` (GENERAL, 2026-11-05) and
`data/agent-tree.json` (2,276 nodes, 2026-11-08). Join key: trimmed uppercase Login.

## 1. WCBHR: present in Nov 5, but stack says it belongs to NOLAME

- WCBHR is in the Nov 5 GENERAL slice: `SeqNumber 6419`, `Level 12`, `AgentType A`, Login/AgentID `WCBHR`.
- Its stack-inferred parent is **NOLAME**, not NOLAMISC2. NOLAMISC2 (Seq 6418, Level 12) and WCBHR are
  stack siblings under NOLAME. Stack children of NOLAMISC2 = **0**.
- The tree has `WCBHR.p = NOLAMISC2`, `WCBHR.l = 12`, while `NOLAMISC2.l = 12`.
- Therefore: **not added between captures** (explanation 1 is false); it was present and
  stack placed it under NOLAME. This is a real tree-vs-stack parent disagreement at the same Level.
- Under the agreed tree-wins rule NOLAMISC2 is still an **intermediate master**. The cause is not
  capture timing; the tree-vs-stack parent rules differ for this pair.

## 2. Depth gap: 191 L13+ nodes plus one L12 node MCGUSS

- Raw rows 2,469 minus tree nodes 2,276 = 193, but that compares rows to unique login keys.
  GENERAL has **2,468 distinct login keys** (BRANDON is the one login collision), so
  missing = **192 login keys** (2,468 − 2,276).
- ALL **191** GENERAL nodes at Level 13+ are missing from the tree.
- Missing by level:

| Level | Missing from tree |
| ----: | ----------------: |
|    12 |        1 (MCGUSS) |
|    13 |                91 |
|    14 |                30 |
|    15 |                38 |
|    16 |                12 |
|    17 |                 9 |
|    18 |                 7 |
|    19 |                 4 |

- The one below-L13 missing key is **MCGUSS**, Seq 7562, Level 12, AgentType A — tree does not contain it.
- So the tree is almost exactly the ≤12 slice, but **not purely depth-limited**: one L12 node is absent.
- GENUNG (Seq 7497, L14 M) is in the 30 missing Level-14 nodes.

## 3. Depth-scale check: both are Level 12, not 11/12 and not 13+

- `NOLAMISC2.l = 12`, `WCBHR.l = 12` — no offset and no orphan; the tree has a **same-level parent→child** edge.
- Across the whole tree: 2,272 parent edges = 2,159 child-deeper + **110 same-level** (all at Level 12)
  - 3 null-level. `tree.max(l) = 12`.
- Therefore the numeric max-12 observation holds, but Level is not strictly increasing: Level 12 is
  flattened/saturated. "Max level 12" cannot be read as a clean depth boundary; GENUNG’s absence is
  consistent with the observed L13+ cutoff but is not proof the tree is globally complete.

## Disposition unchanged

- 122 leaf-in-both stay locked.
- NOLAMISC2: intermediate per tree; WCBHR existed in the Nov 5 slice and stack parent is NOLAME.
- GENUNG: unknown/not classifiable; all 191 L13+ absent, but MCGUSS is an additional L12 gap to track.
