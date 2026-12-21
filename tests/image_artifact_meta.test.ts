/**
 * @file tests/image_artifact_meta.test.ts
 * @description Bounds, format narrowing and sealed-byte isolation for `ImageArtifactMeta`, all
 * derived from the native Bun.Image and CryptoHasher surface on the 1.4.5 pin.
 */
import { describe, expect, test } from "bun:test";

import { inspect } from "bun";

import {
  type AllowedImageFormat,
  ImageArtifactMeta,
  MAX_IMAGE_DIMENSION_PX,
  MAX_IMAGE_TOTAL_PIXELS,
} from "../src/odds/image-artifact-meta.ts";
import { png1x1 } from "./support/image_fixtures.ts";

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(
    parts.reduce((total, part) => total + part.byteLength, 0),
  );
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function jpeg1x1(): Promise<Uint8Array> {
  return new Bun.Image(png1x1()).jpeg().bytes();
}

async function webp1x1(): Promise<Uint8Array> {
  return new Bun.Image(png1x1()).webp().bytes();
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength);
  for (let i = 0; i < 4; i += 1) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  view.setUint32(
    8 + data.byteLength,
    Bun.hash.crc32(chunk.subarray(4, 8 + data.byteLength)) >>> 0,
  );
  return chunk;
}

/** Header-only PNG: metadata reads dimensions without allocating a pixel buffer. */
function pngHeader(width: number, height: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return concat(
    Uint8Array.fromHex("89504e470d0a1a0a"),
    pngChunk("IHDR", ihdr),
    pngChunk("IEND", new Uint8Array(0)),
  );
}

const GIF_1X1 = Uint8Array.fromBase64(
  "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
);

describe("ImageArtifactMeta.probeBytes", () => {
  test("copies the source and toBytes() returns isolated copies", async () => {
    const source = png1x1();
    const expected = source.slice();
    const meta = await ImageArtifactMeta.probeBytes(source);
    const digest = meta.sha256Hex;

    source.fill(0);
    expect(meta.sha256Hex).toBe(digest);

    const first = meta.toBytes();
    const second = meta.toBytes();
    expect(first).not.toBe(second);
    expect(first).toEqual(expected);
    expect(meta.byteLength).toBe(expected.byteLength);

    first[0] = 0;
    expect(meta.toBytes()[0]).toBe(0x89);
    expect(meta.sha256Hex).toBe(digest);
  });

  test("accepts a typed-array subview without sealing the backing buffer", async () => {
    const png = png1x1();
    const backing = new Uint8Array(png.byteLength + 4);
    backing.set(png, 2);
    const meta = await ImageArtifactMeta.probeBytes(
      backing.subarray(2, 2 + png.byteLength),
    );

    const digest = meta.sha256Hex;
    backing.fill(0);
    expect(meta.byteLength).toBe(png.byteLength);
    expect(meta.sha256Hex).toBe(digest);
  });

  test("rejects empty, oversized and invalid probe budgets", async () => {
    await expect(
      ImageArtifactMeta.probeBytes(new Uint8Array(0)),
    ).rejects.toThrow(/ERR_IMAGE_BOUNDS/);
    await expect(
      ImageArtifactMeta.probeBytes(new Uint8Array(8), 4),
    ).rejects.toThrow(/ERR_IMAGE_BOUNDS/);
    for (const budget of [0, -1, 1.5, Number.NaN]) {
      await expect(
        ImageArtifactMeta.probeBytes(png1x1(), budget),
      ).rejects.toThrow(/ERR_IMAGE_BOUNDS/);
    }
  });

  test("narrows formats to png, jpeg and webp", async () => {
    const cases: ReadonlyArray<[Uint8Array, AllowedImageFormat]> = [
      [png1x1(), "png"],
      [await jpeg1x1(), "jpeg"],
      [await webp1x1(), "webp"],
    ];
    for (const [bytes, format] of cases) {
      const meta = await ImageArtifactMeta.probeBytes(bytes);
      expect(meta.format).toBe(format);
    }

    await expect(ImageArtifactMeta.probeBytes(GIF_1X1)).rejects.toThrow(
      /ERR_IMAGE_FORMAT_UNSUPPORTED: gif/,
    );
  });

  test("enforces edge and total-pixel ceilings", async () => {
    await expect(
      ImageArtifactMeta.probeBytes(pngHeader(MAX_IMAGE_DIMENSION_PX + 1, 1)),
    ).rejects.toThrow(/ERR_IMAGE_DIMENSIONS_INVALID/);

    await expect(
      ImageArtifactMeta.probeBytes(
        pngHeader(10_000, MAX_IMAGE_TOTAL_PIXELS / 10_000 + 1),
      ),
    ).rejects.toThrow(/ERR_IMAGE_DIMENSIONS_INVALID/);

    const within = await ImageArtifactMeta.probeBytes(pngHeader(6_000, 6_000));
    expect(within.width * within.height).toBeLessThan(MAX_IMAGE_TOTAL_PIXELS);
  });

  test("summary, JSON and inspection never expose the sealed bytes", async () => {
    const meta = await ImageArtifactMeta.probeBytes(png1x1());
    const summary = meta.toSummary();
    expect(Object.isFrozen(meta)).toBe(true);
    expect(Object.isFrozen(summary)).toBe(true);
    expect(meta.toJSON()).toEqual(summary);
    expect(summary.byteLength).toBe(png1x1().byteLength);
    expect(summary.sha256Hex).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(summary).sort()).toEqual([
      "byteLength",
      "format",
      "height",
      "sha256Hex",
      "width",
    ]);

    const rendered = inspect(meta);
    expect(rendered).toContain("ImageArtifactMeta(png 1x1");
    expect(rendered).toContain(meta.sha256Hex.slice(0, 12));
  });
});

describe("Bun.Image surface used by the artifact probe", () => {
  test("metadata exposes only dimensions and format", async () => {
    const meta = await new Bun.Image(png1x1()).metadata();
    expect(Object.keys(meta).sort()).toEqual(["format", "height", "width"]);
  });

  test("terminals exist and the fictional chainables do not", () => {
    for (const method of ["bytes", "buffer", "toBuffer", "blob", "metadata"]) {
      expect(Object.hasOwn(Bun.Image.prototype, method)).toBe(true);
    }
    for (const method of [
      "arrayBuffer",
      "extract",
      "toFormat",
      "blur",
      "grayscale",
      "sharpen",
      "composite",
    ]) {
      expect(Object.hasOwn(Bun.Image.prototype, method)).toBe(false);
    }
  });
});
