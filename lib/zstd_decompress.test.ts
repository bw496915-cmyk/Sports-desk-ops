import { describe, expect, test } from "bun:test";
import { ZstdDecodeError, ZstdDecoder } from "./zstd_decompress.ts";

describe("ZstdDecoder", () => {
  test("roundtrips empty, small, RLE, random, and multi-block JSONL payloads against Bun.zstdCompressSync", () => {
    const emptyCompressed = Bun.zstdCompressSync(new Uint8Array(0));
    expect(ZstdDecoder.decompress(emptyCompressed)).toEqual(new Uint8Array(0));

    const smallText = JSON.stringify({
      league: "NHL",
      away: "San Jose Sharks",
      home: "Toronto Maple Leafs",
      price: -125,
    });
    const smallCompressed = Bun.zstdCompressSync(
      new TextEncoder().encode(smallText),
    );
    expect(ZstdDecoder.decompressText(smallCompressed)).toBe(smallText);

    const rleBytes = new Uint8Array(150_000).fill(0x41);
    const rleCompressed = Bun.zstdCompressSync(rleBytes);
    expect(ZstdDecoder.decompress(rleCompressed)).toEqual(rleBytes);

    // Deterministic incompressible PRNG bytes (exercises raw blocks / raw literals)
    const randomBytes = new Uint8Array(40_000);
    let seed = 0x12345678;
    for (let i = 0; i < randomBytes.length; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      randomBytes[i] = (seed >>> 24) & 0xff;
    }
    const randomCompressed = Bun.zstdCompressSync(randomBytes);
    expect(ZstdDecoder.decompress(randomCompressed)).toEqual(randomBytes);

    // Multi-block realistic JSONL (>250 KB -> exercises treeless literals + repeat FSE tables)
    const rows: string[] = [];
    for (let i = 0; i < 650; i += 1) {
      rows.push(
        JSON.stringify({
          gameExternalId: `game-${i % 14}`,
          sport: "hockey",
          league: "NHL",
          propSubject: null,
          startUtc: "2026-11-12T00:07:00.000Z",
          isLive: false,
          homeName: "Toronto Maple Leafs",
          awayName: "San Jose Sharks",
          marketType: i % 2 === 0 ? "ml" : "tot",
          side: i % 2 === 0 ? "home" : "over",
          lineValue: i % 2 === 0 ? null : 5.5 + (i % 3) * 0.5,
          bookCode: ["PINNACLE", "DRAFTKINGS", "FANDUEL", "4C", "SHARPBOOKC"][
            i % 5
          ],
          price: -115 + (i % 17),
          observedAtMs: 1794440000000 + i * 1500,
          delayed: true,
        }),
      );
    }
    const largeJsonl = rows.join("\n") + "\n";
    const largeCompressed = Bun.zstdCompressSync(
      new TextEncoder().encode(largeJsonl),
      { level: 11 },
    );
    expect(ZstdDecoder.decompressText(largeCompressed)).toBe(largeJsonl);
  });

  test("decodes concatenated frames and skippable frames", () => {
    const partA = Bun.zstdCompressSync(new TextEncoder().encode("alpha-"));
    const partB = Bun.zstdCompressSync(new TextEncoder().encode("omega"));
    const skippable = new Uint8Array(12);
    // Skippable frame magic 0x184D2A53 LE: 53 2A 4D 18, length = 4, payload = deadbeef
    skippable.set(
      [0x53, 0x2a, 0x4d, 0x18, 0x04, 0x00, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef],
      0,
    );
    const combined = new Uint8Array(
      partA.length + skippable.length + partB.length,
    );
    combined.set(partA, 0);
    combined.set(skippable, partA.length);
    combined.set(partB, partA.length + skippable.length);

    expect(ZstdDecoder.decompressText(combined)).toBe("alpha-omega");
  });

  test("decodes real 4c-odds-archive R2 zstd vectors identically to Bun.zstdDecompressSync", () => {
    const vectors: readonly string[] = [
      // 4c/board/2026-10-19/2026-10-19T23-53-08-748Z/coverage.json.zst
      "KLUv/WA6AcUFAKKHGhxQiXVA/7e7MZIetISozMxOjJA5thm0SYyZVAIMD3JsvdYKY3KSSLoChzuosixc32PdizBdxOBG6edHzMx6mCIntjmuwtzYGutmQeQqGQSgcIeJsmEH6f+Rc5iqJKg4VyKKNUo5rEo/cgIdAF1rgpx3togDyBNzhwSc+2I7eBUwL9BTtRJ69r1y8Cowjw4Jg0/U4fE4kLjRQMYcdAiYUbk0ejTjBqKyASoichKyM4dOi0bDLAM=",
      // 4c/board/2026-11-12/2026-11-12T23-50-59-463Z/coverage.json.zst
      "KLUv/WAQA+0HAGLKIRxgpfKyRyrbWMIiRUsUlCSBKagMZNO7KTHIjVICA0R0Ql86tiQzryJn0sVidjKM34Kx55qojiBvu3Wv9viCvPKGbq/7+WLhUSxGPEcpPO5/4hpby51JhQEz8qZeNlL0B1JfKoxNqQNEv98MCENjI1kPgDIxMyMBG+m+omKFf6h21BSAKjEjQTEgYEITZB7PYaBsGvywzKP2BI6GmwGxxfVhnMfseKGR3A0TlhaIV1juHuQOWZnn2xLtU21wEhTvvZGUMPHR8ybh83vh9UqYYzL2H+bVWr0mdjJok8Dz3lvC50lAD2UxvL6XgmceIcfHqdiM0K6uKqDREMo=",
      // 4c/board/2026-11-12/2026-11-12T23-50-59-463Z/manifest.json.zst
      "KLUv/WAmBNUOAFabUyQQb/UG7H9a/WRIR0QR1lzIA9DTia2ocidMy4zSOpEiAgAEnApMAEoARgCU8iuVp6lduWDJ1BWzxKGkzAml746wr20xjsZtxByBJ8oRTo7jLQPPwjyLNVGYg4OYxmOi5okcx+CapWkWh2Mc24g9QeSv8J3tAmAE02vsXeFs2ryyNzSq51V/Iybpx4B7FV03Yhy74KUFs08Y2YhRthKmhAYVHemcF6WyelkB8WBZUrIQ+Z2vCVZgkdmUQlH5FSUjissP6OG2xQpbao6iSQu2XQqJBNyhte9wBqzz9zWxF9L6U9lWpLxW/5SQ4a+Ok7ZLNFwyyW/N6VWbs9TVarTlw0pVfioXj7GXGQCsVqYQKa5LTBr8ck54RP/SS9qN4ISryZer334qN8I+oJDGcUwhp9O8x77nnHMgR8M85n1XDtoHOebROA+0zhNIrXve7sY8INACkSEbDyBDpQryjCiYVHuWhMhYKwjRBMDiwQQbE2CAxygV7R5AgMfTHzgdwACPqDd85wGM4cEEHMIAGGBCD/4QgCH/jzgQlK5dMpDVwINJ0rEGiFo7SPww5IcTOPJ/OwJoPJfLTpJksZUgBGdfmreiM4njnxCXt2oacqgTQFjJkIKJ6dxTBg==",
    ];

    for (const b64 of vectors) {
      const compressed = Uint8Array.from(Buffer.from(b64, "base64"));
      const expected = Bun.zstdDecompressSync(compressed);
      const actual = ZstdDecoder.decompress(compressed);
      expect(actual).toEqual(expected);
      expect(ZstdDecoder.decompressText(compressed)).toBe(
        new TextDecoder().decode(expected),
      );
    }
  });

  test("fails closed on truncated input, invalid magic, dictionary frame, and output cap", () => {
    expect(() => ZstdDecoder.decompress(new Uint8Array([0x28, 0xb5]))).toThrow(
      ZstdDecodeError,
    );
    expect(() =>
      ZstdDecoder.decompress(new Uint8Array([0x00, 0x00, 0x00, 0x00])),
    ).toThrow(ZstdDecodeError);

    // Frame with Dictionary_ID_Flag = 1 (magic + fhd=0x21 + fcs=0 + dictId=1)
    const dictFrame = new Uint8Array([
      0x28, 0xb5, 0x2f, 0xfd, 0x21, 0x01, 0x00, 0x00,
    ]);
    try {
      ZstdDecoder.decompress(dictFrame);
      throw new Error("expected ZstdDecodeError");
    } catch (err) {
      expect(err).toBeInstanceOf(ZstdDecodeError);
      expect((err as ZstdDecodeError).code).toBe("ERR_ZSTD_UNSUPPORTED");
    }

    const compressed = Bun.zstdCompressSync(
      new TextEncoder().encode("x".repeat(5000)),
    );
    try {
      ZstdDecoder.decompress(compressed, 100);
      throw new Error("expected ZstdDecodeError");
    } catch (err) {
      expect(err).toBeInstanceOf(ZstdDecodeError);
      expect((err as ZstdDecodeError).code).toBe("ERR_ZSTD_LIMIT_EXCEEDED");
    }
  });
});
