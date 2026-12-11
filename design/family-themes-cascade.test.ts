/**
 * Regression: `color-scheme` on the root element resolves by specificity alone, never by
 * stylesheet order, across the desk's dark default, `light`, `high-contrast` and the family
 * themes. A tiny cascade model (selector match + specificity + source order) runs over the real
 * stylesheets in every load order; any equal-specificity tie with different values fails.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { exportThemesCss } from "./family-themes.ts";

const ROOT = join(import.meta.dir, "..");

interface Rule {
  readonly selectors: readonly string[];
  readonly colorScheme: string | null;
  readonly conditional: boolean;
}

type Specificity = readonly [number, number, number];

/** Top-level and `@media`-nested rules; comments stripped. */
function parseRules(css: string): Rule[] {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  const atStack: boolean[] = [];
  let prelude = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") {
      const head = prelude.trim();
      prelude = "";
      if (head.startsWith("@")) {
        atStack.push(true);
        continue;
      }
      const end = src.indexOf("}", i);
      const body = src.slice(i + 1, end);
      const match = /(?:^|;)\s*color-scheme\s*:\s*([^;]+)/.exec(body);
      rules.push({
        selectors: head.split(",").map((s) => s.trim()),
        colorScheme: match ? match[1]!.trim() : null,
        conditional: atStack.length > 0,
      });
      i = end;
    } else if (ch === "}") {
      atStack.pop();
      prelude = "";
    } else if (ch === ";" && prelude.trim().startsWith("@")) {
      prelude = "";
    } else {
      prelude += ch;
    }
  }
  return rules;
}

/** Split a compound selector into simple selectors; fails closed on anything unmodelled. */
function simpleSelectors(selector: string): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < selector.length) {
    const rest = selector.slice(i);
    const attr = /^\[[a-z-]+(?:\^?="[^"]*")?\]/.exec(rest);
    const root = /^:root/.exec(rest);
    const fn = /^:(not|where|is)\(/.exec(rest);
    if (attr) {
      parts.push(attr[0]);
      i += attr[0].length;
    } else if (fn) {
      let depth = 1;
      let j = fn[0].length;
      while (depth > 0 && j < rest.length) {
        if (rest[j] === "(") depth++;
        if (rest[j] === ")") depth--;
        j++;
      }
      parts.push(rest.slice(0, j));
      i += j;
    } else if (root) {
      parts.push(":root");
      i += 5;
    } else {
      throw new Error(`unmodelled selector syntax in '${selector}'`);
    }
  }
  return parts;
}

function inner(simple: string): string[] {
  return simple
    .slice(simple.indexOf("(") + 1, -1)
    .split(",")
    .map((s) => s.trim());
}

function specificity(selector: string): Specificity {
  let b = 0;
  for (const simple of simpleSelectors(selector)) {
    if (simple.startsWith(":where(")) continue;
    if (simple.startsWith(":not(") || simple.startsWith(":is(")) {
      b += Math.max(...inner(simple).map((s) => specificity(s)[1]));
    } else {
      b += 1;
    }
  }
  return [0, b, 0];
}

/** Does `selector` match the root element carrying `dataTheme` (or no attribute)? */
function matchesRoot(selector: string, dataTheme: string | null): boolean {
  return simpleSelectors(selector).every((simple) => {
    if (simple === ":root") return true;
    if (simple.startsWith(":not(")) {
      return !inner(simple).some((s) => matchesRoot(s, dataTheme));
    }
    if (simple.startsWith(":where(") || simple.startsWith(":is(")) {
      return inner(simple).some((s) => matchesRoot(s, dataTheme));
    }
    const attr = /^\[([a-z-]+)(?:(\^?)="([^"]*)")?\]$/.exec(simple)!;
    if (attr[1] !== "data-theme" || dataTheme === null) return false;
    if (attr[3] === undefined) return true;
    return attr[2] === "^"
      ? dataTheme.startsWith(attr[3])
      : dataTheme === attr[3];
  });
}

function compare(a: Specificity, b: Specificity): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

interface Resolution {
  readonly value: string | null;
  /** Equal-top-specificity candidates with different values: source order would decide. */
  readonly collision: boolean;
}

function resolveColorScheme(
  rules: readonly Rule[],
  dataTheme: string | null,
): Resolution {
  const candidates: { spec: Specificity; value: string; order: number }[] = [];
  rules.forEach((rule, order) => {
    if (rule.colorScheme === null || rule.conditional) return;
    const matching = rule.selectors.filter((s) => matchesRoot(s, dataTheme));
    if (matching.length === 0) return;
    const spec = matching
      .map(specificity)
      .reduce((x, y) => (compare(x, y) >= 0 ? x : y));
    candidates.push({ spec, value: rule.colorScheme, order });
  });
  if (candidates.length === 0) return { value: null, collision: false };
  candidates.sort((x, y) => compare(x.spec, y.spec) || x.order - y.order);
  const top = candidates.at(-1)!;
  const tied = candidates.filter((c) => compare(c.spec, top.spec) === 0);
  return {
    value: top.value,
    collision: new Set(tied.map((c) => c.value)).size > 1,
  };
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

const SHEETS = {
  "src/dashboard/tokens.generated.css": await Bun.file(
    join(ROOT, "src/dashboard/tokens.generated.css"),
  ).text(),
  "packages/ui/src/desk.css": await Bun.file(
    join(ROOT, "packages/ui/src/desk.css"),
  ).text(),
  "exportThemesCss()": exportThemesCss(),
};

const EXPECTED: ReadonlyArray<readonly [string | null, string]> = [
  [null, "dark"],
  ["light", "light"],
  ["high-contrast", "dark"],
  ["family-light", "light"],
  ["family-dark", "dark"],
  ["family-auto", "light dark"],
];

describe("root color-scheme cascade", () => {
  const orders = permutations(Object.keys(SHEETS) as (keyof typeof SHEETS)[]);

  test("the model covers all six sheet orders", () => {
    expect(orders).toHaveLength(6);
  });

  test("family themes declare color-scheme only outside @media", () => {
    const rules = parseRules(SHEETS["exportThemesCss()"]);
    expect(rules.filter((r) => r.conditional && r.colorScheme)).toEqual([]);
    expect(rules.filter((r) => r.colorScheme !== null)).toHaveLength(3);
  });

  test.each(EXPECTED)(
    "data-theme=%p resolves color-scheme %p in every stylesheet order, with no tie",
    (dataTheme, expected) => {
      for (const order of orders) {
        const rules = order.flatMap((name) => parseRules(SHEETS[name]));
        expect({ order, ...resolveColorScheme(rules, dataTheme) }).toEqual({
          order,
          value: expected,
          collision: false,
        });
      }
    },
  );

  test("the model detects the pre-fix clash (guard at 0,2,0 ties light/high-contrast)", () => {
    const legacy = parseRules(
      ':root:not([data-theme^="family-"]),\n[data-theme="family-auto"] {\n  color-scheme: light dark;\n}\n',
    );
    const desk = parseRules(
      SHEETS["src/dashboard/tokens.generated.css"],
    ).concat(parseRules(SHEETS["packages/ui/src/desk.css"]));
    expect(specificity(':root:not([data-theme^="family-"])')).toEqual([
      0, 2, 0,
    ]);
    expect(specificity(':where(:root:not([data-theme^="family-"]))')).toEqual([
      0, 0, 0,
    ]);
    for (const dataTheme of ["light", "high-contrast"]) {
      expect(
        resolveColorScheme([...desk, ...legacy], dataTheme).collision,
      ).toBe(true);
    }
  });
});
