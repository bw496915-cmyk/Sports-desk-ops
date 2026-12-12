/** Narrow owner-only service. No generic secret, path, username or URL parameters. */
import { webcrypto } from "node:crypto";
import { isRecord, sha256Hex } from "./shared_primitives.ts";

type Collector = "f402" | "gslive";
const updateOutcomes = [
  "saved",
  "unsupported",
  "unavailable",
  "rejected",
  "keychain_read",
  "keychain_write",
  "signin_failed",
  "report_failed",
] as const;
type UpdateOutcome = (typeof updateOutcomes)[number];
export interface CollectorAccess {
  hostname: string;
  staging: boolean;
  verify: (token: string) => Promise<boolean>;
  status: () => Promise<{
    gslive: { state: string; checkedAt: string | null; feeds: string };
    f402: { state: string; checkedAt: string | null };
  }>;
  assets: Readonly<Record<string, string>>;
  update: (collector: Collector, password: string) => Promise<UpdateOutcome>;
  now?: () => number;
}
const responseHeaders = {
  "Cache-Control": "private, no-store, no-transform",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
};
function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: responseHeaders });
}
const deny = (code = "unavailable", status = 403) =>
  json({ ok: false, code }, status);
const routes: Readonly<Record<string, string>> = {
  "/": "text/html; charset=utf-8",
  "/style.css": "text/css; charset=utf-8",
  "/app.js": "text/javascript; charset=utf-8",
};
const isCollector = (v: unknown): v is Collector =>
  v === "gslive" || v === "f402";
const sessionWindow = 15 * 60000;

export function createCollectorAccess(options: CollectorAccess) {
  const now = options.now ?? Date.now;
  const attempts: Record<Collector, number[]> = { gslive: [], f402: [] };
  // An owner can check the outcome after a lost response. Never store inputs or errors.
  let lastUpdate:
    { collector: Collector; at: number; outcome: UpdateOutcome } | undefined;
  let pending:
    | {
        nonce: string;
        collector: Collector;
        session: string;
        issued: number;
        key: webcrypto.CryptoKey;
      }
    | undefined;
  let issuing = false;
  let lastChallenge = -Infinity;
  let busy = false;
  async function issueChallenge(collector: Collector, session: string) {
    if (issuing || busy) return deny("busy", 409);
    const recent = attempts[collector].filter((t) => now() - t < sessionWindow);
    if (recent.length >= 3 || now() - lastChallenge < 3000)
      return deny("rate_limit", 429);
    issuing = true;
    pending = undefined;
    lastChallenge = now();
    try {
      const algorithm = {
        name: "RSA-OAEP",
        modulusLength: 4096,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      } as const;
      const pair = await webcrypto.subtle.generateKey(algorithm, false, [
        "encrypt",
        "decrypt",
      ]);
      const nonce = crypto.randomUUID();
      const publicKey = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
      pending = {
        nonce,
        collector,
        session,
        issued: now(),
        key: pair.privateKey,
      };
      return json({ nonce, publicKey });
    } finally {
      issuing = false;
    }
  }
  async function submit(input: Record<string, unknown>, session: string) {
    if (busy) return deny("busy", 409);
    const challenge = pending;
    if (
      !challenge ||
      input.nonce !== challenge.nonce ||
      challenge.session !== session ||
      now() < challenge.issued ||
      now() - challenge.issued > 60000
    )
      return deny("expired", 409);
    pending = undefined;
    if (
      typeof input.ciphertext !== "string" ||
      !/^[A-Za-z0-9+/]{683}=$/.test(input.ciphertext)
    )
      return deny("rejected", 400);
    const collector = challenge.collector;
    busy = true;
    try {
      const bytes = new Uint8Array(
        await webcrypto.subtle.decrypt(
          { name: "RSA-OAEP" },
          challenge.key,
          Uint8Array.from(atob(input.ciphertext), (c) => c.charCodeAt(0)),
        ),
      );
      let data: unknown;
      try {
        data = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      } finally {
        bytes.fill(0);
      }
      if (
        !isRecord(data) ||
        Object.keys(data).length !== 3 ||
        data.nonce !== challenge.nonce ||
        data.collector !== collector ||
        typeof data.password !== "string" ||
        !data.password ||
        Array.from(data.password).some(
          (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
        ) ||
        new TextEncoder().encode(data.password).byteLength > 128 ||
        !data.password.isWellFormed()
      )
        return deny("rejected", 400);
      const recent = attempts[collector].filter(
        (t) => now() - t < sessionWindow,
      );
      if (recent.length >= 3) return deny("rate_limit", 429);
      attempts[collector] = [...recent, now()];
      let outcome: UpdateOutcome = "unavailable";
      try {
        const value = await options.update(collector, data.password);
        if (updateOutcomes.includes(value)) outcome = value;
      } finally {
        lastUpdate = { collector, at: now(), outcome };
      }
      if (outcome === "saved") return json({ ok: true });
      if (
        outcome === "rejected" ||
        outcome === "unsupported" ||
        outcome === "signin_failed" ||
        outcome === "report_failed"
      )
        return deny(outcome, 422);
      return deny(outcome, 503);
    } finally {
      busy = false;
    }
  }
  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const headers = request.headers;
      const token = headers.get("cf-access-jwt-assertion");
      if (
        headers.get("host") !== options.hostname ||
        !token ||
        !(await options.verify(token))
      )
        return deny();
      if (url.search) return deny("rejected", 400);
      if (request.method === "GET") {
        if (url.pathname === "/api/status") {
          const { gslive, f402 } = await options.status();
          const recent =
            lastUpdate &&
            now() >= lastUpdate.at &&
            now() - lastUpdate.at < sessionWindow
              ? { ...lastUpdate, at: new Date(lastUpdate.at).toISOString() }
              : null;
          return json({
            staging: options.staging,
            gslive,
            f402,
            lastUpdate: recent,
          });
        }
        if (!Object.hasOwn(routes, url.pathname))
          return deny("unsupported", 404);
        return new Response(options.assets[url.pathname], {
          headers: {
            ...responseHeaders,
            "Content-Type": routes[url.pathname]!,
          },
        });
      }
      if (
        options.staging ||
        request.method !== "POST" ||
        headers.get("origin") !== "https://" + options.hostname ||
        headers.get("sec-fetch-site") !== "same-origin" ||
        headers.get("x-collector-action") !== "change" ||
        headers.get("content-type") !== "application/json" ||
        headers.has("content-encoding")
      )
        return deny();
      if (
        !["/api/check", "/api/challenge", "/api/update"].includes(url.pathname)
      )
        return deny("unsupported", 404);
      const body = await request.text();
      if (body.length > 2048) return deny("rejected", 413);
      const input: unknown = JSON.parse(body);
      if (!isRecord(input)) return deny("rejected", 400);
      const session = sha256Hex(token);
      if (url.pathname === "/api/check" || url.pathname === "/api/challenge") {
        if (Object.keys(input).length !== 1 || !isCollector(input.collector))
          return deny("rejected", 400);
        if (url.pathname === "/api/check") return json({ ok: true });
        return await issueChallenge(input.collector, session);
      }
      if (Object.keys(input).length !== 2) return deny("rejected", 400);
      return await submit(input, session);
    } catch {
      return deny("unavailable", 503);
    }
  };
}
