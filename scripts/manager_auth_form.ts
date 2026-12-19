/**
 * @file scripts/manager_auth_form.ts
 * @description Strictly loopback (`127.0.0.1`) HTML provisioning form that saves
 * `ppm.sportswidgets.pro` and `plive.sportswidgets.pro` credentials/sessions directly
 * into the OS keychain (`Bun.secrets`, service `com.bookdeskops.sportsdesk`).
 *
 * Security invariants:
 *   - Refuses non-loopback binds; validates both `Host` and exact `Origin` on every POST.
 *   - Double-submit `Bun.CSRF` (`X-CSRF-Token` + `HttpOnly; SameSite=Strict` `Bun.Cookie`).
 *   - Strict CSP nonce, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`.
 *   - Streaming 64 KiB body cap, CRLF / control-char rejection, case-insensitive `GSID=` validation.
 *   - Zero secrets echoed, logged, printed, or written to disk (OS keychain only).
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { CookieMap, secrets } from "bun";
import {
  GANCHROW_SESSION_SECRET,
  GSID_SECRET,
  GSLIVE_COOKIE_HEADER_SECRET,
} from "../lib/manager_session.ts";
import {
  checkPpmManagerSession,
  loginPpmManager,
  PPM_COOKIE_HEADER_SECRET,
  PPM_GATE_SECRET,
  PPM_MANAGER_LOGIN_URL,
  PPM_PASSWORD_SECRET,
  PPM_SESSION_SECRET,
  PPM_USERNAME_SECRET,
  resolvePpmManagerSession,
  type PpmSecretReader,
  type PpmSecretWriter,
} from "../lib/ppm_manager_auth.ts";
import { getSecretBounded, setSecretBounded } from "../lib/secrets.ts";

const DEFAULT_PORT = 8795;
const MAX_BODY_BYTES = 65_536;
const CSRF_COOKIE_NAME = "sd_auth_csrf";
// oxlint-disable-next-line no-control-regex -- rejects control characters in a port.
const HAS_CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

function isSafePort(port: number): boolean {
  return Number.isInteger(port) && port >= 0 && port <= 65_535;
}

function isLoopbackBindHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "localhost";
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function parseCsrfCookie(req: Request): string {
  const raw = req.headers.get("cookie") ?? "";
  if (raw === "") return "";
  try {
    return new CookieMap(raw).get(CSRF_COOKIE_NAME) ?? "";
  } catch {
    // ignore: fail-closed fallback return ("") when the guarded operation throws
    return "";
  }
}

function safeDecode(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    if (HAS_CONTROL_CHAR.test(decoded) || decoded.includes(";")) return null;
    return decoded;
  } catch {
    // ignore: fail-closed fallback return (null) when the guarded operation throws
    return null;
  }
}

function validateCookieInput(rawInput: string):
  | {
      readonly ok: true;
      readonly gsid: string;
      readonly fullCookie: string | null;
    }
  | { readonly ok: false; readonly error: string } {
  const raw = rawInput.trim();
  if (raw === "") return { ok: false, error: "Cookie/GSID cannot be empty." };
  if (HAS_CONTROL_CHAR.test(raw)) {
    return { ok: false, error: "Cookie/GSID contains control characters." };
  }
  if (!raw.includes("=")) {
    if (raw.includes(";") || safeDecode(raw) === null) {
      return { ok: false, error: "GSID contains invalid characters." };
    }
    return { ok: true, gsid: raw, fullCookie: null };
  }
  const parts = raw.split(";");
  let foundGsid = "";
  const canonical: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      return { ok: false, error: "Malformed cookie pair in Cookie header." };
    }
    const name = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (name === "" || val === "" || safeDecode(val) === null) {
      return { ok: false, error: "Cookie header contains invalid pair." };
    }
    if (name.toUpperCase() === "GSID") foundGsid = val;
    canonical.push(`${name}=${val}`);
  }
  if (foundGsid === "") {
    return {
      ok: false,
      error: "Full Cookie header must include a non-empty GSID=<value> pair.",
    };
  }
  return { ok: true, gsid: foundGsid, fullCookie: canonical.join("; ") };
}

function validateGateInput(
  rawInput: string,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string } {
  const raw = rawInput.trim();
  if (raw === "") return { ok: true, value: "" };
  if (
    HAS_CONTROL_CHAR.test(raw) ||
    raw.includes(";") ||
    safeDecode(raw) === null
  ) {
    return { ok: false, error: "Session gate contains invalid characters." };
  }
  return { ok: true, value: raw };
}

async function readBodyCapped(
  req: Request,
  limitBytes: number,
): Promise<
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly status: 413 }
> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limitBytes) {
    return { ok: false, status: 413 };
  }
  if (req.body === null) return { ok: true, text: "" };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limitBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, status: 413 };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

function securityHeaders(nonce?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
  };
  if (nonce !== undefined) {
    headers["content-security-policy"] =
      `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
  }
  return headers;
}

function renderHtml(csrfToken: string, nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="csrf-token" content="${csrfToken}">
<title>SportsDesk Local Keychain Provisioning</title>
<style>
  :root { color-scheme: dark; --bg: #0f1115; --card: #171a21; --line: #282d38; --fg: #e7eaf0; --muted: #98a2b3; --accent: #3b82f6; --ok: #22c55e; --bad: #ef4444; }
  * { box-sizing: border-box; font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { margin: 0; background: var(--bg); color: var(--fg); padding: 28px 16px; }
  main { max-width: 680px; margin: 0 auto; display: grid; gap: 16px; }
  h1 { margin: 0; font-size: 20px; }
  p { margin: 4px 0 0; color: var(--muted); font-size: 13px; line-height: 1.45; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 18px; display: grid; gap: 12px; }
  .card h2 { margin: 0; font-size: 15px; display: flex; justify-content: space-between; align-items: center; }
  .pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); }
  .pill.ok { color: var(--ok); border-color: rgba(34,197,94,.4); }
  .pill.bad { color: var(--bad); border-color: rgba(239,68,68,.4); }
  label { display: grid; gap: 5px; font-size: 12px; color: var(--muted); }
  input, textarea { width: 100%; background: #0c0e12; color: var(--fg); border: 1px solid var(--line); border-radius: 7px; padding: 9px 10px; font-size: 13px; }
  textarea { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; resize: vertical; min-height: 62px; }
  .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  .check { display: flex; gap: 8px; align-items: center; font-size: 12px; color: var(--fg); }
  .check input { width: auto; }
  button { background: var(--accent); color: #fff; border: 0; border-radius: 7px; padding: 9px 14px; font-size: 13px; font-weight: 600; cursor: pointer; }
  button.secondary { background: transparent; border: 1px solid var(--line); color: var(--fg); }
  button.danger { background: rgba(239,68,68,.16); border: 1px solid rgba(239,68,68,.4); color: #fca5a5; }
  pre { margin: 0; background: #0c0e12; border: 1px solid var(--line); border-radius: 7px; padding: 10px; font-size: 12px; white-space: pre-wrap; color: var(--muted); }
  .status-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; }
  .kv { background: #0c0e12; border: 1px solid var(--line); border-radius: 7px; padding: 8px 10px; font-size: 12px; display: flex; justify-content: space-between; }
</style>
</head>
<body>
<main>
  <div>
    <h1>SportsDesk Local Keychain Provisioning</h1>
    <p>Bound strictly to <code>127.0.0.1</code> with CSRF protection. Values go directly to macOS Keychain (<code>com.bookdeskops.sportsdesk</code>) and are never echoed back, logged, or written to disk.</p>
  </div>

  <section class="card">
    <h2>Keychain Status <button type="button" class="secondary" id="refreshBtn">Refresh</button></h2>
    <div class="status-grid" id="statusGrid"></div>
    <pre id="output">Ready. Submit a section below to store credentials directly in your OS keychain.</pre>
    <div class="row">
      <button type="button" class="danger" id="shutdownBtn">Save Complete — Shut Down Form</button>
    </div>
  </section>

  <form class="card" id="ppmCredsForm" autocomplete="off">
    <h2><span>PPM Credentials</span><span class="pill">${PPM_MANAGER_LOGIN_URL.replace("https://", "")}</span></h2>
    <label>Username <input name="username" type="text" autocomplete="off" required></label>
    <label>Password <input name="password" type="password" autocomplete="off" required></label>
    <label class="check"><input name="verifyLogin" type="checkbox" checked> Sign in &amp; verify via <code>checkSession</code> before saving session tokens</label>
    <div class="row"><button type="submit">Save PPM Credentials</button></div>
  </form>

  <form class="card" id="ppmSessionForm" autocomplete="off">
    <h2><span>PPM Browser Session</span><span class="pill">ppm.sportswidgets.pro</span></h2>
    <label>GSID or Full Cookie Header <textarea name="cookie" autocomplete="off" placeholder="GSID=... or bare value"></textarea></label>
    <label>x-gs-session (<code>ganchrowSessionId</code>, optional) <input name="gate" type="password" autocomplete="off"></label>
    <label class="check"><input name="verifySession" type="checkbox" checked> Verify via <code>checkSession</code></label>
    <div class="row"><button type="submit">Save PPM Session</button></div>
  </form>

  <form class="card" id="pliveSessionForm" autocomplete="off">
    <h2><span>PLive / GSLive Session</span><span class="pill">plive.sportswidgets.pro</span></h2>
    <label>GSID or Full Cookie Header <textarea name="cookie" autocomplete="off" placeholder="GSID=... or bare value"></textarea></label>
    <label>x-gs-session (<code>ganchrowSessionId</code>, optional) <input name="gate" type="password" autocomplete="off"></label>
    <div class="row"><button type="submit">Save PLive Session</button></div>
  </form>
</main>

<script nonce="${nonce}">
const csrf = document.querySelector('meta[name="csrf-token"]').getAttribute('content');
const out = document.getElementById('output');
const grid = document.getElementById('statusGrid');

function renderStatus(data) {
  grid.innerHTML = '';
  const items = data.keychain || {};
  for (const [k, v] of Object.entries(items)) {
    const div = document.createElement('div');
    div.className = 'kv';
    const name = document.createElement('span');
    name.textContent = k;
    const badge = document.createElement('span');
    badge.className = 'pill ' + (v ? 'ok' : 'bad');
    badge.textContent = v ? 'SET' : 'ABSENT';
    div.append(name, badge);
    grid.append(div);
  }
}

async function postJson(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ ok: false, error: 'Non-JSON response' }));
  return { status: res.status, data };
}

async function refresh() {
  const { status, data } = await postJson('/check', {});
  if (data.keychain) renderStatus(data);
  out.textContent = 'HTTP ' + status + '\\n' + JSON.stringify(data, null, 2);
}

document.getElementById('refreshBtn').addEventListener('click', refresh);

document.getElementById('ppmCredsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const payload = {
    target: 'ppm_credentials',
    username: f.username.value,
    password: f.password.value,
    verifyLogin: f.verifyLogin.checked,
  };
  f.password.value = '';
  const { status, data } = await postJson('/save', payload);
  if (data.keychain) renderStatus(data);
  out.textContent = 'HTTP ' + status + '\\n' + JSON.stringify(data, null, 2);
});

document.getElementById('ppmSessionForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const payload = {
    target: 'ppm_session',
    cookie: f.cookie.value,
    gate: f.gate.value,
    verifySession: f.verifySession.checked,
  };
  f.cookie.value = '';
  f.gate.value = '';
  const { status, data } = await postJson('/save', payload);
  if (data.keychain) renderStatus(data);
  out.textContent = 'HTTP ' + status + '\\n' + JSON.stringify(data, null, 2);
});

document.getElementById('pliveSessionForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const payload = {
    target: 'plive_session',
    cookie: f.cookie.value,
    gate: f.gate.value,
  };
  f.cookie.value = '';
  f.gate.value = '';
  const { status, data } = await postJson('/save', payload);
  if (data.keychain) renderStatus(data);
  out.textContent = 'HTTP ' + status + '\\n' + JSON.stringify(data, null, 2);
});

document.getElementById('shutdownBtn').addEventListener('click', async () => {
  const { status, data } = await postJson('/shutdown', {});
  out.textContent = 'HTTP ' + status + '\\n' + JSON.stringify(data, null, 2) + '\\nForm server stopped. You can close this tab.';
});

refresh();
</script>
</body>
</html>`;
}

export interface ManagerAuthFormOptions {
  readonly port?: number;
  readonly hostname?: string;
  readonly secretReader?: PpmSecretReader;
  readonly secretWriter?: PpmSecretWriter;
  readonly fetchImpl?: typeof fetch;
  readonly onShutdown?: () => void;
}

const TRACKED_KEYS = [
  PPM_USERNAME_SECRET,
  PPM_PASSWORD_SECRET,
  PPM_SESSION_SECRET,
  PPM_COOKIE_HEADER_SECRET,
  PPM_GATE_SECRET,
  GSID_SECRET,
  GSLIVE_COOKIE_HEADER_SECRET,
  GANCHROW_SESSION_SECRET,
] as const;

export function createManagerAuthFormServer(
  options: ManagerAuthFormOptions = {},
) {
  const hostname = options.hostname ?? "127.0.0.1";
  if (!isLoopbackBindHost(hostname)) {
    throw new Error(
      "manager_auth_form refuses non-loopback binds (must be 127.0.0.1, ::1, or localhost)",
    );
  }
  const requestedPort = options.port ?? DEFAULT_PORT;
  if (!isSafePort(requestedPort)) {
    throw new Error("manager_auth_form port must be an integer in 0..65535");
  }
  const secretReader: PpmSecretReader = options.secretReader ?? {
    get: (entry) => getSecretBounded(secrets, entry),
  };
  const secretWriter: PpmSecretWriter = options.secretWriter ?? {
    set: (entry) =>
      setSecretBounded(
        secrets,
        entry as Parameters<typeof setSecretBounded>[1],
      ),
  };
  const fetchImpl = options.fetchImpl ?? fetch;
  const csrfSecret = randomBytes(32).toString("base64url");

  let boundPort = requestedPort;
  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>();
  let stopPromise: Promise<void> | null = null;
  let closed = false;

  const updateOriginSets = (port: number): void => {
    boundPort = port;
    allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    allowedOrigins = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
    ]);
  };
  updateOriginSets(requestedPort);

  async function readPresence(): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    for (const entry of TRACKED_KEYS) {
      const val = await secretReader.get(entry).catch(() => null);
      out[entry.name] = val !== null && val.trim() !== "";
    }
    return out;
  }

  function validateMutatingRequest(req: Request): Response | null {
    const host = (req.headers.get("host") ?? "").trim().toLowerCase();
    if (!allowedHosts.has(host)) {
      return Response.json(
        { ok: false, error: "FORBIDDEN_HOST" },
        { status: 403, headers: securityHeaders() },
      );
    }
    const origin = req.headers.get("origin");
    if (origin === null || origin === "" || !allowedOrigins.has(origin)) {
      return Response.json(
        { ok: false, error: "FORBIDDEN_ORIGIN" },
        { status: 403, headers: securityHeaders() },
      );
    }
    const cookieTok = parseCsrfCookie(req);
    const headerTok = (req.headers.get("x-csrf-token") ?? "").trim();
    if (
      cookieTok === "" ||
      headerTok === "" ||
      !constantTimeStringEqual(cookieTok, headerTok) ||
      !Bun.CSRF.verify(headerTok, { secret: csrfSecret })
    ) {
      return Response.json(
        { ok: false, error: "INVALID_CSRF" },
        { status: 403, headers: securityHeaders() },
      );
    }
    const ct = (req.headers.get("content-type") ?? "")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    if (ct !== "application/json") {
      return Response.json(
        { ok: false, error: "UNSUPPORTED_MEDIA_TYPE" },
        { status: 415, headers: securityHeaders() },
      );
    }
    return null;
  }

  const close = (): Promise<void> => {
    if (stopPromise !== null) return stopPromise;
    closed = true;
    stopPromise = Promise.resolve(server.stop(true));
    options.onShutdown?.();
    return stopPromise;
  };

  async function handleCheck(): Promise<Response> {
    const keychain = await readPresence();
    let ppmCheck: Record<string, unknown> | null = null;
    if (keychain.PPM_SESSION_ID || keychain.PPM_COOKIE_HEADER) {
      const session = await resolvePpmManagerSession({}, secretReader);
      if (session.source !== "none") {
        using active = session;
        try {
          const check = await checkPpmManagerSession(active, fetchImpl);
          ppmCheck = {
            ok: check.ok,
            status: check.status,
            httpStatus: check.httpStatus,
            ...(check.message === undefined ? {} : { message: check.message }),
          };
        } catch (err) {
          ppmCheck = {
            ok: false,
            status: "ERROR",
            message: err instanceof Error ? err.message : "check failed",
          };
        }
      }
    }
    return Response.json(
      { ok: true, keychain, ppmCheck },
      { headers: securityHeaders() },
    );
  }

  async function handleSave(body: Record<string, unknown>): Promise<Response> {
    const target = typeof body.target === "string" ? body.target : "";
    if (target === "ppm_credentials") {
      const username =
        typeof body.username === "string" ? body.username.trim() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const verifyLogin = body.verifyLogin !== false;
      if (
        username === "" ||
        password === "" ||
        HAS_CONTROL_CHAR.test(username) ||
        HAS_CONTROL_CHAR.test(password)
      ) {
        return Response.json(
          { ok: false, error: "Username and password are required." },
          { status: 400, headers: securityHeaders() },
        );
      }
      await secretWriter.set({
        ...PPM_USERNAME_SECRET,
        value: username,
        persist: "local",
      });
      await secretWriter.set({
        ...PPM_PASSWORD_SECRET,
        value: password,
        persist: "local",
      });
      let login: Record<string, unknown> | null = null;
      if (verifyLogin) {
        try {
          const res = await loginPpmManager({
            fetchImpl,
            credentials: {
              async get(name) {
                return name === "PPM_USERNAME" ? username : password;
              },
            },
            secretWriter,
            persist: true,
          });
          using session = res.session;
          login = {
            ok: true,
            persisted: res.persisted,
            status: res.check.status,
            httpStatus: res.check.httpStatus,
            hasGate: session.hasGate,
          };
        } catch (err) {
          login = {
            ok: false,
            error: err instanceof Error ? err.message : "login failed",
          };
        }
      }
      return Response.json(
        {
          ok: login === null ? true : login.ok === true,
          saved: ["PPM_USERNAME", "PPM_PASSWORD"],
          login,
          keychain: await readPresence(),
        },
        { headers: securityHeaders() },
      );
    }

    if (target === "ppm_session" || target === "plive_session") {
      const cookieRes = validateCookieInput(
        typeof body.cookie === "string" ? body.cookie : "",
      );
      if (!cookieRes.ok) {
        return Response.json(
          { ok: false, error: cookieRes.error },
          { status: 400, headers: securityHeaders() },
        );
      }
      const gateRes = validateGateInput(
        typeof body.gate === "string" ? body.gate : "",
      );
      if (!gateRes.ok) {
        return Response.json(
          { ok: false, error: gateRes.error },
          { status: 400, headers: securityHeaders() },
        );
      }
      const isPpm = target === "ppm_session";
      const sessionEntry = isPpm ? PPM_SESSION_SECRET : GSID_SECRET;
      const cookieEntry = isPpm
        ? PPM_COOKIE_HEADER_SECRET
        : GSLIVE_COOKIE_HEADER_SECRET;
      const gateEntry = isPpm ? PPM_GATE_SECRET : GANCHROW_SESSION_SECRET;
      const saved: string[] = [];

      await secretWriter.set({
        ...sessionEntry,
        value: cookieRes.gsid,
        persist: "local",
      });
      saved.push(sessionEntry.name);
      if (cookieRes.fullCookie !== null) {
        await secretWriter.set({
          ...cookieEntry,
          value: cookieRes.fullCookie,
          persist: "local",
        });
        saved.push(cookieEntry.name);
      }
      if (gateRes.value !== "") {
        await secretWriter.set({
          ...gateEntry,
          value: gateRes.value,
          persist: "local",
        });
        saved.push(gateEntry.name);
      }

      let checkResult: Record<string, unknown> | null = null;
      if (isPpm && body.verifySession !== false) {
        const resolved = await resolvePpmManagerSession({}, secretReader);
        if (resolved.source !== "none") {
          using active = resolved;
          try {
            const c = await checkPpmManagerSession(active, fetchImpl);
            checkResult = {
              ok: c.ok,
              status: c.status,
              httpStatus: c.httpStatus,
              ...(c.message === undefined ? {} : { message: c.message }),
            };
          } catch (err) {
            checkResult = {
              ok: false,
              status: "ERROR",
              message: err instanceof Error ? err.message : "check failed",
            };
          }
        }
      }

      return Response.json(
        {
          ok: checkResult === null ? true : checkResult.ok === true,
          saved,
          ...(checkResult === null ? {} : { check: checkResult }),
          keychain: await readPresence(),
        },
        { headers: securityHeaders() },
      );
    }

    return Response.json(
      { ok: false, error: "Unknown save target." },
      { status: 400, headers: securityHeaders() },
    );
  }

  const server = Bun.serve({
    port: requestedPort,
    hostname,
    development: false,
    idleTimeout: 30,
    async fetch(req) {
      if (closed) {
        return Response.json(
          { ok: false, error: "SERVER_CLOSED" },
          { status: 503, headers: securityHeaders() },
        );
      }
      const url = new URL(req.url);
      if (url.pathname === "/" && req.method === "GET") {
        const csrfToken = Bun.CSRF.generate(csrfSecret);
        const nonce = randomBytes(16).toString("base64");
        const cookie = new Bun.Cookie(CSRF_COOKIE_NAME, csrfToken, {
          httpOnly: true,
          sameSite: "strict",
          path: "/",
        });
        const headers = new Headers(securityHeaders(nonce));
        headers.set("content-type", "text/html; charset=utf-8");
        headers.append("set-cookie", cookie.toString());
        return new Response(renderHtml(csrfToken, nonce), { headers });
      }
      if (url.pathname === "/healthz" && req.method === "GET") {
        return Response.json(
          { ok: true, service: "manager-auth-form", port: boundPort },
          { headers: securityHeaders() },
        );
      }
      if (
        (url.pathname === "/save" ||
          url.pathname === "/check" ||
          url.pathname === "/shutdown") &&
        req.method === "POST"
      ) {
        const denied = validateMutatingRequest(req);
        if (denied !== null) return denied;
        const bodyRes = await readBodyCapped(req, MAX_BODY_BYTES);
        if (!bodyRes.ok) {
          return Response.json(
            { ok: false, error: "PAYLOAD_TOO_LARGE" },
            { status: 413, headers: securityHeaders() },
          );
        }
        let parsed: Record<string, unknown> = {};
        if (bodyRes.text.trim() !== "") {
          try {
            const val = JSON.parse(bodyRes.text) as unknown;
            if (typeof val !== "object" || val === null || Array.isArray(val)) {
              return Response.json(
                { ok: false, error: "INVALID_JSON" },
                { status: 400, headers: securityHeaders() },
              );
            }
            parsed = val as Record<string, unknown>;
          } catch {
            return Response.json(
              { ok: false, error: "INVALID_JSON" },
              { status: 400, headers: securityHeaders() },
            );
          }
        }
        if (url.pathname === "/check") return await handleCheck();
        if (url.pathname === "/save") return await handleSave(parsed);
        setTimeout(() => {
          void close();
        }, 50);
        return Response.json(
          { ok: true, stopping: true },
          { headers: securityHeaders() },
        );
      }
      return new Response("Not Found", {
        status: 404,
        headers: securityHeaders(),
      });
    },
    error() {
      return Response.json(
        { ok: false, error: "INTERNAL" },
        { status: 500, headers: securityHeaders() },
      );
    },
  });

  updateOriginSets(server.port ?? requestedPort);

  return {
    server,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}/`,
    get closed() {
      return closed;
    },
    close,
    [Symbol.dispose]() {
      void close();
    },
    async [Symbol.asyncDispose]() {
      await close();
    },
  };
}

if (import.meta.main) {
  const rawPort = Bun.env.MANAGER_AUTH_FORM_PORT?.trim();
  const port =
    rawPort !== undefined && /^\d+$/.test(rawPort)
      ? Number(rawPort)
      : DEFAULT_PORT;
  const started = createManagerAuthFormServer({
    port,
    hostname: "127.0.0.1",
    onShutdown: () => {
      setTimeout(() => process.exit(0), 100);
    },
  });
  console.log(`manager auth form ready at ${started.url}`);
}
