import { describe, expect, test } from "bun:test";
import {
  assertOkJson,
  findPartnerRecord,
  isJsonContentType,
  parsePartnerConfig,
  parsePartnerConfigJson,
  partnerRecordsFromConfig,
  readResponseTextCapped,
  shouldWritePartnerConfig,
} from "../scripts/fetch-config.ts";

describe("isJsonContentType", () => {
  test("accepts application/json", () => {
    expect(isJsonContentType("application/json")).toBe(true);
  });
  test("accepts json with charset", () => {
    expect(isJsonContentType("application/json; charset=utf-8")).toBe(true);
  });
  test("rejects html and null", () => {
    expect(isJsonContentType("text/html")).toBe(false);
    expect(isJsonContentType(null)).toBe(false);
    expect(isJsonContentType(undefined)).toBe(false);
  });
});

describe("parsePartnerConfig", () => {
  test("partner-array shape (observed 2026-11-02 response)", () => {
    const parsed = parsePartnerConfig([
      { id: "118", name: "Buckeye 2", allow: "1" },
    ]);
    expect(parsed.shape).toBe("partner-array");
    expect(parsed.entryCount).toBe(1);
    expect(parsed.data).toEqual([{ id: "118", name: "Buckeye 2", allow: "1" }]);
  });

  test("partner-array accepts boolean allow and multiple records", () => {
    const parsed = parsePartnerConfig([
      { id: "118", name: "Buckeye 2", allow: false },
      { id: "119", name: "Second", allow: "0" },
    ]);
    expect(parsed.shape).toBe("partner-array");
    expect(parsed.entryCount).toBe(2);
  });

  test("accepts optional allow of string, number, boolean, or null", () => {
    for (const allow of ["2", 1, 0, true, false, null]) {
      const parsed = parsePartnerConfig([
        { id: "118", name: "Buckeye 2", allow },
      ]);
      expect(parsed.shape).toBe("partner-array");
      expect(parsed.data).toEqual([{ id: "118", name: "Buckeye 2", allow }]);
    }
    const omitted = parsePartnerConfig([{ id: "118", name: "Buckeye 2" }]);
    expect(omitted.shape).toBe("partner-array");
    expect(omitted.data).toEqual([{ id: "118", name: "Buckeye 2" }]);
  });

  test("rejects malformed partner-array entries instead of coercing", () => {
    expect(
      parsePartnerConfig([{ id: 118, name: "Buckeye 2", allow: "1" }]).shape,
    ).toBe("unknown");
    expect(
      parsePartnerConfig([{ id: "", name: "Buckeye 2", allow: "1" }]).shape,
    ).toBe("unknown");
    expect(
      parsePartnerConfig([{ id: "   ", name: "Buckeye 2", allow: "1" }]).shape,
    ).toBe("unknown");
    expect(parsePartnerConfig([{ id: "118", allow: "1" }]).shape).toBe(
      "unknown",
    );
    expect(parsePartnerConfig([{ id: "118", name: 5, allow: "1" }]).shape).toBe(
      "unknown",
    );
    expect(
      parsePartnerConfig([{ id: "118", name: "Buckeye 2", allow: {} }]).shape,
    ).toBe("unknown");
    expect(
      parsePartnerConfig([{ id: "118", name: "Buckeye 2", allow: [] }]).shape,
    ).toBe("unknown");
    expect(
      parsePartnerConfig([
        { id: "118", name: "Buckeye 2", allow: Number.POSITIVE_INFINITY },
      ]).shape,
    ).toBe("unknown");
    expect(
      parsePartnerConfig([
        { id: "118", name: "Buckeye 2", allow: "x".repeat(33) },
      ]).shape,
    ).toBe("unknown");
    expect(parsePartnerConfig([]).shape).toBe("unknown");
    expect(
      parsePartnerConfig([
        { id: "118", name: "Buckeye 2", allow: "1" },
        { id: "118", name: "Duplicate", allow: "1" },
      ]).shape,
    ).toBe("unknown");
    expect(
      parsePartnerConfig([
        { id: "1".repeat(33), name: "Too long id", allow: "1" },
      ]).shape,
    ).toBe("unknown");
    expect(
      parsePartnerConfig([{ id: "118", name: "x".repeat(129), allow: "1" }])
        .shape,
    ).toBe("unknown");
  });

  test("rejects more than the partner-record bound", () => {
    const records = Array.from({ length: 65 }, (_, index) => ({
      id: `p${index}`,
      name: `Partner ${index}`,
      allow: "1",
    }));
    expect(parsePartnerConfig(records).shape).toBe("unknown");
  });

  test("partners-array shape", () => {
    const { shape, entryCount } = parsePartnerConfig({
      partners: [{ id: "1" }, { id: "2" }],
    });
    expect(shape).toBe("partners-array");
    expect(entryCount).toBe(2);
  });

  test("keyed-map shape", () => {
    const { shape, entryCount } = parsePartnerConfig({
      p1: { id: "p1" },
      p2: { id: "p2" },
      p3: { id: "p3" },
    });
    expect(shape).toBe("keyed-map");
    expect(entryCount).toBe(3);
  });

  test("data-meta shape", () => {
    const { shape, entryCount } = parsePartnerConfig({
      data: { theme: "dark" },
      meta: { version: 1 },
    });
    expect(shape).toBe("data-meta");
    expect(entryCount).toBe(1); // data is an object with 1 key
  });

  test("unknown shape for non-objects", () => {
    expect(parsePartnerConfig(null).shape).toBe("unknown");
    expect(parsePartnerConfig("not json").shape).toBe("unknown");
    expect(parsePartnerConfig([1, 2, 3]).shape).toBe("unknown");
  });
});

describe("parsePartnerConfigJson", () => {
  test("parses the observed partner-array and strips unknown keys from parsed data", () => {
    const raw = JSON.stringify([
      { id: "118", name: "Buckeye 2", allow: "1", extra: "ignored" },
    ]);
    const parsed = parsePartnerConfigJson(raw);
    expect(parsed.shape).toBe("partner-array");
    expect(parsed.entryCount).toBe(1);
    expect(parsed.data).toEqual([{ id: "118", name: "Buckeye 2", allow: "1" }]);
  });

  test("rejects malformed JSON and bodies over the 64KB cap before parse", () => {
    expect(parsePartnerConfigJson("not json").shape).toBe("unknown");
    const huge = JSON.stringify([
      { id: "118", name: "Buckeye 2", allow: "1", pad: "x".repeat(65 * 1024) },
    ]);
    expect(parsePartnerConfigJson(huge).shape).toBe("unknown");
  });

  test("64KB cap counts UTF-8 bytes, not JS string length", () => {
    const base = (pad: string) =>
      JSON.stringify([{ id: "118", name: "Buckeye 2", allow: "1", pad }]);
    const multibyte = base("é".repeat(33_000));
    expect(multibyte.length).toBeLessThan(65536);
    expect(new TextEncoder().encode(multibyte).byteLength).toBeGreaterThan(
      65536,
    );
    expect(parsePartnerConfigJson(multibyte).shape).toBe("unknown");

    const fitting = base("x".repeat(Math.max(0, 65536 - base("").length)));
    expect(new TextEncoder().encode(fitting).byteLength).toBeLessThanOrEqual(
      65536,
    );
    expect(parsePartnerConfigJson(fitting).shape).toBe("partner-array");
  });
});

describe("shouldWritePartnerConfig", () => {
  test("allows recognised shapes and refuses unknown/malformed payloads", () => {
    expect(
      shouldWritePartnerConfig(
        parsePartnerConfig([{ id: "118", name: "Buckeye 2", allow: "1" }]),
      ),
    ).toBe(true);
    expect(
      shouldWritePartnerConfig(parsePartnerConfig({ partners: [{ id: "1" }] })),
    ).toBe(true);
    expect(
      shouldWritePartnerConfig(
        parsePartnerConfig([{ id: 118, name: "Buckeye 2", allow: "1" }]),
      ),
    ).toBe(false);
    expect(shouldWritePartnerConfig(parsePartnerConfigJson("not json"))).toBe(
      false,
    );
    // Decision: an empty partner array is refused so a truncated response cannot clobber the file.
    expect(shouldWritePartnerConfig(parsePartnerConfig([]))).toBe(false);
  });
});

describe("partner record lookup", () => {
  const parsed = parsePartnerConfig([
    { id: "118", name: "Buckeye 2", allow: "1" },
    { id: "119", name: "Second", allow: false },
  ]);

  test("returns validated records and finds by exact string id", () => {
    expect(partnerRecordsFromConfig(parsed).map((record) => record.id)).toEqual(
      ["118", "119"],
    );
    expect(findPartnerRecord(parsed, "118")).toEqual({
      id: "118",
      name: "Buckeye 2",
      allow: "1",
    });
    expect(findPartnerRecord(parsed, "119")).toEqual({
      id: "119",
      name: "Second",
      allow: false,
    });
    expect(findPartnerRecord(parsed, 118 as unknown as string)).toBeNull();
    expect(findPartnerRecord(parsed, "999")).toBeNull();
    expect(
      findPartnerRecord(parsePartnerConfig({ partners: [] }), "118"),
    ).toBeNull();
  });
});

describe("readResponseTextCapped", () => {
  test("reads bodies up to the byte limit and stops oversize streams", async () => {
    const small = new Response("hello");
    expect(await readResponseTextCapped(small, 10)).toBe("hello");

    const exact = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("12345"));
          controller.enqueue(new TextEncoder().encode("67890"));
          controller.close();
        },
      }),
    );
    expect(await readResponseTextCapped(exact, 10)).toBe("1234567890");

    const over = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("12345"));
          controller.enqueue(new TextEncoder().encode("678901"));
          controller.close();
        },
      }),
    );
    expect(await readResponseTextCapped(over, 10)).toBeNull();
  });

  test("caps streamed bytes (not chars) and cancels the source on overflow", async () => {
    let cancelled = false;
    const multibyteOver = new Response(
      new ReadableStream({
        start(controller) {
          // 3 JS chars, 6 UTF-8 bytes; limit 5 must reject on byte length.
          controller.enqueue(new TextEncoder().encode("ééé"));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
    expect(await readResponseTextCapped(multibyteOver, 5)).toBeNull();
    expect(cancelled).toBe(true);

    const multibyteFits = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("éé"));
          controller.close();
        },
      }),
    );
    expect(await readResponseTextCapped(multibyteFits, 4)).toBe("éé");
  });
});

describe("assertOkJson", () => {
  test("happy path: ok + json does not throw", () => {
    const r = new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    expect(() => assertOkJson(r)).not.toThrow();
  });

  test("302 redirect to login throws with location", () => {
    const r = new Response("", {
      status: 302,
      headers: { location: "/login?next=/manager-tools/" },
    });
    expect(() => assertOkJson(r)).toThrow(/redirected/);
    expect(() => assertOkJson(r)).toThrow(/GSID likely expired/);
  });

  test("non-ok status throws", () => {
    const r = new Response("Not Found", { status: 404 });
    expect(() => assertOkJson(r)).toThrow(/HTTP 404/);
  });

  test("200 html login page throws (the GSID-expired trap)", () => {
    const r = new Response("<html><body>Login</body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
    expect(() => assertOkJson(r)).toThrow(/not JSON/);
    expect(() => assertOkJson(r)).toThrow(/login HTML page/);
  });
});
