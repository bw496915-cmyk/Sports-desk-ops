/**
 * @file tests/deployment_lab_witness.test.ts
 * @description Exhaustive Kleene K3 and proof-carrying witness tests.
 */

import { describe, expect, test } from "bun:test";

import {
  actionFromWitness,
  deployAllowedWitness,
  formatWitness,
  k3And,
  k3Not,
  k3Or,
  pruneNonTrue,
  type TriVal,
  type Witness,
} from "../lib/deployment_lab/witness.ts";

const VALUES: readonly TriVal[] = [1, 0, -1];

function leaf(id: string, value: TriVal): Witness {
  return { id, value, reason: `leaf_${value}` };
}

function minTri(values: readonly TriVal[]): TriVal {
  let result: TriVal = 1;
  for (const value of values) if (value < result) result = value;
  return result;
}

function maxTri(values: readonly TriVal[]): TriVal {
  let result: TriVal = -1;
  for (const value of values) if (value > result) result = value;
  return result;
}

function actionsFor(values: readonly TriVal[]): string {
  return values
    .map((value) => actionFromWitness(leaf("x", value), false))
    .join(",");
}

describe("Kleene K3 truth tables", () => {
  test("k3And is min and empty AND is UNKNOWN", () => {
    expect(k3And("empty", []).value).toBe(0);
    for (const a of VALUES) {
      for (const b of VALUES) {
        for (const c of VALUES) {
          const result = k3And("and", [
            leaf("a", a),
            leaf("b", b),
            leaf("c", c),
          ]);
          const expected = minTri([a, b, c]);
          expect(result.value).toBe(expected);
          expect(result.reason).toBe(
            expected === 1
              ? "all_true"
              : expected === -1
                ? "child_false"
                : "child_unknown",
          );
        }
      }
    }
  });

  test("k3Or is max and empty OR is FALSE", () => {
    expect(k3Or("empty", []).value).toBe(-1);
    for (const a of VALUES) {
      for (const b of VALUES) {
        for (const c of VALUES) {
          const result = k3Or("or", [leaf("a", a), leaf("b", b), leaf("c", c)]);
          const expected = maxTri([a, b, c]);
          expect(result.value).toBe(expected);
          expect(result.reason).toBe(
            expected === 1
              ? "child_true"
              : expected === 0
                ? "child_unknown"
                : "all_false",
          );
        }
      }
    }
  });

  test("k3Not is strong negation", () => {
    for (const value of VALUES) {
      const result = k3Not("not", leaf("a", value));
      expect(result.value).toBe((value === 0 ? 0 : -value) as TriVal);
    }
  });

  test("empty OR cannot be inverted into true by k3Not", () => {
    const emptyOr = k3Or("empty_or", []);
    expect(emptyOr.value).toBe(-1);
    const inverted = k3Not("not_empty_or", emptyOr);
    expect(inverted.value).toBe(0);
    expect(inverted.reason).toBe("empty_disjunction_not_negatable");
    expect(deployAllowedWitness([]).value).toBe(0);
  });

  test("only TRUE authorizes and FALSE/UNKNOWN route differently", () => {
    expect(actionsFor([1, 0, -1])).toBe(
      "PROCEED,INVESTIGATE_VISIBILITY,HOLD_AND_RESOLVE",
    );
    const root = deployAllowedWitness([leaf("a", 1), leaf("b", 0)]);
    expect(root.value).toBe(0);
    expect(actionFromWitness(root, false)).toBe("INVESTIGATE_VISIBILITY");
    expect(actionFromWitness(root, true)).toBe("QUARANTINED_FLAPPING");
  });
});

describe("witness rendering", () => {
  test("pruneNonTrue removes true subtrees and keeps all evidence on failures", () => {
    const root = k3And("deploy_allowed", [
      leaf("ok", 1),
      k3Or("delivery", [leaf("bad", -1), leaf("unknown", 0)]),
    ]);
    expect(root.value).toBe(0);
    const pruned = pruneNonTrue(root);
    expect(pruned?.children).toHaveLength(1);
    expect(pruned?.children?.[0]?.id).toBe("delivery");
    expect(pruned?.children?.[0]?.children).toHaveLength(2);
    expect(pruneNonTrue(leaf("ok", 1))).toBeNull();
    expect(formatWitness(root)).toContain("deploy_allowed=UNKNOWN");
  });

  test("render and prune never mutate the audit witness", () => {
    const root = k3And("deploy_allowed", [
      leaf("ok", 1),
      k3Or("delivery", [leaf("bad", -1), leaf("unknown", 0)]),
    ]);
    const snapshot = structuredClone(root);
    const rendered = formatWitness(root);
    expect(rendered.length).toBeGreaterThan(0);
    expect(root).toEqual(snapshot);
    pruneNonTrue(root);
    expect(root).toEqual(snapshot);
  });
});
