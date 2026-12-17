/**
 * Load policy + diagnostics.
 *
 * Strictness is explicit at each call site: STRICT_LOAD_CONTEXT fails fast, PROD_LOAD_CONTEXT
 * collects warnings. The four data-integrity failures below are unconditionally fatal in both
 * presets: unresolvedGapCents !== 0n, totalPicks > 64, HTTP 412, login HTML-on-200.
 */

export type ExitCode = 0 | 1 | 2;

export interface LoadContext {
  readonly name: "strict" | "prod";
  readonly strict: boolean;
}

export const STRICT_LOAD_CONTEXT: LoadContext = Object.freeze({
  name: "strict",
  strict: true,
});
export const PROD_LOAD_CONTEXT: LoadContext = Object.freeze({
  name: "prod",
  strict: false,
});

export interface LoadDiagnostic {
  readonly code: string;
  readonly message: string;
}

export interface DiagnosticHandler {
  readonly onDiagnostic: (diagnostic: LoadDiagnostic) => void;
  readonly warningCount: () => number;
}

export function createDiagnosticHandler(
  write: (line: string) => void = (line) => process.stderr.write(line),
): DiagnosticHandler {
  let warnings = 0;
  return {
    onDiagnostic(diagnostic) {
      warnings += 1;
      write(`[load][warn] ${diagnostic.code}: ${diagnostic.message}\n`);
    },
    warningCount() {
      return warnings;
    },
  };
}

export function exitCodeForWarnings(handler: DiagnosticHandler): ExitCode {
  return handler.warningCount() > 0 ? 2 : 0;
}

export class UnconditionalFatalError extends Error {
  readonly reasons: readonly string[];
  constructor(reasons: readonly string[]) {
    super(reasons.join("; "));
    this.name = "UnconditionalFatalError";
    this.reasons = reasons;
  }
}

export interface FatalFacts {
  readonly unresolvedGapCents: bigint;
  readonly totalPicks: number;
  readonly httpStatus?: number;
  readonly loginHtmlOn200?: boolean;
}

/** A strict context cannot downgrade these; they are data-integrity facts, not warnings. */
export function unconditionalFatalReasons(facts: FatalFacts): string[] {
  const reasons: string[] = [];
  if (facts.unresolvedGapCents !== 0n)
    reasons.push(`unresolvedGapCents=${String(facts.unresolvedGapCents)}`);
  if (facts.totalPicks > 64) reasons.push(`totalPicks=${facts.totalPicks}>64`);
  if (facts.httpStatus === 412) reasons.push("httpStatus=412");
  if (facts.loginHtmlOn200 === true) reasons.push("loginHtmlOn200");
  return reasons;
}

export function assertNoUnconditionalFatal(facts: FatalFacts): void {
  const reasons = unconditionalFatalReasons(facts);
  if (reasons.length > 0) throw new UnconditionalFatalError(reasons);
}
