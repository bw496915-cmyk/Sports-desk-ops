import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Static checks on the scoreboard page. There is no DOM in `bun:test`, so these assert the
 * wiring a browser depends on: parseable inline script, required element ids, the combobox
 * contract, and the API surfaces the page calls. Behavioural clicking is verified by hand.
 */
describe("static/live-bets.html", () => {
  const html = readFileSync(
    resolve(import.meta.dir, "../static/live-bets.html"),
    "utf8",
  );

  const script = (() => {
    const match = /<script>([\s\S]*?)<\/script>/.exec(html);
    if (match?.[1] === undefined) throw new Error("no inline script block");
    return match[1];
  })();

  const adaptLiveBetsPayload = (() => {
    const start = script.indexOf("/* LIVE_BETS_V2_ADAPTER_START */");
    const end = script.indexOf("/* LIVE_BETS_V2_ADAPTER_END */");
    if (start < 0 || end <= start) {
      throw new Error("missing live-bets payload adapter");
    }
    const factory = new Function(
      `${script.slice(start, end)}\nreturn adaptLiveBetsPayload;`,
    );
    return factory() as (raw: unknown) => {
      readonly ok: boolean;
      readonly error?: string;
      readonly data?: {
        readonly games: readonly unknown[];
        readonly agents: Record<string, unknown> | null;
        readonly sports: { readonly categories: readonly unknown[] } | null;
        readonly summary: {
          readonly pendingWagerCount: number;
          readonly totalWageredCents: number;
          readonly totalToWinCents: number;
          readonly dataSource: string;
          readonly capturedAt: string | null;
        };
      };
    };
  })();

  const validV2Payload = () => ({
    apiVersion: "2",
    dataSource: "file",
    fallbackUsed: false,
    provenance: {
      capturedAt: "2026-12-17T21:00:00.000Z",
      generatedAt: "2026-12-17T21:00:00.000Z",
    },
    games: [
      {
        team1: { name: "Away" },
        team2: { name: "Home" },
        wagered: 1100,
        toWin: 2000,
      },
    ],
    agents: { agents: [] },
    sports: { categories: [{ category: "Football", games: 1, live: 0 }] },
    summary: {
      totalGames: 1,
      totalPending: 1,
      totalWagered: 1100,
      totalToWin: 2000,
      dataSource: "fixture:/live-bets",
      capturedAt: "2026-12-17T21:00:00.000Z",
    },
  });

  test("inline script parses", () => {
    expect(() => new Function(script)).not.toThrow();
    expect(script.length).toBeGreaterThan(5_000);
  });

  test("never assigns innerHTML", () => {
    expect(html).not.toContain("innerHTML");
  });

  test("declares the element ids the script looks up", () => {
    for (const id of [
      "agent-scope",
      "tree-toggle",
      "f-all",
      "f-league",
      "f-money",
      "q",
      "tree",
      "tree-body",
      "tree-meta",
      "tree-q",
      "tree-collapse",
      "totals",
      "t-wagers",
      "t-wagered",
      "t-towin",
      "scope-bar",
      "scope-text",
      "scope-clear",
      "source",
      "count",
      "refresh",
      "games",
      "sports",
      "acct-results",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
  });

  test("exposes the account search as an accessible combobox", () => {
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-controls="acct-results"');
    expect(html).toContain('aria-autocomplete="list"');
    expect(html).toContain('role="listbox"');
    expect(script).toContain('setAttribute("aria-expanded"');
    expect(script).toContain("ArrowDown");
    expect(script).toContain("ArrowUp");
  });

  test("calls only endpoints the server serves, over same-origin paths", () => {
    const endpoints = [...script.matchAll(/fetch\("([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(endpoints.length).toBeGreaterThan(0);
    for (const endpoint of endpoints) {
      expect(endpoint?.startsWith("/api/")).toBe(true);
    }
    for (const path of ["/api/v2/live-bets", "/api/agent-tree"]) {
      expect(script).toContain(path);
    }
    expect(script).not.toContain('fetch("/api/live-bets"');
    expect(script).toContain("/api/logo/");
  });

  test("labels the account search scope honestly", () => {
    // The page cannot search the portal's full player list, so it must say so in the source.
    expect(script).toContain("captured customer");
    expect(script).toContain("No agent or captured customer matches.");
  });

  test("polls only while visible and never caches the snapshot", () => {
    expect(script).toContain('document.visibilityState === "visible"');
    expect(script).toContain('cache: "no-store"');
  });

  test("payload adapter accepts the v2 shape and keeps integer-cent totals", () => {
    const result = adaptLiveBetsPayload(validV2Payload());
    expect(result.ok).toBe(true);
    expect(result.data?.summary).toEqual({
      pendingWagerCount: 1,
      totalWageredCents: 1100,
      totalToWinCents: 2000,
      dataSource: "fixture:/live-bets",
      capturedAt: "2026-12-17T21:00:00.000Z",
    });
    expect(result.data?.games.length).toBe(1);
  });

  test("payload adapter prefers canonical pendingWagerCount when present", () => {
    const base = validV2Payload();
    const result = adaptLiveBetsPayload({
      ...base,
      summary: { ...base.summary, pendingWagerCount: 77 },
    });
    expect(result.ok).toBe(true);
    expect(result.data?.summary.pendingWagerCount).toBe(77);
  });

  test("payload adapter rejects malformed payloads with readable errors (no throw, no fake zeroes)", () => {
    const base = validV2Payload();
    const cases: unknown[] = [
      null,
      [],
      {},
      { ...base, summary: null },
      { ...base, summary: {} },
      { ...base, summary: { totalPending: 1 } },
      { ...base, summary: { totalWagered: 1, totalToWin: 2 } },
      { ...base, games: null },
      { ...base, games: [null] },
      { ...base, games: [{ wagered: 1, toWin: 2 }] },
      {
        _meta: {},
        schemaVersion: 1,
        dataSource: "capture:/cloud/api/Report/Pending",
        pendingCount: 10404,
        agents: { agents: [] },
        games: base.games,
      },
    ];
    for (const raw of cases) {
      const result = adaptLiveBetsPayload(raw);
      expect(result.ok).toBe(false);
      expect(typeof result.error).toBe("string");
      expect(result.error?.length ?? 0).toBeGreaterThan(8);
    }
  });

  test("a failed load clears Loading and leaves a readable error on the page", () => {
    expect(script).toContain("Failed to load live-bets:");
    expect(script).toContain('els.source.textContent = "Unavailable');
    expect(script).toContain("els.totals.hidden = true");
    expect(script).toContain("els.refresh.disabled = false");
  });
});
