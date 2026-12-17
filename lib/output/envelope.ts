/**
 * @file lib/output/envelope.ts
 * @description Versioned output envelope for machine-readable script output:
 *              `{ meta, data }` with provenance, run identity, input stamp,
 *              and an explicit degraded/partial status. Flat v1 payloads stay
 *              readable through `readEnvelope` (the v1/v2 shim) so existing
 *              consumers migrate by adopting the reader, not by flag day.
 *
 *              The ranking CLI (`scripts/batch_rank_all_players.ts`) is the
 *              first producer. Dashboard HTTP payloads remain v1 flat JSON
 *              until their consumers adopt the shim in lockstep.
 */
import type { SourceRef } from "../config/index.ts";

export type DataStatus = "ok" | "degraded" | "partial";

export interface OutputMeta {
  readonly schemaVersion: 2;
  readonly runId: string;
  readonly generatedAt: string;
  readonly dataWindowMaxAt: string | null;
  readonly sourceKind: SourceRef["kind"];
  readonly sourceRef: SourceRef;
  readonly inputStamp: string | null;
  readonly dataStatus: DataStatus;
  readonly degradedReasons: readonly string[];
}

export interface OutputEnvelope<T> {
  readonly meta: OutputMeta;
  readonly data: T;
}

export interface EnvelopeMetaInput {
  readonly runId: string;
  readonly generatedAt?: string;
  readonly dataWindowMaxAt?: string | null;
  readonly sourceRef: SourceRef;
  readonly inputStamp?: string | null;
  readonly degradedReasons?: readonly string[];
}

/** Wrap `data` in a v2 envelope, deriving status from the reasons list. */
export function wrapEnvelope<T>(
  data: T,
  input: EnvelopeMetaInput,
): OutputEnvelope<T> {
  const degradedReasons = [...(input.degradedReasons ?? [])];
  return {
    meta: {
      schemaVersion: 2,
      runId: input.runId,
      generatedAt: input.generatedAt ?? new Date().toISOString(),
      dataWindowMaxAt: input.dataWindowMaxAt ?? null,
      sourceKind: input.sourceRef.kind,
      sourceRef: input.sourceRef,
      inputStamp: input.inputStamp ?? null,
      dataStatus: degradedReasons.length > 0 ? "degraded" : "ok",
      degradedReasons,
    },
    data,
  };
}

export interface ReadEnvelopeResult<T> {
  readonly version: 1 | 2;
  readonly data: T;
  /** Present only for v2 payloads. */
  readonly meta: OutputMeta | null;
}

function isOutputMeta(value: unknown): value is OutputMeta {
  if (typeof value !== "object" || value === null) return false;
  const meta = value as Record<string, unknown>;
  return (
    meta.schemaVersion === 2 &&
    typeof meta.runId === "string" &&
    typeof meta.generatedAt === "string" &&
    typeof meta.sourceKind === "string" &&
    Array.isArray(meta.degradedReasons)
  );
}

/**
 * Read either envelope version. V2 (`{meta, data}` with a valid meta) unwraps
 * to its data; anything else is treated as legacy v1 flat data, returned
 * untouched with `meta: null`.
 */
export function readEnvelope<T>(raw: unknown): ReadEnvelopeResult<T> {
  if (
    typeof raw === "object" &&
    raw !== null &&
    "meta" in raw &&
    "data" in raw
  ) {
    const meta = (raw as { meta: unknown }).meta;
    if (isOutputMeta(meta)) {
      return {
        version: 2,
        data: (raw as { data: T }).data,
        meta,
      };
    }
  }
  return { version: 1, data: raw as T, meta: null };
}
