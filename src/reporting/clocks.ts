/**
 * @file src/reporting/clocks.ts
 * @description Strict separation between wall-clock Unix epoch milliseconds (`WallClock.nowMs()`)
 * and monotonic nanosecond elapsed clocks (`MonotonicClock.nowNs()`), plus lazy CSPRNG hex
 * generation (never invoked at module evaluation time).
 */

export interface WallClockSource {
  nowMs(): number;
}

export interface MonotonicClockSource {
  nowNs(): bigint;
}

export class WallClock {
  /** Wall-clock Unix epoch milliseconds for capture timestamps and URL cache-busters. */
  static nowMs(): number {
    return Date.now();
  }
}

export class MonotonicClock {
  /** Monotonic nanoseconds for elapsed durations; immune to wall-clock adjustments. */
  static nowNs(): bigint {
    return BigInt(Math.trunc(Bun.nanoseconds()));
  }
}

export class LazyCsprng {
  /** Generate a lowercase hex string from CSPRNG bytes lazily on invocation. */
  static randomHex(byteLength = 16): string {
    if (
      !Number.isInteger(byteLength) ||
      byteLength < 1 ||
      byteLength > 64
    ) {
      throw new RangeError(
        `LazyCsprng.randomHex byteLength must be an integer in [1, 64], received ${String(byteLength)}`,
      );
    }
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return Buffer.from(bytes).toString("hex");
  }
}
