/**
 * SentinelCounter + debug helpers: distinct-by-rowKey counting with a
 * per-wire-code breakdown, persisted round-trip, custom inspect form,
 * and table shaping (null → "—", long cells truncated).
 */
import { describe, expect, test } from "bun:test";

import { formatTable, inspectLine } from "../lib/debug.ts";
import {
  parseSentinelCounter,
  SentinelCounter,
  serializeSentinelCounter,
} from "../lib/ticker_rules.ts";

describe("SentinelCounter", () => {
  test("dedupes by rowKey, breaks down by wire code, custom inspect renders total+codes+last", () => {
    const c = new SentinelCounter();
    expect(c.record("S", "k1", Date.parse("2026-12-15T15:55:03.100Z"))).toBe(
      true,
    );
    expect(c.record("S", "k1", Date.now())).toBe(false); // dup key
    const t1 = Date.parse("2026-12-15T15:55:03.100Z");
    expect(c.record("P", "k2", t1)).toBe(true);
    expect(c.record("p", "k3", t1)).toBe(true); // code normalized upper
    expect(c.record("", "k4", t1)).toBe(true); // empty → "?"
    expect(c.total).toBe(4);
    expect(c.byCode().get("S")).toBe(1);
    expect(c.byCode().get("P")).toBe(2);
    expect(c.byCode().get("?")).toBe(1);

    const rendered = Bun.inspect(c);
    expect(rendered).toContain("SentinelCounter total=4 (P=2 ?=");
    expect(rendered).toContain("S=1");
    expect(rendered).toContain("last=2026-12-15T15:55:03.100Z");
    // Deterministic ordering: count desc, then code asc.
    expect(rendered.indexOf("P=2")).toBeLessThan(rendered.indexOf("S=1"));
  });

  test("empty counter renders none; serialize/parse round-trips counts", () => {
    expect(Bun.inspect(new SentinelCounter())).toContain("total=0 (none)");

    const c = new SentinelCounter({ S: 23, P: 14 });
    expect(c.total).toBe(37);
    const restored = parseSentinelCounter(serializeSentinelCounter(c));
    expect(restored.total).toBe(37);
    expect(restored.byCode().get("S")).toBe(23);
    // Dedup restarts fresh after restore (seen-set is in-memory only).
    expect(restored.record("S", "fresh-key")).toBe(true);
    expect(restored.total).toBe(38);

    expect(parseSentinelCounter(null).total).toBe(0);
    expect(parseSentinelCounter("not json").total).toBe(0);
    expect(parseSentinelCounter('{"byCode":{"S":-1,"P":"x"}}').total).toBe(0);
  });
});

describe("debug helpers", () => {
  test("inspectLine is compact, sorted, ANSI-free", () => {
    const line = inspectLine({ b: 1, a: "x" });
    expect(line).not.toContain("\u001b");
    expect(line.indexOf("a:")).toBeLessThan(line.indexOf("b:"));
    expect(line).not.toContain("\n");
  });

  test("formatTable shapes null/objects/long strings and honors column subset", () => {
    const table = formatTable(
      [
        {
          slug: "single/props",
          thread: 57,
          name: null,
          note: { nested: true },
        },
        { slug: "ops", thread: 55, name: "Ops", note: "y".repeat(80) },
      ],
      ["slug", "thread", "name", "note"],
    );
    expect(table).toContain("single/props");
    expect(table).toContain("—"); // null name
    expect(table).toContain("nested: true"); // nested rendered compact at depth 0
    expect(table).not.toContain("y".repeat(60)); // long cell truncated
    expect(table).not.toContain("\u001b"); // piped output: no ANSI
  });
});
