#!/usr/bin/env bun
/**
 * Fetch the partner (white-label) config from the Manager Tools SPA and persist it.
 *
 * GET https://plive.sportswidgets.pro/manager-tools/partnerConfig/
 *
 * Auth is cookie-based: the `GSID` session GUID (from Bun.env.GSLIVE_SESSION_ID / .env; legacy GSID also read). Bun's `fetch`
 * auto-decodes gzip/br/deflate and silently drops forbidden headers (sec-*), so we send
 * accept + cookie + referer + user-agent only.
 *
 * Guards against the HTML-login trap: an expired GSID returns 200 with an HTML login page
 * or a 302 to /login, which would otherwise crash `JSON.parse` with "Unexpected token '<'".
 *
 * Usage:
 *   echo 'GSID=...' > .env            # .env is gitignored
 *   bun run fetch-config              # writes partnerConfig.json (gitignored) and prints it
 *   bun x dx fetch-config
 */

import { z } from "zod";
import {
  assertBunFloor,
  assertJsonResponse,
  getJsonWithRetry,
  requireGsid,
  writeJsonFileIfChanged,
} from "../lib/manager_fetch.ts";

const PARTNER_CONFIG_URL =
  "https://plive.sportswidgets.pro/manager-tools/partnerConfig/";

export type PartnerConfigShape =
  "partner-array" | "partners-array" | "keyed-map" | "data-meta" | "unknown";

export interface PartnerConfigSummary {
  readonly shape: PartnerConfigShape;
  readonly entryCount: number;
}

/**
 * Boundary schemas — parse external JSON once with zod, no hand-rolled guards.
 * Observed 2026-11-02 response shape for GET /manager-tools/partnerConfig/ is a top-level
 * array of partner records: [{"id":"118","name":"Buckeye 2","allow":"1"}]. Validate bounded
 * non-empty id (<=32) and name (<=128) strings, optional allow as bounded string|number|
 * boolean|null, and 1..64 unique records; reject anything else. Raw bodies over 64KB are
 * refused before JSON.parse.
 */
const PARTNER_CONFIG_MAX_RECORDS = 64;
const PARTNER_CONFIG_MAX_RAW_BYTES = 64 * 1024;
const PARTNER_ID_MAX_LENGTH = 32;
const PARTNER_NAME_MAX_LENGTH = 128;
const PARTNER_ALLOW_MAX_LENGTH = 32;
const partnerRecordSchema = z.object({
  id: z
    .string()
    .refine(
      (value) =>
        value.trim().length > 0 && value.length <= PARTNER_ID_MAX_LENGTH,
      "partner id must be a non-empty string within the length bound",
    ),
  name: z
    .string()
    .refine(
      (value) =>
        value.trim().length > 0 && value.length <= PARTNER_NAME_MAX_LENGTH,
      "partner name must be a non-empty string within the length bound",
    ),
  allow: z
    .union([
      z.string().max(PARTNER_ALLOW_MAX_LENGTH),
      z.number().refine(Number.isFinite, "partner allow number must be finite"),
      z.boolean(),
      z.null(),
    ])
    .optional(),
});
const partnerRecordsArraySchema = z
  .array(partnerRecordSchema)
  .min(1)
  .max(PARTNER_CONFIG_MAX_RECORDS)
  .refine(
    (records) =>
      new Set(records.map((record) => record.id)).size === records.length,
    "duplicate partner id",
  );
export type PartnerConfigRecord = z.infer<typeof partnerRecordSchema>;
const dataMetaSchema = z.object({ data: z.unknown(), meta: z.unknown() });
const partnersArraySchema = z.object({ partners: z.array(z.unknown()) });
const keyedMapSchema = z.record(z.string(), z.unknown());

export function parsePartnerConfig(cfg: unknown): {
  readonly shape: PartnerConfigShape;
  readonly data: unknown;
  readonly entryCount: number;
} {
  const partnerRecords = partnerRecordsArraySchema.safeParse(cfg);
  if (partnerRecords.success) {
    return {
      shape: "partner-array",
      data: partnerRecords.data,
      entryCount: partnerRecords.data.length,
    };
  }

  const dataMeta = dataMetaSchema.safeParse(cfg);
  if (dataMeta.success) {
    const entryCount = countEntries(dataMeta.data.data);
    return { shape: "data-meta", data: dataMeta.data, entryCount };
  }

  const partnersArray = partnersArraySchema.safeParse(cfg);
  if (partnersArray.success) {
    return {
      shape: "partners-array",
      data: partnersArray.data,
      entryCount: partnersArray.data.partners.length,
    };
  }

  const keyedMap = keyedMapSchema.safeParse(cfg);
  if (keyedMap.success) {
    return {
      shape: "keyed-map",
      data: keyedMap.data,
      entryCount: Object.keys(keyedMap.data).length,
    };
  }

  return { shape: "unknown", data: cfg, entryCount: 0 };
}

/** Parse raw partnerConfig body text with a 64KB cap applied before JSON.parse. */
export function parsePartnerConfigJson(raw: string): {
  readonly shape: PartnerConfigShape;
  readonly data: unknown;
  readonly entryCount: number;
} {
  if (
    typeof raw !== "string" ||
    new TextEncoder().encode(raw).byteLength > PARTNER_CONFIG_MAX_RAW_BYTES
  ) {
    return { shape: "unknown", data: null, entryCount: 0 };
  }
  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch {
    // ignore: unparseable config reads as unknown shape
    return { shape: "unknown", data: null, entryCount: 0 };
  }
  return parsePartnerConfig(cfg);
}

/** Only validated, recognised partnerConfig shapes may be persisted (empty partner arrays fail closed). */
export function shouldWritePartnerConfig(parsed: {
  readonly shape: PartnerConfigShape;
}): boolean {
  return parsed.shape !== "unknown";
}

/** Validated partner records from a parsed partner-array config; other shapes yield none. */
export function partnerRecordsFromConfig(parsed: {
  readonly shape: PartnerConfigShape;
  readonly data: unknown;
}): readonly PartnerConfigRecord[] {
  if (parsed.shape !== "partner-array") return [];
  const validated = partnerRecordsArraySchema.safeParse(parsed.data);
  return validated.success ? validated.data : [];
}

/** Resolve one partner record by its wire id (string compare; never coerce). */
export function findPartnerRecord(
  parsed: { readonly shape: PartnerConfigShape; readonly data: unknown },
  partnerId: string,
): PartnerConfigRecord | null {
  return (
    partnerRecordsFromConfig(parsed).find(
      (record) => record.id === partnerId,
    ) ?? null
  );
}

/** Read a response body with a hard byte cap; returns null instead of buffering past it. */
export async function readResponseTextCapped(
  response: Response,
  maxBytes: number = PARTNER_CONFIG_MAX_RAW_BYTES,
): Promise<string | null> {
  const body = response.body;
  if (body === null) {
    const text = await response.text();
    return new TextEncoder().encode(text).byteLength <= maxBytes ? text : null;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore: reader already closed or cancelled
      // reader already closed/cancelled
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function countEntries(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (value !== null && typeof value === "object")
    return Object.keys(value).length;
  return 0;
}

export function isJsonContentType(
  contentType: string | null | undefined,
): boolean {
  const ct = contentType ?? "";
  return ct.includes("json");
}

/**
 * Fail-closed response validation. Throws before any body is parsed so we never
 * feed an HTML login page to JSON.parse. Delegates to the shared guard.
 *
 * `redirect: "manual"` is used by the caller so a 302-to-login surfaces here
 * instead of being silently followed to a 200 HTML page.
 */
export function assertOkJson(response: Response): void {
  assertJsonResponse(response, "partnerConfig");
}

export async function fetchPartnerConfig(cookie: string): Promise<Response> {
  return await getJsonWithRetry(PARTNER_CONFIG_URL, cookie, "partnerConfig");
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      `Usage: bun run scripts/fetch-config.ts [--help|-h]

Fetch the partner (white-label) config from the Manager Tools SPA and persist it.

  GET https://plive.sportswidgets.pro/manager-tools/partnerConfig/

Auth is cookie-based: the GSID session GUID (from Bun.env.GSLIVE_SESSION_ID / .env; legacy GSID also read).

Output:
  - partnerConfig.json  (atomic write, gitignored; validated records only)
  - pretty-printed validated JSON to stdout

Bounds:
  - raw response body capped at 64KB (UTF-8 bytes); parsed before write
  - top-level partner array: 1..64 records, unique non-empty id/name strings, optional allow

Exit codes:
  0  success
  1  missing GSLIVE_SESSION_ID, non-ok HTTP, non-JSON body, redirect-to-login,
     unrecognised payload shape, or body over the 64KB cap

Set GSLIVE_SESSION_ID in .env (gitignored) or export it before running (legacy GSID also read).`,
    );
    return;
  }

  assertBunFloor("fetch-config");
  const cookie = requireGsid("fetch-config");

  const response = await fetchPartnerConfig(cookie);
  assertOkJson(response);

  const rawBody = await readResponseTextCapped(response);
  const summary =
    rawBody === null
      ? { shape: "unknown" as const, data: null, entryCount: 0 }
      : parsePartnerConfigJson(rawBody);
  if (!shouldWritePartnerConfig(summary)) {
    console.error(
      "fetch-config: partnerConfig payload does not match any known shape or exceeds the size bound; refusing to write partnerConfig.json",
    );
    process.exitCode = 1;
    return;
  }
  const { pretty, wrote } = await writeJsonFileIfChanged(
    "partnerConfig.json",
    summary.data,
  );

  console.log(
    `partnerConfig → partnerConfig.json (shape: ${summary.shape}, entries: ${summary.entryCount})${wrote ? "" : " (unchanged)"}`,
  );
  console.log(pretty);
}

if (import.meta.main) {
  void (async () => {
    try {
      await main();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`fetch-config: ${message}`);
      process.exit(1);
    }
  })();
}
