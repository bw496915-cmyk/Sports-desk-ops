import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Vendored verbatim from oven-sh/bun@9749a87 test/js/bun/resolve/toml
// (git blob hashes verified against upstream; see fixtures/bun-toml-upstream).
import fixtureToml from "./fixtures/bun-resolve-upstream/resolve/toml/toml-fixture.toml";
import fixtureTomlTxt from "./fixtures/bun-resolve-upstream/resolve/toml/toml-fixture.toml.txt" with { type: "toml" };
import emptyToml from "./fixtures/bun-resolve-upstream/resolve/toml/toml-empty.toml";

// FORCE_COLOR (set by verify:fast) colorizes spawned console.log output;
// spawn subprocesses clean so exact-stdout assertions hold.
const cleanEnv: Record<string, string | undefined> = { ...process.env };
delete cleanEnv.FORCE_COLOR;
delete cleanEnv.CLICOLOR_FORCE;

type ParseResult<T = unknown> =
  { ok: true; value: T } | { ok: false; error: Error };

const tryParse = <T = unknown>(src: string): ParseResult<T> => {
  try {
    return { ok: true, value: Bun.TOML.parse(src) as T };
  } catch (error) {
    return { ok: false, error: error as Error };
  }
};

const acceptsAs = (src: string, expected: unknown): boolean => {
  const result = tryParse(src);
  return result.ok && Bun.deepEquals(result.value, expected);
};

const TOML11 = {
  multilineInline: acceptsAs("x = {\n a = 1\n}", { x: { a: 1 } }),
  multilineNested: acceptsAs("x = {\n a = {\n b = 1\n }\n}", {
    x: { a: { b: 1 } },
  }),
  multilineBlankLines: acceptsAs("x = {\n\n a = 1 \n\n}", {
    x: { a: 1 },
  }),
  multilineLeadingNl: acceptsAs("x = {\n a = 1 }", { x: { a: 1 } }),
  multilineTrailingNl: acceptsAs("x = { a = 1 \n}", { x: { a: 1 } }),
  inlineTrailing: acceptsAs("x = { a = 1, }", { x: { a: 1 } }),
  inlineTrailingNested: acceptsAs("x = { a = { b = 1, }, }", {
    x: { a: { b: 1 } },
  }),
  inlineTableCommentsRejected: !tryParse("x = {\n a = 1, # no\n}").ok,
  escapeEsc: acceptsAs('x = "\\e"', { x: "\x1b" }),
  escapeHex: acceptsAs('x = "\\x41\\x42"', { x: "AB" }),
  escapeHexLower: acceptsAs('x = "\\x7f"', { x: "\x7f" }),
  escapeHexRejectHigh: !tryParse('x = "\\x80"').ok,
  escapeHexRejectShort: !tryParse('x = "\\x4"').ok,
  timeNoSeconds: tryParse("x = 07:32").ok,
  timeNoSecondsEq: (() => {
    const a = tryParse<{ x: unknown }>("x = 07:32");
    const b = tryParse<{ x: unknown }>("x = 07:32:00");
    return a.ok && b.ok && Bun.deepEquals(a.value, b.value);
  })(),
  offsetNoSeconds: tryParse("x = 1979-05-27T07:32Z").ok,
  localDtNoSeconds: tryParse("x = 1979-05-27T07:32").ok,
  unicodeBareKey: acceptsAs("café = 1", { café: 1 }),
  unicodeBareKeyDot: acceptsAs("α.β = 1", { α: { β: 1 } }),
} as const;

const stringify = (value: unknown): string => Bun.TOML.stringify(value) ?? "";
const rt = (value: unknown) => Bun.TOML.parse(stringify(value));

describe("TOML 1.1 — multi-line inline table nuances", () => {
  test("nested multi-line inline tables", () => {
    const src = `
a = {
  b = {
    c = 1,
    d = 2,
  },
}
`;
    expect(Bun.TOML.parse(src)).toEqual({ a: { b: { c: 1, d: 2 } } });
  });

  test("blank lines allowed inside braces", () => {
    expect(Bun.TOML.parse("x = {\n\n a = 1, \n\n b = 2\n}")).toEqual({
      x: { a: 1, b: 2 },
    });
  });

  test("newline immediately after `{`", () => {
    expect(Bun.TOML.parse("x = {\n a = 1 }")).toEqual({ x: { a: 1 } });
  });

  test("newline immediately before `}`", () => {
    expect(Bun.TOML.parse("x = { a = 1 \n}")).toEqual({ x: { a: 1 } });
  });

  test("inline table can hold a multi-line array value", () => {
    const src = `
x = {
  arr = [
    1,
    2,
    3,
  ],
}
`;
    expect(Bun.TOML.parse(src)).toEqual({ x: { arr: [1, 2, 3] } });
  });

  test("inline table cannot be reopened after definition", () => {
    expect(() => Bun.TOML.parse("t = { a = 1 }\nt.b = 2")).toThrow();
  });

  // Pinned 1.4.5 divergence: comments inside multi-line inline tables are
  // accepted (flag inlineTableCommentsRejected stays false in the reporter).
  test("comments inside multi-line inline tables are accepted on this pin", () => {
    expect(Bun.TOML.parse("x = {\n a = 1, # no\n}")).toEqual({
      x: { a: 1 },
    });
  });

  test("duplicate keys inside inline table rejected", () => {
    expect(() => Bun.TOML.parse("x = {\n a = 1,\n a = 2\n}")).toThrow();
  });

  test("array-of-tables headers still not allowed in inline table", () => {
    expect(() => Bun.TOML.parse("x = {\n [[y]]\n}")).toThrow();
  });
});

describe("TOML 1.1 — escape sequence nuances", () => {
  test("\\e adjacent to other escapes", () => {
    const out = Bun.TOML.parse('s = "\\e\\t\\e"') as { s: string };
    expect(out.s).toBe("\x1b\t\x1b");
  });

  test("\\e in multi-line basic string", () => {
    const out = Bun.TOML.parse('s = """\\e[1mhi"""') as { s: string };
    expect(out.s).toBe("\x1b[1mhi");
  });

  test("\\E (uppercase) is invalid", () => {
    expect(() => Bun.TOML.parse('s = "\\E"')).toThrow();
  });

  test("\\xHH boundary values", () => {
    const out = Bun.TOML.parse('s = "\\x00\\x7f"') as { s: string };
    expect(out.s).toBe("\x00\x7f");
  });

  test("\\xHH case-insensitive digits", () => {
    const out = Bun.TOML.parse('s = "\\xAB\\xcd"') as { s: string };
    expect(out.s).toBe("\u00ab\u00cd");
  });

  // Pinned 1.4.5 divergence: \xHH above 0x7F is accepted as Latin-1.
  test("pinned: \\x80+ accepted as Latin-1 codepoints on 1.4.5", () => {
    const out = Bun.TOML.parse('s = "\\x80\\xff"') as { s: string };
    expect(out.s).toBe("\u0080\u00ff");
  });

  test("\\x requires exactly two hex digits", () => {
    expect(() => Bun.TOML.parse('s = "\\x4"')).toThrow();
    expect(() => Bun.TOML.parse('s = "\\x"')).toThrow();
  });

  test("1.0 escapes preserved alongside 1.1", () => {
    const out = Bun.TOML.parse('s = "a\\tb\\u00e9\\U0001F600"') as {
      s: string;
    };
    expect(out.s).toBe("a\tb\u00e9\u{1F600}");
  });

  test("escapes not honored in literal strings", () => {
    const out = Bun.TOML.parse("s = '\\x41\\e'") as { s: string };
    expect(out.s).toBe("\\x41\\e");
  });
});

describe("TOML 1.1 — optional seconds across datetime forms", () => {
  test("local time 07:32 equals 07:32:00", () => {
    const a = Bun.TOML.parse("t = 07:32") as { t: unknown };
    const b = Bun.TOML.parse("t = 07:32:00") as { t: unknown };
    expect(Object.prototype.toString.call(a.t)).toBe(
      "[object Temporal.PlainTime]",
    );
    expect(a.t).toEqual(b.t);
  });

  test("offset datetime without seconds normalizes to Instant", () => {
    const out = Bun.TOML.parse("d = 1979-05-27T07:32Z") as { d: unknown };
    expect(Object.prototype.toString.call(out.d)).toBe(
      "[object Temporal.Instant]",
    );
    expect(String(out.d)).toBe("1979-05-27T07:32:00Z");
  });

  test("positive offset without seconds", () => {
    const out = Bun.TOML.parse("d = 1979-05-27T07:32+02:00") as {
      d: unknown;
    };
    expect(String(out.d)).toBe("1979-05-27T05:32:00Z");
  });

  test("local datetime without seconds parses", () => {
    const out = Bun.TOML.parse("d = 1979-05-27T07:32") as { d: unknown };
    expect(Object.prototype.toString.call(out.d)).toBe(
      "[object Temporal.PlainDateTime]",
    );
  });

  test("fractional seconds still work", () => {
    const out = Bun.TOML.parse("d = 1979-05-27T07:32:00.999Z") as {
      d: unknown;
    };
    expect(String(out.d)).toBe("1979-05-27T07:32:00.999Z");
  });

  test("local date-only unaffected", () => {
    const out = Bun.TOML.parse("d = 1979-05-27") as { d: unknown };
    expect(Object.prototype.toString.call(out.d)).toBe(
      "[object Temporal.PlainDate]",
    );
    expect(String(out.d)).toBe("1979-05-27");
  });

  test("07:32:00:00 (extra field) rejected", () => {
    expect(() => Bun.TOML.parse("t = 07:32:00:00")).toThrow();
  });
});

describe("type matrix — every TOML type inside one [[row]]", () => {
  test("all scalar forms", () => {
    const src = `
[[row]]
dec   = -42
pos   = +17
hex   = 0xDEAD_beef
oct   = 0o755
bin   = 0b1101
und   = 1_000_000
flt   = 6.626e-34
pinf  = +inf
ninf  = -inf
nanv  = nan
tru   = true
fals  = false
basic = "a\\tb\\u00e9"
lit   = 'raw\\n'
`;
    const r = (Bun.TOML.parse(src) as { row: Record<string, unknown>[] })
      .row[0]!;
    expect(r.dec).toBe(-42);
    expect(r.pos).toBe(17);
    expect(r.hex).toBe(0xdeadbeef);
    expect(r.oct).toBe(0o755);
    expect(r.bin).toBe(0b1101);
    expect(r.und).toBe(1_000_000);
    expect(r.flt).toBeCloseTo(6.626e-34);
    expect(r.pinf).toBe(Infinity);
    expect(r.ninf).toBe(-Infinity);
    expect(r.nanv).toBeNaN();
    expect(r.tru).toBe(true);
    expect(r.fals).toBe(false);
    expect(r.basic).toBe("a\tb\u00e9");
    expect(r.lit).toBe("raw\\n");
  });

  test("all datetime forms", () => {
    const src = `
[[row]]
offset   = 1979-05-27T07:32:00Z
offset2  = 1979-05-27T07:32:00-07:00
localdt  = 1979-05-27T07:32:00
locald   = 1979-05-27
localt   = 07:32:00
`;
    const r = (Bun.TOML.parse(src) as { row: Record<string, unknown>[] })
      .row[0]!;
    expect(Object.prototype.toString.call(r.offset)).toBe(
      "[object Temporal.Instant]",
    );
    expect(Object.prototype.toString.call(r.offset2)).toBe(
      "[object Temporal.Instant]",
    );
    expect(Object.prototype.toString.call(r.localdt)).toBe(
      "[object Temporal.PlainDateTime]",
    );
    expect(Object.prototype.toString.call(r.locald)).toBe(
      "[object Temporal.PlainDate]",
    );
    expect(Object.prototype.toString.call(r.localt)).toBe(
      "[object Temporal.PlainTime]",
    );
  });

  test("compound types inside an element", () => {
    const src = `
[[row]]
arr   = [1, "two", true, 1979-05-27]
tbl   = { a = 1, b = { c = 2 } }
arr2  = [{ x = 1 }, { x = 2 }]
`;
    const row = (Bun.TOML.parse(src) as { row: Record<string, unknown>[] })
      .row[0]!;
    const arr = row.arr as unknown[];
    expect(arr.slice(0, 3)).toEqual([1, "two", true]);
    expect(Object.prototype.toString.call(arr[3])).toBe(
      "[object Temporal.PlainDate]",
    );
    expect(row.tbl).toEqual({ a: 1, b: { c: 2 } });
    expect(row.arr2).toEqual([{ x: 1 }, { x: 2 }]);
  });
});

describe("arrays of tables — edge cases", () => {
  test("[[a.b]] where b was already a value (not table) → error", () => {
    expect(() => Bun.TOML.parse("a = { b = 1 }\n[[a.b]]")).toThrow();
  });

  test("[[a]] then a = [] assigns a nested key on the element", () => {
    expect(Bun.TOML.parse("[[a]]\na = []")).toEqual({ a: [{ a: [] }] });
  });

  test("[a.b] then [[a.b]] → error (table → array)", () => {
    expect(() => Bun.TOML.parse("[[a]]\n[a.b]\n[[a.b]]")).toThrow();
  });

  test("empty sub-table under empty element", () => {
    expect(Bun.TOML.parse("[[a]]\n[a.b]\n")).toEqual({ a: [{ b: {} }] });
  });

  test("element order preserved across header interleaving", () => {
    const out = Bun.TOML.parse(`
[[x]]
i = 1
[[x]]
i = 2
[[x]]
i = 3
`) as { x: { i: number }[] };
    expect(out.x.map((entry) => entry.i)).toEqual([1, 2, 3]);
  });

  test("header whitespace normalization", () => {
    expect(Bun.TOML.parse("[[ a ]]\nx = 1")).toEqual({ a: [{ x: 1 }] });
    expect(Bun.TOML.parse("[[a]]\n\tx=1")).toEqual({ a: [{ x: 1 }] });
    expect(() => Bun.TOML.parse("[[a]]\tx=1")).toThrow();
    expect(() => Bun.TOML.parse("[ [a] ]")).toThrow();
  });

  test("trailing comment on header", () => {
    expect(
      Bun.TOML.parse("[[a]] # first element\nx = 1\n[[a]] # second\nx = 2\n"),
    ).toEqual({ a: [{ x: 1 }, { x: 2 }] });
  });

  test("malformed headers rejected", () => {
    for (const bad of ["[[a", "[[a]", "[[]]", "[[a]]]", "[[a b]]"]) {
      expect(() => Bun.TOML.parse(bad), bad).toThrow();
    }
    expect(Bun.TOML.parse('[[ "" ]]\n')).toEqual({ "": [{}] });
  });

  test("dotted key inside element cannot reopen later", () => {
    expect(() =>
      Bun.TOML.parse("[[a]]\nmeta.x = 1\n[[a.meta]]\ny = 2\n"),
    ).toThrow();
  });

  test("array of tables + implicit intermediate tables", () => {
    expect(
      Bun.TOML.parse("[[a.b]]\nx = 1\n\n[[a.b]]\nx = 2\n\n[a]\ny = 3\n"),
    ).toEqual({ a: { b: [{ x: 1 }, { x: 2 }], y: 3 } });
  });

  test("named subtable after array element attaches to most recent", () => {
    expect(
      Bun.TOML.parse(
        '[[a]]\nn = 1\n\n[a.sub]\nk = "first"\n\n[[a]]\nn = 2\n\n[a.sub]\nk = "second"\n',
      ),
    ).toEqual({
      a: [
        { n: 1, sub: { k: "first" } },
        { n: 2, sub: { k: "second" } },
      ],
    });
  });
});

describe("prototype pollution safety", () => {
  test("__proto__ as root key doesn't pollute Object.prototype", () => {
    Bun.TOML.parse('__proto__ = "polluted"');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(
      (Object.prototype as Record<string, unknown>).polluted,
    ).toBeUndefined();
  });

  test("__proto__ inside array-of-tables element", () => {
    const out = Bun.TOML.parse('[[a]]\n__proto__ = "p"') as {
      a: Record<string, unknown>[];
    };
    expect(({} as Record<string, unknown>).p).toBeUndefined();
    expect(out.a[0]).toBeDefined();
  });

  test("constructor key doesn't break Object", () => {
    Bun.TOML.parse('constructor = "c"');
    expect(({} as Record<string, unknown>).c).toBeUndefined();
    expect(({} as Record<string, unknown>).constructor).toBe(Object);
  });

  test("nested dotted __proto__ path", () => {
    try {
      Bun.TOML.parse('a.__proto__.polluted = "x"');
    } catch {
      // reject is acceptable
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("robustness", () => {
  test("empty input", () => {
    expect(Bun.TOML.parse("")).toEqual({});
  });

  test("only comments", () => {
    expect(Bun.TOML.parse("# one\n# two\n")).toEqual({});
  });

  test("UTF-8 BOM parses cleanly or rejects clearly", () => {
    const result = tryParse("\uFEFF" + "x = 1");
    if (result.ok) expect(result.value).toEqual({ x: 1 });
    else expect(result.error).toBeInstanceOf(Error);
  });

  test("CRLF line endings", () => {
    expect(Bun.TOML.parse("[[a]]\r\nx = 1\r\n[[a]]\r\nx = 2\r\n")).toEqual({
      a: [{ x: 1 }, { x: 2 }],
    });
  });

  test("mixed CRLF + LF", () => {
    expect(Bun.TOML.parse("[[a]]\nx = 1\r\n[[a]]\r\nx = 2\n")).toEqual({
      a: [{ x: 1 }, { x: 2 }],
    });
  });

  test("large array of tables (1000 elements)", () => {
    const src = Array.from(
      { length: 1000 },
      (_, index) => `[[a]]\ni = ${index}`,
    ).join("\n");
    const out = Bun.TOML.parse(src) as { a: { i: number }[] };
    expect(out.a).toHaveLength(1000);
    expect(out.a[0]!.i).toBe(0);
    expect(out.a[999]!.i).toBe(999);
  });

  test("deeply nested tables (depth 20)", () => {
    const path = Array.from({ length: 20 }, () => "a");
    const headers = path
      .map(
        (_, index) =>
          `[${path.slice(0, index + 1).join(".")}]\nx${index} = ${index}`,
      )
      .join("\n");
    const out = Bun.TOML.parse(headers) as Record<string, unknown>;
    let current: Record<string, unknown> = out;
    for (let index = 0; index < 20; index++) {
      current = current.a as Record<string, unknown>;
    }
    expect(current.x19).toBe(19);
  });

  test("preserves key insertion order", () => {
    const out = Bun.TOML.parse("z = 1\na = 2\nm = 3") as Record<
      string,
      unknown
    >;
    expect(Object.keys(out)).toEqual(["z", "a", "m"]);
  });

  test("integer-like keys reordered by JS object semantics", () => {
    const out = Bun.TOML.parse("2 = 'b'\n1 = 'a'\nx = 'z'") as Record<
      string,
      unknown
    >;
    expect(Object.keys(out)).toEqual(["1", "2", "x"]);
  });

  test("parse does not mutate caller-provided input", () => {
    const src = 'x = "hello"';
    const snapshot = src.slice();
    Bun.TOML.parse(src);
    expect(src).toBe(snapshot);
  });
});

describe("Bun runtime integration", () => {
  let dir: string;
  const cfg = `
[[plugins]]
name = "alpha"
priority = 1

[[plugins]]
name = "beta"
priority = 2
`;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "toml-"));
    writeFileSync(join(dir, "cfg.toml"), cfg);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("Bun.file().text() feeds native parse", async () => {
    const out = Bun.TOML.parse(await Bun.file(join(dir, "cfg.toml")).text());
    expect(out).toEqual({
      plugins: [
        { name: "alpha", priority: 1 },
        { name: "beta", priority: 2 },
      ],
    });
  });

  test("dynamic import of .toml file", async () => {
    const mod = (await import(join(dir, "cfg.toml"))) as { default: unknown };
    expect(mod.default).toEqual({
      plugins: [
        { name: "alpha", priority: 1 },
        { name: "beta", priority: 2 },
      ],
    });
  });

  test("invalid TOML text rejects when parsed", async () => {
    const bad = join(dir, "bad.toml");
    writeFileSync(bad, "[[a\n");
    await expect(
      (async () => Bun.TOML.parse(await Bun.file(bad).text()))(),
    ).rejects.toThrow();
  });
});

describe("invariants", () => {
  test("stringify is deterministic", () => {
    const value = { a: [{ x: 1 }, { x: 2 }], b: "str", c: [1, 2, 3] };
    expect(stringify(value)).toBe(stringify(value));
  });

  test("stringify emits 1.0-compatible output", () => {
    const value = { a: [{ x: 1, y: { z: 2 } }, { x: 3 }] };
    const text = stringify(value);
    expect(text).not.toMatch(/\{\s*\n/);
    expect(text).not.toMatch(/,\s*\}/);
  });

  test("parse → stringify → parse is idempotent on arrays of tables", () => {
    const src = `
[[a]]
n = 1
[[a.b]]
k = 2
[[a]]
n = 2
`;
    const once = rt(Bun.TOML.parse(src));
    const twice = rt(once);
    expect(twice).toEqual(once);
  });

  test("stringify of empty array-of-tables: structural round-trip", () => {
    expect(rt({ x: [] })).toEqual({ x: [] });
  });

  test("array of inline tables → [[ ]] on stringify", () => {
    const value = { items: [{ a: 1 }, { a: 2 }] };
    const text = stringify(value);
    expect(text).toContain("[[items]]");
    expect(rt(value)).toEqual(value);
  });

  test("1.1 multi-line inline table normalizes via stringify", () => {
    const value = Bun.TOML.parse("x = {\n a = 1,\n b = 2,\n}");
    expect(rt(value)).toEqual(value);
  });

  test("1.1 hex escape survives round-trip", () => {
    const value = Bun.TOML.parse('s = "\\x41\\x42"');
    expect(rt(value)).toEqual(value);
  });
});

describe("upstream TOML import and crash cases", () => {
  let dir: string;
  const fixture = [
    'framework = "next"',
    'origin = "http://localhost:5000"',
    "inline.array = [1234, 4, 5, 6]",
    "",
    "[macros]",
    'react-relay = { "graphql" = "node_modules/bun-macro-relay/bun-macro-relay.tsx" }',
    "",
    "[install.scopes]",
    '"@mybigcompany2" = { "token" = "123456", "url" = "https://registry.mybigcompany.com" }',
    '"@mybigcompany3" = { "token" = "123456", "url" = "https://registry.mybigcompany.com", "three" = 4 }',
    "",
    '[install.scopes."@mybigcompany"]',
    'token = "123456"',
    'url = "https://registry.mybigcompany.com"',
    "",
    "[bundle.packages]",
    '"@emotion/react" = true',
    "",
    "[install.cache]",
    'dir = "C:\\\\Windows\\\\System32"',
    'dir2 = "C:\\\\Windows\\\\System32\\\\🏳️‍🌈"',
    "",
    "[[array]]",
    'entry_one = "one"',
    'entry_two = "two"',
    "",
    "[[array]]",
    'entry_one = "three"',
    "",
    "[[array.nested]]",
    'entry_one = "four"',
    "",
    "[dev]",
    "foo = 123",
    '"foo.bar" = "baz"',
    '"abba.baba" = "baba"',
    "dabba = -123",
    "doo = 123.456",
    "one.two.three = 4",
    "",
    "[dates]",
    "odt = 1979-05-27T00:32:00-07:00",
    "ldt = 1979-05-27T07:32:00",
    "ld = 1979-05-27",
    "lt = 07:32:00",
    "",
  ].join("\n");

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "toml-upstream-"));
    writeFileSync(join(dir, "fixture.toml"), fixture);
    writeFileSync(join(dir, "fixture.toml.txt"), fixture);
    writeFileSync(join(dir, "empty.toml"), "");
    writeFileSync(join(dir, "not.toml"), 'export const a = "demo";\n');
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function checkImported(input: Record<string, unknown>): void {
    const toml = input as {
      framework: unknown;
      origin: unknown;
      macros: Record<string, { graphql: unknown }>;
      install: {
        scopes: Record<string, { url: unknown; three: unknown }>;
        cache: { dir: unknown; dir2: unknown };
      };
      bundle: { packages: Record<string, unknown> };
      array: Array<{
        entry_one: unknown;
        entry_two?: unknown;
        nested?: Array<{ entry_one: unknown }>;
      }>;
      dev: Record<string, unknown> & {
        one: { two: { three: unknown } };
        dabba: unknown;
        doo: unknown;
      };
      inline: { array: unknown };
      dates: Record<string, unknown>;
    };
    expect(toml.framework).toBe("next");
    expect(toml.origin).toBe("http://localhost:5000");
    expect(toml.macros["react-relay"]!.graphql).toBe(
      "node_modules/bun-macro-relay/bun-macro-relay.tsx",
    );
    expect(toml.install.scopes["@mybigcompany"]!.url).toBe(
      "https://registry.mybigcompany.com",
    );
    expect(toml.install.scopes["@mybigcompany2"]!.url).toBe(
      "https://registry.mybigcompany.com",
    );
    expect(toml.install.scopes["@mybigcompany3"]!.three).toBe(4);
    expect(toml.bundle.packages["@emotion/react"]).toBe(true);
    expect(toml.array[0]!.entry_one).toBe("one");
    expect(toml.array[0]!.entry_two).toBe("two");
    expect(toml.array[1]!.entry_one).toBe("three");
    expect(toml.array[1]!.entry_two).toBeUndefined();
    expect(toml.array[1]!.nested![0]!.entry_one).toBe("four");
    expect(toml.dev.one.two.three).toBe(4);
    expect(toml.dev.foo).toBe(123);
    expect(toml.inline.array).toEqual([1234, 4, 5, 6]);
    expect(toml.dev["foo.bar"]).toBe("baz");
    expect(toml.dev["abba.baba"]).toBe("baba");
    expect(toml.dev.dabba).toBe(-123);
    expect(toml.dev.doo).toBe(123.456);
    expect(toml.install.cache.dir).toBe("C:\\Windows\\System32");
    expect(toml.install.cache.dir2).toBe("C:\\Windows\\System32\\🏳️‍🌈");
    expect(Object.prototype.toString.call(toml.dates.odt)).toBe(
      "[object Temporal.Instant]",
    );
    expect(String(toml.dates.odt)).toBe("1979-05-27T07:32:00Z");
    expect(String(toml.dates.ldt)).toBe("1979-05-27T07:32:00");
    expect(String(toml.dates.ld)).toBe("1979-05-27");
    expect(String(toml.dates.lt)).toBe("07:32:00");
  }

  test("static, dynamic, and attribute TOML imports agree", async () => {
    checkImported(fixtureToml as unknown as Record<string, unknown>);
    checkImported(fixtureTomlTxt as unknown as Record<string, unknown>);
    const dynamic = (await import(
      resolve(
        import.meta.dir,
        "fixtures/bun-resolve-upstream/resolve/toml/toml-fixture.toml",
      )
    )) as { default: Record<string, unknown> };
    checkImported(dynamic.default);
    const attributed = (await import(
      resolve(
        import.meta.dir,
        "fixtures/bun-resolve-upstream/resolve/toml/toml-fixture.toml.txt",
      ),
      { with: { type: "toml" } }
    )) as { default: Record<string, unknown> };
    checkImported(attributed.default);
  });

  test("named TOML exports and CommonJS require agree with the default", async () => {
    writeFileSync(
      join(dir, "cfg.toml"),
      '[database]\nhost = "localhost"\nport = 5432\n\n[redis]\nport = 6379\n\n[features]\nauth = true\n',
    );
    const namespace = (await import(join(dir, "cfg.toml"))) as Record<
      string,
      unknown
    >;
    const database = namespace.database as { host: unknown; port: unknown };
    const redis = namespace.redis as { port: unknown };
    const features = namespace.features as { auth: unknown };
    expect(Object.keys(namespace).sort()).toEqual([
      "database",
      "default",
      "features",
      "redis",
    ]);
    expect(database.host).toBe("localhost");
    expect(redis.port).toBe(6379);
    expect(features.auth).toBe(true);
    expect(namespace.default).toEqual({
      database: { host: "localhost", port: 5432 },
      redis: { port: 6379 },
      features: { auth: true },
    });

    writeFileSync(
      join(dir, "named.ts"),
      [
        'import config, { database, redis, features } from "./cfg.toml";',
        "console.log(config.database.host, database.port, redis.port, features.auth);",
        "",
      ].join("\n"),
    );
    const named = Bun.spawnSync([process.execPath, "named.ts"], {
      cwd: dir,
      env: cleanEnv,
      timeout: 60_000,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(named.exitCode, named.stderr.toString()).toBe(0);
    expect(named.stdout.toString().trim()).toBe("localhost 5432 6379 true");

    writeFileSync(
      join(dir, "req.cjs"),
      [
        'const { database, redis } = require("./cfg.toml");',
        'const config = require("./cfg.toml");',
        "console.log(config.database.host, database.port, redis.port);",
        "",
      ].join("\n"),
    );
    const required = Bun.spawnSync([process.execPath, "req.cjs"], {
      cwd: dir,
      env: cleanEnv,
      timeout: 60_000,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(required.exitCode, required.stderr.toString()).toBe(0);
    expect(required.stdout.toString().trim()).toBe("localhost 5432 6379");
  });

  test("imported fixture survives TOML stringify round-trip", async () => {
    const mod = (await import(join(dir, "fixture.toml"))) as {
      default: Record<string, unknown>;
    };
    const round = Bun.TOML.parse(Bun.TOML.stringify(mod.default));
    expect(Bun.deepEquals(round, mod.default)).toBe(true);
  });

  test("deeply nested dotted key import throws RangeError and is catchable", async () => {
    const path = join(dir, "deepkey.toml");
    writeFileSync(path, "a.".repeat(250_000) + "a = 1\n");
    await expect(import(path)).rejects.toThrow(RangeError);
  });

  test("empty TOML import yields {}", async () => {
    expect(emptyToml).toEqual({});
    const mod = (await import(
      resolve(
        import.meta.dir,
        "fixtures/bun-resolve-upstream/resolve/toml/toml-empty.toml",
      )
    )) as { default: unknown };
    expect(mod.default).toEqual({});
  });

  test("inline table and array values may precede array-of-tables", () => {
    expect(
      Bun.TOML.parse(
        "[global]\ninline_table = { q1 = 1 }\n\n[[items]]\nq1 = 1\nq2 = 2\n\n[[items]]\nq1 = 3\nq2 = 4\n",
      ),
    ).toEqual({
      global: { inline_table: { q1: 1 } },
      items: [
        { q1: 1, q2: 2 },
        { q1: 3, q2: 4 },
      ],
    });
    expect(
      Bun.TOML.parse("[global]\narray = [1, 2, 3]\n\n[[items]]\nq1 = 1\n"),
    ).toEqual({ global: { array: [1, 2, 3] }, items: [{ q1: 1 }] });
    expect(
      Bun.TOML.parse(
        "[global]\nnested = { outer = { inner = 1 } }\n\n[[items]]\nq1 = 1\n",
      ),
    ).toEqual({
      global: { nested: { outer: { inner: 1 } } },
      items: [{ q1: 1 }],
    });
  });

  test("deeply nested inline tables throw RangeError instead of crashing", () => {
    const depth = 200_000;
    const deepToml =
      "a = " +
      Buffer.alloc(depth * 6, "{ b = ").toString() +
      "1" +
      Buffer.alloc(depth * 2, " }").toString();
    expect(() => Bun.TOML.parse(deepToml)).toThrow(RangeError);
  });

  test("deeply nested table header import throws and is catchable dynamically", async () => {
    const deepDottedToml = "[" + "a.".repeat(250_000) + "a]\nd = 1\n";
    const deepPath = join(dir, "deep.toml");
    writeFileSync(deepPath, deepDottedToml);
    await expect(import(deepPath)).rejects.toThrow(RangeError);

    const crashDir = mkdtempSync(join(tmpdir(), "toml-deep-crash-"));
    try {
      writeFileSync(join(crashDir, "deep.toml"), deepDottedToml);
      writeFileSync(
        join(crashDir, "main.js"),
        'import d from "./deep.toml";\nconsole.log("unreachable");\n',
      );
      const proc = Bun.spawn([process.execPath, "main.js"], {
        cwd: crashDir,
        env: cleanEnv,
        timeout: 60_000,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        proc.stdout.text(),
        proc.stderr.text(),
        proc.exited,
      ]);
      expect(stdout).toBe("");
      expect(stderr).toContain("RangeError: Maximum call stack size exceeded");
      expect(exitCode).toBe(1);
    } finally {
      rmSync(crashDir, { recursive: true, force: true });
    }
  });

  test("moderately nested table header imports correctly", async () => {
    const depth = 1000;
    const path = join(dir, "deep-ok.toml");
    writeFileSync(path, "[" + "a.".repeat(999) + "a]\nd = 1\n");
    const mod = (await import(path)) as { default: Record<string, unknown> };
    let current: Record<string, unknown> = mod.default;
    let hops = 0;
    while (current.a !== undefined) {
      current = current.a as Record<string, unknown>;
      hops += 1;
    }
    expect(hops).toBe(depth);
    expect(current.d).toBe(1);
  });

  test("bundling non-TOML content reports the offending line text", async () => {
    const result = await Bun.build({
      entrypoints: [
        resolve(
          import.meta.dir,
          "fixtures/bun-resolve-upstream/resolve/toml/crash/not.toml",
        ),
      ],
      throw: false,
      target: "bun",
    });
    expect(result.success).toBe(false);
    expect(result.logs[0]?.position?.lineText).toBe('export const a = "demo";');
  });
});

describe("upstream parser regressions (oven-sh/bun toml-parse)", () => {
  test("non-string input throws", () => {
    expect(() => Bun.TOML.parse(undefined as unknown as string)).toThrow(
      TypeError,
    );
    expect(() => Bun.TOML.parse(null as unknown as string)).toThrow(TypeError);
    expect(() =>
      Bun.TOML.parse(SharedArrayBuffer as unknown as string),
    ).toThrow();
  });

  test("rejects JS-style \\u{XX} escapes", () => {
    let error: unknown;
    try {
      Bun.TOML.parse('key = "\\u{41}"');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SyntaxError);
    expect((error as SyntaxError).message).toBe(
      "TOML Parse error: A Unicode escape must be followed by exactly 4 hex digits",
    );
    expect(() => Bun.TOML.parse(`a = "\\u{${"f".repeat(64)}}"`)).toThrow(
      SyntaxError,
    );
    expect(() => Bun.TOML.parse('a = "\\u{41"')).toThrow(SyntaxError);
  });

  test("rejects truncated escapes in quoted keys at file start without panicking", () => {
    const astral = String.fromCodePoint(0x3945c);
    expect(() => Bun.TOML.parse(`"\\x${astral}" = 1`)).toThrow(SyntaxError);
    expect(() => Bun.TOML.parse(`"\\u${astral}" = 1`)).toThrow(SyntaxError);
  });

  test("rejects trailing backslash-CR in multiline basic string", () => {
    let error: unknown;
    try {
      Bun.TOML.parse('key = """\\\r"""');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SyntaxError);
    expect((error as SyntaxError).message).toBe(
      "TOML Parse error: Invalid escape sequence: (0x0D)",
    );
  });

  test("produces correct codepoints for \\t and \\f escapes", () => {
    expect((Bun.TOML.parse('k = "a\\tb"') as { k: string }).k).toBe("a\u0009b");
    expect((Bun.TOML.parse('k = "a\\fb"') as { k: string }).k).toBe("a\u000cb");
  });

  test("normalizes literal CRLF to LF in multiline basic strings", () => {
    const out = Bun.TOML.parse('k = """a\r\nb\\tc"""') as { k: string };
    expect(out.k).toBe("a\nb\tc");
  });

  test("rejects duplicate non-ASCII keys", () => {
    expect(() => Bun.TOML.parse('"é" = 1\n"é" = 2')).toThrow(
      "TOML Parse error: Cannot redefine key 'é'",
    );
  });

  test("does not conflate distinct keys whose UTF-16 prefixes collide", () => {
    expect(Bun.TOML.parse('"\\u0000" = 1\n"\\u0100" = 2')).toEqual({
      "\u0000": 1,
      Ā: 2,
    });
  });

  test("rejects array values without comma separators", () => {
    expect(() => Bun.TOML.parse("a = [1 2]")).toThrow();
    expect(() => Bun.TOML.parse("a = [1 2 3]")).toThrow();
    expect(() => Bun.TOML.parse("a = [1, 2 3]")).toThrow();
    expect(() => Bun.TOML.parse('a = ["x" "y"]')).toThrow();
    expect(Bun.TOML.parse("a = [1, 2]")).toEqual({ a: [1, 2] });
    expect(Bun.TOML.parse("a = [1, 2, 3]")).toEqual({ a: [1, 2, 3] });
    expect(Bun.TOML.parse("a = [1, 2,]")).toEqual({ a: [1, 2] });
  });
});

describe("pinned 1.4.5 rejections (feature-reporter ✗ rows)", () => {
  test("unicode bare keys are rejected on this pin", () => {
    expect(() => Bun.TOML.parse("café = 1")).toThrow(SyntaxError);
    expect(() => Bun.TOML.parse("α.β = 1")).toThrow(SyntaxError);
  });
});

test("report TOML 1.1 feature support", () => {
  for (const [feature, ok] of Object.entries(TOML11)) {
    console.log(`  [${ok ? "✓" : "✗"}] ${feature}`);
  }
  expect(typeof Bun.TOML.parse).toBe("function");
});
