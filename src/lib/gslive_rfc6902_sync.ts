/**
 * @file src/lib/gslive_rfc6902_sync.ts
 * @description Bounded RFC 6902 JSON Patch applier for `socket.io-client-gs` streams
 * with prototype-pollution guards and op/depth ceilings.
 */

export const MAX_RFC6902_OPS_PER_FRAME = 4096 as const;
export const MAX_RFC6902_POINTER_DEPTH = 16 as const;

export const ERR_RFC6902_OP_LIMIT = "ERR_RFC6902_OP_LIMIT" as const;
export const ERR_RFC6902_POINTER_INVALID =
  "ERR_RFC6902_POINTER_INVALID" as const;
export const ERR_RFC6902_FORBIDDEN_KEY = "ERR_RFC6902_FORBIDDEN_KEY" as const;
export const ERR_RFC6902_UNSUPPORTED_OP = "ERR_RFC6902_UNSUPPORTED_OP" as const;
export const ERR_RFC6902_TEST_FAILED = "ERR_RFC6902_TEST_FAILED" as const;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export interface Rfc6902PatchOp {
  readonly op: "add" | "replace" | "remove" | "test";
  readonly path: string;
  readonly value?: unknown;
}

export interface GSLivePatchedState<T extends Record<string, unknown>> {
  readonly root: T;
  patchGenerationU32: number;
  appliedOpCount: number;
}

function parseJsonPointerSegments(pointer: string): string[] {
  if (pointer === "") return [];
  if (pointer.charCodeAt(0) !== 0x2f /* '/' */) {
    throw new Error(`${ERR_RFC6902_POINTER_INVALID}:${pointer}`);
  }
  const rawSegments = pointer.slice(1).split("/");
  if (rawSegments.length > MAX_RFC6902_POINTER_DEPTH) {
    throw new RangeError(
      `${ERR_RFC6902_POINTER_INVALID}:depth=${rawSegments.length}`,
    );
  }

  const out: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const unescaped = rawSegments[i]!.replaceAll("~1", "/").replaceAll(
      "~0",
      "~",
    );
    if (FORBIDDEN_KEYS.has(unescaped)) {
      throw new Error(`${ERR_RFC6902_FORBIDDEN_KEY}:${unescaped}`);
    }
    out.push(unescaped);
  }
  return out;
}

/**
 * Applies bounded RFC 6902 JSON Patch operations from `socket.io-client-gs`
 * onto a decoded `zcached-*` root object and increments `patchGenerationU32`.
 */
export function applyGSLiveRfc6902PatchBatch<T extends Record<string, unknown>>(
  state: GSLivePatchedState<T>,
  ops: readonly Rfc6902PatchOp[],
): GSLivePatchedState<T> {
  if (ops.length > MAX_RFC6902_OPS_PER_FRAME) {
    throw new RangeError(`${ERR_RFC6902_OP_LIMIT}:${ops.length}`);
  }

  for (let i = 0; i < ops.length; i++) {
    const patch = ops[i]!;
    const segments = parseJsonPointerSegments(patch.path);
    if (segments.length === 0) {
      throw new Error(`${ERR_RFC6902_POINTER_INVALID}:root_replace_disallowed`);
    }

    let cursor: unknown = state.root;
    for (let s = 0; s < segments.length - 1; s++) {
      const seg = segments[s]!;
      if (Array.isArray(cursor)) {
        const idx = Number.parseInt(seg, 10);
        if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) {
          throw new Error(`${ERR_RFC6902_POINTER_INVALID}:${patch.path}`);
        }
        cursor = cursor[idx];
      } else if (cursor !== null && typeof cursor === "object") {
        const rec = cursor as Record<string, unknown>;
        if (!Object.prototype.hasOwnProperty.call(rec, seg)) {
          rec[seg] = {};
        }
        cursor = rec[seg];
      } else {
        throw new Error(`${ERR_RFC6902_POINTER_INVALID}:${patch.path}`);
      }
    }

    const leafKey = segments[segments.length - 1]!;
    if (Array.isArray(cursor)) {
      if (patch.op === "add" && leafKey === "-") {
        cursor.push(patch.value);
      } else {
        const idx = Number.parseInt(leafKey, 10);
        if (!Number.isInteger(idx) || idx < 0 || idx > cursor.length) {
          throw new Error(`${ERR_RFC6902_POINTER_INVALID}:${patch.path}`);
        }
        if (patch.op === "add") {
          cursor.splice(idx, 0, patch.value);
        } else if (patch.op === "replace") {
          if (idx >= cursor.length) {
            throw new Error(`${ERR_RFC6902_POINTER_INVALID}:${patch.path}`);
          }
          cursor[idx] = patch.value;
        } else if (patch.op === "remove") {
          if (idx >= cursor.length) {
            throw new Error(`${ERR_RFC6902_POINTER_INVALID}:${patch.path}`);
          }
          cursor.splice(idx, 1);
        } else if (patch.op === "test") {
          if (!Bun.deepEquals(cursor[idx], patch.value)) {
            throw new Error(`${ERR_RFC6902_TEST_FAILED}:${patch.path}`);
          }
        } else {
          throw new Error(
            `${ERR_RFC6902_UNSUPPORTED_OP}:${String((patch as { op: unknown }).op)}`,
          );
        }
      }
    } else if (cursor !== null && typeof cursor === "object") {
      const rec = cursor as Record<string, unknown>;
      if (patch.op === "add" || patch.op === "replace") {
        rec[leafKey] = patch.value;
      } else if (patch.op === "remove") {
        delete rec[leafKey];
      } else if (patch.op === "test") {
        if (!Bun.deepEquals(rec[leafKey], patch.value)) {
          throw new Error(`${ERR_RFC6902_TEST_FAILED}:${patch.path}`);
        }
      } else {
        throw new Error(
          `${ERR_RFC6902_UNSUPPORTED_OP}:${String((patch as { op: unknown }).op)}`,
        );
      }
    } else {
      throw new Error(`${ERR_RFC6902_POINTER_INVALID}:${patch.path}`);
    }

    state.appliedOpCount += 1;
  }

  state.patchGenerationU32 = (state.patchGenerationU32 + 1) >>> 0;
  return state;
}
