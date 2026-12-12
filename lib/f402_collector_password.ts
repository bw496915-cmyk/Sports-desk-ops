/** Owner-triggered update of the existing local F402 fallback; never renews a session. */
import { constants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type CollectorPasswordUpdate =
  "saved" | "unavailable" | "unsupported" | "rejected";
const MAX_ENV_BYTES = 64 * 1024;
const requiredNames = [
  "F402_ALLOW_ENV_CREDENTIALS",
  "F402_AGENT_ID",
  "F402_PASSWORD",
  "F402_BASE_URL",
  "F402_AUTHORIZATION",
];

// Fixed code, no shell. Expected password arrives on stdin, never argv or the inherited env.
const PARSER_PROBE = `
const expected = await Bun.stdin.text();
const env = process.env;
const valid = env.F402_ALLOW_ENV_CREDENTIALS === "1" && !!env.F402_AGENT_ID?.trim() && !!env.F402_PASSWORD && !!env.F402_AUTHORIZATION?.trim() && /^https:\\/\\//.test(env.F402_BASE_URL ?? "");
const entries = Object.entries(env).filter(([key]) => key !== "F402_PASSWORD").sort(([a],[b]) => a.localeCompare(b));
const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify(entries)).digest("hex");
process.stdout.write(JSON.stringify({valid, matches: !expected || env.F402_PASSWORD === expected, digest}));
`;

async function probeEnvironment(file: string, cwd: string, expected = "") {
  const child = Bun.spawn(
    [
      process.execPath,
      "--config=/dev/null",
      "--no-install",
      "--no-addons",
      "--no-env-file",
      "--env-file=" + file,
      "--eval",
      PARSER_PROBE,
    ],
    {
      cwd,
      env: { NODE_ENV: "production", HOME: homedir() },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 5000,
    },
  );
  child.stdin.write(expected);
  child.stdin.end();
  const output = await new Response(child.stdout).text();
  if ((await child.exited) !== 0 || output.length > 512) return null;
  const result: unknown = JSON.parse(output);
  if (
    !result ||
    typeof result !== "object" ||
    !("valid" in result) ||
    !("matches" in result) ||
    !("digest" in result) ||
    typeof result.digest !== "string"
  )
    return null;
  return {
    valid: result.valid === true,
    matches: result.matches === true,
    digest: result.digest,
  };
}

/** Fixed account and path. Other writers must honor the adjacent .password-update.lock. */
export async function updateF402CollectorPassword(
  password: string,
): Promise<CollectorPasswordUpdate> {
  if (
    process.platform === "win32" ||
    typeof process.getuid !== "function" ||
    typeof Bun === "undefined"
  )
    return "unsupported";
  if (
    typeof password !== "string" ||
    password.length === 0 ||
    password.length > 4096 ||
    Array.from(password).some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
    ) ||
    new TextDecoder().decode(new TextEncoder().encode(password)) !== password
  )
    return "rejected";
  const directory = join(homedir(), ".local", "state", "sportsdesk");
  const file = join(directory, "f402-session.env");
  const lock = file + ".password-update.lock";
  const temporary = file + ".password-update-" + crypto.randomUUID();
  const uid = process.getuid();
  let locked = false;
  let created = false;
  try {
    // Reject redirected or shared-writable ancestors, including the home directory.
    for (let current = directory; ; current = dirname(current)) {
      const info = await lstat(current);
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022) !== 0)
        return "rejected";
      if (current === homedir()) break;
    }
    const lockHandle = await open(
      lock,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
    locked = true;
    await lockHandle.close();
    const originalHandle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let original: string;
    let fingerprint: string;
    try {
      const info = await originalHandle.stat({ bigint: true });
      if (
        !info.isFile() ||
        info.uid !== BigInt(uid) ||
        (info.mode & 0o7777n) !== 0o600n ||
        info.nlink !== 1n ||
        info.size > BigInt(MAX_ENV_BYTES)
      )
        return "rejected";
      fingerprint = [
        info.dev,
        info.ino,
        info.size,
        info.mtimeNs,
        info.ctimeNs,
      ].join(":");
      const bytes = await originalHandle.readFile();
      original = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } finally {
      await originalHandle.close();
    }
    const lines = original.split(/(?<=\n)/);
    const names = new Set<string>();
    let passwordLine = -1;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      if (/^\s*(?:#.*)?$/.test(line.trim())) continue;
      // The materialized collector file is one assignment per line, no multiline values.
      const match = /^([A-Z][A-Z0-9_]*)=([^\r\n]*)(?:\r?\n)?$/.exec(line);
      if (!match || names.has(match[1]!)) return "rejected";
      names.add(match[1]!);
      if (match[1] === "F402_PASSWORD") passwordLine = index;
    }
    if (requiredNames.some((name) => !names.has(name)) || passwordLine < 0)
      return "rejected";
    const before = await probeEnvironment(file, directory);
    if (!before?.valid) return "rejected";
    const ending = lines[passwordLine]!.endsWith("\r\n")
      ? "\r\n"
      : lines[passwordLine]!.endsWith("\n")
        ? "\n"
        : "";
    let replacement: string | null = null;
    const candidates: string[] = [];
    for (const quote of ['"', "'", "`"]) {
      if (password.includes(quote)) continue;
      candidates.push(quote + password.replaceAll("$", "\\$") + quote);
      candidates.push(
        quote +
          password.replaceAll("\\", "\\\\").replaceAll("$", "\\$") +
          quote,
      );
    }
    // Unquoted literal forms can preserve mixed quote characters when Bun accepts them.
    candidates.push(password.replaceAll("$", "\\$"));
    candidates.push(password.replaceAll("\\", "\\\\").replaceAll("$", "\\$"));
    const replacementHandle = await open(
      temporary,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_RDWR |
        constants.O_NOFOLLOW,
      0o600,
    );
    created = true;
    try {
      for (const encoded of candidates) {
        lines[passwordLine] = "F402_PASSWORD=" + encoded + ending;
        const candidate = lines.join("");
        const bytes = Buffer.from(candidate);
        await replacementHandle.truncate(0);
        await replacementHandle.write(bytes, 0, bytes.length, 0);
        await replacementHandle.sync();
        const after = await probeEnvironment(temporary, directory, password);
        if (after?.valid && after.matches && after.digest === before.digest) {
          replacement = candidate;
          break;
        }
      }
    } finally {
      await replacementHandle.close();
    }
    if (replacement === null) return "rejected";
    const current = await lstat(file, { bigint: true });
    if (
      [
        current.dev,
        current.ino,
        current.size,
        current.mtimeNs,
        current.ctimeNs,
      ].join(":") !== fingerprint
    )
      return "unavailable";
    const verifyHandle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      if ((await verifyHandle.readFile("utf8")) !== original)
        return "unavailable";
    } finally {
      await verifyHandle.close();
    }
    await rename(temporary, file);
    created = false;
    const directoryHandle = await open(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
    const readback = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const info = await readback.stat();
      if (
        !info.isFile() ||
        info.uid !== uid ||
        (info.mode & 0o7777) !== 0o600 ||
        info.nlink !== 1 ||
        (await readback.readFile("utf8")) !== replacement
      )
        return "unavailable";
    } finally {
      await readback.close();
    }
    const final = await probeEnvironment(file, directory, password);
    return final?.valid && final.matches && final.digest === before.digest
      ? "saved"
      : "unavailable";
  } catch {
    // No filesystem/parser error text may include credentials or materialized contents.
    return "unavailable";
  } finally {
    if (created)
      await unlink(temporary).catch(() => {
        /* Best-effort cleanup, no secret diagnostics. */
      });
    if (locked)
      await unlink(lock).catch(() => {
        /* A remaining lock fails closed on the next update. */
      });
  }
}
