/**
 * @file tests/bun_sha_contract.test.ts
 * @description Re-measures the `Bun.sha` reference page on the pinned runtime.
 * Measured 2026-12-04 on Bun 1.4.5+a7733435c: SHA-512/256, 32-byte `hashInto`, encoding overload.
 */

import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";

const SHA_ABC =
  "53048e2681941ef99b2e29b76b4c7dabe4c2d0c634fc6d46e0e2f13107e7af23";
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function captured(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("Bun.sha", () => {
  test("is SHA-512/256 and matches node:crypto for every accepted input shape", () => {
    expect(hex(Bun.sha("abc") as Uint8Array)).toBe(SHA_ABC);
    expect(hex(Bun.sha(bytes("abc")) as Uint8Array)).toBe(SHA_ABC);
    expect(hex(Bun.sha(bytes("abc").buffer as never) as Uint8Array)).toBe(
      SHA_ABC,
    );
    expect(
      hex(Bun.sha(new DataView(bytes("abc").buffer) as never) as Uint8Array),
    ).toBe(SHA_ABC);
    expect(hex(Bun.sha(Buffer.from("abc")) as Uint8Array)).toBe(SHA_ABC);
    expect(Bun.sha("abc", "hex")).toBe(SHA_ABC);
    expect(Bun.sha("", "hex")).toBe(
      createHash("sha512-256").update("").digest("hex"),
    );
  });

  test("hashInto writes 32 bytes and returns the buffer; a larger tail is untouched", () => {
    const into = new Uint8Array(32);
    expect(Bun.sha("abc", into) as Uint8Array).toBe(into);
    expect(hex(into)).toBe(SHA_ABC);

    const big = new Uint8Array(64).fill(0xff);
    expect(Bun.sha("abc", big) as Uint8Array).toBe(big);
    expect(hex(big.subarray(0, 32))).toBe(SHA_ABC);
    // Only the digest is written; the rest of a larger buffer keeps its prior bytes.
    expect(big.subarray(32).every((byte) => byte === 0xff)).toBe(true);

    const words = new Uint32Array(8);
    expect(Bun.sha("abc", words as never) as Uint32Array).toBe(words);
  });

  test("rejects bad input, short buffers and unknown encodings with the measured codes", () => {
    const tooSmall = captured(() => Bun.sha("abc", new Uint8Array(31)));
    expect(tooSmall).toBeInstanceOf(TypeError);
    expect((tooSmall as { code?: string }).code).toBe("ERR_INVALID_ARG_TYPE");
    expect((tooSmall as Error).message).toContain("at least 32 bytes");

    const badEncoding = captured(() => Bun.sha("abc", "nope" as never));
    expect((badEncoding as { code?: string }).code).toBe(
      "ERR_INVALID_ARG_VALUE",
    );

    // Pin: Bun.sha is SHA-512/256; "sha256" is NOT an algorithm argument and must keep throwing.
    const sha256Encoding = captured(() =>
      Bun.sha(new Uint8Array(0), "sha256" as never),
    );
    expect((sha256Encoding as { code?: string }).code).toBe(
      "ERR_INVALID_ARG_VALUE",
    );
    expect((sha256Encoding as Error).message).toContain(
      "Unknown encoding: sha256",
    );

    expect(() => Bun.sha(null as never)).toThrow(TypeError);
    const handle = captured(() => Bun.sha(Bun.file(import.meta.path) as never));
    expect(handle).toBeInstanceOf(TypeError);
    expect((handle as Error).message).toContain(
      "File blob cannot be used here",
    );
  });
});
