/**
 * @file workers/proof-nonce-ledger/src/nonce_http.ts
 * @description Pure HTTP validation for the nonce ledger endpoint, kept free of
 * cloudflare:workers so it can be unit-tested under Bun.
 */

import { DEPLOYMENT_LAB_THRESHOLDS } from "../../../lib/deployment_lab/thresholds.ts";
import type { NonceLedgerInput } from "../../../lib/deployment_lab/proof_nonce_ledger.ts";

const SURFACES = new Set(["worker", "durable-object", "daemon", "pages"]);
const NONCE_RE = /^[a-f0-9]{32}$/;

export interface NonceLedgerHttpEnv {
  readonly authToken?: string;
  consume(input: NonceLedgerInput): Promise<"OK" | "REPLAY">;
}

function headers(): Record<string, string> {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store, no-cache, must-revalidate",
  };
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: headers() });
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

function bearerMatches(header: string | null, expected: string): boolean {
  if (header === null || expected.trim() === "") return false;
  const prefix = "Bearer ";
  return header.startsWith(prefix)
    ? constantTimeEqual(header.slice(prefix.length), expected)
    : false;
}

export async function handleNonceLedgerRequest(
  request: Request,
  env: NonceLedgerHttpEnv,
): Promise<Response> {
  if (request.method !== "POST") {
    return json({ ok: false, code: "ERR_PROOF_METHOD_NOT_ALLOWED" }, 405);
  }
  const authToken = env.authToken?.trim();
  if (authToken === undefined || authToken === "") {
    return json({ ok: false, code: "ERR_PROOF_NONCE_LEDGER_UNAVAILABLE" }, 503);
  }
  if (!bearerMatches(request.headers.get("authorization"), authToken)) {
    return json({ ok: false, code: "ERR_PROOF_UNAUTHORIZED" }, 401);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, code: "ERR_PROOF_BAD_CHALLENGE" }, 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json({ ok: false, code: "ERR_PROOF_BAD_CHALLENGE" }, 400);
  }
  const raw = body as Record<string, unknown>;
  const nowMs = Date.now();
  const nonce = raw["nonce"];
  const surface = raw["surface"];
  const issuedAtMs = raw["issuedAtMs"];
  const expiresAtMs = raw["expiresAtMs"];
  if (
    typeof nonce !== "string" ||
    !NONCE_RE.test(nonce) ||
    typeof surface !== "string" ||
    !SURFACES.has(surface) ||
    typeof issuedAtMs !== "number" ||
    !Number.isSafeInteger(issuedAtMs) ||
    issuedAtMs < 0 ||
    typeof expiresAtMs !== "number" ||
    !Number.isSafeInteger(expiresAtMs) ||
    expiresAtMs <= issuedAtMs ||
    expiresAtMs <= nowMs ||
    expiresAtMs >
      nowMs +
        DEPLOYMENT_LAB_THRESHOLDS.probeNonceTtlMs +
        DEPLOYMENT_LAB_THRESHOLDS.probeMaxClockSkewMs
  ) {
    return json({ ok: false, code: "ERR_PROOF_BAD_CHALLENGE" }, 400);
  }
  try {
    const decision = await env.consume({
      nonce,
      surface: surface as NonceLedgerInput["surface"],
      issuedAtMs,
      expiresAtMs,
    });
    return decision === "OK"
      ? json({ status: "OK" }, 200)
      : json({ status: "REPLAY" }, 409);
  } catch {
    return json({ ok: false, code: "ERR_PROOF_NONCE_LEDGER_UNAVAILABLE" }, 503);
  }
}
