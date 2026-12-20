import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import {
  normalizeForYaml,
  stripNullishForToml,
  toTomlDocument,
  toYamlFromToml,
} from "../lib/toml_safe.ts";
import { parseTokensToml } from "../lib/gen_tokens/tokens_ssot.ts";
import { findTemporal } from "../scripts/validate_dashboard_config.ts";

/**
 * The `Bun.TOML` behaviours the config adapters depend on.
 *
 * Reference: https://bun.com/reference/bun/TOML (fetched 2026-11-14, measured on
 * Bun 1.4.4). Every case below is a trap a refactor can fall into: passing a
 * `Bun.file()` Blob to `parse`, accepting an out-of-range integer, or writing a
 * config that `stringify` cannot round-trip.
 */

const SLAB = resolve(process.cwd(), "config/slab.toml");
const TEST_TIMINGS_TOML = "config/test-timings.toml";

describe("Bun.TOML contract", () => {
  test("a file-backed Blob throws: loaders must pass text, not Bun.file()", async () => {
    // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE -- intentional negative test
    expect(() => Bun.TOML.parse(Bun.file(SLAB))).toThrow(/File blob/);

    const text = await Bun.file(SLAB).text();
    expect(() => Bun.TOML.parse(text)).not.toThrow();
    // A Blob holding bytes is fine; only a file-backed Blob is refused.
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING -- in-memory Blob is accepted
    expect(() => Bun.TOML.parse(new Blob([text]))).not.toThrow();
  });

  test("native parse accepts memory inputs and poison keys keep own-property shape", () => {
    const text = "a = 1\n";
    const bytes = new TextEncoder().encode(text);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const padded = new TextEncoder().encode(`XXXX${text}`);
    const offsetView = new DataView(padded.buffer, 4, text.length);
    for (const input of [
      text,
      bytes,
      bytes.buffer,
      view,
      offsetView,
      bytes.subarray(0),
      Buffer.from(text),
      new Blob([text]),
    ]) {
      expect(Bun.TOML.parse(input as string)).toEqual({ a: 1 });
    }
    const parsed = Bun.TOML.parse(
      '"__proto__" = { polluted = true }\n',
    ) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(
      true,
    );
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  test("parseTokensToml strips injected poison keys before building the SSOT", async () => {
    const base = await Bun.file("design/tokens.toml").text();
    const poisoned = base.replace(
      "\n[meta]\n",
      '\n"__proto__" = { polluted = true }\n\n[meta]\n',
    );
    expect(poisoned).not.toBe(base);
    const parsed = parseTokensToml(poisoned);
    expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(
      false,
    );
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  test("TOML-safe projection preserves own __proto__ without prototype mutation", () => {
    const parsed = Bun.TOML.parse(
      '"__proto__" = { polluted = true }\n',
    ) as Record<string, unknown>;
    const projected = stripNullishForToml(parsed) as Record<string, unknown>;
    expect(Object.getPrototypeOf(projected)).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(projected, "__proto__")).toBe(
      true,
    );
    expect((projected as { polluted?: boolean }).polluted).toBeUndefined();
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    const toml = toTomlDocument(projected);
    expect(toml).toContain("[__proto__]");
    expect(toml).toContain("polluted = true");
    const round = Bun.TOML.parse(toml) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(round, "__proto__")).toBe(true);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    const nested = stripNullishForToml({ nested: parsed }) as {
      nested?: Record<string, unknown>;
    };
    if (nested.nested === undefined) throw new Error("nested map missing");
    expect(Object.getPrototypeOf(nested.nested)).toBeNull();
    expect(
      Object.prototype.hasOwnProperty.call(nested.nested, "__proto__"),
    ).toBe(true);
    expect((nested.nested as { polluted?: boolean }).polluted).toBeUndefined();
  });

  test("Bun.file text/bytes paths feed native parse and reject a lazy blob", async () => {
    const file = Bun.file(SLAB);
    expect(await file.exists()).toBe(true);
    expect(file.size).toBeGreaterThan(0);

    const [text, bytes] = await Promise.all([file.text(), file.bytes()]);
    expect(Bun.TOML.parse(text)).toEqual(Bun.TOML.parse(bytes));
    expect(() => Bun.TOML.parse(file as unknown as string)).toThrow(
      /File blob/,
    );
  });

  test("missing file paths reject and Bun.file().size is not an existence check", async () => {
    const missing = resolve(
      process.cwd(),
      `config/definitely-missing-${process.pid}-${Date.now()}.toml`,
    );
    expect(await Bun.file(missing).exists()).toBe(false);
    expect(Bun.file(missing).size).toBe(0);
    await expect(Bun.file(missing).text()).rejects.toThrow();
  });

  test("an S3 file-backed Blob throws like Bun.file() instead of parsing as empty", () => {
    const s3 = new Bun.S3Client({
      accessKeyId: "contract-test",
      secretAccessKey: "contract-test",
      endpoint: "http://127.0.0.1:1",
      bucket: "contract-test",
    });
    // The old behaviour was `{}` for TOML / null for YAML, which a loader could
    // mistake for a legitimately empty config. Both now fail like Bun.file().
    // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE -- intentional negative test
    expect(() => Bun.TOML.parse(s3.file("config/slab.toml"))).toThrow(
      TypeError,
    );
    // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE -- intentional negative test
    expect(() => Bun.YAML.parse(s3.file("config/slab.yaml"))).toThrow(
      TypeError,
    );
  });

  test("integers outside the safe range throw at parse", () => {
    // 2^53 and INT64_MAX cannot be represented losslessly as JS numbers; the
    // parse fails instead of rounding, which is why slab sentinels stay within
    // ±(2^53 - 1) and BigInt64 sentinels live as strings outside TOML.
    expect(() => Bun.TOML.parse("x = 9007199254740992")).toThrow(/losslessly/);
    expect(() => Bun.TOML.parse("x = 9223372036854775807")).toThrow(
      /losslessly/,
    );
    expect(Bun.TOML.parse("x = 9007199254740991")).toEqual({
      x: 9007199254740991,
    });
  });

  test("an unquoted date parses to Temporal, which the config validators reject", () => {
    const parsed = Bun.TOML.parse("d = 2026-11-14") as { d: unknown };
    expect(Object.prototype.toString.call(parsed.d)).toBe(
      "[object Temporal.PlainDate]",
    );
    // Quoting it keeps a string; this is the date contract every validator asserts.
    expect(Bun.TOML.parse('d = "2026-11-14"')).toEqual({ d: "2026-11-14" });
  });

  test("stringify matches the reference example and round-trips the slab config", () => {
    expect(Bun.TOML.stringify({ name: "app", server: { port: 8080 } })).toBe(
      'name = "app"\n\n[server]\nport = 8080\n',
    );

    const once = Bun.TOML.parse(readFileSync(SLAB, "utf8"));
    const twice = Bun.TOML.parse(Bun.TOML.stringify(once));
    expect(twice).toEqual(once);
  });

  test("strict mode rejects unquoted strings, missing newlines and redefined keys", () => {
    // Release note: Bun.TOML (and bunfig.toml) are strict. These three shapes
    // are SyntaxErrors, not lenient repairs.
    expect(() => Bun.TOML.parse("a = hello")).toThrow(/Strings must be quoted/);
    expect(() => Bun.TOML.parse("a = 1 b = 2")).toThrow(/Expected a newline/);
    expect(() => Bun.TOML.parse("a = 1\na = 2")).toThrow(/Cannot redefine key/);
    // The well-formed pair, one key per line, parses.
    expect(Bun.TOML.parse("a = 1\nb = 2")).toEqual({ a: 1, b: 2 });
  });

  test("every tracked TOML file parses under strict mode", async () => {
    const listed = Bun.spawnSync(["git", "ls-files", "*.toml"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(listed.exitCode).toBe(0);
    const files = listed.stdout
      .toString()
      .split("\n")
      .map((line) => line.trim())
      .filter(
        (file) =>
          file !== "" &&
          !file.startsWith("node_modules/") &&
          // Vendored upstream fixtures are byte-identical imports, not repo
          // config: crash/not.toml is intentionally invalid TOML and
          // toml-fixture.toml intentionally carries unquoted Temporal dates.
          !file.startsWith("tests/fixtures/bun-resolve-upstream/resolve/toml/"),
      );
    expect(files.length).toBeGreaterThan(0);

    const failures: string[] = [];
    for (const file of files) {
      const text = await Bun.file(resolve(process.cwd(), file)).text();
      try {
        const parsed = Bun.TOML.parse(text);
        if (file === TEST_TIMINGS_TOML) {
          // Generated perf manifest (`bun test --timings` input): its duration values are
          // epoch-relative Temporal.Instant literals by design (scripts/sync_test_timings.ts) —
          // the TOML docs confirm unquoted date-times parse to Temporal.Instant. Assert they ARE
          // Instants instead of rejecting the one Temporal-bearing TOML in the repo.
          const entries =
            (parsed as { files?: Record<string, unknown> }).files ?? {};
          for (const [name, value] of Object.entries(entries)) {
            if (!(value instanceof Temporal.Instant)) {
              failures.push(`${file}: ${name} is not Temporal.Instant`);
            }
          }
          continue;
        }
        // Unquoted dates parse cleanly but become Temporal values, which crash
        // browser bundles and fail the config validators. Keep every committed
        // TOML Temporal-free.
        const temporal = findTemporal(parsed);
        if (temporal.length > 0) {
          failures.push(`${file}: ${temporal.join(", ")}`);
        }
      } catch (error) {
        failures.push(
          `${file}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    expect(failures).toEqual([]);
  });

  test("config/test-timings.toml stores durations as epoch-relative Temporal.Instant literals", async () => {
    const parsed = Bun.TOML.parse(
      await Bun.file(resolve(process.cwd(), TEST_TIMINGS_TOML)).text(),
    ) as { version: number; files: Record<string, unknown> };
    const json = (await Bun.file(
      resolve(process.cwd(), "config/test-timings.json"),
    ).json()) as { version: number; files: Record<string, number> };
    expect(parsed.version).toBe(1);
    const entries = Object.entries(parsed.files);
    expect(entries.length).toBeGreaterThan(0);
    for (const [file, value] of entries) {
      if (!(value instanceof Temporal.Instant)) {
        throw new Error(`${file} should parse to Temporal.Instant`);
      }
      const ms = (value as Temporal.Instant).epochMilliseconds;
      expect(ms).toBeGreaterThanOrEqual(0);
      expect(ms).toBeLessThan(24 * 60 * 60 * 1000);
      const expectedMs = json.files[file];
      if (expectedMs === undefined)
        throw new Error(`${file} missing from test-timings.json`);
      expect(ms).toBe(expectedMs);
    }
    expect(Object.keys(json.files).sort()).toEqual(
      entries.map(([file]) => file).sort(),
    );
  });

  test("Bun.TOML.stringify: scalar keys first, then [table] and [[array-of-tables]] (docs example)", () => {
    expect(
      Bun.TOML.stringify({
        name: "app",
        server: { host: "localhost", port: 8080 },
        points: [{ x: 1 }, { x: 2 }],
      }),
    ).toBe(
      'name = "app"\n\n[server]\nhost = "localhost"\nport = 8080\n\n[[points]]\nx = 1\n\n[[points]]\nx = 2\n',
    );
    // Scalars are emitted first even when a table appears earlier in the object; the remaining
    // non-scalar entries keep insertion order (tables and array-of-tables interleaved).
    expect(
      Bun.TOML.stringify({
        table: { a: 1 },
        points: [{ x: 1 }],
        name: "app",
        flag: true,
        num: 1,
      }),
    ).toBe(
      'name = "app"\nflag = true\nnum = 1\n\n[table]\na = 1\n\n[[points]]\nx = 1\n',
    );
    // stringify(parse(doc)) keeps the TOML date/time types.
    const parsed = Bun.TOML.parse(
      "i = 2026-11-14T01:02:03Z\npd = 2026-11-14\npt = 01:02:03\npdt = 2026-11-14T01:02:03\n",
    ) as Record<string, unknown>;
    const round = Bun.TOML.parse(Bun.TOML.stringify(parsed)) as Record<
      string,
      unknown
    >;
    expect(round.i instanceof Temporal.Instant).toBe(true);
    expect(round.pd instanceof Temporal.PlainDate).toBe(true);
    expect(round.pt instanceof Temporal.PlainTime).toBe(true);
    expect(round.pdt instanceof Temporal.PlainDateTime).toBe(true);
  });

  test("Bun.TOML.stringify: Temporal/Date forms, annotation drop, skip rules and throw set", () => {
    // Temporal → TOML literals; ZonedDateTime drops its zone annotation; Date → UTC offset date-time.
    expect(
      Bun.TOML.stringify({
        i: Temporal.Instant.from("2026-11-14T01:02:03Z"),
        pdt: Temporal.PlainDateTime.from("2026-11-14T01:02:03"),
        pd: Temporal.PlainDate.from("2026-11-14"),
        pt: Temporal.PlainTime.from("01:02:03"),
      }),
    ).toBe(
      "i = 2026-11-14T01:02:03Z\npdt = 2026-11-14T01:02:03\npd = 2026-11-14\npt = 01:02:03\n",
    );
    expect(
      Bun.TOML.stringify({
        z: Temporal.ZonedDateTime.from(
          "2026-11-14T01:02:03-06:00[America/Chicago]",
        ),
      }),
    ).toBe("z = 2026-11-14T01:02:03-06:00\n");
    expect(
      Bun.TOML.stringify({ d: new Date("2026-11-14T01:02:03.456Z") }),
    ).toBe("d = 2026-11-14T01:02:03.456Z\n");

    // undefined / function / symbol properties are skipped; same top-level values → undefined.
    expect(
      Bun.TOML.stringify({ a: undefined, b: 1, f: () => 1, s: Symbol("x") }),
    ).toBe("b = 1\n");
    expect(Bun.TOML.stringify(undefined)).toBeUndefined();
    expect(Bun.TOML.stringify(() => 1)).toBeUndefined();
    expect(Bun.TOML.stringify(Symbol("s"))).toBeUndefined();

    // replacer / space are accepted for signature parity but ignored.
    expect(Bun.TOML.stringify({ a: 1 }, null, 2)).toBe("a = 1\n");
    expect(Bun.TOML.stringify({ a: 1 }, null, "\t")).toBe("a = 1\n");

    // TOML cannot represent: null, BigInt, array holes/undefined/functions, circular, invalid Date,
    // out-of-range dates, and Temporal types that have no TOML form.
    expect(() => Bun.TOML.stringify({ a: null })).toThrow(
      /cannot represent null/,
    );
    expect(() => Bun.TOML.stringify({ a: 1n })).toThrow(/BigInt/);
    expect(() => Bun.TOML.stringify({ a: [1, undefined, 2] })).toThrow(
      /undefined in an array/,
    );
    expect(() => Bun.TOML.stringify({ a: [1, () => 1] })).toThrow(
      /function in an array/,
    );
    expect(() => Bun.TOML.stringify({ a: new Date(Number.NaN) })).toThrow(
      /invalid Date/,
    );
    expect(() =>
      Bun.TOML.stringify({ a: Temporal.PlainYearMonth.from("2026-11") }),
    ).toThrow(/PlainYearMonth/);
    expect(() =>
      Bun.TOML.stringify({ a: Temporal.PlainMonthDay.from("11-14") }),
    ).toThrow(/PlainMonthDay/);
    expect(() =>
      Bun.TOML.stringify({ a: Temporal.Duration.from({ hours: 1 }) }),
    ).toThrow(/Duration/);
    // Docs: date values outside years 0000–9999 throw. The in-range boundaries serialize; the
    // extended-year literal "+010000-01-01" is just one out-of-range example (not a docs term).
    expect(
      Bun.TOML.stringify({ a: Temporal.PlainDate.from("0000-01-01") }),
    ).toBe("a = 0000-01-01\n");
    expect(
      Bun.TOML.stringify({ a: Temporal.PlainDate.from("9999-12-31") }),
    ).toBe("a = 9999-12-31\n");
    expect(() =>
      Bun.TOML.stringify({ a: Temporal.PlainDate.from("+010000-01-01") }),
    ).toThrow(/outside years 0000-9999/);
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    expect(() => Bun.TOML.stringify(circular)).toThrow(/circular/i);
    expect(() => Bun.TOML.stringify(42 as never)).toThrow(/top level/);
    expect(() => Bun.TOML.stringify([] as never)).toThrow(/top level/);
  });

  test("Temporal is defined by default and compares by value", () => {
    // Bun >= 1.4.0: `Temporal` and `Date.prototype.toTemporalInstant` exist, and
    // deepEqual/toEqual compare Temporal objects by value rather than by class.
    expect(typeof Temporal).toBe("object");
    expect(typeof Temporal.PlainDate).toBe("function");
    expect(typeof Date.prototype.toTemporalInstant).toBe("function");

    expect(
      Bun.deepEquals(
        Temporal.PlainDate.from("2020-01-01"),
        Temporal.PlainDate.from("1999-12-31"),
      ),
    ).toBe(false);
    expect(
      Bun.deepEquals(
        Temporal.PlainDate.from("2020-01-01"),
        Temporal.PlainDate.from("2020-01-01"),
      ),
    ).toBe(true);
    // toEqual follows the same value semantics; before 1.4.0 any two instances
    // of one class compared equal, which would have hidden this difference.
    expect(Temporal.PlainDate.from("2020-01-01")).not.toEqual(
      Temporal.PlainDate.from("1999-12-31"),
    );

    // The dates a TOML document yields are distinguishable the same way.
    const first = Bun.TOML.parse("d = 2020-01-01") as { d: unknown };
    const second = Bun.TOML.parse("d = 1999-12-31") as { d: unknown };
    expect(Bun.deepEquals(first.d, second.d)).toBe(false);
    expect(first.d).not.toEqual(second.d);
  });

  test("BUN_JSC_useTemporal=0 removes the global", () => {
    const run = Bun.spawnSync(["bun", "-e", "console.log(typeof Temporal)"], {
      env: { ...process.env, BUN_JSC_useTemporal: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString().trim()).toBe("undefined");
  });

  test("TOML-safe projection: null/undefined fields and array holes are dropped, header kept", () => {
    expect(
      stripNullishForToml({
        a: null,
        b: undefined,
        c: 1,
        d: [null, 2],
        e: { f: null, g: "x" },
      }),
    ).toEqual({
      c: 1,
      d: [2],
      e: { g: "x" },
    });
    const toml = toTomlDocument(
      {
        name: "app",
        server: { port: 8080 },
        points: [{ x: 1 }],
        skipped: null,
      },
      { header: "generated by desk:doctor" },
    );
    expect(toml.startsWith("# generated by desk:doctor\n")).toBe(true);
    expect(toml.endsWith("\n")).toBe(true);
    expect(toml).not.toContain("skipped");
    expect(Bun.TOML.parse(toml)).toEqual({
      name: "app",
      server: { port: 8080 },
      points: [{ x: 1 }],
    });
    expect(() => toTomlDocument([1, 2])).toThrow(/top level/);
    expect(() => toTomlDocument("scalar")).toThrow(/top level/);

    // Date and TOML-representable Temporal values must survive stripNullishForToml instead of
    // collapsing to `{}` via Object.entries().
    const dt = new Date("2026-12-15T20:00:00Z");
    const inst = Temporal.Instant.from("2026-12-15T20:00:00Z");
    const pdt = Temporal.PlainDateTime.from("2026-12-15T14:00:00");
    const pd = Temporal.PlainDate.from("2026-12-15");
    const pt = Temporal.PlainTime.from("14:00:00");
    const projected = stripNullishForToml({
      dt,
      inst,
      pdt,
      pd,
      pt,
      drop: null,
    });
    expect(projected).toEqual({ dt, inst, pdt, pd, pt });
    const round = Bun.TOML.parse(toTomlDocument(projected)) as Record<
      string,
      unknown
    >;
    expect(round.dt instanceof Temporal.Instant).toBe(true);
    expect(round.inst instanceof Temporal.Instant).toBe(true);
    expect(round.pdt instanceof Temporal.PlainDateTime).toBe(true);
    expect(round.pd instanceof Temporal.PlainDate).toBe(true);
    expect(round.pt instanceof Temporal.PlainTime).toBe(true);

    // ZonedDateTime loses its zone/calendar in TOML; fail closed instead of silent loss.
    const zdt = Temporal.ZonedDateTime.from(
      "2026-12-15T14:00:00-06:00[America/Chicago]",
    );
    expect(() => stripNullishForToml({ zdt })).toThrow(
      /ERR_TOML_ZONEDDATETIME_UNSUPPORTED/,
    );
    expect(() => stripNullishForToml({ nested: [{ zdt }] })).toThrow(
      /ERR_TOML_ZONEDDATETIME_UNSUPPORTED/,
    );
    expect(() => toTomlDocument({ zdt }, { header: "must fail" })).toThrow(
      /ERR_TOML_ZONEDDATETIME_UNSUPPORTED/,
    );
  });

  test("TOML-safe projection rejects non-plain objects instead of coercing", () => {
    const unsupportedObjects: unknown[] = [
      new Uint8Array([1, 2]),
      new Map([["a", 1]]),
      new Set([1]),
    ];
    for (const value of unsupportedObjects) {
      expect(() => stripNullishForToml({ value })).toThrow(
        /ERR_TOML_UNSUPPORTED_OBJECT/,
      );
      expect(() => toTomlDocument({ value })).toThrow(
        /ERR_TOML_UNSUPPORTED_OBJECT/,
      );
    }
    const unsupportedTemporal: unknown[] = [
      Temporal.PlainYearMonth.from("2026-12"),
      Temporal.PlainMonthDay.from({ month: 12, day: 15 }),
      Temporal.Duration.from({ seconds: 1 }),
    ];
    for (const value of unsupportedTemporal) {
      expect(() => stripNullishForToml({ value })).toThrow(
        /ERR_TOML_TEMPORAL_UNSUPPORTED/,
      );
      expect(() => toTomlDocument({ value })).toThrow(
        /ERR_TOML_TEMPORAL_UNSUPPORTED/,
      );
    }
    const plain = Object.assign(Object.create(null), { a: 1 });
    expect(stripNullishForToml({ plain })).toEqual({ plain: { a: 1 } });
  });

  test("TOML-safe projection rejects cycles and non-table top-level values", () => {
    const selfObject: Record<string, unknown> = { a: 1 };
    selfObject.self = selfObject;
    const selfArray: unknown[] = [];
    selfArray.push(selfArray);
    const nested: Record<string, unknown> = { a: {} };
    (nested.a as Record<string, unknown>).back = nested;
    for (const cyclic of [selfObject, selfArray, nested]) {
      expect(() => stripNullishForToml(cyclic)).toThrow(
        /ERR_TOML_CIRCULAR_STRUCTURE/,
      );
      expect(() => toTomlDocument(cyclic)).toThrow(
        /ERR_TOML_CIRCULAR_STRUCTURE/,
      );
    }
    const shared = { x: 1 };
    expect(stripNullishForToml({ a: shared, b: shared })).toEqual({
      a: { x: 1 },
      b: { x: 1 },
    });
    for (const nonTable of [
      new Date("2026-01-01T00:00:00Z"),
      Temporal.Instant.from("2026-01-01T00:00:00Z"),
    ]) {
      expect(() => toTomlDocument(nonTable)).toThrow(
        /toTomlDocument expects an object at the top level/,
      );
    }
  });

  test("TOML-safe projection accepts cross-realm plain tables and rejects non-plains", () => {
    const crossPlain = runInNewContext(
      "({ nested: { x: 1 }, items: [1, { y: 2 }] })",
    );
    expect(Object.getPrototypeOf(crossPlain)).not.toBe(Object.prototype);
    expect(stripNullishForToml({ crossPlain })).toEqual({
      crossPlain: { nested: { x: 1 }, items: [1, { y: 2 }] },
    });
    const crossArray = runInNewContext("[1, { x: 2 }]");
    expect(stripNullishForToml(crossArray)).toEqual([1, { x: 2 }]);

    const crossNonPlain = [
      runInNewContext("new Map([['a', 1]])"),
      runInNewContext("new Set([1])"),
      runInNewContext("new Uint8Array([1, 2])"),
      runInNewContext("class Box {}; new Box()"),
    ];
    for (const value of crossNonPlain) {
      expect(() => stripNullishForToml({ value })).toThrow(
        /ERR_TOML_UNSUPPORTED_OBJECT/,
      );
    }
  });

  test("YAML normalization rewrites Date/Temporal to ISO strings", () => {
    const parsed = Bun.TOML.parse(
      [
        "d = 2026-01-01T00:00:00Z",
        "p = 2026-01-01",
        "t = 07:32:00",
        "ldt = 2026-01-01T07:32:00",
      ].join("\n"),
    ) as Record<string, unknown>;
    const normalized = normalizeForYaml({
      ...parsed,
      zdt: Temporal.ZonedDateTime.from("2026-01-01T00:00:00+00:00[UTC]"),
      stamp: new Date("2026-01-01T00:00:00Z"),
      items: [Temporal.PlainDate.from("2026-01-01"), null, 2],
      drop: null,
    }) as Record<string, unknown>;
    expect(normalized.d).toBe("2026-01-01T00:00:00Z");
    expect(normalized.p).toBe("2026-01-01");
    expect(normalized.t).toBe("07:32:00");
    expect(normalized.ldt).toBe("2026-01-01T07:32:00");
    expect(normalized.zdt).toContain("+00:00[UTC]");
    expect(normalized.stamp).toBe("2026-01-01T00:00:00.000Z");
    expect(normalized.items).toEqual(["2026-01-01", 2]);
    expect(normalized).not.toHaveProperty("drop");

    const yaml = toYamlFromToml({
      d: parsed.d,
      nested: { stamp: new Date("2026-01-01T00:00:00Z") },
    });
    expect(yaml).toContain("2026-01-01T00:00:00Z");
    expect(yaml).not.toContain("{}");
  });

  test("YAML normalization stringifies remaining Temporal types, TOML mode still rejects", () => {
    const doc = {
      pym: Temporal.PlainYearMonth.from("2026-12"),
      pmd: Temporal.PlainMonthDay.from({ month: 12, day: 15 }),
      dur: Temporal.Duration.from({ seconds: 1 }),
    };
    expect(normalizeForYaml(doc)).toEqual({
      pym: "2026-12",
      pmd: "12-15",
      dur: "PT1S",
    });
    const yaml = toYamlFromToml(doc);
    expect(Bun.YAML.parse(yaml)).toEqual({
      pym: "2026-12",
      pmd: "12-15",
      dur: "PT1S",
    });
    // TOML mode remains fail-closed for the same values.
    expect(() => stripNullishForToml(doc)).toThrow(
      /ERR_TOML_TEMPORAL_UNSUPPORTED/,
    );
  });

  test("YAML normalization rejects unsupported scalars, cycles, and non-tables", () => {
    expect(() => normalizeForYaml({ value: 1n })).toThrow(
      /ERR_TOML_UNSUPPORTED_SCALAR/,
    );
    expect(() => normalizeForYaml({ value: () => 1 })).toThrow(
      /ERR_TOML_UNSUPPORTED_SCALAR/,
    );
    expect(() => normalizeForYaml({ value: new Date("invalid") })).toThrow(
      /ERR_TOML_INVALID_DATE/,
    );
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => normalizeForYaml(cyclic)).toThrow(
      /ERR_TOML_CIRCULAR_STRUCTURE/,
    );
    expect(() => normalizeForYaml({ map: new Map([["a", 1]]) })).toThrow(
      /ERR_TOML_UNSUPPORTED_OBJECT/,
    );
    expect(() => toYamlFromToml(new Date())).toThrow(
      /toYamlFromToml expects an object at the top level/,
    );
    expect(() => toYamlFromToml(Temporal.PlainDate.from("2026-01-01"))).toThrow(
      /toYamlFromToml expects an object at the top level/,
    );
  });

  describe("toml_safe round-trip (positive corpus)", () => {
    // Every value the projection accepts must re-parse to the projected value.
    const corpus: Array<{
      name: string;
      value: Record<string, unknown>;
      expected: Record<string, unknown>;
    }> = [
      { name: "empty object", value: {}, expected: {} },
      {
        name: "scalars",
        value: { s: "hello", n: 42, b: true, f: 3.14 },
        expected: { s: "hello", n: 42, b: true, f: 3.14 },
      },
      {
        name: "nulls are dropped",
        value: { a: null, b: null },
        expected: {},
      },
      {
        name: "nested object",
        value: { a: { b: { c: 1 } } },
        expected: { a: { b: { c: 1 } } },
      },
      {
        name: "array of scalars",
        value: { xs: [1, 2, 3], ss: ["a", "b"] },
        expected: { xs: [1, 2, 3], ss: ["a", "b"] },
      },
      {
        name: "array of objects",
        value: { rows: [{ id: 1 }, { id: 2 }] },
        expected: { rows: [{ id: 1 }, { id: 2 }] },
      },
      {
        name: "string with newline",
        value: { s: "line1\nline2" },
        expected: { s: "line1\nline2" },
      },
      {
        name: "string with quote",
        value: { s: 'a "quoted" b' },
        expected: { s: 'a "quoted" b' },
      },
      {
        name: "string with backslash",
        value: { s: "a\\b" },
        expected: { s: "a\\b" },
      },
      { name: "empty string", value: { s: "" }, expected: { s: "" } },
      {
        name: "mixed array",
        value: { xs: [1, "two", true] },
        expected: { xs: [1, "two", true] },
      },
      {
        name: "null array entries are dropped",
        value: { xs: [1, null, 2] },
        expected: { xs: [1, 2] },
      },
      {
        name: "key with dash",
        value: { "a-b": 1, c_d: 2 },
        expected: { "a-b": 1, c_d: 2 },
      },
      {
        name: "key with dot (quoted on write)",
        value: { "a.b": 1 },
        expected: { "a.b": 1 },
      },
    ];

    for (const { name, value, expected } of corpus) {
      test(`${name} → TOML → parse → equal`, () => {
        expect(Bun.TOML.parse(toTomlDocument(value))).toEqual(expected);
      });
      test(`${name} → YAML → parse → equal`, () => {
        expect(Bun.YAML.parse(toYamlFromToml(value))).toEqual(expected);
      });
    }

    test("Date round-trips: TOML as Temporal.Instant, YAML as ISO string", () => {
      const value = { d: new Date("2024-01-01T00:00:00.000Z") };
      const tomlBack = Bun.TOML.parse(toTomlDocument(value)) as {
        d: unknown;
      };
      expect(Object.prototype.toString.call(tomlBack.d)).toBe(
        "[object Temporal.Instant]",
      );
      expect(String(tomlBack.d)).toBe("2024-01-01T00:00:00Z");
      const yamlBack = Bun.YAML.parse(toYamlFromToml(value)) as {
        d: unknown;
      };
      expect(yamlBack.d).toBe("2024-01-01T00:00:00.000Z");
    });

    test("Temporal values round-trip: TOML keeps type, YAML keeps ISO string", () => {
      const value = {
        instant: Temporal.Instant.from("2024-01-01T00:00:00Z"),
        plain: Temporal.PlainDate.from("2024-01-01"),
      };
      const tomlBack = Bun.TOML.parse(toTomlDocument(value)) as {
        instant: unknown;
        plain: unknown;
      };
      expect(Object.prototype.toString.call(tomlBack.instant)).toBe(
        "[object Temporal.Instant]",
      );
      expect(String(tomlBack.instant)).toBe("2024-01-01T00:00:00Z");
      expect(Object.prototype.toString.call(tomlBack.plain)).toBe(
        "[object Temporal.PlainDate]",
      );
      expect(String(tomlBack.plain)).toBe("2024-01-01");
      expect(Bun.YAML.parse(toYamlFromToml(value))).toEqual({
        instant: "2024-01-01T00:00:00Z",
        plain: "2024-01-01",
      });
    });
  });

  test("stringify refuses values TOML cannot represent", () => {
    expect(() => Bun.TOML.stringify({ x: null })).toThrow(
      /cannot represent null/,
    );
    expect(() => Bun.TOML.stringify({ x: 1n })).toThrow(/BigInt/);
    expect(() =>
      Bun.TOML.stringify({ a: 1 }, (() => 2) as unknown as null),
    ).toThrow(/replacer/);
    // Function properties are skipped; a table with nothing left serializes empty.
    expect(Bun.TOML.stringify({ noop: () => {} })).toBe("");
  });
});
