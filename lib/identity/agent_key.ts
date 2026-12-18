/**
 * Canonical agent identity primitives — the only place an agent key is branded.
 *
 * Namespace rule: AgentKey is a Login-first portal hierarchy key. It is not an
 * 11-character PaddedCustomerId (a customer write identifier) and not a Partner 118 id.
 * RawAgentId is the unnormalized AgentID text exactly as captured. Never use it as a Map key.
 */
import type { Brand } from "../brand.ts";

/** Canonical, trimmed, upper-cased, Login-first hierarchy key (agent-tree lookup key). */
export type AgentKey = Brand<string, "AgentKey">;

/** An agent key proven not to be a master/root account (safe for leaf-scoped operations). */
export type LeafAgentKey = Brand<string, "LeafAgentKey">;

/** Unnormalized AgentID as captured. Not a lookup key; normalize with agentKeyOf first. */
export type RawAgentId = Brand<string, "RawAgentId">;

export interface AgentKeyFields {
  readonly AgentID?: string | null | undefined;
  /** Agent login from wager/ticket rows. Takes precedence when present. */
  readonly AgentLogin?: string | null | undefined;
  /** Agent login from hierarchy rows. */
  readonly Login?: string | null | undefined;
  /** Legacy lowercase wire spelling still seen in some callers. */
  readonly agentID?: string | null | undefined;
}

/** A compile-time requirement that at least one identity field is present. */
export type AtLeastOneAgentIdentity =
  | (AgentKeyFields & { readonly AgentLogin: string })
  | (AgentKeyFields & { readonly Login: string })
  | (AgentKeyFields & { readonly AgentID: string })
  | (AgentKeyFields & { readonly agentID: string });

function nonBlank(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Canonical AgentKey: trim + uppercase, with precedence AgentLogin > Login > AgentID.
 * AgentLogin is checked first because a wager row's `Login` is the customer login.
 * Throws when none of AgentID | AgentLogin | Login supplies a non-blank value —
 * silently returning an empty AgentKey is how joins become unattributed.
 */
export function agentKeyOf(row: AgentKeyFields): AgentKey {
  const raw =
    nonBlank(row.AgentLogin) ??
    nonBlank(row.Login) ??
    nonBlank(row.AgentID) ??
    nonBlank(row.agentID);
  if (raw === undefined) {
    throw new TypeError(
      "agentKeyOf: at least one of AgentID | AgentLogin | Login is required",
    );
  }
  return raw.trim().toUpperCase() as AgentKey;
}

/** Non-throwing boundary variant for genuinely optional join inputs. */
export function tryAgentKeyOf(row: AgentKeyFields): AgentKey | null {
  try {
    return agentKeyOf(row as AtLeastOneAgentIdentity);
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/**
 * Agent key for a *wager* row. Deliberately excludes `Login`: on wager and
 * pending rows Login is the customer, not the agent. Precedence is
 * AgentLogin > AgentID > agentID, matching the ranking accumulator.
 */
function agentFieldString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  // Wire variants occasionally carry numeric agent ids; coerce finite
  // numbers instead of silently dropping the row's agent.
  return typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : undefined;
}

export function wagerAgentKeyOf(row: {
  readonly AgentID?: unknown;
  readonly AgentLogin?: unknown;
  readonly agentId?: unknown;
  /** Accepted so whole wager rows pass structurally; deliberately ignored. */
  readonly Login?: unknown;
}): AgentKey | null {
  return tryAgentKeyOf({
    AgentLogin: agentFieldString(row.AgentLogin),
    AgentID: agentFieldString(row.AgentID),
    agentID: agentFieldString(row.agentId),
  });
}

export function rawAgentIdOf(value: unknown): RawAgentId | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  return raw === "" ? null : (raw as RawAgentId);
}

/** Master/root accounts are not valid leaf scope; BILLY666 is the book-level master. */
export const DEFAULT_MASTER_ROOT_KEYS: ReadonlySet<AgentKey> = new Set([
  "BILLY666" as AgentKey,
]);

export class LeafAgentKeyError extends Error {
  readonly key: AgentKey;
  constructor(key: AgentKey) {
    super(`agentKey ${String(key)} is a master/root account, not a leaf agent`);
    this.name = "LeafAgentKeyError";
    this.key = key;
  }
}

/**
 * Brand a leaf-scoped agent key. Rejects known master root accounts (BILLY666) and
 * any roots the caller supplies from the live hierarchy. Callers with a loaded tree
 * should pass `new Set([...tree.roots, ...DEFAULT_MASTER_ROOT_KEYS])`.
 */
export function leafAgentKeyOf(
  key: AgentKey,
  masterRoots: ReadonlySet<AgentKey> = DEFAULT_MASTER_ROOT_KEYS,
): LeafAgentKey {
  if (key === ("" as AgentKey) || masterRoots.has(key)) {
    throw new LeafAgentKeyError(key);
  }
  return key as unknown as LeafAgentKey;
}
