import { SQL } from "bun";
import { expect, test } from "bun:test";
import { CFunction, cc, type Pointer } from "bun:ffi";
import { Database } from "bun:sqlite";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("version floor covers the hardened surface set", () => {
  expect(Bun.semver.order(Bun.version, "1.4.4-0")).toBeGreaterThanOrEqual(0);
});

test("hash family refuses no-arg/null/undefined/file handles with TypeError", () => {
  const handle = Bun.file(import.meta.path);
  const noArg = Bun.hash as unknown as () => bigint;
  const crcNoArg = Bun.hash.crc32 as unknown as () => number;
  expect(() => noArg()).toThrow(TypeError);
  expect(() => crcNoArg()).toThrow(TypeError);
  expect(() => Bun.hash(null as never)).toThrow(TypeError);
  expect(() => Bun.hash(undefined as never)).toThrow(TypeError);
  expect(() => Bun.hash(handle as never)).toThrow(TypeError);
  expect(() => Bun.hash.crc32(null as never)).toThrow(TypeError);
});

test("NaN options are RangeError, not TypeError", () => {
  // audit:bun-failclosed-ignore BUN-DNS-PREFETCH-NAN-RISK
  expect(() => Bun.dns.prefetch("example.com", Number.NaN)).toThrow(RangeError);
  expect(() => Bun.CSRF.generate("secret", { expiresIn: Number.NaN })).toThrow(
    RangeError,
  );

  const token = Bun.CSRF.generate("secret", { expiresIn: 60_000 });
  expect(() =>
    Bun.CSRF.verify(token, { secret: "secret", maxAge: Number.NaN }),
  ).toThrow(RangeError);

  expect(() => Bun.gzipSync("x", { memLevel: 0 } as never)).toThrow(RangeError);
  expect(() => Bun.gzipSync("x", { strategy: 5 } as never)).toThrow(RangeError);
  expect(() => Bun.deflateSync("x", { strategy: -1 } as never)).toThrow(
    RangeError,
  );
});

test("$.escape coerces; it is not an input validator", () => {
  expect(Bun.$.escape(null as never)).toBe("null");
  expect(Bun.$.escape(true as never)).toBe("true");
  expect(Bun.$.escape(new String("foo") as never)).toBe("foo");
  expect(typeof Bun.$.escape(42 as never)).toBe("string");
});

test("globstar inside braces matches deep paths", () => {
  // audit:bun-failclosed-ignore BUN-GLOB-BRACE-STARSTAR
  const brace = new Bun.Glob("{src/**,lib/**}");
  expect(brace.match("src/a/b.ts")).toBe(true);
  expect(brace.match("lib/a/b.ts")).toBe(true);

  const many = new Bun.Glob(
    `{${Array.from({ length: 12 }, (_, i) => `p${i}/**`).join(",")}}`,
  );
  expect(many.match("p11/a/b.ts")).toBe(true);

  let nested = "a";
  for (let i = 0; i < 12; i += 1) nested = `{${nested},x${i}}`;
  expect(new Bun.Glob(nested).match("a")).toBe(true);
});

test("scan truthy options include dotfiles and exclude directories", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bun-glob-truthy-"));
  try {
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "visible.txt"), "");
    writeFileSync(join(dir, ".hidden"), "");

    const dotted: string[] = [];
    for await (const rel of new Bun.Glob("*").scan({
      cwd: dir,
      dot: 1,
    } as never)) {
      dotted.push(rel);
    }
    expect(dotted).toContain(".hidden");

    const files = Array.from(
      new Bun.Glob("*").scanSync({ cwd: dir, onlyFiles: 1 } as never),
    );
    expect(files).toContain("visible.txt");
    expect(files).not.toContain("sub");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CSRF generate(undefined, options) keeps the default secret", () => {
  expect(typeof Bun.CSRF.generate(undefined, { expiresIn: 60_000 })).toBe(
    "string",
  );
});

test("JSON5 rejects embedded NUL trailing tokens and escaped identifier hyphens", () => {
  expect(() => Bun.JSON5.parse("1\0 2")).toThrow(SyntaxError);
  expect(() => Bun.JSON5.parse(String.raw`{a\u002d: 1}`)).toThrow(SyntaxError);
});

test("gzipSync and deflateSync honor non-default strategy and memLevel options", () => {
  const payload = Buffer.from("a".repeat(2000) + "b".repeat(2000));
  const def = Bun.gzipSync(payload, { strategy: 0 }).byteLength;
  const huff = Bun.gzipSync(payload, { strategy: 2 }).byteLength;
  const rle = Bun.gzipSync(payload, { strategy: 3 }).byteLength;
  expect(huff).toBeGreaterThan(def);
  expect(rle).toBeLessThanOrEqual(def);
  expect(
    Bun.gunzipSync(Bun.gzipSync(payload, { memLevel: 1, strategy: 3 })),
  ).toEqual(payload);
});

test("JSONL.parse and parseChunk advance past returned values on stray , ] } and blank lines", () => {
  const c1 = Bun.JSONL.parseChunk("1,");
  expect(c1.values).toEqual([1]);
  expect(c1.read).toBe(1);
  expect(c1.done).toBe(false);

  const c2 = Bun.JSONL.parseChunk("\n\n1,");
  expect(c2.values).toEqual([1]);
  expect(c2.read).toBe(3);

  expect(Bun.JSONL.parse("\n\n1,")).toEqual([1]);
  expect(Bun.JSONL.parseChunk("1]").values).toEqual([1]);
  expect(Bun.JSONL.parseChunk("\n\n1}").values).toEqual([1]);
});

test("markdown.ansi keeps inline code attached to trailing punctuation without mid-word wrap", () => {
  const stripped = Bun.stripANSI(
    Bun.markdown.ansi("0123456789 `code`.\n", { width: 16 } as never),
  );
  expect(stripped).toContain("code.");
  expect(stripped).not.toContain("code\n.");
});

test("bun:ffi cc() symbol .ptr points to the compiled C function address", () => {
  const dir = mkdtempSync(join(tmpdir(), "bun-ffi-cc-ptr-"));
  try {
    const src = join(dir, "add.c");
    writeFileSync(src, "int add42(int x) { return x + 42; }\n");
    const { symbols } = cc({
      source: src,
      symbols: { add42: { args: ["i32"], returns: "i32" } },
    });
    const add42 = symbols.add42 as unknown as {
      (x: number): number;
      readonly ptr: Pointer;
    };
    expect(add42(8)).toBe(50);
    expect(Number(add42.ptr)).toBeGreaterThan(0);
    const fn = CFunction({
      ptr: add42.ptr,
      args: ["i32"],
      returns: "i32",
    });
    expect(fn(8)).toBe(50);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bun:sqlite exposes UDFs, window aggregates, update hooks, stmt flags, and sqlite-type tag", () => {
  const db = new Database(":memory:");
  try {
    expect(
      (db as unknown as Record<symbol, unknown>)[Symbol.for("sqlite-type")],
    ).toBe("bun:sqlite");

    db.function("add2", (a: number, b: number) => a + b);
    db.function("boom", () => {
      throw new Error("udf-boom");
    });
    db.aggregate("win_sum", {
      start: 0,
      step: (acc: number, v: number) => acc + v,
      inverse: (acc: number, v: number) => acc - v,
    });

    const events: string[] = [];
    db.onInsert = (_d, tbl, rowid) => events.push(`I:${tbl}:${rowid}`);
    db.onUpdate = (_d, tbl, rowid) => events.push(`U:${tbl}:${rowid}`);
    db.onDelete = (_d, tbl, rowid) => events.push(`D:${tbl}:${rowid}`);

    db.run("CREATE TABLE nums (v INTEGER)");
    const ins = db.query("INSERT INTO nums (v) VALUES (?)");
    expect(ins.reader).toBe(false);
    expect(ins.readonly).toBe(false);
    ins.run(10);
    ins.run(20);
    ins.run(30);
    db.run("UPDATE nums SET v = 25 WHERE rowid = 2");
    db.run("DELETE FROM nums WHERE rowid = 3");
    db.onInsert = null;
    db.onUpdate = null;
    db.onDelete = null;
    ins.run(30);

    expect(events).toEqual([
      "I:nums:1",
      "I:nums:2",
      "I:nums:3",
      "U:nums:2",
      "D:nums:3",
    ]);

    const sel = db.query(
      "SELECT add2(12, 4) AS s, win_sum(v) OVER (ORDER BY rowid ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS ws FROM nums ORDER BY rowid",
    );
    expect(sel.reader).toBe(true);
    expect(sel.readonly).toBe(true);
    expect(sel.all()).toEqual([
      { s: 16, ws: 10 },
      { s: 16, ws: 35 },
      { s: 16, ws: 55 },
    ]);
    expect(() => db.query("SELECT boom()").get()).toThrow("udf-boom");
  } finally {
    db.close();
  }
});

test("Bun.SQL SQLite supports column transforms, sql.json vs SQL NULL, null metadata, and query.cancel()", async () => {
  const sql = new SQL("sqlite://:memory:", { transform: SQL.camel });
  try {
    await sql`CREATE TABLE users (id INTEGER PRIMARY KEY, first_name TEXT, data TEXT)`;
    await sql`INSERT INTO users ${sql({ firstName: "Alice", data: sql.json(42) })}`;
    await sql`INSERT INTO users ${sql({ firstName: "Bob", data: sql.json(null) })}`;
    await sql`INSERT INTO users (first_name, data) VALUES (${"Eve"}, ${null})`;

    const rows = await sql`SELECT first_name, data FROM users ORDER BY id`;
    expect([...rows]).toEqual([
      { firstName: "Alice", data: "42" },
      { firstName: "Bob", data: "null" },
      { firstName: "Eve", data: null },
    ]);
    expect((rows as unknown as { columns: unknown }).columns).toBeNull();
    expect((rows as unknown as { statement: unknown }).statement).toBeNull();

    const cancelled = sql`SELECT 1`;
    cancelled.cancel();
    await expect(cancelled).rejects.toMatchObject({
      code: "ERR_SQLITE_QUERY_CANCELLED",
    });

    for (const key of ["camel", "pascal", "kebab"] as const) {
      expect(typeof (SQL as unknown as Record<string, unknown>)[key]).toBe(
        "object",
      );
    }
    for (const key of [
      "toCamel",
      "fromCamel",
      "toPascal",
      "fromPascal",
      "toKebab",
      "fromKebab",
    ] as const) {
      expect(typeof (SQL as unknown as Record<string, unknown>)[key]).toBe(
        "function",
      );
    }
  } finally {
    await sql.close();
  }
});

test("bun:sqlite UDF options: varargs, safeIntegers (input vs query output), and PRAGMA/EXPLAIN flags", () => {
  const db = new Database(":memory:");
  try {
    db.function(
      "sum_var",
      { varargs: true, deterministic: true },
      (...xs: number[]) => xs.reduce((a, b) => a + b, 0),
    );
    expect(db.query("SELECT sum_var(1, 2, 3, 4) AS s").get()).toEqual({
      s: 10,
    });

    db.function(
      "echo_type",
      { safeIntegers: true },
      (x: unknown) => `${typeof x}:${String(x)}`,
    );
    expect(db.query("SELECT echo_type(9007199254740993) AS r").get()).toEqual({
      r: "bigint:9007199254740993",
    });

    // safeIntegers on db.function only widens callback inputs; callers still need .safeIntegers(true).
    db.function("big_id", { safeIntegers: true }, () => 9007199254740993n);
    const outDefault = db.query("SELECT big_id() AS b").get() as { b: unknown };
    const outSafe = db
      .query("SELECT big_id() AS b")
      .safeIntegers(true)
      .get() as { b: unknown };
    expect(outDefault.b).toBe(9007199254740992);
    expect(outSafe.b).toBe(9007199254740993n);

    expect(db.query("EXPLAIN SELECT 1").readonly).toBe(true);
    expect(db.query("EXPLAIN SELECT 1").reader).toBe(true);
    expect(db.query("PRAGMA user_version").readonly).toBe(true);
    expect(db.query("PRAGMA user_version = 7").readonly).toBe(false);
  } finally {
    db.close();
  }
});

test("Bun.SQL SQLite supports pascal, kebab, directional toCamel, custom column maps, and json strings", async () => {
  const sqlCustom = new SQL("sqlite://:memory:", {
    transform: {
      column: {
        from: (k: string) => k.toUpperCase(),
        to: (k: string) => k.toLowerCase(),
      },
    },
  });
  const sqlTo = new SQL("sqlite://:memory:", {
    transform: { column: { from: SQL.toCamel } },
  });
  const sqlP = new SQL("sqlite://:memory:", { transform: SQL.pascal });
  const sqlK = new SQL("sqlite://:memory:", { transform: SQL.kebab });
  try {
    await sqlCustom`CREATE TABLE items (item_name TEXT, meta TEXT)`;
    await sqlCustom`INSERT INTO items ${sqlCustom({ item_name: "widget", meta: sqlCustom.json("dark") })}`;
    expect([...(await sqlCustom`SELECT item_name, meta FROM items`)]).toEqual([
      { ITEM_NAME: "widget", META: '"dark"' },
    ]);

    await sqlTo`CREATE TABLE k (first_name TEXT)`;
    await sqlTo`INSERT INTO k (first_name) VALUES (${"Ada"})`;
    expect([...(await sqlTo`SELECT first_name FROM k`)]).toEqual([
      { firstName: "Ada" },
    ]);

    await sqlP`CREATE TABLE p (first_name TEXT)`;
    await sqlP`INSERT INTO p ${sqlP({ FirstName: "Grace" })}`;
    expect([...(await sqlP`SELECT first_name FROM p`)]).toEqual([
      { FirstName: "Grace" },
    ]);

    await sqlK`CREATE TABLE kb (first_name TEXT)`;
    await sqlK`INSERT INTO kb ${sqlK({ "first-name": "Linus" })}`;
    expect([...(await sqlK`SELECT first_name FROM kb`)]).toEqual([
      { "first-name": "Linus" },
    ]);
  } finally {
    await Promise.all([
      sqlCustom.close(),
      sqlTo.close(),
      sqlP.close(),
      sqlK.close(),
    ]);
  }
});

test("bun:sqlite update hooks fire pre-commit; aggregate uses result:; directOnly blocks views", () => {
  const db = new Database(":memory:");
  try {
    db.run("CREATE TABLE kv (id INTEGER PRIMARY KEY, val TEXT)");
    const ev: string[] = [];
    db.onInsert = (_d, t, r) => ev.push(`I:${t}:${r}`);
    db.onUpdate = (_d, t, r) => ev.push(`U:${t}:${r}`);
    db.onDelete = (_d, t, r) => ev.push(`D:${t}:${r}`);

    expect(() =>
      db.transaction(() => {
        db.run('INSERT INTO kv (id, val) VALUES (1, "a")');
        throw new Error("rollback");
      })(),
    ).toThrow("rollback");
    expect(db.query("SELECT * FROM kv").all()).toEqual([]);

    db.run('INSERT INTO kv (id, val) VALUES (2, "x")');
    db.run(
      'INSERT INTO kv (id, val) VALUES (2, "y") ON CONFLICT(id) DO UPDATE SET val = excluded.val',
    );
    db.run('INSERT OR REPLACE INTO kv (id, val) VALUES (2, "z")');
    expect(ev).toEqual(["I:kv:1", "I:kv:2", "U:kv:2", "I:kv:2"]);

    // Finalizer option is `result` (better-sqlite3); `final` is ignored and yields raw accumulator.
    db.aggregate("csv_bad", {
      start: () => [] as string[],
      step: (a: string[], v: string) => {
        a.push(v);
        return a;
      },
      final: (a: string[]) => a.join(","),
    } as never);
    expect(() => db.query("SELECT csv_bad(val) AS c FROM kv").get()).toThrow(
      TypeError,
    );

    db.aggregate("csv_join", {
      start: () => [] as string[],
      step: (a: string[], v: string) => {
        a.push(v);
        return a;
      },
      result: (a: string[]) => a.join(","),
    });
    expect(db.query("SELECT csv_join(val) AS c FROM kv").get()).toEqual({
      c: "z",
    });

    db.function("priv_fn", { directOnly: true }, () => 1);
    db.run("CREATE VIEW v_priv AS SELECT priv_fn() AS x");
    expect(() => db.query("SELECT * FROM v_priv").all()).toThrow(
      "unsafe use of priv_fn()",
    );
  } finally {
    db.close();
  }
});

test("Bun.SQL SQLite UPDATE helper with SQL.camel, json array, and json(undefined) -> NULL", async () => {
  const sql = new SQL("sqlite://:memory:", { transform: SQL.camel });
  try {
    await sql`CREATE TABLE u (id INTEGER PRIMARY KEY, first_name TEXT, meta TEXT)`;
    await sql`INSERT INTO u ${sql({ id: 1, firstName: "A", meta: sql.json({ x: 1 }) })}`;
    await sql`UPDATE u SET ${sql({ firstName: "B", meta: sql.json([1, 2]) })} WHERE id = ${1}`;
    await sql`INSERT INTO u ${sql({ id: 2, firstName: "C", meta: sql.json(undefined as never) })}`;
    expect([
      ...(await sql`SELECT id, first_name, meta FROM u ORDER BY id`),
    ]).toEqual([
      { id: 1, firstName: "B", meta: "[1,2]" },
      { id: 2, firstName: "C", meta: null },
    ]);
  } finally {
    await sql.close();
  }
});

test("bun:sqlite onDelete skips full-table DELETE truncate, fires CASCADE/RETURNING, closes cleanly, and node:sqlite tags itself", () => {
  const db = new Database(":memory:");
  const ndb = new DatabaseSync(":memory:");
  try {
    expect(
      (ndb as unknown as Record<symbol, unknown>)[Symbol.for("sqlite-type")],
    ).toBe("node:sqlite");

    db.run("PRAGMA foreign_keys = ON");
    db.run("CREATE TABLE p (id INTEGER PRIMARY KEY)");
    db.run(
      "CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id) ON DELETE CASCADE)",
    );
    db.run("CREATE TABLE bulk (id INTEGER PRIMARY KEY, v INT)");
    db.run("INSERT INTO p VALUES (1), (2)");
    db.run("INSERT INTO c VALUES (10, 1), (20, 2)");
    db.run("INSERT INTO bulk VALUES (1, 1), (2, 2), (3, 3)");

    const ev: string[] = [];
    db.onDelete = (_d, t, r) => ev.push(`D:${t}:${r}`);
    // SQLite truncate optimization suppresses per-row onDelete hooks when no WHERE clause is present.
    db.run("DELETE FROM bulk");
    db.run("DELETE FROM p WHERE id = 1");
    expect(db.query("DELETE FROM c WHERE id = 20 RETURNING id").all()).toEqual([
      { id: 20 },
    ]);
    expect(ev).toEqual(["D:p:1", "D:c:10", "D:c:20"]);
  } finally {
    db.close();
    ndb.close();
  }
});
