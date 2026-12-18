# lib/identity — agent identity brands

## Owns

- `AgentKey` (Login-first canonical hierarchy key), `RawAgentId`, `LeafAgentKey`.
- `agentKeyOf`, `tryAgentKeyOf`, `rawAgentIdOf`, `leafAgentKeyOf`, master-root guard.
- Key snapshot proof: 2,276 keys / sha256 `518ced16…` unchanged after the move.

## Doesn't own

- 11-char `PaddedCustomerId` (write-only customer id), Partner 118 ids, customer logins.
- Hierarchy capture/parser (`f402_*`, `agent_tree.ts`) or ranking aggregation.
- Secrets/config (see `lib/config`); never reads env.

## Contract

- `agentKeyOf` requires at least one non-blank `AgentLogin | Login | AgentID` (that precedence).
- Trim + uppercase; `AgentLogin` wins over a wager row's customer-facing `Login`.
- `LeafAgentKey` rejects `BILLY666` and caller-supplied hierarchy roots; never use as a master.
- `RawAgentId` is unnormalized, never a Map key. Cold tree: Map<AgentKey, AgentNode>;
  hot columnar loops stay typed arrays.

## Config

- No env/config. Callers pass master roots explicitly when they know the hierarchy.

## Source / window boundary

- Source is the portal `GENERAL` hierarchy; snapshot as of its capture, not wall clock.

## Failure mode

- No identity field → TypeError; optional joins use `tryAgentKeyOf` → null.
- Master/root as leaf → `LeafAgentKeyError`; unknown key never silently becomes empty.
