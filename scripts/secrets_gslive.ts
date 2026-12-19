#!/usr/bin/env bun
/** Store/read/delete the GSLive manager session in the OS keychain via `Bun.secrets`.
 *
 *  This retires the old "plaintext GSID in .env only" default: the capture and report CLIs
 *  resolve the session keychain-first (see `resolveManagerSession` in `fetch-bet-tally.ts`) and
 *  fall back to the environment for CI/operator use.
 *
 *  Values are never printed and never accepted on argv: `set` reads the cookie from stdin so it
 *  composes with a password manager, e.g.
 *    op read "op://Private/sportsdesk-gslive/GSID" | bun run secrets:gslive set
 */

import { CookieMap } from "bun";

import {
  flagValue,
  hasFlag,
  parseCliArgs,
  printHelp,
  wantsHelp,
} from "../lib/cli_args.ts";
import type { BunSecretSetOptions } from "../types/bun-api.ts";
import { secretSetOptions } from "../lib/r2_s3_client.ts";
import { GSLIVE_COOKIE_HEADER_SECRET } from "../lib/manager_session.ts";
import {
  GANCHROW_SESSION_SECRET,
  GSID_SECRET,
  GSID_SECRET_LEGACY,
  GSID_SECRET_PRE_RENAME,
} from "./fetch-bet-tally.ts";

const HELP = `
secrets:gslive — GSLive manager session in the OS keychain

Usage:
  bun run secrets:gslive <command>

Commands:
  status         Show whether GSLIVE_SESSION_ID, gate, and GSID_COOKIE are stored
  probe          Validate the stored session against GSLive (no value printed)
  set            Read a raw GSID or full Cookie header from stdin and store it
  set-gate       Read a raw ganchrowSessionId/x-gs-session or full Cookie header
  import-chrome  Probe Chrome profile cookie jars and store the first valid one
  login          Auto-mint a fresh GSID from keychain GSLIVE_USERNAME/GSLIVE_PASSWORD
  delete         Remove the stored session

Options:
  --profile <dir|Cookies>  import-chrome: one Chrome profile or Cookies DB
  --all                    import-chrome: scan Default and Profile * cookie stores
  --dry-run                import-chrome: probe without storing
  -h, --help               This text

Keychain (service ${GSID_SECRET.service}):
  GSLIVE_SESSION_ID       manager GSID cookie (name ${GSID_SECRET.name})
  GSLIVE_GANCHROW_SESSION x-gs-session / ganchrowSessionId (${GANCHROW_SESSION_SECRET.name})
  GSLIVE_USERNAME         sign-in for login command
  GSLIVE_PASSWORD         sign-in for login command

Examples:
  bun run gslive:status
  bun run gslive:probe
  bun run gslive:import-chrome --all
  bun run gslive:import-chrome --profile "$HOME/Library/Application Support/Google/Chrome/Default"
  bun run gslive:login
  printf '%s' "$GSLIVE_SESSION_ID" | bun run secrets:gslive set
  printf '%s' "GSID=...; _ga=..." | bun run secrets:gslive set
  printf '%s' "$GANCHROW_SESSION" | bun run secrets:gslive set-gate
  op read "op://Private/sportsdesk-gslive/GSID" | bun run secrets:gslive set
`.trim();

/** Minimal injectable keychain surface so tests never touch the real OS store. */
export interface SecretStore {
  get(options: { service: string; name: string }): Promise<string | null>;
  set(options: BunSecretSetOptions): Promise<void>;
  delete(options: { service: string; name: string }): Promise<boolean>;
}

export function defaultSecretStore(): SecretStore {
  return {
    get: (options) => Bun.secrets.get(options),
    set: async (options) => {
      await Bun.secrets.set(options);
    },
    delete: (options) => Bun.secrets.delete(options),
  };
}

export interface SecretStatus {
  readonly service: string;
  readonly name: string;
  readonly present: boolean;
}

export interface GsliveDualSecretStatus {
  readonly gsid: SecretStatus;
  readonly ganchrowGate: SecretStatus;
  readonly fullCookieHeader: SecretStatus;
}

/** Report whether a session is stored. Never returns or logs the value. */
export async function gsliveDualSecretStatus(
  store: SecretStore = defaultSecretStore(),
): Promise<GsliveDualSecretStatus> {
  const gsid = await gsliveSecretStatus(store);
  let gatePresent = false;
  let cookieHeaderPresent = false;
  try {
    gatePresent =
      ((await store.get(GANCHROW_SESSION_SECRET)) ?? "").trim() !== "";
  } catch {
    gatePresent = false;
  }
  try {
    cookieHeaderPresent =
      ((await store.get(GSLIVE_COOKIE_HEADER_SECRET)) ?? "").trim() !== "";
  } catch {
    cookieHeaderPresent = false;
  }
  return {
    gsid,
    ganchrowGate: {
      service: GANCHROW_SESSION_SECRET.service,
      name: GANCHROW_SESSION_SECRET.name,
      present: gatePresent,
    },
    fullCookieHeader: {
      service: GSLIVE_COOKIE_HEADER_SECRET.service,
      name: GSLIVE_COOKIE_HEADER_SECRET.name,
      present: cookieHeaderPresent,
    },
  };
}

export async function gsliveSecretStatus(
  store: SecretStore = defaultSecretStore(),
): Promise<SecretStatus> {
  let present = false;
  try {
    const value =
      (await store.get(GSID_SECRET)) ??
      (await store.get(GSID_SECRET_PRE_RENAME)) ??
      (await store.get(GSID_SECRET_LEGACY));
    present = (value ?? "").trim() !== "";
  } catch {
    // A locked/unavailable keychain means "not readable here", not "stored".
    present = false;
  }
  return { service: GSID_SECRET.service, name: GSID_SECRET.name, present };
}

const GSID_COOKIE_HEADER_RE = /(?:^|;\s*)GSID=/i;
const GANCHROW_COOKIE_HEADER_RE =
  /(?:^|;\s*)(?:ganchrowSessionId|x-gs-session)=/i;
const COOKIE_HEADER_SHAPE_RE = /(?:^|;\s*)[^=;\s]+=/;

function parseCookieHeader(
  raw: string,
  pattern: RegExp,
  requiredCookie: string,
): CookieMap | null {
  if (!pattern.test(raw)) {
    if (COOKIE_HEADER_SHAPE_RE.test(raw)) {
      throw new Error(`Cookie header did not contain ${requiredCookie}.`);
    }
    return null;
  }
  try {
    return new CookieMap(raw);
  } catch {
    throw new Error("Invalid Cookie header: Bun.CookieMap could not parse it.");
  }
}

/** Accept either a raw GSID value or a full `Cookie:` header containing `GSID=`. */
export function normalizeGsidInput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  const cookies = parseCookieHeader(
    trimmed,
    GSID_COOKIE_HEADER_RE,
    "a non-empty GSID cookie",
  );
  if (cookies === null) return trimmed;
  const gsid = cookies.get("GSID")?.trim() ?? "";
  if (gsid === "") {
    throw new Error("Cookie header did not contain a non-empty GSID cookie.");
  }
  return gsid;
}

/** Accept a raw gate or a full Cookie header containing `ganchrowSessionId` / `x-gs-session`. */
export function normalizeGanchrowInput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  const cookies = parseCookieHeader(
    trimmed,
    GANCHROW_COOKIE_HEADER_RE,
    "a non-empty ganchrowSessionId/x-gs-session cookie",
  );
  if (cookies === null) return trimmed;
  const gate = (
    cookies.get("ganchrowSessionId") ??
    cookies.get("x-gs-session") ??
    ""
  ).trim();
  if (gate === "") {
    throw new Error(
      "Cookie header did not contain a non-empty ganchrowSessionId/x-gs-session cookie.",
    );
  }
  return gate;
}

/** Store a trimmed session; an empty value is refused, not silently written. */
export async function setGsliveSecret(
  value: string,
  store: SecretStore = defaultSecretStore(),
): Promise<"stored" | "empty"> {
  const normalized = normalizeGsidInput(value);
  if (normalized === "") return "empty";
  await store.set(
    secretSetOptions(GSID_SECRET.service, GSID_SECRET.name, normalized),
  );
  return "stored";
}

/** Store the full browser Cookie header when present; preserves GSID, _ga, cf_clearance. */
export async function setGsliveCookieHeader(
  value: string,
  store: SecretStore = defaultSecretStore(),
): Promise<"stored" | "not-cookie-header" | "empty"> {
  const trimmed = value.trim();
  if (trimmed === "") return "empty";
  if (!GSID_COOKIE_HEADER_RE.test(trimmed)) return "not-cookie-header";
  let jar: CookieMap;
  try {
    jar = new CookieMap(trimmed);
  } catch {
    throw new Error("Invalid Cookie header: Bun.CookieMap could not parse it.");
  }
  if (!jar.has("GSID")) {
    throw new Error("Cookie header did not contain a non-empty GSID cookie.");
  }
  const serialized = [...jar.entries()]
    .map(([name, cookieValue]) => `${name}=${cookieValue}`)
    .join("; ");
  await store.set(
    secretSetOptions(
      GSLIVE_COOKIE_HEADER_SECRET.service,
      GSLIVE_COOKIE_HEADER_SECRET.name,
      serialized,
    ),
  );
  return "stored";
}

export async function setGsliveGanchrowGate(
  value: string,
  store: SecretStore = defaultSecretStore(),
): Promise<"stored" | "empty"> {
  const normalized = normalizeGanchrowInput(value);
  if (normalized === "") return "empty";
  await store.set(
    secretSetOptions(
      GANCHROW_SESSION_SECRET.service,
      GANCHROW_SESSION_SECRET.name,
      normalized,
    ),
  );
  return "stored";
}

export async function deleteGsliveSecret(
  store: SecretStore = defaultSecretStore(),
): Promise<boolean> {
  // Remove the pre-rename entry too, or a deleted session would still resolve through the fallback.
  const removed = await store.delete(GSID_SECRET);
  const removedPreRename = await store.delete(GSID_SECRET_PRE_RENAME);
  const removedGate = await store.delete(GANCHROW_SESSION_SECRET);
  const removedCookieHeader = await store.delete(GSLIVE_COOKIE_HEADER_SECRET);
  return removed || removedPreRename || removedGate || removedCookieHeader;
}

/** Read one stdin line; the value is not echoed, stored in shell history, or put on argv. */
async function readStdInValue(): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of Bun.stdin.stream()) {
    chunks.push(new TextDecoder().decode(chunk));
    if (chunks.join("").includes("\n")) break;
  }
  return chunks.join("").split("\n")[0]?.trim() ?? "";
}

const parsed = parseCliArgs(process.argv.slice(2), {
  valueFlags: ["--profile"],
});
if (wantsHelp(parsed)) {
  printHelp(HELP);
  process.exit(0);
}

const command = parsed.positionals[0] ?? "status";

switch (command) {
  case "status": {
    const status = await gsliveDualSecretStatus();
    console.log(`service: ${status.gsid.service}`);
    console.log(
      `gsid: ${status.gsid.name} ${status.gsid.present ? "stored" : "absent"}`,
    );
    console.log(
      `ganchrow gate: ${status.ganchrowGate.name} ${status.ganchrowGate.present ? "stored" : "absent"}`,
    );
    console.log(
      `full cookie header: ${status.fullCookieHeader.name} ${status.fullCookieHeader.present ? "stored" : "absent"}`,
    );
    if (!status.gsid.present) {
      console.error("  printf '%s' \"$GSID\" | bun run secrets:gslive set");
    }
    if (!status.ganchrowGate.present) {
      console.error(
        "  printf '%s' \"$GANCHROW_SESSION\" | bun run secrets:gslive set-gate",
      );
    }
    break;
  }
  case "set": {
    if (process.stdin.isTTY) {
      console.error(
        "secrets:gslive: pipe the session on stdin; it is not accepted on argv.",
      );
      console.error("  printf '%s' \"$GSID\" | bun run secrets:gslive set");
      process.exit(2);
    }
    const raw = await readStdInValue();
    const result = await setGsliveSecret(raw);
    if (result === "empty") {
      console.error("secrets:gslive: stdin was empty; nothing stored.");
      process.exit(2);
    }
    const fullHeaderResult = await setGsliveCookieHeader(raw);
    console.error(
      `secrets:gslive: stored the session under service ${GSID_SECRET.service}, name ${GSID_SECRET.name}`,
    );
    if (fullHeaderResult === "stored") {
      console.error(
        `secrets:gslive: stored the full Cookie header under service ${GSLIVE_COOKIE_HEADER_SECRET.service}, name ${GSLIVE_COOKIE_HEADER_SECRET.name}`,
      );
    }
    break;
  }
  case "set-gate": {
    if (process.stdin.isTTY) {
      console.error(
        "secrets:gslive: pipe ganchrowSessionId on stdin; it is not accepted on argv.",
      );
      console.error(
        "  printf '%s' \"$GANCHROW_SESSION\" | bun run secrets:gslive set-gate",
      );
      process.exit(2);
    }
    const result = await setGsliveGanchrowGate(await readStdInValue());
    if (result === "empty") {
      console.error("secrets:gslive: stdin was empty; nothing stored.");
      process.exit(2);
    }
    console.error(
      `secrets:gslive: stored x-gs-session under service ${GANCHROW_SESSION_SECRET.service}, name ${GANCHROW_SESSION_SECRET.name}`,
    );
    break;
  }
  case "probe": {
    const [{ resolveManagerSession }, { createGsliveSessionMonitor }] =
      await Promise.all([
        import("../lib/manager_session.ts"),
        import("../lib/gslive_session_health.ts"),
      ]);
    const monitor = createGsliveSessionMonitor({
      resolveSession: async () => {
        const session = await resolveManagerSession();
        return { source: session.source, cookieHeader: session.cookieHeader };
      },
    });
    const health = await monitor.read(true);
    console.log(
      JSON.stringify(
        {
          configured: health.session.configured,
          source: health.session.source,
          cookieNames: health.session.cookieNames,
          status: health.probe.status,
          httpStatus: health.probe.httpStatus,
          latencyMs: health.probe.latencyMs,
          checkedAt: health.probe.checkedAt,
          cfMitigated: health.probe.cfMitigated,
          cached: health.probe.cached,
          advisory: health.advisory,
        },
        null,
        2,
      ),
    );
    if (health.probe.status !== "ok") process.exitCode = 1;
    break;
  }
  case "import-chrome": {
    const profilePath = flagValue(parsed, "--profile", "").trim();
    const allProfiles = hasFlag(parsed, "--all");
    const dryRun = hasFlag(parsed, "--dry-run");
    if (!profilePath && !allProfiles) {
      console.error(
        "secrets:gslive: import-chrome requires --profile <dir|Cookies> or --all",
      );
      process.exit(2);
    }
    const [
      { readChromeGsliveCandidates },
      { probeGsliveSession },
      { bootstrapGanchrowSession },
    ] = await Promise.all([
      import("../lib/chrome_cookie_import.ts"),
      import("../lib/gslive_session_health.ts"),
      import("./fetch-bet-tally.ts"),
    ]);
    let candidates;
    try {
      candidates = await readChromeGsliveCandidates({
        ...(profilePath ? { profilePath } : {}),
        allProfiles,
      });
    } catch (error) {
      console.error(
        `secrets:gslive: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
      break;
    }
    if (candidates.length === 0) {
      console.error(
        "secrets:gslive: no Chrome profile contains a usable GSLive GSID",
      );
      process.exitCode = 1;
      break;
    }
    const reports: Array<Record<string, unknown>> = [];
    let stored = false;
    for (const candidate of candidates) {
      const probe = await probeGsliveSession(candidate.cookieHeader, {
        fetchImpl: fetch,
        readSessionGate: async () => "",
      });
      const base = {
        profile: candidate.profilePath,
        cookieNames: candidate.cookieNames,
        hasCfClearance: candidate.hasCfClearance,
        hasGa: candidate.hasGa,
        probeStatus: probe.status,
        httpStatus: probe.httpStatus,
        cfMitigated: probe.cfMitigated,
      };
      if (probe.status !== "ok") {
        reports.push({ ...base, stored: false });
        continue;
      }
      if (dryRun) {
        reports.push({ ...base, stored: false, dryRun: true });
        stored = true;
        break;
      }
      await setGsliveSecret(candidate.cookieHeader);
      await setGsliveCookieHeader(candidate.cookieHeader);
      let gateStored = false;
      try {
        const gate = await bootstrapGanchrowSession({
          cookieHeader: candidate.cookieHeader,
          fetchImpl: fetch,
        });
        if (gate.trim() !== "") {
          await setGsliveGanchrowGate(gate);
          gateStored = true;
        }
      } catch {
        gateStored = false;
      }
      reports.push({ ...base, stored: true, gateStored });
      stored = true;
      break;
    }
    console.log(
      JSON.stringify({ candidates: reports, stored, dryRun }, null, 2),
    );
    if (!stored) process.exitCode = 1;
    break;
  }
  case "login": {
    const { ensureGsid } = await import("../lib/gslive_auto_session.ts");
    const gsid = await ensureGsid();
    console.error(
      `secrets:gslive: GSLive session ready (GSLIVE_SESSION_ID ${gsid === "" ? "missing" : "verified"}, value not printed)`,
    );
    break;
  }
  case "delete": {
    await deleteGsliveSecret();
    console.error(`secrets:gslive: removed the ${GSID_SECRET.service} session`);
    break;
  }
  default: {
    console.error(
      `secrets:gslive: unknown command "${command}" (status|probe|set|set-gate|import-chrome|login|delete).`,
    );
    console.error("  bun run secrets:gslive status");
    process.exit(2);
  }
}
