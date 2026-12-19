import { describe, expect, test } from "bun:test";
import {
  hasReconciledMarket,
  reconcileManagerZCacheWithPpmCatalog,
} from "../src/lib/gslive_manager_catalog_reconciler.ts";
import {
  ERR_RFC6902_FORBIDDEN_KEY,
  ERR_RFC6902_TEST_FAILED,
  applyGSLiveRfc6902PatchBatch,
} from "../src/lib/gslive_rfc6902_sync.ts";
import {
  decodeZcachedPayload,
  encodeZcachedPayload,
  extractDisjointZcachedCatalogs,
  extractMarketDictionaryFromZcached,
} from "../src/lib/zcached_codec.ts";

describe("zcached_codec", () => {
  test("round-trips UTF-16LE + 0xE1 0x1B 0x25 0x08 magic + raw deflate and extracts markets", () => {
    const sample = {
      sports: [
        {
          sportId: 2,
          markets: [
            { marketId: 101, name: "Total Corners", sportId: 2 },
            { id: 986, title: "Total Throw-ins", sportId: 2 },
          ],
        },
        {
          sportId: 3,
          markets: [
            { marketId: 2377, name: "Team1 Total Tackles", sportId: 3 },
          ],
        },
      ],
    };

    const encoded = encodeZcachedPayload(sample);
    // Magic header 0xE1 0x1B -> 0x1BE1 ('ᯡ'), 0x25 0x08 -> 0x0825 ('ࠥ')
    expect(encoded.charCodeAt(0)).toBe(0x1be1);
    expect(encoded.charCodeAt(1)).toBe(0x0825);

    const decoded = decodeZcachedPayload(encoded);
    expect(decoded).toEqual(sample);

    const dict = extractMarketDictionaryFromZcached(decoded);
    expect(dict.get(101)).toEqual({
      marketId: 101,
      name: "Total Corners",
      sportId: 2,
    });
    expect(dict.get(986)).toEqual({
      marketId: 986,
      name: "Total Throw-ins",
      sportId: 2,
    });
    expect(dict.get(2377)).toEqual({
      marketId: 2377,
      name: "Team1 Total Tackles",
      sportId: 3,
    });
  });

  test("fails closed on truncated header, bad magic, and maxOutputBytes zip-bomb cap", () => {
    expect(() => decodeZcachedPayload("")).toThrow(
      "ERR_ZCACHED_TRUNCATED_HEADER",
    );
    expect(() => decodeZcachedPayload("ABCD")).toThrow(
      "ERR_ZCACHED_INVALID_MAGIC",
    );

    const big = encodeZcachedPayload({ pad: "A".repeat(10_000) });
    expect(() => decodeZcachedPayload(big, 512)).toThrow();
  });

  test("decodes uncompressed raw JSON zcached-* stores and partitions disjoint ID spaces", () => {
    expect(decodeZcachedPayload('{"activeCircles":[1,5]}')).toEqual({
      activeCircles: [1, 5],
    });
    expect(decodeZcachedPayload("[1,2,3]")).toEqual([1, 2, 3]);

    const disjoint = extractDisjointZcachedCatalogs({
      sports: [{ id: 5, name: "Hockey" }],
      markets: [{ id: 5, name: "Total", sportId: 5 }],
      activeCircles: [{ id: 5, name: "VIP Circle" }],
    });
    expect(disjoint.sports.get(5)).toBe("Hockey");
    expect(disjoint.markets.get(5)?.name).toBe("Total");
    expect(disjoint.circles.get(5)).toBe("VIP Circle");
  });

  test("applyGSLiveRfc6902PatchBatch applies patches and blocks prototype pollution", () => {
    const state = {
      root: { markets: [{ id: 101, name: "Total Corners" }] } as Record<
        string,
        unknown
      >,
      patchGenerationU32: 0,
      appliedOpCount: 0,
    };

    applyGSLiveRfc6902PatchBatch(state, [
      { op: "test", path: "/markets/0/id", value: 101 },
      { op: "replace", path: "/markets/0/name", value: "Total Corners (Live)" },
      {
        op: "add",
        path: "/markets/-",
        value: { id: 986, name: "Total Throw-ins" },
      },
    ]);
    expect(state.patchGenerationU32).toBe(1);
    expect(state.appliedOpCount).toBe(3);
    expect(
      (state.root.markets as Array<{ id: number; name: string }>)[1]?.id,
    ).toBe(986);

    expect(() =>
      applyGSLiveRfc6902PatchBatch(state, [
        { op: "add", path: "/__proto__/polluted", value: true },
      ]),
    ).toThrow(ERR_RFC6902_FORBIDDEN_KEY);

    expect(() =>
      applyGSLiveRfc6902PatchBatch(state, [
        { op: "test", path: "/markets/0/id", value: 999 },
      ]),
    ).toThrow(ERR_RFC6902_TEST_FAILED);
  });

  test("reconcileManagerZCacheWithPpmCatalog builds Uint32Array bitset and detects drift", () => {
    const disjoint = extractDisjointZcachedCatalogs({
      sports: [{ id: 2, name: "Soccer" }],
      markets: [
        { id: 101, name: "Total Corners", sportId: 2 },
        { id: 986, name: "Total Throw-ins", sportId: 2 },
        { id: 2975, name: "Manager Extra", sportId: 2 },
      ],
    });

    const report = reconcileManagerZCacheWithPpmCatalog(disjoint, [
      { marketId: 101, name: "total  corners" },
      { marketId: 986, name: "Throw-Ins Total" },
      { marketId: 2255, name: "Team Total Corners" },
    ]);

    expect(report.zcachedCount).toBe(3);
    expect(report.ppmCount).toBe(3);
    expect(report.matchedCount).toBe(2);
    expect(report.managerOnlyIds).toEqual([2975]);
    expect(report.ppmOnlyIds).toEqual([2255]);
    expect(report.nameDrift).toEqual([
      {
        marketId: 986,
        zcachedName: "Total Throw-ins",
        ppmName: "Throw-Ins Total",
      },
    ]);
    expect(hasReconciledMarket(report.bitsetWords, 101)).toBe(true);
    expect(hasReconciledMarket(report.bitsetWords, 2975)).toBe(true);
    expect(hasReconciledMarket(report.bitsetWords, 2255)).toBe(false);
  });
});
