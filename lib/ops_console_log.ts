/**
 * Uniform, single-line, secret-safe operational console log formatting for SportsDesk daemons,
 * schedulers, cron jobs, and watchdogs.
 *
 * Format: `YYYY-MM-DDTHH:MM:SS.sssZ [LEVEL] [component] message`
 *
 * @file lib/ops_console_log.ts
 */

export type OpsLogLevel = "INFO" | "WARN" | "ERROR";

const ANSI_ESCAPE_RE =
  // oxlint-disable-next-line no-control-regex -- ANSI CSI/OSC stripping is the purpose.
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

/** Decode common HTML entities so plain-text logs never display raw `&amp;` or `&lt;`. */
export function decodeHtmlEntitiesForLog(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Scrub ANSI escapes, newlines, and sensitive query/auth tokens for single-line logs. */
export function scrubLogInline(text: string, maxChars = 400): string {
  const cleaned = decodeHtmlEntitiesForLog(text)
    .replace(ANSI_ESCAPE_RE, "")
    .replace(
      /(X-Amz-(?:Signature|Credential|Security-Token)=)[^&\s"']+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /(https:\/\/api\.telegram\.org\/bot)\d+:[A-Za-z0-9_-]+/g,
      "$1[REDACTED]",
    )
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** Format a single ISO-8601 timestamped operational log line. */
export function formatOpsLogLine(
  level: OpsLogLevel,
  component: string,
  message: string,
  now: Date = new Date(),
): string {
  return `${now.toISOString()} [${level}] [${component}] ${scrubLogInline(message)}`;
}
