/**
 * Sentinel sweep on redacted HAR / capture JSON (load-bearing for gate i).
 */

import { scanText } from "./secret_scan.ts";

export const F402_HAR_REDACTION_SWEEP_FAILED =
  "F402_HAR_REDACTION_SWEEP_FAILED";

export interface HarRedactionSweepViolation {
  readonly code: string;
  readonly detail: string;
}

const FORBIDDEN: readonly { readonly re: RegExp; readonly label: string }[] = [
  { re: /\bset-cookie\b/i, label: "set-cookie" },
  { re: /\bauthorization\b/i, label: "authorization" },
  { re: /\bBearer\s+[A-Za-z0-9._-]{8,}/, label: "Bearer token" },
  { re: /\bcookie\s*:\s*[^"[\s]/i, label: "raw cookie header value" },
];

/** Password values in redacted output must be sentinel or [REDACTED] only. */
const BAD_PASSWORD_VALUE =
  /"Password"\s*:\s*"(?!REDACTED_PASSWORD"|\[REDACTED\]")[^"]+"/g;

/**
 * PCI DSS 3.3 / 3.4 cardholder fields (`getDeletedTransactionHistory` Finding F11):
 * `CCNumber`, `CCExpires`, and `CCApproval` must be omitted, null, empty, or sentinel-redacted.
 */
const BAD_PCI_CARD_VALUE =
  /"(?:CCNumber|CCExpires|CCApproval)"\s*:\s*"(?!REDACTED_CC"|REDACTED"|\[REDACTED\]"|<redacted>"|<REDACTED>")[^"]+"/g;

/**
 * The same document at each escaping depth. A HAR keeps `content.text` / `postData.text` as JSON
 * strings, so a raw secret reaches disk as `\"Password\":\"…\"`; matching only the literal text
 * missed every credential inside a body (measured 2026-12-05 on Bun 1.4.5). Three levels covers a
 * body inside a body inside a body without looping on adversarial input.
 */
function unescapedViews(text: string): readonly string[] {
  const views = [text];
  let current = text;
  for (let depth = 0; depth < 3; depth++) {
    const next = current.replaceAll('\\"', '"');
    if (next === current) break;
    views.push(next);
    current = next;
  }
  return views;
}

export function sweepRedactedCaptureText(
  text: string,
): readonly HarRedactionSweepViolation[] {
  const violations: HarRedactionSweepViolation[] = [];
  const views = unescapedViews(text);

  for (const { re, label } of FORBIDDEN) {
    if (views.some((view) => (view.match(re)?.length ?? 0) > 0)) {
      violations.push({
        code: "forbidden_substring",
        detail: `redacted file contains ${label}`,
      });
    }
  }

  const badPw = new Set(
    views.flatMap((view) => view.match(BAD_PASSWORD_VALUE) ?? []),
  );
  if (badPw.size > 0) {
    violations.push({
      code: "password_leak",
      detail: `non-sentinel Password values in redacted output (count ${badPw.size})`,
    });
  }

  if (views.some((view) => /"Password"\s*:\s*""/.test(view))) {
    violations.push({
      code: "empty_password_key",
      detail: "empty Password string — use sentinel or omit",
    });
  }

  const badPci = new Set(
    views.flatMap((view) => view.match(BAD_PCI_CARD_VALUE) ?? []),
  );
  if (badPci.size > 0) {
    violations.push({
      code: "pci_cardholder_leak",
      detail: `non-sentinel CCNumber/CCExpires/CCApproval values in redacted output (count ${badPci.size})`,
    });
  }

  // The `cookie` rule above matches a raw `Cookie:` header line, but a HAR stores headers as
  // {"name":"cookie","value":"…"}, so it never fired: a "redacted" HAR shipped with 311-character
  // cf_clearance and 199-character __cf_bm values and the proof still said violationCount 0.
  // The credential shapes are the check that actually sees the values.
  const seenShapes = new Set<string>();
  for (const finding of views.flatMap((view) => scanText(view))) {
    const key = `${finding.kind}\u0000${finding.masked}`;
    if (seenShapes.has(key)) continue;
    seenShapes.add(key);
    violations.push({
      code: "credential_shape",
      detail: `${finding.kind} at line ${finding.line} (${finding.masked})`,
    });
  }

  return violations;
}

export function assertRedactedCaptureSweep(text: string): void {
  const violations = sweepRedactedCaptureText(text);
  if (violations.length === 0) return;
  console.error(
    JSON.stringify({
      signal: F402_HAR_REDACTION_SWEEP_FAILED,
      violations,
    }),
  );
  throw new Error(F402_HAR_REDACTION_SWEEP_FAILED);
}

export interface HarRedactionProof {
  readonly schemaVersion: 1;
  readonly spec: "docs/evidence/manager-boot-har-redaction.md";
  readonly harPath: string;
  readonly harSha256: string;
  readonly capturedAt: string;
  readonly entryCount: number;
  readonly managerApiEntries: number;
  readonly listAgentsCaptured: boolean;
  readonly sweep: {
    readonly ok: boolean;
    readonly violationCount: number;
  };
}

export async function buildHarRedactionProof(options: {
  readonly harPath: string;
  readonly redactedText: string;
  readonly entryCount: number;
  readonly managerApiEntries: number;
  readonly listAgentsCaptured: boolean;
}): Promise<HarRedactionProof> {
  const violations = sweepRedactedCaptureText(options.redactedText);
  const { sha256HexText } = await import("./f402_portal_version_pin.ts");
  return {
    schemaVersion: 1,
    spec: "docs/evidence/manager-boot-har-redaction.md",
    harPath: options.harPath,
    harSha256: await sha256HexText(options.redactedText),
    capturedAt: new Date().toISOString(),
    entryCount: options.entryCount,
    managerApiEntries: options.managerApiEntries,
    listAgentsCaptured: options.listAgentsCaptured,
    sweep: { ok: violations.length === 0, violationCount: violations.length },
  };
}
