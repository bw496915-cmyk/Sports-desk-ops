import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultWeblogCaptureRotation,
  nextWeblogCaptureSliceIndex,
  readWeblogCaptureRotation,
  writeWeblogCaptureRotation,
} from "../lib/f402_weblog_rotation.ts";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "weblog-rotation-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("weblog capture rotation state", () => {
  test("a missing state file starts a fresh rotation at slice 0", () => {
    withTempDir((dir) => {
      const state = readWeblogCaptureRotation(join(dir, "absent.json"));
      expect(state).toEqual(defaultWeblogCaptureRotation());
      expect(state.nextSliceIndex).toBe(0);
      expect(state.sliceSize).toBe(100);
    });
  });

  test("writes and reads the cursor back", () => {
    withTempDir((dir) => {
      const path = join(dir, "nested", "capture-rotation.json");
      const state = {
        schemaVersion: 1 as const,
        nextSliceIndex: 7,
        sliceSize: 80,
        updatedAt: "2026-12-15T18:00:00.000Z",
      };
      writeWeblogCaptureRotation(path, state);
      expect(readWeblogCaptureRotation(path)).toEqual(state);
    });
  });

  test("corrupt or invalid state restarts at slice 0 instead of throwing", () => {
    withTempDir((dir) => {
      const path = join(dir, "capture-rotation.json");
      for (const bad of [
        "not json",
        JSON.stringify({ schemaVersion: 2, nextSliceIndex: 4, sliceSize: 100 }),
        JSON.stringify({
          schemaVersion: 1,
          nextSliceIndex: -1,
          sliceSize: 100,
        }),
        JSON.stringify({ schemaVersion: 1, nextSliceIndex: 4, sliceSize: 0 }),
      ]) {
        writeFileSync(path, bad);
        expect(readWeblogCaptureRotation(path)).toEqual(
          defaultWeblogCaptureRotation(),
        );
      }
    });
  });

  test("next index wraps after the last slice and is unchanged without a slice", () => {
    expect(nextWeblogCaptureSliceIndex({ index: 0, total: 3 }, 0)).toBe(1);
    expect(nextWeblogCaptureSliceIndex({ index: 2, total: 3 }, 2)).toBe(0);
    expect(nextWeblogCaptureSliceIndex(undefined, 4)).toBe(4);
  });
});
