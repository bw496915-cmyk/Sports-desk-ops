/**
 * @file src/lib/zcached_codec.ts
 * @description Fail-closed Bun/Node decoder for GS Manager Tools `zcached-`
 * localStorage payloads (UTF-16LE packed + 4-byte magic `0xE1 0x1B 0x25 0x08` + raw Deflate).
 */

import { deflateRawSync, inflateRawSync } from "node:zlib";

export const ZCACHED_HEADER_BYTES = [0xe1, 0x1b, 0x25, 0x08] as const;
const ZCACHED_HEADER_LEN = 4;
const DEFAULT_MAX_INFLATE_BYTES = 16 * 1024 * 1024;
const textDecoder = new TextDecoder("utf-8", { fatal: true });
const textEncoder = new TextEncoder();

/**
 * Unpacks a UTF-16LE `zcached-` string, verifies the 4-byte magic header
 * (`0xE1, 0x1B, 0x25, 0x08`), inflates with `maxOutputLength` cap, and parses JSON.
 */
export function decodeZcachedPayload(
  rawUtf16: string,
  maxOutputBytes: number = DEFAULT_MAX_INFLATE_BYTES,
): unknown {
  if (typeof rawUtf16 !== "string" || rawUtf16.length === 0) {
    throw new Error("ERR_ZCACHED_TRUNCATED_HEADER");
  }

  // Small zcached-* keys store raw JSON ({ / [) without the 4-byte magic header.
  const firstCode = rawUtf16.charCodeAt(0);
  if (firstCode === 0x7b || firstCode === 0x5b) {
    return JSON.parse(rawUtf16) as unknown;
  }

  if (rawUtf16.length < 2) {
    throw new Error("ERR_ZCACHED_TRUNCATED_HEADER");
  }

  const bytes = new Uint8Array(rawUtf16.length * 2);
  for (let i = 0; i < rawUtf16.length; i++) {
    const code = rawUtf16.charCodeAt(i);
    bytes[i * 2] = code & 0xff;
    bytes[i * 2 + 1] = code >>> 8;
  }

  if (
    bytes[0] !== ZCACHED_HEADER_BYTES[0] ||
    bytes[1] !== ZCACHED_HEADER_BYTES[1] ||
    bytes[2] !== ZCACHED_HEADER_BYTES[2] ||
    bytes[3] !== ZCACHED_HEADER_BYTES[3]
  ) {
    throw new Error("ERR_ZCACHED_INVALID_MAGIC");
  }

  const inflated = inflateRawSync(bytes.subarray(ZCACHED_HEADER_LEN), {
    maxOutputLength: maxOutputBytes,
  });
  return JSON.parse(textDecoder.decode(inflated)) as unknown;
}

/** Encodes a JSON value into the GS Manager `zcached-` UTF-16LE + magic + raw-deflate format. */
export function encodeZcachedPayload(value: unknown): string {
  const deflated = deflateRawSync(textEncoder.encode(JSON.stringify(value)));
  const totalLen = ZCACHED_HEADER_LEN + deflated.byteLength;
  const paddedLen = (totalLen & 1) === 1 ? totalLen + 1 : totalLen;
  const packed = new Uint8Array(paddedLen);
  packed[0] = ZCACHED_HEADER_BYTES[0];
  packed[1] = ZCACHED_HEADER_BYTES[1];
  packed[2] = ZCACHED_HEADER_BYTES[2];
  packed[3] = ZCACHED_HEADER_BYTES[3];
  packed.set(deflated, ZCACHED_HEADER_LEN);

  let out = "";
  for (let i = 0; i < packed.byteLength; i += 2) {
    const code = packed[i]! | (packed[i + 1]! << 8);
    out += String.fromCharCode(code);
  }
  return out;
}

export interface ZcachedMarketEntry {
  readonly marketId: number;
  readonly name: string;
  readonly sportId: number | null;
}

/**
 * Recursively traverses a decoded `zcached-` object/array tree and extracts
 * `marketId -> { marketId, name, sportId }` entries.
 */
export function extractMarketDictionaryFromZcached(
  root: unknown,
): Map<number, ZcachedMarketEntry> {
  const out = new Map<number, ZcachedMarketEntry>();
  const seen = new Set<object>();
  const stack: unknown[] = [root];

  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object") continue;
    if (seen.has(node)) continue;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) stack.push(node[i]);
      continue;
    }

    const rec = node as Record<string, unknown>;
    const rawId = rec.marketId ?? rec.id;
    const rawName = rec.name ?? rec.title;
    if (
      typeof rawId === "number" &&
      Number.isInteger(rawId) &&
      rawId > 0 &&
      typeof rawName === "string" &&
      rawName.trim().length > 0
    ) {
      const sportId =
        typeof rec.sportId === "number" && Number.isInteger(rec.sportId)
          ? rec.sportId
          : null;
      out.set(rawId, {
        marketId: rawId,
        name: rawName.trim(),
        sportId,
      });
    }

    for (const val of Object.values(rec)) {
      if (val !== null && typeof val === "object") stack.push(val);
    }
  }

  return out;
}

export interface DisjointZcachedCatalogs {
  readonly sports: Map<number, string>;
  readonly leagues: Map<number, string>;
  readonly markets: Map<number, ZcachedMarketEntry>;
  readonly circles: Map<number, string>;
}

/**
 * Partitions decoded `zcached-*` nodes into disjoint `sports`, `leagues`, `markets`,
 * and `circles` tables so shared numeric IDs (e.g. `sportId: 5` vs `marketId: 5`)
 * never overwrite each other.
 */
export function extractDisjointZcachedCatalogs(
  root: unknown,
): DisjointZcachedCatalogs {
  const sports = new Map<number, string>();
  const leagues = new Map<number, string>();
  const markets = new Map<number, ZcachedMarketEntry>();
  const circles = new Map<number, string>();
  const seen = new Set<object>();
  const stack: Array<{ readonly node: unknown; readonly bucket: string }> = [
    { node: root, bucket: "" },
  ];

  while (stack.length > 0) {
    const item = stack.pop()!;
    const node = item.node;
    if (node === null || typeof node !== "object") continue;
    if (seen.has(node)) continue;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        stack.push({ node: node[i], bucket: item.bucket });
      }
      continue;
    }

    const rec = node as Record<string, unknown>;
    const rawName =
      typeof rec.name === "string"
        ? rec.name.trim()
        : typeof rec.title === "string"
          ? rec.title.trim()
          : "";

    if (
      typeof rec.marketId === "number" &&
      Number.isInteger(rec.marketId) &&
      rec.marketId > 0 &&
      rawName
    ) {
      const sportId =
        typeof rec.sportId === "number" && Number.isInteger(rec.sportId)
          ? rec.sportId
          : null;
      markets.set(rec.marketId, {
        marketId: rec.marketId,
        name: rawName,
        sportId,
      });
    } else if (
      typeof rec.leagueId === "number" &&
      Number.isInteger(rec.leagueId) &&
      rec.leagueId > 0 &&
      rawName
    ) {
      leagues.set(rec.leagueId, rawName);
    } else if (
      typeof rec.circleId === "number" &&
      Number.isInteger(rec.circleId) &&
      rec.circleId > 0 &&
      rawName
    ) {
      circles.set(rec.circleId, rawName);
    } else if (
      typeof rec.id === "number" &&
      Number.isInteger(rec.id) &&
      rec.id > 0 &&
      rawName &&
      item.bucket !== ""
    ) {
      if (item.bucket === "sports") sports.set(rec.id, rawName);
      else if (item.bucket === "leagues") leagues.set(rec.id, rawName);
      else if (item.bucket === "activeCircles" || item.bucket === "circles")
        circles.set(rec.id, rawName);
      else if (item.bucket === "markets") {
        const sportId =
          typeof rec.sportId === "number" && Number.isInteger(rec.sportId)
            ? rec.sportId
            : null;
        markets.set(rec.id, { marketId: rec.id, name: rawName, sportId });
      }
    } else if (
      typeof rec.sportId === "number" &&
      Number.isInteger(rec.sportId) &&
      rec.sportId > 0 &&
      rawName &&
      rec.id === undefined &&
      (item.bucket === "" || item.bucket === "sports") &&
      !("markets" in rec && Array.isArray(rec.markets))
    ) {
      sports.set(rec.sportId, rawName);
    }

    for (const [k, val] of Object.entries(rec)) {
      if (val !== null && typeof val === "object") {
        const nextBucket =
          k === "sports" ||
          k === "leagues" ||
          k === "markets" ||
          k === "activeCircles" ||
          k === "circles"
            ? k
            : item.bucket;
        stack.push({ node: val, bucket: nextBucket });
      }
    }
  }

  return { sports, leagues, markets, circles };
}
