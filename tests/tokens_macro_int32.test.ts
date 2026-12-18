import { describe, expect, test } from "bun:test";
import {
  assertPositiveInt32,
  assertPow2Int32,
  compileKernelTokens,
} from "../design/tokens.macro.ts";

describe("tokens.macro int32 validation", () => {
  test("assertPositiveInt32 accepts in-range positive integers", () => {
    expect(assertPositiveInt32(1, "x")).toBe(1);
    expect(assertPositiveInt32(2147483647, "x")).toBe(2147483647);
  });

  test("assertPositiveInt32 rejects out-of-int32 values instead of wrapping", () => {
    // 4294967298 | 0 === 2: previously passed validation as 2.
    expect(() => assertPositiveInt32(4294967298, "x")).toThrow(
      "must be a positive int32",
    );
    expect(() => assertPositiveInt32(2147483648, "x")).toThrow(
      "must be a positive int32",
    );
    expect(() => assertPositiveInt32(-4294967294, "x")).toThrow(
      "must be a positive int32",
    );
    expect(() => assertPositiveInt32(0, "x")).toThrow(
      "must be a positive int32",
    );
    expect(() => assertPositiveInt32(1.5, "x")).toThrow(
      "must be a positive int32",
    );
  });

  test("assertPow2Int32 accepts in-range powers of two", () => {
    expect(assertPow2Int32(1, "x")).toBe(1);
    expect(assertPow2Int32(65536, "x")).toBe(65536);
    expect(assertPow2Int32(1073741824, "x")).toBe(1073741824);
  });

  test("assertPow2Int32 rejects wraparound and non-powers-of-two", () => {
    // 4295032832 | 0 === 65536: previously passed validation as 65536.
    expect(() => assertPow2Int32(4295032832, "x")).toThrow(
      "must be a positive power-of-2 int32",
    );
    expect(() => assertPow2Int32(4294967298, "x")).toThrow(
      "must be a positive power-of-2 int32",
    );
    expect(() => assertPow2Int32(3, "x")).toThrow(
      "must be a positive power-of-2 int32",
    );
    expect(() => assertPow2Int32(0, "x")).toThrow(
      "must be a positive power-of-2 int32",
    );
    expect(() => assertPow2Int32(-8, "x")).toThrow(
      "must be a positive power-of-2 int32",
    );
  });

  test("compileKernelTokens still compiles the shipped tokens.toml", () => {
    const compiled = compileKernelTokens();
    expect(compiled.wagerVelocityCapacity).toBeGreaterThan(0);
    expect(compiled.sourceBridgeWords).toBe(
      compiled.wagerVelocityCapacity >>> 5,
    );
    expect(compiled.casMaxRetries).toBeGreaterThan(0);
  });
});
