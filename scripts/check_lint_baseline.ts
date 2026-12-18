#!/usr/bin/env bun
/**
 * @file scripts/check_lint_baseline.ts
 * @description Fail when a `@typescript-eslint/no-floating-promises` lint-baseline entry
 * no longer produces a finding.
 *
 * `bunfig.toml` ratchets `@typescript-eslint/no-floating-promises` to `error` globally and
 * exempts a baseline of legacy files through one `[[lint.overrides]]` block whose rules map
 * sets the rule to `off`. Nothing currently proves those exemptions are still needed: a file
 * that was fixed keeps its slot, so the cleanup debt silently grows.
 *
 * This gate re-enables the rule for exactly the baseline files with
 * `--rule '@typescript-eslint/no-floating-promises:error'` (the CLI rule beats the config
 * override) and runs the native canary linter with `-f json`. Every file that produces no
 * finding for the rule is stale and fails the check.
 *
 *   bun scripts/check_lint_baseline.ts            # human report, exit 1 on stale entries
 *   bun scripts/check_lint_baseline.ts --json     # machine-readable result
 *   bun scripts/check_lint_baseline.ts --help
 *
 * Read-only: no file, cache or lock is written. The lint binary is resolved from
 * `BUN_LINT_BIN`, `bun-canary` on PATH, `~/.local/bin/bun-canary`, or `bun` itself when that
 * runtime ships native lint. Exit codes: 0 clean, 1 stale, 65 malformed config/output,
 * 69 no native lint binary.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { hasNativeBunLint } from "./lint_native.ts";

export const RULE_NAME = "@typescript-eslint/no-floating-promises";
export const BUNFIG_FILE = "bunfig.toml";

export const EXIT_OK = 0;
export const EXIT_STALE = 1;
export const EXIT_DATAERR = 65;
export const EXIT_UNAVAILABLE = 69;

export const ERROR_CODES = {
  ERR_LINT_BASELINE_CONFIG: EXIT_DATAERR,
  ERR_LINT_BASELINE_OUTPUT: EXIT_DATAERR,
  ERR_OPS_BINARY_MISSING: EXIT_UNAVAILABLE,
} as const;

export type BaselineErrorCode = keyof typeof ERROR_CODES;

export interface BaselineError {
  readonly code: BaselineErrorCode;
  readonly message: string;
}

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Injectable seam: unit tests never spawn a real linter. */
export type LintRunner = (
  bin: string,
  args: readonly string[],
  cwd: string,
) => CommandResult | Promise<CommandResult>;

/** Injectable seam for binary discovery/classification. */
export interface LintBinaryProbe {
  readonly which: (name: string) => string | null;
  readonly exists: (path: string) => boolean;
  readonly isNative: (path: string) => boolean;
  readonly execPath: string;
}

export type BaselineConfigParse =
  | { readonly ok: true; readonly files: readonly string[] }
  | { readonly ok: false; readonly message: string };

export interface LintFindings {
  /** Absolute paths that produced at least one target-rule diagnostic. */
  readonly files: ReadonlySet<string>;
  /** Number of target-rule diagnostics across all files. */
  readonly count: number;
}

export interface BaselineCheckResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly rule: string;
  readonly bunfigPath: string;
  readonly bunBin: string | null;
  readonly baselineFiles: readonly string[];
  /** Baseline entries handed to the linter (existing paths only). */
  readonly lintedFiles: readonly string[];
  readonly missingFiles: readonly string[];
  readonly staleFiles: readonly string[];
  readonly filesWithFindings: number;
  readonly findingCount: number;
  readonly error: BaselineError | null;
}

export interface BaselineCheckDeps {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly readText?: (path: string) => Promise<string | null>;
  readonly fileExists?: (path: string) => boolean;
  readonly resolveBinary?: (
    env: Readonly<Record<string, string | undefined>>,
  ) => string | null;
  readonly runLint?: LintRunner;
}

export interface CliOptions {
  readonly json: boolean;
  readonly help: boolean;
}

const LINT_TIMEOUT_MS = 180_000;

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function ruleIsOff(value: unknown): boolean {
  const severity = Array.isArray(value) ? value[0] : value;
  return severity === "off" || severity === 0;
}

/** The baseline lists literal paths; a glob would make "no finding" ambiguous. */
function looksLikeGlob(path: string): boolean {
  return /[*?[\]{}()!]/.test(path);
}

/**
 * Locate the `[[lint.overrides]]` block that turns the rule off and return its file list.
 * Fails closed with a reason instead of throwing so the CLI can report exit 65 (DATAERR).
 */
export function parseLintBaselineConfig(
  bunfigText: string,
): BaselineConfigParse {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(bunfigText);
  } catch (error) {
    return {
      ok: false,
      message: `${BUNFIG_FILE} is not valid TOML: ${describeError(error)}`,
    };
  }
  const overrides = asPlainRecord(asPlainRecord(parsed)?.lint)?.overrides;
  if (!Array.isArray(overrides)) {
    return {
      ok: false,
      message: `${BUNFIG_FILE} has no [[lint.overrides]] array`,
    };
  }
  for (const entry of overrides) {
    const record = asPlainRecord(entry);
    if (record === null) continue;
    if (!ruleIsOff(asPlainRecord(record.rules)?.[RULE_NAME])) continue;
    const files = record.files;
    if (!Array.isArray(files) || files.length === 0) {
      return {
        ok: false,
        message: `the ${RULE_NAME} = "off" [[lint.overrides]] block has no files list`,
      };
    }
    const fileList: string[] = [];
    for (const file of files) {
      if (typeof file !== "string" || file.length === 0) {
        return {
          ok: false,
          message: `the ${RULE_NAME} = "off" [[lint.overrides]] files list must contain only non-empty strings`,
        };
      }
      if (looksLikeGlob(file)) {
        return {
          ok: false,
          message: `baseline entry "${file}" is a glob; the check needs literal file paths`,
        };
      }
      fileList.push(file);
    }
    return { ok: true, files: fileList };
  }
  return {
    ok: false,
    message: `${BUNFIG_FILE} has no [[lint.overrides]] with "${RULE_NAME}" = "off"`,
  };
}

/** `typescript(no-floating-promises)` and `@typescript-eslint/no-floating-promises` match. */
export function isTargetRuleId(ruleId: string): boolean {
  const trimmed = ruleId.trim();
  const wrapped = /^[A-Za-z0-9_-]+\((.+)\)$/.exec(trimmed);
  const bare = wrapped?.[1] ?? trimmed;
  const slash = bare.lastIndexOf("/");
  return (
    (slash === -1 ? bare : bare.slice(slash + 1)) === "no-floating-promises"
  );
}

interface RawDiagnostic {
  readonly filename: string;
  readonly ruleId: string | null;
}

/**
 * Accept both JSON formatters the linter family emits: Bun's `{diagnostics:[{filename,code}]}`
 * object and the ESLint `[{filePath,messages:[{ruleId}]}]` array. Null means malformed output.
 */
function collectDiagnostics(parsed: unknown): RawDiagnostic[] | null {
  const record = asPlainRecord(parsed);
  if (record !== null) {
    const diagnostics = record.diagnostics;
    if (!Array.isArray(diagnostics)) return null;
    const collected: RawDiagnostic[] = [];
    for (const entry of diagnostics) {
      const diagnostic = asPlainRecord(entry);
      if (diagnostic === null || typeof diagnostic.filename !== "string") {
        return null;
      }
      collected.push({
        filename: diagnostic.filename,
        ruleId:
          typeof diagnostic.code === "string"
            ? diagnostic.code
            : typeof diagnostic.ruleId === "string"
              ? diagnostic.ruleId
              : null,
      });
    }
    return collected;
  }

  if (!Array.isArray(parsed)) return null;
  const collected: RawDiagnostic[] = [];
  for (const entry of parsed) {
    const file = asPlainRecord(entry);
    if (file === null || typeof file.filePath !== "string") return null;
    const messages = file.messages;
    if (!Array.isArray(messages)) return null;
    for (const message of messages) {
      const diagnostic = asPlainRecord(message);
      if (diagnostic === null) return null;
      collected.push({
        filename: file.filePath,
        ruleId:
          typeof diagnostic.ruleId === "string" ? diagnostic.ruleId : null,
      });
    }
  }
  return collected;
}

function parseJsonLoosely(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Bun can append a trailing `note:` line to JSON-formatted output (oven-sh/bun#47174).
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      // ignore: unparseable JSON slice reads as no findings
      return null;
    }
  }
}

/** Parse `bun lint -f json` output; the returned paths are absolute. */
export function parseLintOutput(raw: string, cwd: string): LintFindings | null {
  const parsed = parseJsonLoosely(raw);
  if (parsed === null) return null;
  const diagnostics = collectDiagnostics(parsed);
  if (diagnostics === null) return null;
  const files = new Set<string>();
  let count = 0;
  for (const diagnostic of diagnostics) {
    if (diagnostic.ruleId === null || !isTargetRuleId(diagnostic.ruleId)) {
      continue;
    }
    files.add(resolve(cwd, diagnostic.filename));
    count += 1;
  }
  return { files, count };
}

/** Arguments that force the rule back on for the baseline files (CLI beats bunfig override). */
export function buildLintArgs(files: readonly string[]): string[] {
  return [
    "lint",
    "--no-script",
    "--type-aware",
    "--rule",
    `${RULE_NAME}:error`,
    "-f",
    "json",
    ...files,
  ];
}

/**
 * First native `bun lint` binary, probing candidates in this order:
 * `BUN_LINT_BIN`, `bun-canary` on PATH, `~/.local/bin/bun-canary`, then `bun` if native.
 */
export function resolveNativeLintBinary(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
  probe: Partial<LintBinaryProbe> = {},
): string | null {
  const which =
    probe.which ??
    ((name: string) => Bun.which(name, { PATH: env.PATH ?? "" }));
  const exists = probe.exists ?? existsSync;
  const isNative = probe.isNative ?? hasNativeBunLint;
  const execPath = probe.execPath ?? process.execPath;

  const candidates: string[] = [];
  const push = (candidate: string | null | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const resolved =
      trimmed.includes("/") || trimmed.includes("\\")
        ? trimmed
        : which(trimmed);
    if (resolved) candidates.push(resolved);
  };

  push(env.BUN_LINT_BIN);
  const canaryOnPath = which("bun-canary");
  push(canaryOnPath);
  const home = env.HOME?.trim();
  if (home) push(join(home, ".local", "bin", "bun-canary"));
  push(which("bun"));
  push(execPath);

  for (const candidate of new Set(candidates)) {
    if (exists(candidate) && isNative(candidate)) return candidate;
  }
  return null;
}

async function readTextFile(path: string): Promise<string | null> {
  try {
    return await Bun.file(path).text();
  } catch {
    // ignore: unreadable baseline file reads as null
    return null;
  }
}

async function runLintCommand(
  bin: string,
  args: readonly string[],
  cwd: string,
): Promise<CommandResult> {
  const proc = Bun.spawn({
    cmd: [bin, ...args],
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    killSignal: "SIGTERM",
    signal: AbortSignal.timeout(LINT_TIMEOUT_MS),
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    proc.stdout.text(),
    proc.stderr.text(),
  ]);
  return { code, stdout, stderr };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/, 1)[0] ?? "";
}

/**
 * Parse the baseline, resolve a native linter, lint every existing baseline file with the rule
 * forced on, and report entries that no longer produce a finding. No writes.
 */
export async function runBaselineCheck(
  deps: BaselineCheckDeps = {},
): Promise<BaselineCheckResult> {
  const cwd = resolve(deps.cwd ?? process.cwd());
  const env = deps.env ?? Bun.env;
  const readText = deps.readText ?? readTextFile;
  const fileExists = deps.fileExists ?? existsSync;
  const resolveBinary =
    deps.resolveBinary ?? ((probeEnv) => resolveNativeLintBinary(probeEnv));
  const runLint = deps.runLint ?? runLintCommand;
  const bunfigPath = resolve(cwd, BUNFIG_FILE);

  const fail = (
    code: BaselineErrorCode,
    message: string,
    extra: Partial<Omit<BaselineCheckResult, "error" | "exitCode" | "ok">> = {},
  ): BaselineCheckResult => ({
    ok: false,
    exitCode: ERROR_CODES[code],
    rule: RULE_NAME,
    bunfigPath,
    bunBin: null,
    baselineFiles: [],
    lintedFiles: [],
    missingFiles: [],
    staleFiles: [],
    filesWithFindings: 0,
    findingCount: 0,
    ...extra,
    error: { code, message },
  });

  const bunfigText = await readText(bunfigPath);
  if (bunfigText === null) {
    return fail(
      "ERR_LINT_BASELINE_CONFIG",
      `${BUNFIG_FILE} is missing or unreadable at ${bunfigPath}`,
    );
  }
  const config = parseLintBaselineConfig(bunfigText);
  if (!config.ok) {
    return fail("ERR_LINT_BASELINE_CONFIG", config.message);
  }
  const baselineFiles = config.files;

  const bunBin = resolveBinary(env);
  if (bunBin === null) {
    return fail(
      "ERR_OPS_BINARY_MISSING",
      "no native `bun lint` binary found; set BUN_LINT_BIN, put bun-canary on PATH, install ~/.local/bin/bun-canary, or run under a Bun runtime that ships native lint",
      { baselineFiles },
    );
  }

  const lintedFiles: string[] = [];
  const missingFiles: string[] = [];
  for (const file of baselineFiles) {
    if (fileExists(resolve(cwd, file))) {
      lintedFiles.push(file);
    } else {
      missingFiles.push(file);
    }
  }

  let findings: LintFindings = { files: new Set(), count: 0 };
  if (lintedFiles.length > 0) {
    let command: CommandResult;
    try {
      command = await runLint(bunBin, buildLintArgs(lintedFiles), cwd);
    } catch (error) {
      return fail(
        "ERR_LINT_BASELINE_OUTPUT",
        `failed to run "${bunBin} lint": ${describeError(error)}`,
        { bunBin, baselineFiles, lintedFiles, missingFiles },
      );
    }
    if (command.code !== 0 && command.code !== 1) {
      const detail = firstLine(command.stderr) || firstLine(command.stdout);
      return fail(
        "ERR_LINT_BASELINE_OUTPUT",
        `"${bunBin} lint" exited ${command.code}${detail ? `: ${detail}` : ""}`,
        { bunBin, baselineFiles, lintedFiles, missingFiles },
      );
    }
    const parsed = parseLintOutput(command.stdout, cwd);
    if (parsed === null) {
      return fail(
        "ERR_LINT_BASELINE_OUTPUT",
        `"${bunBin} lint -f json" output was not parseable diagnostics JSON`,
        { bunBin, baselineFiles, lintedFiles, missingFiles },
      );
    }
    findings = parsed;
  }

  const filesWithFindings = lintedFiles.filter((file) =>
    findings.files.has(resolve(cwd, file)),
  );
  const staleFiles = lintedFiles.filter(
    (file) => !findings.files.has(resolve(cwd, file)),
  );
  const ok = staleFiles.length === 0 && missingFiles.length === 0;

  return {
    ok,
    exitCode: ok ? EXIT_OK : EXIT_STALE,
    rule: RULE_NAME,
    bunfigPath,
    bunBin,
    baselineFiles,
    lintedFiles,
    missingFiles,
    staleFiles,
    filesWithFindings: filesWithFindings.length,
    findingCount: findings.count,
    error: null,
  };
}

/** Human-readable report; safe to print to stdout (ok) or stderr (failure). */
export function formatHumanResult(result: BaselineCheckResult): string {
  const lines = [
    `=== no-floating-promises lint baseline (${result.baselineFiles.length} entr${
      result.baselineFiles.length === 1 ? "y" : "ies"
    }) ===`,
  ];
  if (result.error !== null) {
    lines.push(`${result.error.code}: ${result.error.message}`);
    return lines.join("\n");
  }
  lines.push(`bun: ${result.bunBin ?? "(unresolved)"}`);
  lines.push(
    `findings: ${result.findingCount} in ${result.filesWithFindings}/${result.lintedFiles.length} linted baseline file(s)`,
  );
  if (result.missingFiles.length > 0) {
    lines.push(
      `missing baseline files (${result.missingFiles.length}) — delete these stale entries:`,
    );
    for (const file of result.missingFiles) lines.push(`  ${file}`);
  }
  if (result.staleFiles.length > 0) {
    lines.push(
      `stale baseline entries (${result.staleFiles.length}) no longer produce a ${RULE_NAME} finding:`,
    );
    for (const file of result.staleFiles) lines.push(`  ${file}`);
    lines.push(
      `Remove them from the ${RULE_NAME} = "off" [[lint.overrides]] files list in ${BUNFIG_FILE}.`,
    );
  }
  if (result.ok) {
    lines.push(
      `OK: all ${result.baselineFiles.length} baseline entries still produce a ${RULE_NAME} finding.`,
    );
  }
  return lines.join("\n");
}

/** Machine-readable result for `--json`; `error` is always present (null when clean). */
export function baselineResultJson(
  result: BaselineCheckResult,
): Record<string, unknown> {
  return {
    ok: result.ok,
    exitCode: result.exitCode,
    rule: result.rule,
    bunfig: result.bunfigPath,
    bun: result.bunBin,
    baselineCount: result.baselineFiles.length,
    lintedCount: result.lintedFiles.length,
    filesWithFindings: result.filesWithFindings,
    findingCount: result.findingCount,
    missingFiles: result.missingFiles,
    staleFiles: result.staleFiles,
    error: result.error,
  };
}

export const HELP_TEXT = `check_lint_baseline — fail when a no-floating-promises lint-baseline entry is stale

USAGE
  bun scripts/check_lint_baseline.ts [--json] [--help]

WHAT IT CHECKS
  Locates the [[lint.overrides]] block in bunfig.toml whose rules set
  '@typescript-eslint/no-floating-promises' = 'off', then re-enables that rule for exactly the
  listed files with --rule '@typescript-eslint/no-floating-promises:error' (the CLI rule wins
  over the config override). A baseline entry that produces no finding for the rule is stale,
  which means it can be deleted from the baseline.

  The native canary linter is resolved from BUN_LINT_BIN, 'bun-canary' on PATH,
  ~/.local/bin/bun-canary, or 'bun' itself when that runtime ships native lint. The linter runs
  with --type-aware because no-floating-promises needs types.

EXIT CODES
  0   every baseline entry still produces a finding
  1   one or more stale/missing baseline entries
  65  malformed bunfig.toml, malformed lint output, or linter invocation failure
  69  no native 'bun lint' binary is available

NOTES
  Read-only: no file, cache or lock is written. \`--json\` prints one JSON object to stdout.

EXAMPLES
  bun scripts/check_lint_baseline.ts
  bun scripts/check_lint_baseline.ts --json | jq '.staleFiles'
  BUN_LINT_BIN=$HOME/.local/bin/bun-canary bun scripts/check_lint_baseline.ts
`;

/** Parse CLI flags; null means an unknown argument (usage error, exit 65). */
export function parseCliArgs(argv: readonly string[]): CliOptions | null {
  let json = false;
  for (const arg of argv) {
    if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      return { json, help: true };
    } else {
      return null;
    }
  }
  return { json, help: false };
}

export async function main(
  argv: readonly string[] = Bun.argv.slice(2),
  deps: BaselineCheckDeps = {},
): Promise<number> {
  const options = parseCliArgs(argv);
  if (options === null) {
    process.stderr.write(
      `check_lint_baseline: unknown argument ${argv.join(" ")}; expected --json or --help\n`,
    );
    return EXIT_DATAERR;
  }
  if (options.help) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return EXIT_OK;
  }
  const result = await runBaselineCheck(deps);
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(baselineResultJson(result), null, 2)}\n`,
    );
  } else {
    const report = `${formatHumanResult(result)}\n`;
    if (result.ok) process.stdout.write(report);
    else process.stderr.write(report);
  }
  return result.exitCode;
}

if (import.meta.main) {
  process.exitCode = await main();
}
