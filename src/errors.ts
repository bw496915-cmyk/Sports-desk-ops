/**
 * @file src/errors.ts
 * @description Canonical structured fault specifications for workspace hygiene
 * and Partner 118 (GSLive) wire/domain isolation checks.
 */

export type OpsFaultSeverity = "error" | "warn";

export interface OpsFaultSpec {
  readonly code: string;
  readonly domain: "hygiene" | "dod" | "gslive";
  readonly severity: OpsFaultSeverity;
  readonly summary: string;
}

export const HYGIENE_FAULTS = {
  ERR_OPS_LOCAL_SQLITE: {
    code: "ERR_OPS_LOCAL_SQLITE",
    domain: "hygiene",
    severity: "error",
    summary:
      "Local SQLite database artifact found outside ignored scratch directories",
  },
  ERR_OPS_LOCAL_SNAPSHOT: {
    code: "ERR_OPS_LOCAL_SNAPSHOT",
    domain: "hygiene",
    severity: "error",
    summary:
      "Local JSON or sharded data snapshot found outside allowlisted paths",
  },
  ERR_DOD_DOMAIN_BLEED: {
    code: "ERR_DOD_DOMAIN_BLEED",
    domain: "dod",
    severity: "error",
    summary:
      "Partner 118 (GSLive) module directly references Fantasy402 domain symbol",
  },
  ERR_GSLIVE_WIRE_CONTRACT: {
    code: "ERR_GSLIVE_WIRE_CONTRACT",
    domain: "gslive",
    severity: "error",
    summary:
      "Partner 118 wire serializer emits forbidden raw '-1' sId sentinel",
  },
  ERR_GSLIVE_ENDPOINT_COUPLING: {
    code: "ERR_GSLIVE_ENDPOINT_COUPLING",
    domain: "gslive",
    severity: "error",
    summary:
      "Partner 118 groups and agents modules couple directly across manager-tools endpoints",
  },
} as const satisfies Record<string, OpsFaultSpec>;

export type HygieneFaultCode = keyof typeof HYGIENE_FAULTS;
