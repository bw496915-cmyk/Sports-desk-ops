/**
 * @file ticker_templates.ts
 * @description Operator-editable alert message templates (TOML, runtime-loaded
 * so edits take effect on daemon restart without a rebuild). Templates are
 * HTML: the template text itself is trusted operator HTML; every substituted
 * VALUE is HTML-escaped. Placeholders are whitelisted — an unknown
 * placeholder or unbalanced brace fails validation at load, and the daemon
 * falls back to the standard card formatter when no template matches a
 * RouteKey (or rendering exceeds the Telegram-safe length budget).
 *
 * Shipped default file: design/alert_templates.toml (all examples commented,
 * zero active templates = today's behaviour). Override path with
 * TELEGRAM_TICKER_TEMPLATES_FILE.
 */
import { existsSync, readFileSync } from "node:fs";

import type { F402TickerRow } from "./f402_ingest.ts";
import type { TickerFacts } from "./ticker_facts.ts";
import { wagerTypeLabel } from "./bet_ticker_labels.ts";

export const TELEGRAM_TICKER_TEMPLATES_FILE_ENV =
  "TELEGRAM_TICKER_TEMPLATES_FILE" as const;

/** Telegram's 4096-char ceiling; keep headroom for buttons/entities. */
export const TEMPLATE_MAX_RENDERED_CHARS = 3800;
const TEMPLATE_MAX_SOURCE_CHARS = 2000;

export const TEMPLATE_PLACEHOLDERS = [
  "login",
  "nickname",
  "wagerNumber",
  "ticketNumber",
  "type",
  "family",
  "subtype",
  "routeKey",
  "league",
  "sport",
  "selection",
  "market",
  "period",
  "event",
  "rotation",
  "live",
  "channel",
  "agent",
  "risk",
  "toWin",
  "amountCents",
  "insertedAt",
  "vip",
  "attempt",
  "waiting",
  "reminderInterval",
] as const;
export type TemplatePlaceholder = (typeof TEMPLATE_PLACEHOLDERS)[number];
const PLACEHOLDER_SET: ReadonlySet<string> = new Set(TEMPLATE_PLACEHOLDERS);

export interface AlertTemplates {
  readonly byRoute: ReadonlyMap<string, string>;
  readonly defaultTemplate: string | null;
  readonly reminderTemplate: string | null;
}

export interface TemplateContextExtras {
  readonly attempt?: number | undefined;
  readonly waitingMs?: number | undefined;
  readonly intervalMs?: number | undefined;
  readonly eventLabel?: string | null | undefined;
  readonly routeKey?: string | undefined;
  readonly nicknames?: ReadonlyMap<string, string> | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(detail: string): Error {
  return new Error(`alert_templates: ${detail}`);
}

function validateTemplate(template: string, label: string): string {
  if (template.length === 0) throw invalid(`${label} template is empty`);
  if (template.length > TEMPLATE_MAX_SOURCE_CHARS) {
    throw invalid(
      `${label} template exceeds ${TEMPLATE_MAX_SOURCE_CHARS} chars`,
    );
  }
  // Strip escaped braces {{ }} first so operators can emit literal braces.
  const scrubbed = template.replace(/\{\{|\}\}/g, "");
  if (/[{}]/.test(scrubbed.replace(/\{[A-Za-z]+\}/g, ""))) {
    throw invalid(`${label} template has unbalanced braces`);
  }
  for (const m of scrubbed.matchAll(/\{([A-Za-z]+)\}/g)) {
    if (!PLACEHOLDER_SET.has(m[1]!)) {
      throw invalid(
        `${label} template uses unknown placeholder {${m[1]}} (allowed: ${TEMPLATE_PLACEHOLDERS.join(", ")})`,
      );
    }
  }
  return template;
}

/** Validate a parsed TOML document into typed templates. Throws on any shape error. */
export function parseAlertTemplates(raw: unknown): AlertTemplates {
  if (!isRecord(raw)) throw invalid("document must be a TOML table");
  const templates = raw.templates;
  if (templates !== undefined && !isRecord(templates)) {
    throw invalid("[templates] must be a table");
  }
  const root = templates ?? {};
  const readTemplate = (value: unknown, label: string): string | null => {
    if (value === undefined) return null;
    if (typeof value !== "string") throw invalid(`${label} must be a string`);
    return validateTemplate(value, label);
  };
  const byRoute = new Map<string, string>();
  const routes = root.routes;
  if (routes !== undefined) {
    if (!isRecord(routes)) throw invalid("[templates.routes] must be a table");
    for (const [routeKey, value] of Object.entries(routes)) {
      const tpl = readTemplate(value, `routes.${routeKey}`);
      if (tpl !== null) byRoute.set(routeKey, tpl);
    }
  }
  return {
    byRoute,
    defaultTemplate: readTemplate(root.default, "default"),
    reminderTemplate: readTemplate(root.reminder, "reminder"),
  };
}

/** Load + parse a templates TOML file. Missing file → null (built-in cards only). */
export function loadAlertTemplates(path: string): AlertTemplates | null {
  if (!existsSync(path)) return null;
  return parseAlertTemplates(Bun.TOML.parse(readFileSync(path, "utf8")));
}

function fmtMoneyCents(cents: number | null): string {
  if (cents === null || !Number.isFinite(cents)) return "—";
  const dollars = cents / 100;
  const fractionDigits = Number.isInteger(dollars) ? 0 : 2;
  return `$${dollars.toLocaleString("en-US", {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  })}`;
}

function fmtWaiting(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  if (min < 60) return `${min}m ${totalSec % 60}s`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

/**
 * Build the placeholder context for one row. Selection/market/period/event
 * come from the first leg; multi-leg rows still render (first leg shown),
 * matching the standard card's per-leg headers being the template author's
 * responsibility to keep short.
 */
export function buildTemplateContext(
  facts: TickerFacts,
  row: F402TickerRow,
  extras: TemplateContextExtras = {},
): Record<TemplatePlaceholder, string> {
  const leg = facts.legs[0];
  const nickname = extras.nicknames?.get(facts.login) ?? "";
  return {
    login: facts.login,
    nickname: nickname === "" ? facts.login : nickname,
    wagerNumber: row.wagerNumber,
    ticketNumber: row.ticketNumber,
    type: wagerTypeLabel(facts.wireCode),
    family: facts.structureFamily,
    subtype: facts.structureSubtype,
    routeKey: extras.routeKey ?? facts.structureSubtype,
    league: facts.provenLeagues[0] ?? "",
    sport: facts.sportCategories[0] ?? "",
    selection: leg?.pick ?? "",
    market: leg?.marketSegment ?? "",
    period: leg?.periodRaw ?? "",
    event: extras.eventLabel ?? leg?.game ?? "",
    rotation:
      leg?.rotParent !== null && leg?.rotParent !== undefined
        ? String(leg.rotParent)
        : leg?.rotRaw !== null && leg?.rotRaw !== undefined
          ? String(leg.rotRaw)
          : "",
    live: facts.anyLiveText ? "🔴 LIVE" : "",
    channel: facts.channel,
    agent: row.agentLogin,
    risk: fmtMoneyCents(facts.amountWageredCents),
    toWin: fmtMoneyCents(facts.toWinAmountCents),
    amountCents:
      facts.amountWageredCents === null ? "" : String(facts.amountWageredCents),
    insertedAt: row.insertedAt,
    vip: facts.vipActive ? "👑 VIP" : "",
    attempt: extras.attempt === undefined ? "" : String(extras.attempt),
    waiting: fmtWaiting(extras.waitingMs),
    reminderInterval: fmtWaiting(extras.intervalMs),
  };
}

/** Render one template: values HTML-escaped, `{{`/`}}` literal braces. */
export function renderAlertTemplate(
  template: string,
  context: Record<TemplatePlaceholder, string>,
): string {
  const escaped = new Map<TemplatePlaceholder, string>();
  for (const key of TEMPLATE_PLACEHOLDERS) {
    escaped.set(key, Bun.escapeHTML(context[key] ?? ""));
  }
  return template.replace(
    /\{\{|\}\}|\{([A-Za-z]+)\}/g,
    (whole, name?: string) => {
      if (whole === "{{") return "{";
      if (whole === "}}") return "}";
      const key = name as TemplatePlaceholder | undefined;
      return key !== undefined && escaped.has(key) ? escaped.get(key)! : whole;
    },
  );
}

/** Pick the template for a RouteKey: exact route → default → null (standard card). */
export function pickTemplate(
  templates: AlertTemplates,
  routeKey: string,
): string | null {
  return templates.byRoute.get(routeKey) ?? templates.defaultTemplate;
}
