/**
 * @file lib/deployment_lab/witness.ts
 * @description Kleene K3 proof-carrying witnesses. Only TRUE authorizes; FALSE and UNKNOWN
 * both block but route to different operator actions.
 */

import type { ProofKeyId, ProofReleaseId } from "./ids.ts";

export type TriVal = 1 | 0 | -1; // 1 = TRUE, 0 = UNKNOWN, -1 = FALSE

export type OperatorAction =
  | "PROCEED"
  | "HOLD_AND_RESOLVE" // at least one FALSE
  | "INVESTIGATE_VISIBILITY" // no FALSE, at least one UNKNOWN
  | "QUARANTINED_FLAPPING";

export type WitnessSurface = "worker" | "durable-object" | "daemon" | "pages";

export type SignatureResult =
  | "VALID"
  | "INVALID"
  | "REVOKED"
  | "EXPIRED_KEY"
  | "WRONG_SCOPE"
  | "UNKNOWN_KEY"
  | "UNAVAILABLE";

export interface LeafVerification {
  readonly surface: WitnessSurface;
  readonly nonceHex?: string;
  readonly keyId?: ProofKeyId;
  readonly signatureResult: SignatureResult;
  readonly releaseId?: ProofReleaseId;
  readonly artifactSha256?: string;
  readonly attestationRef?: string;
}

export interface Witness {
  readonly id: string;
  readonly value: TriVal;
  readonly reason: string;
  readonly nodeHash?: string;
  readonly verification?: LeafVerification;
  readonly children?: readonly Witness[];
}

function withChildren(
  base: Omit<Witness, "children">,
  children: readonly Witness[],
): Witness {
  return children.length === 0 ? base : { ...base, children };
}

export const k3Not = (id: string, child: Witness): Witness => {
  if (child.reason === "empty_or_is_false") {
    return {
      id,
      value: 0,
      reason: "empty_disjunction_not_negatable",
      children: [child],
    };
  }
  return {
    id,
    value: (child.value === 0 ? 0 : -child.value) as TriVal,
    reason:
      child.value === 0
        ? "unknown_propagated"
        : child.value === 1
          ? "negated_true"
          : "negated_false",
    children: [child],
  };
};

export const k3And = (id: string, children: readonly Witness[]): Witness => {
  if (children.length === 0) {
    return { id, value: 0, reason: "empty_and_is_unknown", children: [] };
  }
  let value: TriVal = 1;
  for (const child of children) if (child.value < value) value = child.value;
  return withChildren(
    {
      id,
      value,
      reason:
        value === 1
          ? "all_true"
          : value === -1
            ? "child_false"
            : "child_unknown",
    },
    children,
  );
};

export const k3Or = (id: string, children: readonly Witness[]): Witness => {
  if (children.length === 0) {
    return { id, value: -1, reason: "empty_or_is_false", children: [] };
  }
  let value: TriVal = -1;
  for (const child of children) if (child.value > value) value = child.value;
  return withChildren(
    {
      id,
      value,
      reason:
        value === 1
          ? "child_true"
          : value === 0
            ? "child_unknown"
            : "all_false",
    },
    children,
  );
};

export const actionFromWitness = (
  root: Witness,
  quarantined: boolean,
): OperatorAction => {
  if (quarantined) return "QUARANTINED_FLAPPING";
  if (root.value === 1) return "PROCEED";
  return root.value === -1 ? "HOLD_AND_RESOLVE" : "INVESTIGATE_VISIBILITY";
};

/** Prune TRUE subtrees for rendering only; the full tree stays in the audit log. */
export const pruneNonTrue = (w: Witness): Witness | null => {
  if (w.value === 1) return null;
  const failing = w.children
    ?.map(pruneNonTrue)
    .filter((child): child is Witness => child !== null);
  const base: Omit<Witness, "children"> = {
    id: w.id,
    value: w.value,
    reason: w.reason,
    ...(w.nodeHash === undefined ? {} : { nodeHash: w.nodeHash }),
    ...(w.verification === undefined ? {} : { verification: w.verification }),
  };
  return failing === undefined || failing.length === 0
    ? base
    : { ...base, children: failing };
};

export const deployAllowedWitness = (children: readonly Witness[]): Witness =>
  k3And("deploy_allowed", children);

export function formatWitness(w: Witness, depth = 0): string {
  const indent = "  ".repeat(depth);
  const leaf = w.verification;
  const verification =
    leaf === undefined
      ? ""
      : ` [${leaf.surface}/${leaf.signatureResult}${leaf.artifactSha256 === undefined ? "" : ` sha256:${leaf.artifactSha256}`}]`;
  const lines = [
    `${indent}${w.id}=${w.value === 1 ? "TRUE" : w.value === 0 ? "UNKNOWN" : "FALSE"} (${w.reason})${verification}`,
  ];
  for (const child of w.children ?? [])
    lines.push(formatWitness(child, depth + 1));
  return lines.join("\n");
}
