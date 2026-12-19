/**
 * @file scripts/ppm_manager_auth.ts
 * @description Stdin-only keychain provisioning & session probe CLI for
 * `https://ppm.sportswidgets.pro/manager-tools/#/login`.
 *
 * Commands:
 *   bun scripts/ppm_manager_auth.ts status
 *   printf '%s' '<GSID or Cookie>' | bun scripts/ppm_manager_auth.ts set-cookie
 *   printf '%s' '<ganchrowSessionId>' | bun scripts/ppm_manager_auth.ts set-gate
 *   printf '%s' '{"username":"<user>","password":"<password>"}' | bun scripts/ppm_manager_auth.ts set-credentials --stdin-json
 *   printf '%s' '<password>' | bun scripts/ppm_manager_auth.ts set-credentials --username <user>
 *   bun scripts/ppm_manager_auth.ts login
 *   bun scripts/ppm_manager_auth.ts clear
 *
 * Never accepts secrets on argv and never prints cookies, session gates, usernames, or passwords.
 */

import { secrets } from "bun";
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
} from "../lib/ppm_manager_auth.ts";
import { getSecretBounded, setSecretBounded } from "../lib/secrets.ts";

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasUnsafeDecodedCookie(value: string): boolean {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // ignore: Keep raw string for control-char check below.
    // Keep raw string for control-char check below.
  }
  return hasControlChars(decoded) || decoded.includes(";");
}

async function readStdinTrimmed(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error(
      "Pipe the secret value on stdin; argv secrets are refused.",
    );
  }
  return (await Bun.stdin.text()).trim();
}

function usage(): void {
  console.log(`ppm_manager_auth — ${PPM_MANAGER_LOGIN_URL}

Usage:
  bun scripts/ppm_manager_auth.ts status
  printf '%s' '<GSID or Cookie>' | bun scripts/ppm_manager_auth.ts set-cookie
  printf '%s' '<ganchrowSessionId>' | bun scripts/ppm_manager_auth.ts set-gate
  printf '%s' '{"username":"<user>","password":"<password>"}' | bun scripts/ppm_manager_auth.ts set-credentials --stdin-json
  printf '%s' '<password>' | bun scripts/ppm_manager_auth.ts set-credentials --username <user>
  bun scripts/ppm_manager_auth.ts login
  bun scripts/ppm_manager_auth.ts clear`);
}

async function cmdStatus(): Promise<number> {
  const names = [
    PPM_SESSION_SECRET,
    PPM_COOKIE_HEADER_SECRET,
    PPM_GATE_SECRET,
    PPM_USERNAME_SECRET,
    PPM_PASSWORD_SECRET,
  ];
  const keychain: Record<string, boolean> = {};
  for (const entry of names) {
    const val = await getSecretBounded(secrets, entry).catch(() => null);
    keychain[entry.name] = val !== null && val.trim() !== "";
  }
  const session = await resolvePpmManagerSession();
  if (session.source === "none") {
    console.log(
      JSON.stringify({
        ok: false,
        loginUrl: PPM_MANAGER_LOGIN_URL,
        source: "none",
        keychain,
      }),
    );
    return 1;
  }
  using active = session;
  const check = await checkPpmManagerSession(active);
  console.log(
    JSON.stringify({
      ok: check.ok,
      loginUrl: PPM_MANAGER_LOGIN_URL,
      source: active.source,
      hasGate: active.hasGate,
      keychain,
      check: {
        status: check.status,
        httpStatus: check.httpStatus,
        ...(check.errorCode === undefined
          ? {}
          : { errorCode: check.errorCode }),
        ...(check.message === undefined ? {} : { message: check.message }),
        ...(check.meta === undefined ? {} : { meta: check.meta }),
      },
    }),
  );
  return check.ok ? 0 : 1;
}

async function cmdSetCookie(extraArgs: readonly string[]): Promise<number> {
  if (extraArgs.length > 0) {
    throw new Error("set-cookie accepts the value on stdin only, never argv.");
  }
  const raw = await readStdinTrimmed();
  if (raw === "") throw new Error("stdin was empty; nothing stored.");
  if (hasControlChars(raw)) {
    throw new Error(
      "Cookie input contains control characters; nothing stored.",
    );
  }
  if (raw.includes("=")) {
    const gsid = /(?:^|;\s*)GSID=([^;]+)/i.exec(raw);
    const gsidValue = gsid?.[1]?.trim() ?? "";
    if (gsid === null || gsidValue === "") {
      throw new Error(
        "Cookie header must include a non-empty GSID=<value> pair; nothing stored.",
      );
    }
    if (hasUnsafeDecodedCookie(gsidValue)) {
      throw new Error(
        "GSID cookie value contains unsafe characters; nothing stored.",
      );
    }
    await setSecretBounded(secrets, {
      ...PPM_COOKIE_HEADER_SECRET,
      value: raw,
      persist: "local",
    } as never);
    await setSecretBounded(secrets, {
      ...PPM_SESSION_SECRET,
      value: gsidValue,
      persist: "local",
    } as never);
    console.log(
      `stored ${PPM_COOKIE_HEADER_SECRET.name} + ${PPM_SESSION_SECRET.name} in ${PPM_COOKIE_HEADER_SECRET.service}`,
    );
  } else {
    if (hasUnsafeDecodedCookie(raw)) {
      throw new Error(
        "GSID cookie value contains unsafe characters; nothing stored.",
      );
    }
    await setSecretBounded(secrets, {
      ...PPM_SESSION_SECRET,
      value: raw,
      persist: "local",
    } as never);
    console.log(
      `stored ${PPM_SESSION_SECRET.name} in ${PPM_SESSION_SECRET.service}`,
    );
  }
  return 0;
}

async function cmdSetGate(extraArgs: readonly string[]): Promise<number> {
  if (extraArgs.length > 0) {
    throw new Error("set-gate accepts the value on stdin only, never argv.");
  }
  const raw = await readStdinTrimmed();
  if (raw === "") throw new Error("stdin was empty; nothing stored.");
  if (hasControlChars(raw)) {
    throw new Error(
      "Session gate contains control characters; nothing stored.",
    );
  }
  await setSecretBounded(secrets, {
    ...PPM_GATE_SECRET,
    value: raw,
    persist: "local",
  } as never);
  console.log(`stored ${PPM_GATE_SECRET.name} in ${PPM_GATE_SECRET.service}`);
  return 0;
}

async function cmdSetCredentials(
  extraArgs: readonly string[],
): Promise<number> {
  let username = "";
  let password = "";
  if (extraArgs.length === 1 && extraArgs[0] === "--stdin-json") {
    const raw = await readStdinTrimmed();
    if (raw === "") throw new Error("stdin was empty; nothing stored.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(
        'Invalid JSON on stdin; expected {"username":"...","password":"..."}.',
      );
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error(
        'Invalid JSON on stdin; expected {"username":"...","password":"..."}.',
      );
    }
    const obj = parsed as Record<string, unknown>;
    username = typeof obj.username === "string" ? obj.username.trim() : "";
    password = typeof obj.password === "string" ? obj.password.trim() : "";
    if (username === "" || password === "") {
      throw new Error(
        'JSON stdin must contain non-empty string "username" and "password"; nothing stored.',
      );
    }
  } else if (extraArgs.length === 2 && extraArgs[0] === "--username") {
    username = (extraArgs[1] ?? "").trim();
    if (username === "") {
      throw new Error(
        'Usage: printf \'%s\' \'{"username":"<user>","password":"<password>"}\' | bun scripts/ppm_manager_auth.ts set-credentials --stdin-json',
      );
    }
    console.error(
      "warning: --username exposes the username on argv; prefer --stdin-json.",
    );
    password = await readStdinTrimmed();
    if (password === "") {
      throw new Error("stdin password was empty; nothing stored.");
    }
  } else {
    throw new Error(
      'Usage: printf \'%s\' \'{"username":"<user>","password":"<password>"}\' | bun scripts/ppm_manager_auth.ts set-credentials --stdin-json (legacy: --username <user> with password on stdin)',
    );
  }
  await setSecretBounded(secrets, {
    ...PPM_USERNAME_SECRET,
    value: username,
    persist: "local",
  } as never);
  await setSecretBounded(secrets, {
    ...PPM_PASSWORD_SECRET,
    value: password,
    persist: "local",
  } as never);
  console.log(
    `stored ${PPM_USERNAME_SECRET.name} + ${PPM_PASSWORD_SECRET.name} in ${PPM_USERNAME_SECRET.service}`,
  );
  return 0;
}

async function cmdLogin(): Promise<number> {
  const res = await loginPpmManager();
  using session = res.session;
  console.log(
    JSON.stringify({
      ok: true,
      persisted: res.persisted,
      hasGate: session.hasGate,
      status: res.check.status,
      httpStatus: res.check.httpStatus,
      meta: res.check.meta,
    }),
  );
  return 0;
}

async function cmdClear(): Promise<number> {
  for (const entry of [
    PPM_SESSION_SECRET,
    PPM_COOKIE_HEADER_SECRET,
    PPM_GATE_SECRET,
  ]) {
    await secrets.delete(entry).catch(() => false);
  }
  console.log(
    `cleared ${PPM_SESSION_SECRET.name}, ${PPM_COOKIE_HEADER_SECRET.name}, ${PPM_GATE_SECRET.name}`,
  );
  return 0;
}

if (import.meta.main) {
  const [command = "status", ...rest] = Bun.argv.slice(2);
  try {
    let code = 0;
    switch (command) {
      case "status":
        code = await cmdStatus();
        break;
      case "set-cookie":
        code = await cmdSetCookie(rest);
        break;
      case "set-gate":
        code = await cmdSetGate(rest);
        break;
      case "set-credentials":
        code = await cmdSetCredentials(rest);
        break;
      case "login":
        code = await cmdLogin();
        break;
      case "clear":
        code = await cmdClear();
        break;
      case "-h":
      case "--help":
        usage();
        break;
      default:
        usage();
        code = 2;
    }
    process.exit(code);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
