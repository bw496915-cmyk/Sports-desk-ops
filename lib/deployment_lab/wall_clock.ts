/**
 * @file lib/deployment_lab/wall_clock.ts
 * @description One injectable wall-clock boundary for lease issuance and gate expiry.
 * Production uses the real clock; tests pass an explicit `nowMs` to the pure functions.
 */

export interface WallClockLike {
  nowMs(): number;
}

export const WallClock: WallClockLike = {
  nowMs(): number {
    return Date.now();
  },
};

export function fixedWallClock(nowMs: number): WallClockLike {
  return { nowMs: () => nowMs };
}
