/**
 * Operator alert templates: parse/validate/render contract + shipped default
 * file parses clean (zero active templates = standard cards only).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { F402TickerRow } from "../lib/f402_ingest.ts";
import { deriveTickerFacts } from "../lib/ticker_facts.ts";
import {
  buildTemplateContext,
  loadAlertTemplates,
  parseAlertTemplates,
  pickTemplate,
  renderAlertTemplate,
} from "../lib/ticker_templates.ts";

const row: F402TickerRow = {
  login: "G440",
  customerId: "CUST1",
  agentId: "A1",
  agentLogin: "G4T",
  ticketWriter: "Internet",
  wagerNumber: "774000002",
  ticketNumber: "",
  wagerType: "M",
  shortDesc:
    "M.G17162701Football - Pittsburgh Steelers vs Jacksonville Jaguars / Game / total player touchdowns / Trevor Lawrence Over 0.5 +500",
  insertedAt: "2026-12-15 16:00:00",
  vip: "9",
  amountWagered: 45445,
  toWinAmount: 22722,
  volumeAmount: 45445,
};

describe("alert template parsing/validation", () => {
  test("valid TOML: default + reminder + quoted route keys", () => {
    const parsed = parseAlertTemplates(
      Bun.TOML.parse(`
[templates]
default = "hi {login}"
reminder = "again {attempt} after {waiting}"
[templates.routes]
"single/props" = "prop {selection}"
`),
    );
    expect(parsed.defaultTemplate).toBe("hi {login}");
    expect(parsed.reminderTemplate).toBe("again {attempt} after {waiting}");
    expect(parsed.byRoute.get("single/props")).toBe("prop {selection}");
    expect(pickTemplate(parsed, "single/props")).toBe("prop {selection}");
    expect(pickTemplate(parsed, "single/spread")).toBe("hi {login}");
    expect(
      pickTemplate(
        { byRoute: new Map(), defaultTemplate: null, reminderTemplate: null },
        "x",
      ),
    ).toBeNull();
  });

  test("unknown placeholder and unbalanced braces are rejected at load", () => {
    expect(() =>
      parseAlertTemplates({ templates: { default: "hi {bogus}" } }),
    ).toThrow(/unknown placeholder/);
    expect(() =>
      parseAlertTemplates({ templates: { default: "hi {login" } }),
    ).toThrow(/unbalanced/);
    expect(() => parseAlertTemplates({ templates: { default: 42 } })).toThrow(
      /must be a string/,
    );
    expect(() => parseAlertTemplates("nope")).toThrow(/must be a TOML table/);
  });

  test("missing file loads as null; invalid file throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "ticker-templates-"));
    try {
      expect(loadAlertTemplates(join(dir, "absent.toml"))).toBeNull();
      const bad = join(dir, "bad.toml");
      writeFileSync(bad, '[templates]\ndefault = "hi {nope}"\n');
      expect(() => loadAlertTemplates(bad)).toThrow(/unknown placeholder/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("shipped design/alert_templates.toml parses (zero active templates)", () => {
    const loaded = loadAlertTemplates(
      join(import.meta.dir, "..", "design", "alert_templates.toml"),
    );
    expect(loaded).not.toBeNull();
    expect(loaded!.byRoute.size).toBe(0);
    expect(loaded!.defaultTemplate).toBeNull();
    expect(loaded!.reminderTemplate).toBeNull();
  });
});

describe("alert template rendering", () => {
  test("substitutes facts, escapes values, toggles live/vip markers", () => {
    const facts = deriveTickerFacts(row);
    const ctx = buildTemplateContext(facts, row, {
      routeKey: "single/props",
      nicknames: new Map([["G440", "SHARPS"]]),
    });
    const out = renderAlertTemplate(
      "<b>{nickname}</b> {type} {selection} risk {risk} #{wagerNumber} {vip} {{literal}}",
      ctx,
    );
    expect(out).toContain("<b>SHARPS</b>");
    expect(out).toContain("Moneyline");
    expect(out).toContain("Trevor Lawrence Over 0.5 +500");
    expect(out).toContain("$454.45");
    expect(out).toContain("#774000002");
    expect(out).toContain("👑 VIP");
    expect(out).toContain("{literal}");
    expect(ctx.live).toBe("");
    expect(ctx.league).toBe("NFL");
  });

  test("values are HTML-escaped (template text stays trusted HTML)", () => {
    const evil = { ...row, login: "<script>alert(1)</script>" };
    const facts = deriveTickerFacts(evil);
    const out = renderAlertTemplate(
      "<b>{login}</b>",
      buildTemplateContext(facts, evil),
    );
    // login is uppercased by facts derivation before escaping.
    expect(out).toContain("&lt;SCRIPT&gt;");
    expect(out.toLowerCase()).not.toContain("<script>");
  });

  test("reminder extras format waiting/interval", () => {
    const facts = deriveTickerFacts(row);
    const ctx = buildTemplateContext(facts, row, {
      attempt: 3,
      waitingMs: 134_000,
      intervalMs: 60_000,
    });
    expect(ctx.attempt).toBe("3");
    expect(ctx.waiting).toBe("2m 14s");
    expect(ctx.reminderInterval).toBe("1m 0s");
  });
});
