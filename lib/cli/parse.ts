/**
 * @file lib/cli/parse.ts
 * @description Shared long-flag CLI parser for operator scripts.
 *
 * Conventions (the standardization contract):
 * - Long `--kebab-case` flags only, plus `-h`/`--help`; `--flag=value` supported.
 * - Boolean negation via `--no-<flag>`; negating a value flag is a usage error.
 * - Status/diagnostic lines go to **stderr** as `[script] message`
 *   (`cliStatus`); stdout carries pure data (tables, JSON, records) only.
 * - No secret-bearing flags: `--token`/`--password`/`--secret`/`--api-key`
 *   are rejected at parse time. Secrets come from the environment and are
 *   validated by `runRuntimePreflightAudit()`, never from argv.
 * - Exit codes: 0 ok, 1 error, 2 degraded/usage. CI does NOT accept 2 as success:
 *   .github/workflows/r2-staleness-alert.yml intentionally fails on exit 2. Do not
 *   switch global exits from 0/1 without an explicitly tolerant wrapper.
 *
 * This module is additive: existing bespoke parsers keep working until a
 * script adopts this one.
 */

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_DEGRADED = 2;

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

/** Flag names that must never carry secrets on the command line. */
export const DENIED_FLAGS: ReadonlySet<string> = new Set([
  "token",
  "password",
  "passwd",
  "secret",
  "api-key",
  "apikey",
]);

const FLAG_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

export interface CliParseSpec {
  /** Long flags that require a value, e.g. `"--limit"`. */
  readonly valueFlags?: readonly string[];
  /** Long flags that are boolean switches, e.g. `"--json"`. */
  readonly booleanFlags?: readonly string[];
}

export interface ParsedCli {
  /** Value flags, last occurrence wins. Keys are bare names (`limit`). */
  readonly values: ReadonlyMap<string, string>;
  /** Boolean flags incl. `--no-*` negations. Keys are bare names. */
  readonly booleans: ReadonlyMap<string, boolean>;
  readonly positionals: readonly string[];
  readonly help: boolean;
}

function bareName(flag: string): string {
  return flag.startsWith("--") ? flag.slice(2) : flag;
}

export function parseCli(
  argv: readonly string[],
  spec: CliParseSpec = {},
): ParsedCli {
  const valueNames = new Set((spec.valueFlags ?? []).map(bareName));
  const booleanNames = new Set((spec.booleanFlags ?? []).map(bareName));
  const values = new Map<string, string>();
  const booleans = new Map<string, boolean>();
  const positionals: string[] = [];
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      if (arg.startsWith("-") && arg !== "-") {
        throw new CliUsageError(
          `unknown option "${arg}" (long --kebab-case flags only; -h for help)`,
        );
      }
      positionals.push(arg);
      continue;
    }

    const body = arg.slice(2);
    const eq = body.indexOf("=");
    const rawName = eq === -1 ? body : body.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : body.slice(eq + 1);
    const negated = rawName.startsWith("no-");
    const name = negated ? rawName.slice(3) : rawName;

    if (!FLAG_NAME.test(name)) {
      throw new CliUsageError(`malformed option "--${rawName}"`);
    }
    if (DENIED_FLAGS.has(name) || name.includes("token")) {
      throw new CliUsageError(
        `token flags are forbidden: refusing secret-bearing flag "--${name}"; supply secrets via environment (validated by runRuntimePreflightAudit)`,
      );
    }
    if (negated) {
      if (valueNames.has(name)) {
        throw new CliUsageError(`--no-${name} cannot negate a value flag`);
      }
      if (inlineValue !== undefined) {
        throw new CliUsageError(`--no-${name} does not take a value`);
      }
      booleans.set(name, false);
      continue;
    }
    if (valueNames.has(name)) {
      let value = inlineValue;
      if (value === undefined) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) {
          throw new CliUsageError(`--${name} needs a value`);
        }
        value = next;
        i += 1;
      }
      values.set(name, value);
      continue;
    }
    if (booleanNames.has(name)) {
      if (inlineValue !== undefined) {
        if (inlineValue === "true" || inlineValue === "1")
          booleans.set(name, true);
        else if (inlineValue === "false" || inlineValue === "0")
          booleans.set(name, false);
        else
          throw new CliUsageError(
            `--${name} expects a boolean value (true/false/1/0), got "${inlineValue}"`,
          );
      } else {
        booleans.set(name, true);
      }
      continue;
    }
    throw new CliUsageError(`unknown option "--${rawName}"`);
  }

  return { values, booleans, positionals, help };
}

/**
 * Validate a `--limit`-style value flag: unset → `fallback`; otherwise a
 * whole number in [1, max]. Throws `CliUsageError` on malformed input
 * instead of silently coercing.
 */
export function requireLimit(
  parsed: ParsedCli,
  options: { readonly fallback?: number; readonly max?: number } = {},
): number | undefined {
  const raw = parsed.values.get("limit");
  if (raw === undefined) return options.fallback;
  if (!/^\d+$/.test(raw)) {
    throw new CliUsageError(`--limit must be a whole number, got "${raw}"`);
  }
  const limit = Number(raw);
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (limit < 1 || limit > max) {
    throw new CliUsageError(`--limit must be between 1 and ${max}`);
  }
  return limit;
}

/** `[script] message` status line on stderr; stdout stays pure data. */
export function cliStatus(script: string, message: string): void {
  process.stderr.write(`[${script}] ${message}\n`);
}

/** Standard header every script prints for --help (documents --limit). */
export function helpHeader(script: string, description: string): string {
  return [
    `[${script}] ${description}`,
    "",
    "Usage:",
    `  ${script} [options]`,
    "",
    "Options:",
    "  --help              Show this header",
    "  --limit <n>         Max rows or results (bounded integer)",
    "",
  ].join("\n");
}

/** Print a usage-error message to stderr and exit with the degraded code. */
export function failUsage(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(EXIT_DEGRADED);
}

// ---------------------------------------------------------------------------
// Compatibility surface: parseCliArgs (bare flag names, implicit --limit)
// ---------------------------------------------------------------------------

/** Alias kept for callers/tests written against the CliParseError name. */
export const CliParseError = CliUsageError;

export interface ParseCliArgsSpec {
  readonly valueFlags?: readonly string[];
  readonly booleanFlags?: readonly string[];
}

export interface ParsedCliArgs {
  readonly flags: Readonly<Record<string, string | boolean>>;
  readonly positional: readonly string[];
  readonly limit?: number;
  readonly help: boolean;
}

/** Hard ceiling for the implicit `--limit` on the compatibility surface. */
export const MAX_CLI_LIMIT = 1000;

/**
 * Simpler single-map parser: `--limit` is always an implicit bounded value
 * flag (1..1000), flags merge into one record, negation via `--no-*`.
 */
export function parseCliArgs(
  argv: readonly string[],
  spec: ParseCliArgsSpec = {},
): ParsedCliArgs {
  const parsed = parseCli(argv, {
    valueFlags: [...new Set([...(spec.valueFlags ?? []), "limit"])],
    booleanFlags: spec.booleanFlags ?? [],
  });
  const flags: Record<string, string | boolean> = {};
  for (const [name, value] of parsed.booleans) flags[name] = value;
  for (const [name, value] of parsed.values) flags[name] = value;
  const limit = requireLimit(parsed, { max: MAX_CLI_LIMIT });
  return {
    flags,
    positional: parsed.positionals,
    ...(limit === undefined ? {} : { limit }),
    help: parsed.help,
  };
}

/** `[script] message` status line on stderr (alias of cliStatus). */
export function writeScriptStatus(script: string, message: string): void {
  cliStatus(script, message);
}
