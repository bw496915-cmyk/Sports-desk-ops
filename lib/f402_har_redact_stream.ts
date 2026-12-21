/**
 * Redact HAR / JSON capture text before disk write (never persist raw response bodies with secrets).
 *
 * A HAR stores every response and post body as a JSON **string** (`content.text`, `postData.text`),
 * so serializing the document escapes those quotes (`\"Password\"`). A regex applied only to the
 * serialized text therefore never matched a credential inside a body: measured 2026-12-05 on Bun
 * 1.4.5, `{"GENERAL":{"Password":"hunter2"}}` inside `content.text` survived both the redaction and
 * the sentinel sweep. The module now walks the object first — where each body is still its own
 * string with real quotes — and re-runs the text rules on the serialization as a backstop.
 */

import { assertRedactedCaptureSweep } from "./f402_har_redaction_sweep.ts";
import { PRODUCTION_PASSWORD_SENTINEL } from "./f402_production_fixture_redaction.ts";

const REDACTED = "[REDACTED]";

/** Password-shaped keys, wherever they appear (top level, body, or a HAR `params` pair). */
const SECRET_KEY = /^(?:password|passwd|pwd|passwordconfirm)$/i;
/** PCI cardholder fields plus the player name the captures mask. */
const PCI_KEY = /^(?:ccnumber|ccexpires|ccapproval|namefirst)$/i;
/** HAR header names whose value is a credential; the value lives in the neighbouring `value`. */
const SECRET_HEADER =
  /^(?:cookie|set-cookie|authorization|proxy-authorization)$/i;

/** Form-encoded bodies (`AgentId=7&Password=…`) carry no JSON quotes to anchor on. */
const FORM_SECRET =
  /((?:^|[&;])\s*(?:password|passwd|pwd|passwordconfirm)=)[^&;\s]*/gi;
const FORM_PCI = /((?:^|[&;])\s*(?:ccnumber|ccexpires|ccapproval)=)[^&;\s]*/gi;

const FORBIDDEN = [
  /\bset-cookie\b/gi,
  /\bauthorization\b/gi,
  /\bBearer\s+[A-Za-z0-9._-]+/g,
];

/**
 * Redact one JSON-shaped string: a whole HAR, or one body extracted from it. Safe to apply twice
 * (the replacements are idempotent), which is what lets the object walk and the final serialization
 * share one rule set.
 */
export function redactHarJsonText(raw: string): string {
  let out = raw
    .replace(FORM_SECRET, `$1${PRODUCTION_PASSWORD_SENTINEL}`)
    .replace(FORM_PCI, `$1${REDACTED}`);
  out = out.replace(
    /"Password"\s*:\s*"[^"]*"/g,
    `"Password":"${PRODUCTION_PASSWORD_SENTINEL}"`,
  );
  out = out.replace(/"NameFirst"\s*:\s*"[^"]*"/g, '"NameFirst":"[REDACTED]"');
  out = out.replace(
    /"(CCNumber|CCExpires|CCApproval)"\s*:\s*"[^"]*"/gi,
    '"$1":"[REDACTED]"',
  );
  out = out.replace(/"cookie"\s*:\s*"[^"]*"/gi, '"cookie":"[REDACTED]"');
  for (const re of FORBIDDEN) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

/** A plain object or array to walk; leaves (`Date`, `BunFile`, …) go to `JSON.stringify` untouched. */
function isWalkable(
  value: unknown,
): value is Record<string, unknown> | unknown[] {
  if (Array.isArray(value)) return true;
  if (value === null || typeof value !== "object") return false;
  if (typeof (value as { toJSON?: unknown }).toJSON === "function")
    return false;
  return Object.getPrototypeOf(value) === Object.prototype;
}

function redactJsonValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactHarJsonText(value);
  if (!isWalkable(value)) return value;
  if (seen.has(value)) return value;
  seen.add(value);

  const entries = Array.isArray(value)
    ? value.map((entry) => redactJsonValue(entry, seen))
    : Object.fromEntries(
        Object.entries(value).map(([key, entry]) => {
          if (typeof entry === "string" && SECRET_KEY.test(key)) {
            return [key, PRODUCTION_PASSWORD_SENTINEL];
          }
          if (typeof entry === "string" && PCI_KEY.test(key)) {
            return [key, REDACTED];
          }
          return [key, redactJsonValue(entry, seen)];
        }),
      );

  // HAR headers and `postData.params` are `{ name, value }` pairs: the credential key is the
  // neighbour of the secret, not the containing key.
  if (
    !Array.isArray(entries) &&
    typeof entries.name === "string" &&
    typeof entries.value === "string"
  ) {
    const name = entries.name.trim();
    if (SECRET_HEADER.test(name)) entries.value = REDACTED;
    else if (SECRET_KEY.test(name)) {
      entries.value = PRODUCTION_PASSWORD_SENTINEL;
    } else if (PCI_KEY.test(name)) entries.value = REDACTED;
  }

  return entries;
}

export interface RedactedHarWriteResult {
  readonly redactedText: string;
  readonly bytes: number;
}

/** Redact in memory; run sentinel sweep; then caller writes (or use writeRedactedHarFile). */
export function prepareRedactedHarText(
  harObject: unknown,
): RedactedHarWriteResult {
  const redacted = redactJsonValue(harObject, new WeakSet());
  const raw = `${JSON.stringify(redacted, null, 2)}\n`;
  const redactedText = redactHarJsonText(raw);
  assertRedactedCaptureSweep(redactedText);
  return {
    redactedText,
    // `String.length` counts UTF-16 code units; a capture with an accented name or a `…` in a
    // body under-reported its on-disk size (measured 2026-12-05: 419 reported vs 428 written).
    bytes: new TextEncoder().encode(redactedText).byteLength,
  };
}

export async function writeRedactedHarFile(
  path: string,
  harObject: unknown,
): Promise<RedactedHarWriteResult> {
  const prepared = prepareRedactedHarText(harObject);
  await Bun.write(path, prepared.redactedText);
  return prepared;
}
