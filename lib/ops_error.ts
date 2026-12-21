/**
 * @file lib/ops_error.ts
 * @description The unified operational error: one class, one code registry.
 *
 * Ported from the self-contained `OpsError` in
 * `feat/f402-matchup-board-index:lib/f402_board_hydration.ts` (codes
 * `ERR_OPS_INVARIANT` / `ERR_DOD_WIRE_VERSION` / `ERR_OPS_QUEUE_FULL`) and extended
 * with the codes already thrown as bare strings elsewhere in the tree
 * (`ERR_COMPILE_RUNTIME_UNSUPPORTED`, `ERR_R2_MANIFEST_*`). Existing code spellings
 * are preserved verbatim — tests and message parsers match on them — and new codes
 * are added here, in the registry, never as ad-hoc strings at a throw site.
 *
 * The class prefixes the code into the message (`${code}: ${message}`), matching the
 * format the migrated bare-string sites already produced, so `.message` stays
 * byte-identical for those sites while `.code` becomes machine-readable at wire
 * boundaries (e.g. MCP `errorResult(error, error.code)`).
 */

/** Every operational error code, keyed by itself with a one-line meaning. */
export const OPS_ERROR_REGISTRY = {
  // Board hydration (feat/f402-matchup-board-index, ported unchanged).
  ERR_OPS_INVARIANT: "an operational invariant was violated",
  ERR_DOD_WIRE_VERSION: "DOD wire version is not the supported v5.4 shape",
  ERR_OPS_QUEUE_FULL: "bounded operational queue is full",
  // Bun runtime gates.
  ERR_COMPILE_RUNTIME_UNSUPPORTED:
    "Bun.version does not satisfy the compile-build floor",
  ERR_BUN_VERSION_BELOW_FLOOR: "Bun.version is below the repo script floor",
  // ppm-live-ticks R2 CAS manifest flush (codes pre-existed as message prefixes).
  ERR_R2_MANIFEST_CORRUPT:
    "R2 CAS manifest is missing, unparsable, or misshapen",
  ERR_R2_MANIFEST_ETAG_MISSING:
    "existing R2 manifest has no valid strong ETag to CAS against",
  ERR_R2_MANIFEST_CAS_REJECTED:
    "R2 CAS update conflicted; caller must not rebase",
} as const;

export type OpsErrorCode = keyof typeof OPS_ERROR_REGISTRY;

export class OpsError extends Error {
  readonly code: OpsErrorCode;

  constructor(code: OpsErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options);
    // Deliberately no `name` override (the feat-branch original sets
    // `name = "OpsError"`): leaving the inherited "Error" keeps
    // `String(err)` byte-identical to the bare-string throws this replaces,
    // which log pipelines that key on `^Error:` depend on. Pinned in tests.
    this.code = code;
  }
}

/** Narrow an unknown catch value to the unified operational error. */
export function isOpsError(value: unknown): value is OpsError {
  return value instanceof OpsError;
}
