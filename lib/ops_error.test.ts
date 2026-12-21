import { describe, expect, test } from "bun:test";

import { isOpsError, OpsError, OPS_ERROR_REGISTRY } from "./ops_error.ts";

describe("OpsError", () => {
  test("prefixes the code into the message and carries it separately", () => {
    const err = new OpsError("ERR_OPS_INVARIANT", "boom happened");
    expect(err).toBeInstanceOf(Error);
    // No name override: String(err) stays byte-identical to the bare-string
    // throws this replaced ("Error: <code>: <message>"), unlike the
    // feat-branch original which sets name = "OpsError".
    expect(err.name).toBe("Error");
    expect(String(err)).toBe("Error: ERR_OPS_INVARIANT: boom happened");
    expect(err.code).toBe("ERR_OPS_INVARIANT");
    expect(err.message).toBe("ERR_OPS_INVARIANT: boom happened");
    expect(isOpsError(err)).toBe(true);
    expect(isOpsError(new Error("plain"))).toBe(false);
    expect(isOpsError("ERR_OPS_INVARIANT: boom happened")).toBe(false);
  });

  test("preserves ErrorOptions cause like the bare-string sites it replaced", () => {
    const cause = new SyntaxError("bad json");
    const err = new OpsError(
      "ERR_R2_MANIFEST_CORRUPT",
      "invalid JSON at manifests/x",
      { cause },
    );
    expect(err.cause).toBe(cause);
  });

  test("registry carries every migrated code verbatim", () => {
    for (const code of [
      "ERR_OPS_INVARIANT",
      "ERR_DOD_WIRE_VERSION",
      "ERR_OPS_QUEUE_FULL",
      "ERR_COMPILE_RUNTIME_UNSUPPORTED",
      "ERR_BUN_VERSION_BELOW_FLOOR",
      "ERR_R2_MANIFEST_CORRUPT",
      "ERR_R2_MANIFEST_ETAG_MISSING",
      "ERR_R2_MANIFEST_CAS_REJECTED",
    ] as const) {
      expect(OPS_ERROR_REGISTRY[code].length).toBeGreaterThan(0);
    }
  });
});
