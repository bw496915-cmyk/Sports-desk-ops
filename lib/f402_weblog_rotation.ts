/**
 * Cursor state for rotating pending-account weblog captures.
 *
 * The hourly bridge captures one slice (default 100 accounts) of the sorted pending account set per
 * run. The cursor lives beside the captures (`out/f402/weblog/capture-rotation.json`) so a
 * restart resumes the walk instead of re-capturing slice 0 forever. A missing or corrupt state
 * file starts a fresh rotation at slice 0; the cursor is only advanced after a successful publish.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { WEBLOG_CAPTURE_SLICE_SIZE } from "./f402_weblog_capture.ts";

export interface WeblogCaptureRotation {
  readonly schemaVersion: 1;
  readonly nextSliceIndex: number;
  readonly sliceSize: number;
  readonly updatedAt: string;
}

export const DEFAULT_WEBLOG_CAPTURE_ROTATION_PATH =
  "out/f402/weblog/capture-rotation.json";

export function defaultWeblogCaptureRotation(): WeblogCaptureRotation {
  return {
    schemaVersion: 1,
    nextSliceIndex: 0,
    sliceSize: WEBLOG_CAPTURE_SLICE_SIZE,
    updatedAt: new Date(0).toISOString(),
  };
}

/** Read the rotation cursor; missing or malformed state starts at slice 0 with the default size. */
export function readWeblogCaptureRotation(path: string): WeblogCaptureRotation {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      const state = raw as Record<string, unknown>;
      if (
        state.schemaVersion === 1 &&
        typeof state.nextSliceIndex === "number" &&
        Number.isSafeInteger(state.nextSliceIndex) &&
        state.nextSliceIndex >= 0 &&
        typeof state.sliceSize === "number" &&
        Number.isSafeInteger(state.sliceSize) &&
        state.sliceSize >= 1
      ) {
        return {
          schemaVersion: 1,
          nextSliceIndex: state.nextSliceIndex,
          sliceSize: state.sliceSize,
          updatedAt:
            typeof state.updatedAt === "string"
              ? state.updatedAt
              : new Date(0).toISOString(),
        };
      }
    }
  } catch {
    // ignore: Missing or corrupt file: fall through to a fresh rotation.
    // Missing or corrupt file: fall through to a fresh rotation.
  }
  return defaultWeblogCaptureRotation();
}

export function writeWeblogCaptureRotation(
  path: string,
  rotation: WeblogCaptureRotation,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(rotation, null, 2)}\n`, {
    mode: 0o600,
  });
}

/** Next cursor after a captured slice: wrap to 0 once the whole set has been walked. */
export function nextWeblogCaptureSliceIndex(
  slice: { readonly index: number; readonly total: number } | undefined,
  currentIndex: number,
): number {
  if (slice === undefined) return currentIndex;
  const total = Math.max(1, slice.total);
  return (Math.trunc(slice.index) + 1) % total;
}
