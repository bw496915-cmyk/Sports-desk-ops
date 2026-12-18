# Agent hierarchy field contract — 2026-12-17

This settles five ambiguities in the live `getListAgenstByAgent` hierarchy capture.
Evidence snapshot: `scratch/raw-f402-list-agents.json` (mtime 2026-11-05 01:11),
`GENERAL=2,469`, `PLAYERS=57,820`. Operator console on 2026-12-17 showed
`GENERAL=2,500`, `PLAYERS=58,274`. The `PLAYERS` array contains plaintext passwords: never
persist, paste, or commit it in full; `F402_PLAYERS_MODE=projected|off` is the default-safe path.

## 1. Wire shell and fixed-width padding

The response has exactly three top-level keys: `GENERAL`, `PLAYERS`, `EXTRA`. `EXTRA` is the
portal's `manager.server` value (boolean), **not** a pagination or completeness flag.

`GENERAL` rows have 19 fields: `AgentID`, `AgentType`, `AmigoTechRate`, `BetBuilderRate`,
`CasinoHeadCountRateM`, `CrashRate`, `ExtPropsRate`, `FantasyRate`, `FlashBetsRate`,
`GitCasinoRate`, `HeadCountRateM`, `InetHeadCountRateM`, `Level`, `LiveBetting2RateM`,
`LiveBettingRateM`, `LiveCasinoRateM`, `Login`, `PropBuilderRateM`, `SeqNumber`.

Measured field widths in the 2026-11-05 snapshot:

| Collection.field     | Width observation                                               | Handling                                                                        |
| -------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `GENERAL.AgentID`    | exactly 10 chars for all 2,469 rows; 2,175 have trailing spaces | trim then uppercase before every comparison                                     |
| `GENERAL.Login`      | 1–10 chars; 1,368 padded                                        | trim then uppercase; this is the tree lookup key (`agentLoginKey`, login first) |
| `GENERAL.AgentType`  | exactly 1 char                                                  | trim; enum, see §5                                                              |
| `PLAYERS.customerID` | exactly 10 chars for all 57,820 rows; 54,610 padded             | trim then uppercase                                                             |
| `PLAYERS.Login`      | 1–12 chars; 15,511 padded                                       | trim; do not assume width 10                                                    |
| `PLAYERS.Agent`      | 1–10 chars                                                      | trim                                                                            |

Padding is presentation width, not identity. `trimPaddedField()` in
`lib/f402_list_agents_by_agent.ts` is `.trim()`; the portal parser also does
`.toString().trim().toUpperCase()` on `AgentID` and `Login`
(`lib/f402_portal_hierarchy_parser.ts`). `SeqNumber` is an ordering number, not a parent pointer.
Do not pad/truncate an ID yourself before lookup.

## 2. Parent pointer: where the hierarchy source actually is

`GENERAL` has **no `ParentID` / `parent` / `upline` field**. The hierarchy is not shipped as an
explicit edge list; it is encoded in `Level` + row order and reconstructed by the portal's pinned
`baseHeriarchy` routine. The parent chain we use is:

1. `runBaseHeriarchyParserWithAgentMap()` in `lib/f402_portal_hierarchy_parser.ts` (the port of
   pinned `manager.js` `baseHeriarchy`) gives each agent an `agentMap[id].Master` value.
2. `flatAgentsFromPortalParse()` → SQLite `agents.parent_id` (`lib/f402_sqlite_agents_ingest.ts`).
3. `buildAgentGraph()` reads that table into edges `parent_id → agent_id` (`lib/f402_agent_graph.ts`).
4. `scripts/build_agent_tree.ts` writes each agent's parent to `data/agent-tree.json`
   at `nodes[<LOGIN_KEY>].p`; consumers walk that pointer to the root.

So the canonical parent pointer for consumers is `data/agent-tree.json.nodes[].p`, backed by
portal-parser `Master` → SQLite `agents.parent_id`. It is a derived parent, not a raw wire field.

## 3. Stack inference: rejected as authoritative (fallback only, with a warning)

Hypothesis: in `GENERAL` row order, parent = nearest preceding row at `Level − 1` (pre-order stack).
`buildAgentTreeFromGeneral()` in `lib/f402_agent_tree.ts` implements this as an 'envelope nesting'
alternative.

Validation on the 2026-11-05 snapshot via the production functions: `buildAgentTreeFromGeneral`
builds 2,278 nodes; `runBaseHeriarchyParserWithAgentMap` gives 2,278 agentMap entries; comparable
nodes without a portal parent is 0. **320 of 2,278 parents disagree** — 209 at level 6 and 111 at
level 12. (The older note in agent-graph-readability says 319; it predates this recount.)

Decision: **do not use stack inference for `masterAgent` or any hierarchy claim**. It may be used
only as a visual layout fallback, labelled 'inferred', and any node where it disagrees with the
portal-parser parent must warn. Existing per-agent view warnings already exist; the authoritative
chain is the one in §2. The five sample cases remain the operator-UI check to settle which parent
the manager UI shows; until then the pinned portal parser is the only portal-derived source.

## 4. `masterAgent` derivation

`masterAgent` is the top ancestor reached by walking `parent` links — **not** `AgentLogin`.
`loadMasterResolver()` in `scripts/batch_rank_all_players.ts` already walks
`data/agent-tree.json.nodes[].p`. `scripts/steam_ticker_report.ts` was the outlier: it set
`masterAgent = row.AgentLogin`. It now loads the agent tree and uses `rootAgentKeyOf()`
(`lib/agent_tree.ts`), trying `AgentLogin` first then `AgentID`, omitting `masterAgent` when the
agent is unresolved. `rootAgentKeyOf` is cycle-safe and returns null on unknown/missing-parent
chains. `lib/live_profile_harvester.ts` also used `AgentID` first for its hierarchy lookup; it now
retains each wager's `AgentLogin` separately and walks from that key, while the raw `agentId`
field is preserved for display. Ledger/customer-pattern builders already walk hierarchy parents.

## 4a. AgentID != Login: two identity namespaces

Measured on the 2026-11-05 `GENERAL` rows: 2,469 rows = 2,469 distinct trimmed `AgentID`s but
2,468 distinct trimmed `Login` keys (one login collision: two AgentIDs map to the login key
BRANDON). **86 rows have `AgentID != Login`**; 77 are only trailing-dot variants (`LP1.` vs
`LP1`); **9 are material aliases** — including `JAKEMASTER` / `BLUEMASTER` (L3 M),
`JAKE-TEMP` / `BLUEPPH` (L4 M), `JAKELV.` / `BLUELV`, `DPRINCE` / `EDWARD`,
`C-DPRINCE` / `EDWARD1`, `GEORGE..` / `BROOKE1`, `VINCEW` / `BROOK2`,
`JACKIE20.` / `BOLT77`, `JOSH2024` / `BEARDOWN`.

Consequences we must honour:

- `data/agent-tree.json` is keyed by the trimmed, **Login-first** `agentKeyOf` key. Do not look up
  `agent-tree.nodes[AgentID]`: for these aliases the tree has only the login key.
- The raw 2,500 `GENERAL` count is a **row count**, not a distinct-login count. On the old snapshot
  2,469 rows → 2,468 login keys; dedupe by `agentKeyOf` before claiming distinct agents.
- `AgentLogin` must be retained as a separate lookup field wherever `AgentID` is stored. Passing
  only AgentID to a tree walk loses the pointer by construction.
- An agent's displayed `agentId` may stay the raw AgentID; `masterAgent` is the root reached from
  the Login key. Those are different properties.
- Ranking records now carry `agentKey` (Login-first canonical key, `agentKeyOf`).
  `buildSubAgentRollups` and `buildMasterAgentRollups` group by `agentKey`; the concentration
  denominator is total handle over that bucket, and `topSubAgents` returns one row for an aliased
  agent. `readAgentTreeFile` now preserves the `collisions` array instead of dropping it.

## 5. `AgentType` and rate-field units

`AgentType` is the portal's own `typeAgent` enum (`util.js`): `M` = **Master Agent**, `A` = **Agent**.
Observed 2026-11-05: A 1,839, M 630, and both appear at many Levels — level is hierarchy depth
position, not AgentType. Treat AgentType as a display/role code, not authorization or a master
pointer.

The rate fields (`HeadCountRateM`, `InetHeadCountRateM`, `PropBuilderRateM`, `BetBuilderRateM`,
`LiveBettingRateM`, `LiveCasinoRateM`, `CrashRate`, ...) carry **no unit declaration** in the wire
row; the pinned manager bundle has no display/conversion for these names. Observed values are
0–26 with one decimal (e.g. 0.5, 3.5); they look like percentage-point commission settings but that
is **unconfirmed**. Store the raw number, do not multiply or divide it, do not sum it with
`roi_pct` or scores, and do not treat it as dollars/bps. Untitled raw-unit contract pending an
operator-screen confirmation.
