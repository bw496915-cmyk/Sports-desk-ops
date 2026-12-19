/**
 * @file lib/dry_run_plan.ts
 * @description Dry-run-by-default mode parsing for operator probe scripts.
 *
 * The contract: without `--execute`, a script prints what it would do and
 * exits without network calls or filesystem writes. `--execute` is the only
 * opt-in that may touch a remote system. `--dry-run` wins when both flags
 * are present. Mode is parsed from an argv array passed by the caller (not
 * read from `process.argv` at module load), so tests exercise both modes
 * in-process without module-cache tricks.
 */

/** `"dry"` (default) prints a plan; `"execute"` performs the work. */
export type DryRunMode = "dry" | "execute";

/** Parse the dry-run mode from script arguments (everything after the entrypoint). */
export function parseDryRunMode(argv: readonly string[]): DryRunMode {
  if (argv.includes("--dry-run")) return "dry";
  return argv.includes("--execute") ? "execute" : "dry";
}

export function isExecuteMode(argv: readonly string[]): boolean {
  return parseDryRunMode(argv) === "execute";
}

export type PlanLog = (line: string) => void;

/**
 * Announce one step. Returns `true` when the caller must skip the work
 * (dry mode), `false` when it should proceed. The boolean is named from
 * the skip side on purpose: the safe default at every call site is
 * `if (planStep(...)) continue;`, so a forgotten flag can never fire the
 * work by accident.
 */
export function planStep(
  mode: DryRunMode,
  what: string,
  detail: Readonly<Record<string, unknown>>,
  log: PlanLog = (line) => console.log(line),
): boolean {
  if (mode === "dry") {
    log(`[dry] ${what} ${JSON.stringify(detail)}`);
    return true;
  }
  log(`[exec] ${what} ${JSON.stringify(detail)}`);
  return false;
}

/** Value of a `--name=value` flag, or `undefined` when absent. */
export function argValue(
  argv: readonly string[],
  name: string,
): string | undefined {
  const prefix = `${name}=`;
  for (const arg of argv) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return undefined;
}

/** Positional arguments: everything that is not a `--flag`. */
export function positionalArgs(argv: readonly string[]): string[] {
  return argv.filter((arg) => !arg.startsWith("--"));
}

/**
 * Flatten an R2 key into one safe filename segment (`a/b.json` ->
 * `a__b.json`). Rejects keys that could escape the fixture directory:
 * empty, absolute, backslash/NUL bearing, or containing a `..` segment.
 */
export function flattenR2Key(key: string): string {
  if (key.length === 0) throw new Error("r2 key must not be empty");
  if (key.startsWith("/")) throw new Error(`r2 key must be relative: ${key}`);
  if (key.includes("\\") || key.includes("\0")) {
    throw new Error(`r2 key contains a path separator: ${JSON.stringify(key)}`);
  }
  if (key.split("/").some((segment) => segment === "..")) {
    throw new Error(`r2 key must not contain '..': ${key}`);
  }
  return key.replaceAll("/", "__");
}

/** First 8 hex chars of the SHA-256 of `bytes` — display prefix, never a key. */
export function shortSha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 8);
}

/** Full SHA-256 hex of `bytes`. */
export function sha256HexOfBytes(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}
