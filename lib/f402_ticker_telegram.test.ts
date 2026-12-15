import { color } from "bun";
import { beforeEach, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  parseF402TickerRow,
  type F402Probe,
  type F402TickerRow,
} from "./f402_ingest.ts";
import { readPackedSha256Hex } from "./combo_identity.ts";
import { parseShortDesc } from "./live_wagers.ts";
import {
  RepeatedLogCoalescer,
  RichFallbackLog,
  SessionBackoffProbe,
  TELEGRAM_TICKER_DEFAULT_REPEAT_INTERVAL_MS,
  TELEGRAM_TICKER_MAX_REMINDERS_PER_RUN,
  TickerRichCapability,
  WatchedTickerTracker,
  clearTickerMessageKeyboard,
  clipTickerHtml,
  discoverTelegramChats,
  dueTickerReminders,
  formatTickerReminderHtml,
  formatTickerRowRichHtml,
  inferTickerLeagueSource,
  isRichPayloadRejection,
  isTelegramMessageNotModified,
  isTelegramMethodNotFound,
  parseRichMessagesEnabled,
  resetTickerRichCapability,
  runTickerReminderBatch,
  tickerRichCapability,
  validateInputRichMessage,
  applyTickerConfirmations,
  applyTickerConfirmIntents,
  mergeConfirmIntents,
  colorNumber,
  colorRgb,
  colorRgba,
  rgbaColorBytes,
  rgbaColorHex,
  formatDurationMs,
  formatParlayTicketCard,
  formatTickerIdentityFooter,
  formatTickerRowHtml,
  formatTickerRowRichMessage,
  inferTickerLeague,
  isTickerFieldLabel,
  parseTickerNicknames,
  tickerRotationNumbers,
  tickerWidgetRows,
  parlayComboLadder,
  tickerLegFields,
  isValidTelegramChatId,
  parseConfirmIntents,
  parseConfirmedTickerCards,
  parseOpenTickerCards,
  parseRepeatLogins,
  parseTickerConfirmationCallback,
  serializeConfirmIntents,
  serializeConfirmedTickerCards,
  serializeOpenTickerCards,
  tickerConfirmationKeyboard,
  parseWatchLogins,
  pollWatchedTickerOnce,
  resolveTickerStatePath,
  resolveTelegramApiBase,
  sendTickerTelegramMessage,
  sessionRefreshBackoffMs,
  watchedRowKey,
  MatchupBoardIndex,
  boardSportKey,
  boardScopeKey,
  MAX_BOARD_TEAM_CHARS,
  MAX_BOARD_TEAM_KEYS,
  MAX_BOARD_LEARN_DESC_CHARS,
  extractTeamFromCompactSingle,
  normalizeTeamLookupKey,
  parseF402SelectionField,
  parseGsliveSlashPayload,
  type BoardMatchupEntry,
  type ConfirmedTickerCard,
  type InputRichBlock,
  type InputRichMessage,
  type TelegramSendResult,
} from "./f402_ticker_telegram.ts";
import { TELEGRAM_CARD_SEPARATOR } from "./f402_ticker_telegram.ts";

const PLACED_AT_HTML = `Placed: <tg-time unix="${Math.floor(Date.parse("2026-12-09T14:32:11") / 1000)}" format="wDT">2026-12-09 14:32:11</tg-time>`;
const FOOTER_WATCH01 = "<code>#WATCH01</code>";

beforeEach(() => {
  resetTickerRichCapability();
});

function row(overrides: Partial<F402TickerRow> = {}): F402TickerRow {
  return {
    login: "WATCH01",
    customerId: "WATCH01",
    agentId: "AGENT01",
    agentLogin: "AGENT01",
    ticketWriter: "Internet",
    wagerNumber: "9101",
    ticketNumber: "",
    wagerType: "P",
    shortDesc:
      "S:Basketball #540 Lakers -5.5 / Game / Spread / Lakers -5.5\r\nS:Hockey #12 Bruins ML / Game / Moneyline / Bruins",
    insertedAt: "2026-12-09 14:32:11",
    vip: "",
    // Wire amounts are cents (lib/wire_money.ts): $3,500.00 stake.
    amountWagered: 350000,
    toWinAmount: 218800,
    volumeAmount: 350000,
    ...overrides,
  };
}

function probeReturning(
  rows: readonly F402TickerRow[],
  error: string | null = null,
): (wagerNumber: string) => Promise<F402Probe> {
  return async () => ({
    endpoint: "test",
    httpStatus: error === null ? 200 : 500,
    rows: rows.length,
    fields: [],
    ticks: rows,
    durationMs: 0,
    fetchedAtIso: new Date().toISOString(),
    error,
  });
}

/**
 * Independent well-formedness check for clipped Telegram HTML, written from the
 * Telegram side of the contract rather than mirroring the implementation's
 * backtracking regex: every `&` must open a known entity terminated by `;`,
 * every `<` must close with `>`, and no surrogate may be lone. If Bun's
 * escapeHTML ever emits a new entity form, this fails loudly instead of the
 * clip and the test passing on the same shared assumption.
 */
const KNOWN_ENTITIES: ReadonlySet<string> = new Set([
  "&amp;",
  "&lt;",
  "&gt;",
  "&quot;",
  "&#x27;",
  "&#39;",
]);

function isWellFormedHtml(html: string): boolean {
  for (let i = 0; i < html.length; i += 1) {
    const code = html.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = html.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return false;
    if (html[i] === "&") {
      const semi = html.indexOf(";", i);
      if (semi === -1 || !KNOWN_ENTITIES.has(html.slice(i, semi + 1))) {
        return false;
      }
      i = semi;
    } else if (html[i] === "<") {
      const gt = html.indexOf(">", i);
      if (gt === -1) return false;
      i = gt;
    }
  }
  return true;
}

describe("resolveTickerStatePath", () => {
  test("defaults under the per-user state dir, not the checkout", () => {
    expect(resolveTickerStatePath("cards.json", {})).toBe(
      join(homedir(), ".local", "state", "sportsdesk", "cards.json"),
    );
    // A blank override is "unset", not "write to the empty path".
    expect(
      resolveTickerStatePath("cards.json", { F402_TICKER_STATE_DIR: "  " }),
    ).toBe(resolveTickerStatePath("cards.json", {}));
  });

  test("honors an explicit state directory", () => {
    expect(
      resolveTickerStatePath("cards.json", {
        F402_TICKER_STATE_DIR: " /tmp/ticker-state ",
      }),
    ).toBe("/tmp/ticker-state/cards.json");
  });
});
describe("parseRepeatLogins", () => {
  test("normalizes and de-duplicates, and empty disables repeats", () => {
    expect(parseRepeatLogins(undefined)).toEqual([]);
    expect(parseRepeatLogins("   ")).toEqual([]);
    expect(parseRepeatLogins(" ccc88412, WATCH01 ccc88412 ")).toEqual([
      "CCC88412",
      "WATCH01",
    ]);
    expect(parseRepeatLogins(["a1,b2", "C3"])).toEqual(["A1", "B2", "C3"]);
    expect(() => parseRepeatLogins("BAD LOGIN!")).toThrow(
      "invalid repeat login",
    );
  });
});

function openCard(
  wagerNumber: string,
  login: string,
  messageId: number,
  lastNotifiedAtMs?: number,
  reminderCount?: number,
  firstNotifiedAtMs?: number,
  reminderIntervalMs?: number,
) {
  return {
    messageId,
    row: row({ login, wagerNumber }),
    ...(firstNotifiedAtMs === undefined ? {} : { firstNotifiedAtMs }),
    ...(lastNotifiedAtMs === undefined ? {} : { lastNotifiedAtMs }),
    ...(reminderCount === undefined ? {} : { reminderCount }),
    ...(reminderIntervalMs === undefined ? {} : { reminderIntervalMs }),
  };
}

describe("unacknowledged repeat scheduling", () => {
  test("default repeat cadence is 60 seconds", () => {
    expect(TELEGRAM_TICKER_DEFAULT_REPEAT_INTERVAL_MS).toBe(60_000);
  });

  test("returns due cards only for repeat logins and after the interval", () => {
    const cards = new Map([
      ["9101", openCard("9101", "CCC88412", 30, 1_000)],
      ["9102", openCard("9102", "CCC88412", 29, 40_001)],
      ["9103", openCard("9103", "CC109", 28, 1_000)],
      ["9104", openCard("9104", "CCC88412", 27)],
    ]);
    // 61s after 1_000 is due; 40_001 is not yet; other login skipped; legacy
    // card without a timestamp waits for its first tracked interval.
    expect(
      dueTickerReminders(cards, [" ccc88412 "], 61_000, 60_000).map(
        (due) => due.wagerNumber,
      ),
    ).toEqual(["9101"]);
    expect(
      dueTickerReminders(cards, ["CCC88412"], 100_001, 60_000).map(
        (due) => due.wagerNumber,
      ),
    ).toEqual(["9102", "9101"]);
    expect(dueTickerReminders(cards, [], 100_001, 60_000)).toEqual([]);
    expect(() => dueTickerReminders(cards, ["CCC88412"], 1, 0)).toThrow(
      "invalid reminder interval",
    );
  });

  test("open cards preserve reminder timing fields across a round-trip", () => {
    const cards = new Map([
      ["9101", openCard("9101", "CCC88412", 30, 12_345, 2, 11_000)],
      ["9102", openCard("9102", "WATCH01", 31)],
    ]);
    const parsed = parseOpenTickerCards(serializeOpenTickerCards(cards));
    expect(parsed.get("9101")).toEqual(cards.get("9101"));
    expect(parsed.get("9102")).toEqual(cards.get("9102"));
    const malformed = parseOpenTickerCards(
      JSON.stringify({
        "9101": {
          ...openCard("9101", "CCC88412", 30),
          firstNotifiedAtMs: "soon",
          lastNotifiedAtMs: "soon",
          reminderCount: -1,
        },
      }),
    );
    expect(malformed.get("9101")).toEqual({
      messageId: 30,
      row: row({ login: "CCC88412", wagerNumber: "9101" }),
    });
  });

  test("parses customer nicknames with CCC88412 GREAT_DANES default and env overrides", () => {
    const defaults = parseTickerNicknames(undefined);
    expect(defaults.get("CCC88412")).toBe("GREAT_DANES");
    const custom = parseTickerNicknames(
      "ccc88412=[Great Danes], TOWN507=town hall; G440 = G-440",
    );
    expect(custom.get("CCC88412")).toBe("GREAT_DANES");
    expect(custom.get("TOWN507")).toBe("TOWN_HALL");
    expect(custom.get("G440")).toBe("G_440");
    // Raw input with only another login still keeps the CCC88412 default.
    const merged = parseTickerNicknames("TOWN507=town hall");
    expect(merged.get("CCC88412")).toBe("GREAT_DANES");
    expect(merged.get("TOWN507")).toBe("TOWN_HALL");
    expect(() => parseTickerNicknames("CCC88412")).toThrow(
      "expected LOGIN=NICKNAME",
    );
    expect(() => parseTickerNicknames("BAD LOGIN!=X")).toThrow(
      "invalid nickname login",
    );
    expect(() => parseTickerNicknames("TOWN507=[]")).toThrow(
      "must contain a letter or digit",
    );
    expect(() => parseTickerNicknames("TOWN507=")).toThrow(
      "must contain a letter or digit",
    );
  });

  test.each([
    ["GREAT DANES", "GREAT_DANES"],
    ["J. Smith", "J_SMITH"],
    ["A/B", "A_B"],
    ["123 TEAM", "_123_TEAM"],
  ])("nickname slug %j becomes %s", (raw, expected) => {
    expect(parseTickerNicknames(`TESTLOGIN=${raw}`).get("TESTLOGIN")).toBe(
      expected,
    );
  });

  test("infers league from raw ticker ShortDesc teams/leagues, not a missing raw field", () => {
    const raw = (shortDesc: string) => row({ shortDesc });
    expect(
      inferTickerLeagueSource(
        raw("S.Football #408 Commanders -5&#189; -115 - For Game"),
      ),
    ).toMatchObject({ league: "NFL", source: "registry" });
    expect(
      inferTickerLeagueSource(
        raw(
          "L.Basketball #570 Pelicans/Lakers U 110&#189; -110 - For 2nd Half",
        ),
      ),
    ).toMatchObject({ league: "NBA", source: "registry" });
    expect(inferTickerLeague(raw("S.Football #124 UCLA -425 - For Game"))).toBe(
      "CFB",
    );
    expect(
      inferTickerLeagueSource(
        raw(
          "C:FOOTBALL - #NCAAF Futures - #To Reach CFP Semi Final - #Team to Reach CFP Semi Final - Texas -125 for Game",
        ),
      ),
    ).toMatchObject({ league: "CFB", source: "token" });
    expect(
      inferTickerLeagueSource(raw("C:FOOTBALL - #NCAAB Futures - Team -125"))
        .league,
    ).toBe("CBB");
    expect(
      inferTickerLeagueSource(raw("C:FOOTBALL - #CBB Futures - Team -125"))
        .league,
    ).toBe("CBB");
    // Sport-only rows never guess a league; the League line is omitted.
    const noLeague = inferTickerLeagueSource(
      raw("M.Hockey #14 Canadiens -105 - For Game"),
    );
    expect(noLeague).toEqual({
      league: null,
      source: "sport",
      sport: "Hockey",
    });
    expect(
      inferTickerLeagueSource(
        raw("S.Football #900 Generic -3 -105 - For Game"),
      ),
    ).toEqual({
      league: null,
      source: "sport",
      sport: "Football",
    });
    expect(
      formatTickerRowHtml(raw("S.Football #900 Generic -3 -105 - For Game")),
    ).not.toContain("<b>League:</b>");
    // Word boundaries: NFLX / CFBALL are not league tokens.
    expect(
      inferTickerLeague(raw("C:FOOTBALL - #NFLX Futures - Team -125")),
    ).toBe(null);
    expect(
      inferTickerLeague(raw("C:FOOTBALL - #CFBALL Futures - Team -125")),
    ).toBe(null);
    expect(
      inferTickerLeague(
        raw(
          "P.Football #1101 Chiefs -2.25 -110 - For 1st Half Basketball #523 Mavericks O 107.5 -115 - For Game",
        ),
      ),
    ).toBe("NFL · NBA");
    expect(
      tickerRotationNumbers(raw("S.Football #125 Rams +3 -110 - For Game")),
    ).toEqual(["125"]);
  });

  test("identity footer separates ROT #, code-styled login #, and nickname hashtag", () => {
    const ccc = row({
      login: "CCC88412",
      shortDesc: "S.Football #125 Rams +3 -110 - For 2nd Half",
    });
    expect(
      formatTickerIdentityFooter(ccc, parseTickerNicknames(undefined)),
    ).toBe("<b>ROT #125</b> · <code>#CCC88412</code> · #GREAT_DANES");
    const prop = row({
      login: "CCC88412",
      shortDesc:
        "L.Football #1101151 Rhamondre Stevenson/Rushing Yards O 56&#189; -125 - For Game",
    });
    expect(
      formatTickerIdentityFooter(prop, parseTickerNicknames(undefined)),
    ).toBe("<code>#CCC88412</code> · #GREAT_DANES");
    // A login without a nickname omits the hashtag segment cleanly.
    const unset = row({
      login: "WATCH01",
      shortDesc: "S.Football #125 Rams +3 -110 - For 2nd Half",
    });
    expect(
      formatTickerIdentityFooter(unset, parseTickerNicknames(undefined)),
    ).toBe("<b>ROT #125</b> · <code>#WATCH01</code>");
    // Multi-leg cards carry ROT per leg heading, never in the footer.
    expect(
      formatTickerIdentityFooter(
        row({ login: "CCC88412" }),
        parseTickerNicknames(undefined),
      ),
    ).toBe("<code>#CCC88412</code> · #GREAT_DANES");

    const rich = formatTickerRowRichMessage(ccc, {
      nicknames: parseTickerNicknames(undefined),
    });
    const serialized = JSON.stringify(rich);
    expect(serialized).toContain("League");
    expect(serialized).toContain("NFL");
    expect(serialized).toContain("ROT #125");
    expect(serialized).toContain("#CCC88412");
    expect(serialized).toContain("#GREAT_DANES");
    expect(serialized).toContain('"type":"code"');

    const html = formatTickerRowHtml(
      ccc,
      undefined,
      undefined,
      undefined,
      undefined,
      parseTickerNicknames(undefined),
    );
    expect(html).toContain("<b>League:</b> NFL");
    expect(html).toContain(
      "<b>ROT #125</b> · <code>#CCC88412</code> · #GREAT_DANES",
    );
  });

  test("formatDurationMs renders compact readable response times", () => {
    expect(formatDurationMs(0)).toBe("0s");
    expect(formatDurationMs(-5)).toBe("0s");
    expect(formatDurationMs(45_000)).toBe("45s");
    expect(formatDurationMs(60_000)).toBe("1m");
    expect(formatDurationMs(134_000)).toBe("2m 14s");
    expect(formatDurationMs(3_600_000)).toBe("1h");
    expect(formatDurationMs(3_780_000)).toBe("1h 3m");
    expect(formatDurationMs(90_000_000)).toBe("1d 1h");
  });

  test("reminder card adds a clear unacknowledged banner and stays bounded", () => {
    const card = formatTickerReminderHtml(
      row({ login: "CCC88412", wagerNumber: "9101" }),
      { attempt: 2, intervalMs: 60_000, waitingMs: 134_000 },
    );
    const lines = card.split("\n");
    expect(lines[0]).toBe("⏰ <b>UNACKNOWLEDGED · REMINDER 2</b>");
    expect(lines[1]).toBe("");
    expect(lines[2]).toBe("<code>#CCC88412</code>");
    expect(lines[3]).toBe("");
    expect(lines[4]).toBe("Wager #9101");
    expect(lines[5]).toBe("");
    expect(lines[6]).toBe("No Rebet/Pass yet after 2m 14s.");
    expect(lines[7]).toBe("");
    expect(lines[8]).toBe("Repeats every 60s until acknowledged.");
    expect(card).not.toContain("WATCH01");
    expect(card).toContain("<code>#CCC88412</code>");
    expect(card).toContain("<b>Leg 1 · ROT #540</b>");
    expect(card).toContain("<b>Leg 2 · ROT #12</b>");
    expect(card).toContain("<code>#CCC88412</code> · #GREAT_DANES");
    expect(card).not.toContain("<b>ROT #540, #12</b>");
    expect(card).toContain("<b>Risk:</b> $3,500 · <b>To win:</b> $2,188");
    expect(card).toContain(PLACED_AT_HTML);
    expect(isWellFormedHtml(card)).toBe(true);
    const long = formatTickerReminderHtml(
      row({
        login: "CCC88412",
        wagerNumber: "9101",
        shortDesc: "X".repeat(6000),
      }),
      { attempt: 1, intervalMs: 60_000 },
    );
    expect(long.length).toBeLessThanOrEqual(3800);
    expect(long.startsWith("⏰ <b>UNACKNOWLEDGED · REMINDER 1</b>")).toBe(true);
    expect(
      isWellFormedHtml(long.endsWith("…") ? long.slice(0, -1) : long),
    ).toBe(true);
  });

  test("clearTickerMessageKeyboard removes buttons on the superseded card", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return Response.json({ ok: true, result: true });
    }) as unknown as typeof fetch;
    expect(
      await clearTickerMessageKeyboard({
        botToken: "TESTTOKEN",
        chatId: "123",
        messageId: 32,
        fetchFn,
      }),
    ).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.endsWith("/editMessageReplyMarkup")).toBe(true);
    expect(calls[0]?.body).toEqual({
      chat_id: "123",
      message_id: 32,
      reply_markup: { inline_keyboard: [] },
    });
    expect(
      await clearTickerMessageKeyboard({
        botToken: "",
        chatId: "123",
        messageId: 32,
        fetchFn,
      }),
    ).toBe(false);
  });

  test("runTickerReminderBatch persists the new card before clearing old buttons", async () => {
    const events: string[] = [];
    const cards = new Map([
      ["9101", openCard("9101", "CCC88412", 30, 1_000, undefined, 10_000)],
      ["9102", openCard("9102", "WATCH01", 29, 1_000)],
    ]);
    const sent: { html: string; markup: unknown; rich: unknown }[] = [];
    const logs: string[] = [];
    const summary = await runTickerReminderBatch({
      cards,
      repeatLogins: ["CCC88412"],
      intervalMs: 60_000,
      now: () => 61_000,
      send: async (html, markup, richMessage) => {
        sent.push({ html, markup, rich: richMessage });
        return { ok: true, messageId: 99 };
      },
      persist: async () => {
        events.push("persist");
      },
      clearKeyboard: async (messageId) => {
        events.push(`clear:${messageId}`);
        return true;
      },
      log: (line) => logs.push(line),
    });
    expect(summary).toEqual({
      sent: 1,
      failed: 0,
      skipped: 0,
      stopped: false,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.html).toContain("UNACKNOWLEDGED · REMINDER 1");
    expect(sent[0]?.html).toContain("No Rebet/Pass yet after 51s.");
    expect(JSON.stringify(sent[0]?.rich)).toContain(
      "UNACKNOWLEDGED · REMINDER 1",
    );
    expect(sent[0]?.markup).toEqual(tickerConfirmationKeyboard("9101"));
    expect(events).toEqual(["persist", "clear:30"]);
    expect(cards.get("9101")).toEqual({
      messageId: 99,
      row: row({ login: "CCC88412", wagerNumber: "9101" }),
      firstNotifiedAtMs: 10_000,
      lastNotifiedAtMs: 61_000,
      reminderCount: 1,
      reminderIntervalMs: 60_000,
    });
    expect(cards.get("9102")?.messageId).toBe(29);
    expect(logs).toEqual(["reminder=1 login=CCC88412 wager=9101 messageId=99"]);
  });

  test("a content failure skips to the next card; transport failure stops and scrubs", async () => {
    const cards = new Map([
      ["9101", openCard("9101", "CCC88412", 30, 1_000)],
      ["9102", openCard("9102", "CCC88412", 31, 1_000)],
      ["9103", openCard("9103", "CCC88412", 32, 1_000)],
    ]);
    const attempted: string[] = [];
    const logs: string[] = [];
    const content = await runTickerReminderBatch({
      cards,
      repeatLogins: ["CCC88412"],
      intervalMs: 60_000,
      now: () => 61_000,
      send: async (html) => {
        const wager = /#(\d+)/.exec(html)?.[1] ?? "";
        attempted.push(wager);
        if (html.includes("#9101")) {
          return {
            ok: false,
            error: "Bad Request: can't parse entities",
            failureClass: "content",
          };
        }
        return { ok: true, messageId: 200 + Number(wager) };
      },
    });
    expect(content).toEqual({
      sent: 2,
      failed: 1,
      skipped: 0,
      stopped: false,
    });
    expect(attempted).toEqual(["9101", "9102", "9103"]);
    // Failed card is throttled to the next interval; sent cards advanced.
    expect(cards.get("9101")?.lastNotifiedAtMs).toBe(61_000);
    expect(cards.get("9101")?.reminderCount).toBeUndefined();
    expect(cards.get("9102")?.reminderCount).toBe(1);

    const outage = new Map([
      ["9101", openCard("9101", "CCC88412", 30, 1_000)],
      ["9102", openCard("9102", "CCC88412", 31, 1_000)],
    ]);
    let sleeps = 0;
    const stopped = await runTickerReminderBatch({
      cards: outage,
      repeatLogins: ["CCC88412"],
      intervalMs: 60_000,
      now: () => 70_000,
      send: async () => {
        throw new Error(
          "POST https://api.telegram.org/bot123456:SECRETTOKEN/sendMessage failed",
        );
      },
      sleep: async (ms) => {
        sleeps += ms;
      },
      log: (line) => logs.push(line),
    });
    expect(stopped).toEqual({
      sent: 0,
      failed: 1,
      skipped: 1,
      stopped: true,
    });
    expect(sleeps).toBe(0);
    expect(outage.get("9101")?.lastNotifiedAtMs).toBe(70_000);
    expect(outage.get("9102")?.lastNotifiedAtMs).toBe(1_000);
    expect(logs.join("\n")).not.toContain("SECRETTOKEN");
    expect(logs.join("\n")).toContain("reminder failed");

    const limited = await runTickerReminderBatch({
      cards: new Map([["9101", openCard("9101", "CCC88412", 30, 1_000)]]),
      repeatLogins: ["CCC88412"],
      intervalMs: 60_000,
      now: () => 70_000,
      send: async () => ({
        ok: false,
        error: "rate_limited",
        retryAfterSec: 7,
        failureClass: "rate_limited",
      }),
      sleep: async (ms) => {
        sleeps += ms;
      },
    });
    expect(limited.stopped).toBe(true);
    expect(sleeps).toBe(7_000);
  });

  test("runTickerReminderBatch caps one cycle and honors stopping", async () => {
    const cards = new Map<string, ReturnType<typeof openCard>>();
    for (let i = 0; i < 5; i += 1) {
      cards.set(
        String(9200 + i),
        openCard(String(9200 + i), "CCC88412", 30 + i, 1_000),
      );
    }
    const attempts: string[] = [];
    const capped = await runTickerReminderBatch({
      cards,
      repeatLogins: ["CCC88412"],
      intervalMs: 60_000,
      now: () => 70_000,
      maxPerRun: 2,
      send: async (html) => {
        attempts.push(/#(\d+)/.exec(html)?.[1] ?? "");
        return { ok: true, messageId: 500 + attempts.length };
      },
    });
    expect(capped).toEqual({
      sent: 2,
      failed: 0,
      skipped: 3,
      stopped: false,
    });
    expect(attempts).toEqual(["9200", "9201"]);
    expect(TELEGRAM_TICKER_MAX_REMINDERS_PER_RUN).toBeGreaterThan(0);

    const stopping = await runTickerReminderBatch({
      cards: new Map([["9200", openCard("9200", "CCC88412", 30, 1_000)]]),
      repeatLogins: ["CCC88412"],
      intervalMs: 60_000,
      now: () => 70_000,
      send: async () => ({ ok: true, messageId: 1 }),
      isStopping: () => true,
    });
    expect(stopping).toEqual({
      sent: 0,
      failed: 0,
      skipped: 1,
      stopped: true,
    });
  });
});

describe("parseWatchLogins", () => {
  test("normalizes case, trims, and de-duplicates", () => {
    expect(parseWatchLogins(" watch01, WATCH02 ,WATCH01  watch03 ")).toEqual([
      "WATCH01",
      "WATCH02",
      "WATCH03",
    ]);
  });

  test("accepts an array of specs", () => {
    expect(parseWatchLogins(["a1,b2", "C3"])).toEqual(["A1", "B2", "C3"]);
  });

  test("fails closed on an empty or invalid list", () => {
    expect(() => parseWatchLogins("")).toThrow("no watched logins");
    expect(() => parseWatchLogins(undefined)).toThrow("no watched logins");
    expect(() => parseWatchLogins("BAD LOGIN!")).toThrow(
      "invalid watched login",
    );
  });
});

describe("formatTickerRowHtml", () => {
  test("carries login, wager, money, and every leg, HTML-escaped", () => {
    const html = formatTickerRowHtml(
      row({
        login: "A<B",
        shortDesc: "Team <script> & Co -5.5 / Game / Spread / Pick",
      }),
    );
    expect(html).toContain("A&lt;B · #9101");
    expect(html).toContain("Team &lt;script&gt; &amp; Co");
    expect(html).not.toContain("<script>");
    expect(html).toContain("$3,500");
    expect(html).toContain("$2,188");
    // The Telegram card carries no combo-ladder digest (loom-only): no
    // Identity label and no 64-char hex hash.
    expect(html).not.toContain("Identity");
    expect(html).not.toMatch(/[a-f0-9]{64}/u);
  });

  test("leads with the legs in plain HTML so Telegram does not collapse the wager", () => {
    const html = formatTickerRowHtml(row());
    expect(
      html.startsWith(
        `<b>#WATCH01 · #9101</b>\n\n<b>League:</b> NBA\n<b>Type:</b> Parlay\n${TELEGRAM_CARD_SEPARATOR}\nBasketball · #540 · Home · Game · Spread\n<b>Leg 1 · ROT #540</b>`,
      ),
    ).toBe(true);
    expect(html).not.toContain("<blockquote");
    expect(html).not.toContain("rebet or pass");
    expect(html).toContain("Basketball · #540 · Home · Game · Spread");
    expect(html).toContain("Hockey · #12 · Game · Moneyline");
    expect(html).toContain("<b>Selection:</b> Lakers");
    expect(html).toContain("<b>Line:</b> -5.5");
    expect(html).toContain("<b>Leg 1 · ROT #540</b>");
    expect(html).toContain("<b>Leg 2 · ROT #12</b>");
    expect(html.indexOf("<b>Selection:</b> Lakers")).toBeLessThan(
      html.indexOf("<b>Risk:</b>"),
    );
    expect(html.indexOf("WATCH01")).toBeLessThan(html.indexOf("Lakers"));
    expect(html).toContain("2026-12-09 14:32:11");
    expect(html).toContain("<b>Risk:</b> $3,500 · <b>To win:</b> $2,188");
    // Colon-inside-bold guard: field labels carry the colon inside <b>.
    expect(html).toContain("<b>Selection:</b>");
    expect(html).toContain("<b>Risk:</b>");
    // Regression guard: a Spread single shows both Type and its coordinate
    // Market; Market is not suppressed when Type already names it.
    const single = formatTickerRowHtml(
      row({
        wagerType: "S",
        shortDesc:
          "S.Football #1101 Chiefs -2.25 -110 - buying .5 For 1st Half",
      }),
    );
    expect(single).toContain("<b>Type:</b> Spread");
    expect(single).toContain("Football · #1101 · 101 · Away · 1H · Spread");
    expect(single.indexOf("1H · Spread")).toBeLessThan(
      single.indexOf("<b>Selection:</b> Chiefs"),
    );
    expect(single.indexOf("Football · #1101")).toBeLessThan(
      single.indexOf("<b>Selection:</b> Chiefs"),
    );
  });

  test("a wire ShortDesc still shows every leg ahead of the account line", () => {
    const parsed = parseF402TickerRow({
      Login: "WATCH01",
      WagerNumber: "767125863",
      WagerType: "P",
      TicketWriter: "GSLIVE",
      InsertDateTime: "2026-11-01 17:15:02.770",
      AmountWagered: 1000,
      ToWinAmount: 1395,
      VolumeAmount: 1000,
      ShortDesc:
        "P.G319747616\r\nFootball - Los Angeles Rams vs Los Angeles Chargers / Game / Winner (2 way) / Los Angeles Rams -140&#x0D;\nFootball - Miami Dolphins vs New England Patriots / Game / Winner (2 way) / New England Patriots -252&#x0D;\n",
    });
    if (parsed === null) throw new Error("expected a ticker row");
    const html = formatTickerRowHtml(parsed);
    expect(html).not.toContain("<blockquote");
    expect(html).toContain(
      "G319747616Football · Los Angeles Rams vs Los Angeles Chargers · Game · Winner (2 way)",
    );
    expect(html).toContain(
      "Football · Miami Dolphins vs New England Patriots · Game · Winner (2 way)",
    );
    expect(html).not.toContain("<b>Event</b>");
    expect(html).toContain("<b>Selection:</b> Los Angeles Rams");
    expect(html).toContain("<b>Price:</b> -140");
    expect(html).toContain("<b>Selection:</b> New England Patriots");
    expect(html).toContain("<b>Price:</b> -252");
    expect(html).not.toContain("<b>Rotation:</b>");
    expect(html.indexOf("WATCH01")).toBeLessThan(
      html.indexOf("Los Angeles Rams"),
    );
    expect(html.indexOf("<b>Leg 2</b>")).toBeGreaterThan(
      html.indexOf("<b>Leg 1</b>"),
    );
  });

  test("numbers the legs and handles missing money", () => {
    const html = formatTickerRowHtml(
      row({ amountWagered: null, toWinAmount: null, volumeAmount: null }),
    );
    expect(
      html.startsWith(
        `<b>#WATCH01 · #9101</b>\n\n<b>League:</b> NBA\n<b>Type:</b> Parlay\n${TELEGRAM_CARD_SEPARATOR}\nBasketball · #540 · Home · Game · Spread\n<b>Leg 1 · ROT #540</b>`,
      ),
    ).toBe(true);
    expect(html).not.toContain("<blockquote");
    expect(html).toContain("<b>Leg 1 · ROT #540</b>");
    expect(html).toContain("<b>Leg 2 · ROT #12</b>");
    expect(html).toContain("<b>Risk:</b> —");
  });

  test.each([
    {
      name: "live 9000-series moneyline keeps the price and has no board parent",
      wagerType: "M",
      shortDesc: "M.LIVE #9038 Sabres (Live) +210 - For Game",
      league: undefined,
      footer: "<b>ROT #9038</b> · <code>#WATCH01</code>",
      atPrice: "<b>At price:</b> $7,350",
      card: [
        "<b>Type:</b> Moneyline",
        TELEGRAM_CARD_SEPARATOR,
        "#9038 · Live · Game · Moneyline",
        "<b>Selection:</b> Sabres (Live)",
        "<b>Price:</b> +210",
        "<b>Decimal:</b> 3.1",
        "<b>Implied:</b> 32.3%",
      ],
    },
    {
      name: "prop hash decodes the half point and stays off the board",
      wagerType: "L",
      shortDesc:
        "L.Football #1101151 Rhamondre Stevenson/Rushing Yards O 56&#189; -125 - buying &#189; For Game",
      league: undefined,
      footer: "<code>#WATCH01</code>",
      atPrice: "<b>At price:</b> $2,800",
      card: [
        "<b>Type:</b> Total",
        TELEGRAM_CARD_SEPARATOR,
        "Football · #1101151 · Prop · Game · Total",
        "<b>Selection:</b> Rhamondre Stevenson",
        "<b>Stat:</b> Rushing Yards",
        "<b>Line:</b> O 56.5",
        "<b>Price:</b> -125",
        "<b>Decimal:</b> 1.8",
        "<b>Implied:</b> 55.6%",
        "<b>Buy:</b> .5",
      ],
    },
    {
      name: "1H rotation, Asian quarter, and the board line before the buy",
      wagerType: "S",
      shortDesc: "S.Football #1101 Chiefs -2.25 -110 - buying .5 For 1st Half",
      league: "NFL",
      footer: "<b>ROT #1101</b> · <code>#WATCH01</code>",
      atPrice: "<b>At price:</b> $3,181.82",
      card: [
        "<b>Type:</b> Spread",
        TELEGRAM_CARD_SEPARATOR,
        "Football · #1101 · 101 · Away · 1H · Spread",
        "<b>Selection:</b> Chiefs",
        "<b>Line:</b> -2.25",
        "<b>Asian:</b> -2,-2.5",
        "<b>Price:</b> -110",
        "<b>Decimal:</b> 1.909",
        "<b>Implied:</b> 52.4%",
        "<b>Buy:</b> .5",
        "<b>Board line:</b> -2.75",
      ],
    },
    {
      name: "alt series keeps the quarter split and the home board number",
      wagerType: "S",
      shortDesc: "S.Football #5102 Eagles +2.75 -115 - For Game",
      league: "NFL",
      footer: "<b>ROT #5102</b> · <code>#WATCH01</code>",
      atPrice: "<b>At price:</b> $3,043.48",
      card: [
        "<b>Type:</b> Spread",
        TELEGRAM_CARD_SEPARATOR,
        "Football · #5102 · Alt · 102 · Home · Game · Spread",
        "<b>Selection:</b> Eagles",
        "<b>Line:</b> +2.75",
        "<b>Asian:</b> +2.5,+3",
        "<b>Price:</b> -115",
        "<b>Decimal:</b> 1.87",
        "<b>Implied:</b> 53.5%",
      ],
    },
    {
      name: "a written comma split stays the pair the book sent",
      wagerType: "L",
      shortDesc: "L.Soccer #22 Fulham/Brentford O 2½,3 -130 - For Game",
      league: "EPL",
      footer: "<b>ROT #22</b> · <code>#WATCH01</code>",
      atPrice: "<b>At price:</b> $2,692.31",
      card: [
        "<b>Type:</b> Total",
        TELEGRAM_CARD_SEPARATOR,
        "Soccer · Fulham vs Brentford · #22 · Game · Total",
        "<b>Line:</b> O 2.5,3",
        "<b>Price:</b> -130",
        "<b>Decimal:</b> 1.769",
        "<b>Implied:</b> 56.5%",
      ],
    },
    {
      name: "pick'em is PK and an even main-board rotation is home",
      wagerType: "S",
      shortDesc: "S.Football #540 Eagles PK -105 - For Game",
      league: "NFL",
      footer: "<b>ROT #540</b> · <code>#WATCH01</code>",
      atPrice: "<b>At price:</b> $3,333.33",
      card: [
        "<b>Type:</b> Spread",
        TELEGRAM_CARD_SEPARATOR,
        "Football · #540 · Home · Game · Spread",
        "<b>Selection:</b> Eagles",
        "<b>Line:</b> PK",
        "<b>Price:</b> -105",
        "<b>Decimal:</b> 1.952",
        "<b>Implied:</b> 51.2%",
      ],
    },
    {
      name: "2H number whose text already says 2H shows the board, and a sell",
      wagerType: "S",
      shortDesc: "S.Football #2102 Chiefs -3 -110 - selling .5 For 2nd Half",
      league: "NFL",
      footer: "<b>ROT #2102</b> · <code>#WATCH01</code>",
      atPrice: "<b>At price:</b> $3,181.82",
      card: [
        "<b>Type:</b> Spread",
        TELEGRAM_CARD_SEPARATOR,
        "Football · #2102 · 102 · Home · 2H · Spread",
        "<b>Selection:</b> Chiefs",
        "<b>Line:</b> -3",
        "<b>Price:</b> -110",
        "<b>Decimal:</b> 1.909",
        "<b>Implied:</b> 52.4%",
        "<b>Sell:</b> .5",
      ],
    },
    {
      name: "2H number on a Game period surfaces Kind 2H",
      wagerType: "S",
      shortDesc: "S.Football #2102 Chiefs -3 -110 - For Game",
      league: "NFL",
      footer: "<b>ROT #2102</b> · <code>#WATCH01</code>",
      atPrice: "<b>At price:</b> $3,181.82",
      card: [
        "<b>Type:</b> Spread",
        TELEGRAM_CARD_SEPARATOR,
        "Football · #2102 · 2H · 102 · Home · Game · Spread",
        "<b>Selection:</b> Chiefs",
        "<b>Line:</b> -3",
        "<b>Price:</b> -110",
        "<b>Decimal:</b> 1.909",
        "<b>Implied:</b> 52.4%",
      ],
    },
  ])("$name", ({ wagerType, shortDesc, card, atPrice, league, footer }) => {
    const html = formatTickerRowHtml(row({ wagerType, shortDesc }));
    const lines = html.split("\n");
    const expected = [
      "<b>#WATCH01 · #9101</b>",
      "",
      ...(league === undefined ? [] : [`<b>League:</b> ${league}`]),
      ...card,
      atPrice,
      TELEGRAM_CARD_SEPARATOR,
      "<b>Risk:</b> $3,500 · <b>To win:</b> $2,188",
      PLACED_AT_HTML,
      "Channel: Internet · Agent: AGENT01",
      footer,
    ];
    expect(lines).toStrictEqual(expected);
    expect(Bun.deepEquals(lines, expected, true)).toBe(true);
  });

  test("customer and volume stay off the telegram card; a same-name agent and an unknown writer stay off", () => {
    const html = formatTickerRowHtml(
      row({
        wagerType: "M",
        shortDesc: "M.LIVE #9038 Sabres (Live) +210 - For Game",
        agentLogin: "WATCH01",
        customerId: "CUST9",
        ticketWriter: "not-a-channel",
        volumeAmount: 900000,
        toWinAmount: 735000,
      }),
    );
    const expected = [
      "<b>#WATCH01 · #9101</b>",
      "",
      "<b>Type:</b> Moneyline",
      TELEGRAM_CARD_SEPARATOR,
      "#9038 · Live · Game · Moneyline",
      "<b>Selection:</b> Sabres (Live)",
      "<b>Price:</b> +210",
      "<b>Decimal:</b> 3.1",
      "<b>Implied:</b> 32.3%",
      TELEGRAM_CARD_SEPARATOR,
      "<b>Risk:</b> $3,500 · <b>To win:</b> $7,350",
      PLACED_AT_HTML,
      "<b>ROT #9038</b> · <code>#WATCH01</code>",
    ];
    const lines = html.split("\n");
    expect(lines).toStrictEqual(expected);
    expect(Bun.deepEquals(lines, expected, true)).toBe(true);
    expect(html).not.toContain("<b>Customer:</b>");
    expect(html).not.toContain("<b>Volume:</b>");
    expect(html).not.toContain("CUST9");
    expect(html).not.toContain("$9,000");
  });

  test("a one-team total, a stat outside the short list, and a parlay's combined price", () => {
    const team = formatTickerRowHtml(
      row({
        wagerType: "L",
        shortDesc: "L.Basketball #523 Mavericks O 107.5 -115 - For Game",
      }),
    );
    const steals = formatTickerRowHtml(
      row({
        wagerType: "L",
        shortDesc: "L.Basketball #88 Jalen Duren/Steals O 1.5 -130 - For Game",
      }),
    );
    const parlay = formatTickerRowHtml(
      row({
        wagerType: "P",
        shortDesc:
          "P.Football #1101 Chiefs -2.25 -110 - buying .5 For 1st Half Basketball #523 Mavericks O 107.5 -115 - For Game",
      }),
    );
    expect(team.split("\n")).toStrictEqual([
      "<b>#WATCH01 · #9101</b>",
      "",
      "<b>League:</b> NBA",
      "<b>Type:</b> Total",
      TELEGRAM_CARD_SEPARATOR,
      "Basketball · #523 · Away · Game · Team Total",
      "<b>Selection:</b> Mavericks",
      "<b>Line:</b> O 107.5",
      "<b>Price:</b> -115",
      "<b>Decimal:</b> 1.87",
      "<b>Implied:</b> 53.5%",
      "<b>At price:</b> $3,043.48",
      TELEGRAM_CARD_SEPARATOR,
      "<b>Risk:</b> $3,500 · <b>To win:</b> $2,188",
      PLACED_AT_HTML,
      "Channel: Internet · Agent: AGENT01",
      "<b>ROT #523</b> · <code>#WATCH01</code>",
    ]);
    expect(steals.split("\n")).toStrictEqual([
      "<b>#WATCH01 · #9101</b>",
      "",
      "<b>Type:</b> Total",
      TELEGRAM_CARD_SEPARATOR,
      "Basketball · #88 · Game · Total",
      "<b>Selection:</b> Jalen Duren",
      "<b>Stat:</b> Steals",
      "<b>Line:</b> O 1.5",
      "<b>Price:</b> -130",
      "<b>Decimal:</b> 1.769",
      "<b>Implied:</b> 56.5%",
      "<b>At price:</b> $2,692.31",
      TELEGRAM_CARD_SEPARATOR,
      "<b>Risk:</b> $3,500 · <b>To win:</b> $2,188",
      PLACED_AT_HTML,
      "Channel: Internet · Agent: AGENT01",
      "<b>ROT #88</b> · <code>#WATCH01</code>",
    ]);
    const parlayExpected = [
      "<b>#WATCH01 · #9101</b>",
      "",
      "<b>League:</b> NFL · NBA",
      "<b>Type:</b> Parlay",
      TELEGRAM_CARD_SEPARATOR,
      "Football · #1101 · 101 · Away · 1H · Spread",
      "<b>Leg 1 · ROT #1101</b>",
      "<b>Selection:</b> Chiefs",
      "<b>Line:</b> -2.25",
      "<b>Asian:</b> -2,-2.5",
      "<b>Price:</b> -110",
      "<b>Decimal:</b> 1.909",
      "<b>Implied:</b> 52.4%",
      "<b>Buy:</b> .5",
      "<b>Board line:</b> -2.75",
      TELEGRAM_CARD_SEPARATOR,
      "Basketball · #523 · Away · Game · Team Total",
      "<b>Leg 2 · ROT #523</b>",
      "<b>Selection:</b> Mavericks",
      "<b>Line:</b> O 107.5",
      "<b>Price:</b> -115",
      "<b>Decimal:</b> 1.87",
      "<b>Implied:</b> 53.5%",
      "<b>Combined:</b> 3.569",
      "<b>Combined implied:</b> 28.0%",
      "<b>At price:</b> $8,992.09",
      TELEGRAM_CARD_SEPARATOR,
      "<b>Risk:</b> $3,500 · <b>To win:</b> $2,188",
      PLACED_AT_HTML,
      "Channel: Internet · Agent: AGENT01",
      "<code>#WATCH01</code>",
    ];
    const parlayLines = parlay.split("\n");
    expect(parlayLines).toStrictEqual(parlayExpected);
    expect(Bun.deepEquals(parlayLines, parlayExpected, true)).toBe(true);
    // Separator guard: a single carries it at least twice (leg + risk); a
    // parlay carries it once per leg plus risk. Grouping fields are folded
    // into the coordinate line, never <b> labels, on the telegram card.
    const separatorCount = (card: string) =>
      card.split(TELEGRAM_CARD_SEPARATOR).length - 1;
    expect(separatorCount(team)).toBeGreaterThanOrEqual(2);
    expect(separatorCount(parlay)).toBe(3);
    expect(team).not.toContain("<b>Sport:</b>");
    expect(team).not.toContain("<b>Rotation:</b>");
    expect(team).not.toContain("<b>Market:</b>");
  });

  test("the combo ladder keeps shape when only the line moves, and NO_COLOR drops the channel color", () => {
    const priced = row({
      wagerType: "S",
      shortDesc: "S.Football #540 Chiefs -2.25 -110 - For Game",
    });
    const moved = row({
      wagerType: "S",
      shortDesc: "S.Football #540 Chiefs -3 -110 - For Game",
    });
    const pricedLadder = parlayComboLadder(priced);
    const movedLadder = parlayComboLadder(moved);
    if (pricedLadder === null || movedLadder === null) {
      throw new Error("expected a combo ladder");
    }
    expect(pricedLadder.identity).toMatch(/^[a-f0-9]{64}$/);
    expect(pricedLadder.shape).toMatch(/^[a-f0-9]{64}$/);
    expect(pricedLadder.pickShape).toMatch(/^[a-f0-9]{64}$/);
    for (const hex of [
      pricedLadder.identity,
      pricedLadder.shape,
      pricedLadder.pickShape,
    ]) {
      const packed = readPackedSha256Hex(hex);
      expect(packed.byteLength).toBe(32);
      expect(packed.byteOffset).toBe(0);
      expect(packed.toHex()).toBe(hex);
    }
    expect(() =>
      readPackedSha256Hex(`${pricedLadder.identity.slice(0, 63)}`),
    ).toThrow(SyntaxError);
    expect(() =>
      readPackedSha256Hex(`zz${pricedLadder.identity.slice(2)}`),
    ).toThrow(SyntaxError);
    expect(() =>
      readPackedSha256Hex(
        `${pricedLadder.identity.slice(0, 8)}  ${pricedLadder.identity.slice(8)}`,
      ),
    ).toThrow(SyntaxError);
    expect(
      new Set([
        pricedLadder.identity,
        pricedLadder.shape,
        pricedLadder.pickShape,
      ]).size,
    ).toBe(3);
    expect(pricedLadder.shape).toBe(movedLadder.shape);
    expect(pricedLadder.pickShape).toBe(movedLadder.pickShape);
    expect(pricedLadder.identity).not.toBe(movedLadder.identity);
    expect(pricedLadder.identityKey).not.toBe(movedLadder.identityKey);
    expect(pricedLadder.shapeKey).toBe(movedLadder.shapeKey);
    expect(pricedLadder.pickKey).toBe(movedLadder.pickKey);
    expect(
      new Bun.CryptoHasher("sha256")
        .update(pricedLadder.identityKey)
        .digest()
        .toHex(),
    ).toBe(pricedLadder.identity);
    expect(
      new Bun.CryptoHasher("sha256")
        .update(pricedLadder.shapeKey)
        .digest()
        .toHex(),
    ).toBe(pricedLadder.shape);
    expect(
      new Bun.CryptoHasher("sha256")
        .update(pricedLadder.pickKey)
        .digest()
        .toHex(),
    ).toBe(pricedLadder.pickShape);
    expect(pricedLadder.identityKey).toContain("|spread|");
    expect(pricedLadder.shapeKey).not.toContain("|NONE|");
    expect(pricedLadder.pickKey.endsWith("|straight")).toBe(false);

    const sample = row({
      wagerType: "P",
      shortDesc:
        "P.Football #101 Chiefs -110 - For Game Football #102 Eagles -115 - For Game",
    });
    const plain = formatParlayTicketCard(sample, {
      env: { NO_COLOR: "1", FORCE_COLOR: "1" },
    });
    expect(plain).not.toContain("\u001b");
    expect(plain).toContain("<b>Channel:</b> Internet");
    expect(plain).toContain(
      `<b>Identity:</b> ${parlayComboLadder(sample)?.identity}`,
    );

    const previousForce = process.env.FORCE_COLOR;
    const previousNo = process.env.NO_COLOR;
    process.env.FORCE_COLOR = "1";
    delete process.env.NO_COLOR;
    try {
      const colored = formatParlayTicketCard(sample, { env: {} });
      const bytes = rgbaColorBytes("#29b6f6");
      const r = bytes?.[0];
      const g = bytes?.[1];
      const b = bytes?.[2];
      const a = bytes?.[3];
      if (
        bytes === null ||
        r === undefined ||
        g === undefined ||
        b === undefined ||
        a === undefined
      ) {
        throw new Error("expected Internet rgba bytes");
      }
      expect(bytes.toHex()).toBe("29b6f6ff");
      expect(rgbaColorHex([r, g, b, a])).toBe("#29b6f6");
      expect(colored).toContain(`\u001b[38;2;41;182;246mInternet\u001b[39m`);
      expect(color("#ff0000", "css")).toBe("red");
      expect(color("rgb(255, 0, 0)", "css")).toBe("red");
      expect(color("#f00", "ansi-16m")).toBe("\u001b[38;2;255;0;0m");
      expect(color(0xff0000, "ansi-256")).toBe("\u001b[38;5;196m");
      expect(color({ r: 255, g: 0, b: 0 }, "number")).toBe(16711680);
      expect(color("hsl(0, 0%, 50%)", "{rgba}")).toStrictEqual({
        r: 128,
        g: 128,
        b: 128,
        a: 1,
      });
      expect(color("#29b6f6", "ansi-16m")).toBe("\u001b[38;2;41;182;246m");
      const inputs = [
        { r: 41, g: 182, b: 246, a: 1 },
        [41, 182, 246],
        [41, 182, 246, 255],
        "#29b6f6",
        "rgb(41, 182, 246)",
        0x29b6f6,
      ] as const;
      for (const input of inputs) {
        expect(rgbaColorHex(input)).toBe("#29b6f6");
        expect(rgbaColorBytes(input)?.toHex()).toBe("29b6f6ff");
      }
      expect(rgbaColorHex("not-a-color")).toBeNull();
      expect(rgbaColorBytes("not-a-color")).toBeNull();
      expect(colorNumber(0xff0000)).toBe(16711680);
      expect(colorRgb(0xff0000)).toStrictEqual({ r: 255, g: 0, b: 0 });
      expect(colorRgba(0xff0000)).toStrictEqual({ r: 255, g: 0, b: 0, a: 1 });
      expect(colorNumber("#29b6f6")).toBe(0x29b6f6);
      expect(colorRgb("#29b6f6")).toStrictEqual({ r: 41, g: 182, b: 246 });
      expect(colorRgba("#29b6f6")).toStrictEqual({
        r: 41,
        g: 182,
        b: 246,
        a: 1,
      });
      expect(color(0x29b6f6, "hex")).toBe("#29b6f6");
    } finally {
      if (previousForce === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = previousForce;
      if (previousNo === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = previousNo;
    }
  });

  test("the loom rows use the same field labels as the telegram card", () => {
    const sample = row({
      wagerType: "S",
      shortDesc: "S.Football #1101 Chiefs -2.25 -110 - buying .5 For 1st Half",
    });
    const html = formatTickerRowHtml(sample);
    const widget = tickerWidgetRows(sample);
    const labels = [...html.matchAll(/<b>([^<]+)<\/b>/gu)].map((match) =>
      (match[1] ?? "").replace(/:$/u, ""),
    );
    for (const [index, label] of labels.entries()) {
      if (index === 0) continue;
      if (/^Leg \d+$/u.test(label)) continue;
      if (label === "League") continue;
      if (/^ROT #/u.test(label)) continue;
      expect(isTickerFieldLabel(label)).toBe(true);
      expect(widget.some((row) => row.includes(`${label} ·`))).toBe(true);
    }
    const ladder = parlayComboLadder(sample);
    if (ladder === null) throw new Error("expected a ladder");
    expect(widget).toContain(`Identity · ${ladder.identity}`);
    expect(widget).toContain(`Shape · ${ladder.shape}`);
    expect(widget).toContain(`Pick shape · ${ladder.pickShape}`);
    expect(isTickerFieldLabel("Not a field")).toBe(false);
  });

  test("the loom card sample is the widget rows for the format-check spread", async () => {
    const sample = row({
      login: "FORMAT-CHECK",
      customerId: "FORMAT-CHECK",
      agentId: "TEST",
      agentLogin: "TEST",
      ticketWriter: "gslive",
      wagerNumber: "9000000000001",
      wagerType: "S",
      shortDesc: "S.Football #1101 Chiefs -2.25 -110 - buying .5 For 1st Half",
      insertedAt: "format check",
      amountWagered: 2330000,
      toWinAmount: 2118182,
      volumeAmount: 2330000,
    });
    const loom = await Bun.file(
      new URL("./f402_live_bet_card.loom", import.meta.url),
    ).text();
    const state = (name: string): string => {
      const match = new RegExp(`state ${name} = "([^"]*)"`).exec(loom);
      const value = match?.[1];
      if (value === undefined || value === "") {
        throw new Error(`loom state ${name} is missing`);
      }
      return value;
    };
    const rows = tickerWidgetRows(sample);
    let checked = 0;
    let lastOffset = -1;
    for (const widgetRow of rows) {
      if (widgetRow.startsWith("Risk ·")) {
        expect(widgetRow).toBe(
          `Risk · ${state("risk")} · To win · ${state("toWin")}`,
        );
        checked += 1;
        continue;
      }
      if (widgetRow.startsWith("FORMAT-CHECK")) {
        expect(widgetRow).toBe(
          `${state("account")} · #${state("wager")} · ${state("placed")}`,
        );
        checked += 1;
        continue;
      }
      const literal = JSON.stringify(widgetRow);
      const idx = loom.indexOf(literal, lastOffset + 1);
      expect(idx).toBeGreaterThan(lastOffset);
      lastOffset = idx;
      checked += 1;
    }
    expect(checked).toBe(rows.length);
    expect(checked).toBeGreaterThan(0);
  });

  test("a league in the event slot is Sub sport, and a hash is the rotation", () => {
    const league = parseShortDesc(
      "Basketball - NBA / Game / Spread / Lakers -5.5 -110",
    ).legs[0];
    if (league === undefined) throw new Error("expected a leg");
    expect(tickerLegFields(league)).toStrictEqual([
      { label: "Sport", value: "Basketball" },
      { label: "Sub sport", value: "NBA" },
      { label: "Period", value: "Game" },
      { label: "Market", value: "Spread" },
      { label: "Selection", value: "Lakers" },
      { label: "Line", value: "-5.5" },
      { label: "Price", value: "-110" },
      { label: "Decimal", value: "1.909" },
      { label: "Implied", value: "52.4%" },
    ]);
  });

  test("stays under Telegram's message budget on a long parlay", () => {
    const longLeg = "X".repeat(6000);
    const html = formatTickerRowHtml(row({ shortDesc: longLeg }));
    expect(html.length).toBeLessThanOrEqual(3800);
    expect(html).toContain("…");
    expect(html.endsWith("…")).toBe(true);
    expect(html).not.toContain("<blockquote");
  });

  test("a confirmed card names REBET or PASSED and drops the tap prompt", () => {
    const rebet = formatTickerRowHtml(row(), "rebet");
    const passed = formatTickerRowHtml(row(), "passed");
    expect(rebet).toContain("<b>Confirmed REBET</b>");
    expect(passed).toContain("<b>Confirmed PASSED</b>");
    expect(rebet).not.toContain("rebet or pass");
    expect(passed).not.toContain("rebet or pass");
    expect(rebet.indexOf("<b>Selection:</b> Lakers")).toBeLessThan(
      rebet.indexOf("<b>Confirmed REBET</b>"),
    );
    const timed = formatTickerRowHtml(row(), "passed", undefined, 134_000);
    expect(timed).toContain("<b>Confirmed PASSED</b> · Responded in 2m 14s");
    expect(
      timed.endsWith("<b>Confirmed PASSED</b> · Responded in 2m 14s"),
    ).toBe(true);
    expect(tickerConfirmationKeyboard("9101")).toEqual({
      inline_keyboard: [
        [{ text: "✅ Rebet", callback_data: "c:r:9101" }],
        [{ text: "❌ Pass", callback_data: "c:p:9101" }],
        [{ text: "📋 Copy #9101", copy_text: { text: "9101" } }],
      ],
    });
    expect(tickerConfirmationKeyboard("ABC")).toBeNull();
    expect(parseTickerConfirmationCallback("c:p:9101")).toEqual({
      wagerNumber: "9101",
      confirmation: "passed",
    });
    expect(parseTickerConfirmationCallback("c:r:nope")).toBeNull();
  });

  test("clipped cards stay tag-balanced at every clip boundary (audit reproduction)", () => {
    // Audit finding 1: clipping dropped the closing container tag, so every
    // over-budget card was rejected by Telegram and retried forever.
    for (let pad = 3400; pad <= 3950; pad += 1) {
      const html = formatTickerRowHtml(
        row({ shortDesc: `${"Y".repeat(pad)} & <b> ${"Z".repeat(400)}` }),
      );
      expect(html).not.toContain("<blockquote");
      expect(html.endsWith("…") || html.endsWith(">")).toBe(true);
      expect(
        isWellFormedHtml(html.endsWith("…") ? html.slice(0, -1) : html),
      ).toBe(true);
    }
  });

  test("clipping never severs an entity or tag (audit reproduction)", () => {
    // Audit finding 1: at pad=3551 the old fixed slice ended in a dangling "&amp",
    // which Telegram rejects — and the identical card would fail every retry.
    // Well-formedness is judged by the independent validator above, not by
    // re-running the implementation's own boundary regex.
    expect(isWellFormedHtml(formatTickerRowHtml(row()))).toBe(true);
    for (let pad = 3400; pad <= 3800; pad += 1) {
      const html = formatTickerRowHtml(
        row({ shortDesc: `${"Y".repeat(pad)} & <b>😀 ${"Z".repeat(400)}` }),
      );
      const body = html.endsWith("…") ? html.slice(0, -1) : html;
      expect(isWellFormedHtml(body)).toBe(true);
    }
  });

  test("clipTickerHtml leaves short text untouched and complete entities intact", () => {
    expect(clipTickerHtml("<b>x</b>")).toBe("<b>x</b>");
    const clipped = clipTickerHtml(`${"A".repeat(3795)}&amp; tail`, 3800);
    expect(clipped.endsWith("…")).toBe(true);
    expect(isWellFormedHtml(clipped.slice(0, -1))).toBe(true);
  });

  test("clipTickerHtml degenerate budgets: result never exceeds the budget", () => {
    expect(clipTickerHtml("hello", 0)).toBe("");
    expect(clipTickerHtml("hello", -5)).toBe("");
    expect(clipTickerHtml("hello", Number.NaN)).toBe("");
    expect(clipTickerHtml("hello", 1)).toBe("…");
    expect(clipTickerHtml("hi", 5)).toBe("hi");
    const fractional = clipTickerHtml("hello", 3.9);
    expect(fractional.length).toBeLessThanOrEqual(3);
    expect(fractional.endsWith("…")).toBe(true);
  });
});

describe("formatTickerRowRichMessage", () => {
  test("builds native heading, table, details, and date_time audit blocks", () => {
    const message = formatTickerRowRichMessage(row());
    expect(Object.keys(message)).toEqual(["blocks"]);
    const blocks = message.blocks;
    expect(blocks.length).toBeLessThanOrEqual(500);
    expect(blocks[0]).toEqual({
      type: "heading",
      size: 2,
      text: { type: "bold", text: "#WATCH01 · #9101" },
    });
    const table = blocks.find((block) => block.type === "table");
    expect(table).toEqual({
      type: "table",
      is_bordered: true,
      is_compact: true,
      cells: [
        [
          {
            text: { type: "bold", text: "Risk" },
            is_header: true,
            align: "left",
          },
          {
            text: { type: "bold", text: "To win" },
            is_header: true,
            align: "right",
          },
        ],
        [
          { text: "$3,500", align: "left" },
          { text: "$2,188", align: "right" },
        ],
      ],
    });
    const details = blocks.find((block) => block.type === "details");
    if (details?.type !== "details") throw new Error("expected details block");
    expect(details.summary).toEqual([
      { type: "bold", text: "Audit metadata" },
      " · AGENT01 · 14:32",
    ]);
    expect(details.is_open).toBeUndefined();
    const serialized = JSON.stringify(details.blocks);
    expect(serialized).toContain('"type":"date_time"');
    expect(serialized).toContain('"date_time_format":"wDT"');
    expect(serialized).toContain(
      `"unix_time":${Math.floor(Date.parse("2026-12-09T14:32:11") / 1000)}`,
    );
    expect(serialized).not.toContain('"offset"');
    expect(serialized).not.toContain('"length"');
    const footers = blocks.filter((block) => block.type === "footer");
    expect(footers.length).toBeGreaterThanOrEqual(2);
    const footerText = JSON.stringify(footers);
    expect(footerText).toContain("Channel:");
    expect(footerText).toContain("Internet");
    expect(footerText).toContain("Agent:");
    expect(footerText).toContain("AGENT01");
    expect(footerText).toContain("#WATCH01");
    expect(footerText).not.toContain("CUST9");
    expect(footerText).not.toContain("ROT #540, #12");
    expect(JSON.stringify(blocks)).not.toContain("<b>");
    expect(
      blocks.some(
        (block) =>
          block.type === "heading" &&
          block.size === 3 &&
          JSON.stringify(block.text).includes("Leg 1 · ROT #540"),
      ),
    ).toBe(true);
    expect(
      blocks.some(
        (block) =>
          block.type === "heading" &&
          block.size === 3 &&
          JSON.stringify(block.text).includes("Leg 2 · ROT #12"),
      ),
    ).toBe(true);
  });

  test("large Risk/To win values stay in the aligned 2x2 table", () => {
    const message = formatTickerRowRichMessage(
      row({ amountWagered: 110_000_000, toWinAmount: 100_000_000 }),
    );
    const table = message.blocks.find((block) => block.type === "table");
    if (table?.type !== "table") throw new Error("expected table block");
    expect(table.cells[1]).toEqual([
      { text: "$1,100,000", align: "left" },
      { text: "$1,000,000", align: "right" },
    ]);
  });

  test("reminder, confirmation status, and long cards stay valid rich blocks", () => {
    const reminder = formatTickerRowRichMessage(
      row({ login: "CCC88412", wagerNumber: "9101" }),
      {
        reminder: { attempt: 2, intervalMs: 60_000, waitingMs: 134_000 },
      },
    );
    expect(reminder.blocks[0]).toMatchObject({
      type: "heading",
      size: 3,
    });
    expect(JSON.stringify(reminder.blocks[0])).toContain(
      "UNACKNOWLEDGED · REMINDER 2",
    );
    expect(JSON.stringify(reminder.blocks[1])).toBe(
      JSON.stringify({
        type: "paragraph",
        text: { type: "code", text: "#CCC88412" },
      }),
    );
    expect(JSON.stringify(reminder.blocks[2])).toBe(
      JSON.stringify({
        type: "paragraph",
        text: "Wager #9101",
      }),
    );
    expect(JSON.stringify(reminder.blocks[3])).toBe(
      JSON.stringify({
        type: "paragraph",
        text: "No Rebet/Pass yet after 2m 14s.",
      }),
    );
    expect(JSON.stringify(reminder.blocks[4])).toBe(
      JSON.stringify({
        type: "paragraph",
        text: "Repeats every 60s until acknowledged.",
      }),
    );

    const confirmed = formatTickerRowRichMessage(row(), {
      confirmation: "rebet",
      respondedInMs: 134_000,
    });
    const status = confirmed.blocks.find(
      (block) =>
        block.type === "heading" &&
        JSON.stringify(block.text).includes("Confirmed REBET"),
    );
    expect(status).toBeDefined();
    const quote = confirmed.blocks.find(
      (block) => block.type === "expandable_blockquote",
    );
    if (quote?.type !== "expandable_blockquote") {
      throw new Error("expected expandable_blockquote block");
    }
    const quoteText = JSON.stringify(quote.blocks);
    expect(quoteText).toContain("Responded in 2m 14s");
    expect(quoteText).not.toContain("Confirmed REBET");

    const acknowledged = formatTickerRowRichMessage(
      row({ login: "CCC88412", wagerNumber: "9101" }),
      {
        reminder: {
          attempt: 2,
          intervalMs: 60_000,
          waitingMs: 134_000,
          acknowledged: true,
        },
      },
    );
    expect(JSON.stringify(acknowledged.blocks[0])).toContain(
      "REMINDER 2 · ACKNOWLEDGED",
    );
    expect(JSON.stringify(acknowledged.blocks[1])).toContain("CCC88412");
    expect(JSON.stringify(acknowledged.blocks[2])).toContain("#9101");
    expect(JSON.stringify(acknowledged.blocks[3])).toContain(
      "Response recorded after 2m 14s.",
    );

    const long = formatTickerRowRichMessage(
      row({ shortDesc: "X".repeat(6000) }),
    );
    expect(long.blocks.length).toBeLessThanOrEqual(500);
    expect(JSON.stringify(long).length).toBeLessThan(32_768);
  });

  test("emoji, accented, and CJK text keep date_time block-level (no UTF-16 offsets)", () => {
    const sample = row({
      wagerType: "M",
      shortDesc: "🏒 Montréal 東京 Canadiens",
    });
    const message = formatTickerRowRichMessage(sample);
    const serialized = JSON.stringify(message);
    expect(serialized).toContain("🏒 Montréal 東京 Canadiens");
    expect(serialized).toContain('"type":"date_time"');
    expect(serialized).not.toContain('"offset"');
    expect(serialized).not.toContain('"length"');
    const html = formatTickerRowHtml(sample);
    expect(html).toContain("🏒 Montréal 東京 Canadiens");
    expect(html).toContain("<tg-time unix=");
  });

  test("rich HTML fallback renders native rich tags from the same card", () => {
    const html = formatTickerRowRichHtml(
      row({
        wagerType: "S",
        shortDesc:
          "S.Football #1101 Chiefs -2.25 -110 - buying .5 For 1st Half",
      }),
      {
        confirmation: "rebet",
        respondedInMs: 134_000,
        nicknames: parseTickerNicknames(undefined),
      },
    );
    expect(html).toContain("<h2>#WATCH01 · #9101</h2>");
    expect(html).toContain("<h3>Confirmed REBET</h3>");
    expect(html).toContain(
      "<blockquote expandable>Responded in 2m 14s</blockquote>",
    );
    expect(html).toContain("<table bordered compact>");
    expect(html).toContain('<th align="left">Risk</th>');
    expect(html).toContain("$3,500");
    expect(html).toContain("$2,188");
    expect(html).toContain("<details><summary>");
    expect(html).toContain("<tg-time unix=");
    expect(html).toContain("<footer>");
    expect(html).toContain("<code>#WATCH01</code>");
    expect(html).not.toContain("is_open");
    expect(validateInputRichMessage({ html }).ok).toBe(true);
  });

  test("rich and HTML fallback preserve the same required fields", () => {
    const sample = row({
      wagerType: "S",
      shortDesc: "S.Football #1101 Chiefs -2.25 -110 - buying .5 For 1st Half",
    });
    const richText = JSON.stringify(
      formatTickerRowRichMessage(sample, {
        confirmation: "rebet",
        respondedInMs: 134_000,
      }),
    );
    const richHtml = formatTickerRowRichHtml(sample, {
      confirmation: "rebet",
      respondedInMs: 134_000,
    });
    const html = formatTickerRowHtml(sample, "rebet", undefined, 134_000);
    const required = [
      "Chiefs",
      "-2.25",
      "-110",
      "$3,500",
      "$2,188",
      "Risk",
      "To win",
      "Placed",
      "2026-12-09 14:32:11",
      "Channel",
      "Internet",
      "Agent",
      "AGENT01",
      "Confirmed REBET",
      "Responded in 2m 14s",
    ];
    for (const value of required) {
      expect(richText).toContain(value);
      expect(richHtml).toContain(value);
      expect(html).toContain(value);
    }
    expect(html).toContain("<tg-time unix=");
  });

  test("formatTickerRowRichHtml renders the rich HTML subset", () => {
    const richHtml = formatTickerRowRichHtml(row(), {
      nicknames: parseTickerNicknames(undefined),
    });
    expect(richHtml).toContain("<h2>#WATCH01 · #9101</h2>");
    expect(richHtml).toContain("<h3>Leg 1 · ROT #540</h3>");
    expect(richHtml).toContain("<h3>Leg 2 · ROT #12</h3>");
    expect(richHtml).toContain("<hr/>");
    expect(richHtml).toContain(
      '<table bordered compact><tr><th align="left">Risk</th><th align="right">To win</th></tr><tr><td align="left">$3,500</td><td align="right">$2,188</td></tr></table>',
    );
    expect(richHtml).toContain(
      "<details><summary><b>Audit metadata</b> · AGENT01 · 14:32</summary>",
    );
    expect(richHtml).toContain("<tg-time unix=");
    expect(richHtml).toContain(
      "<footer><b>Channel:</b> Internet · <b>Agent:</b> AGENT01</footer>",
    );
    expect(richHtml).toContain("<footer><code>#WATCH01</code></footer>");
    expect(validateInputRichMessage({ html: richHtml }).ok).toBe(true);

    const confirmed = formatTickerRowRichHtml(row(), {
      confirmation: "rebet",
      respondedInMs: 134_000,
    });
    expect(confirmed).toContain("<h3>Confirmed REBET</h3>");
    expect(confirmed).toContain(
      "<blockquote expandable>Responded in 2m 14s</blockquote>",
    );

    const reminder = formatTickerRowRichHtml(
      row({ login: "CCC88412", wagerNumber: "9101" }),
      {
        reminder: { attempt: 2, intervalMs: 60_000, waitingMs: 134_000 },
      },
    );
    expect(reminder).toContain("<h3>⏰ UNACKNOWLEDGED · REMINDER 2</h3>");
    expect(reminder).toContain("<p><code>#CCC88412</code></p>");
    expect(reminder).toContain("<p>Wager #9101</p>");
  });
});

describe("rich message preflight + drift guards", () => {
  test("validates block, byte, nesting, quote, and single-field limits", () => {
    const valid = validateInputRichMessage(formatTickerRowRichMessage(row()));
    expect(valid.ok).toBe(true);
    expect(valid.blockCount).toBeGreaterThan(0);
    expect(valid.maxDepth).toBeLessThanOrEqual(16);

    const huge: InputRichMessage = {
      blocks: [{ type: "paragraph", text: "x".repeat(33_000) }],
    };
    const hugeResult = validateInputRichMessage(huge);
    expect(hugeResult.ok).toBe(false);
    expect(hugeResult.errors.join(" ")).toContain("exceeds 32768");

    const many: InputRichMessage = {
      blocks: Array.from({ length: 501 }, () => ({ type: "divider" })),
    };
    expect(validateInputRichMessage(many).ok).toBe(false);

    let deep: readonly InputRichBlock[] = [{ type: "paragraph", text: "leaf" }];
    for (let i = 0; i < 17; i += 1) {
      deep = [{ type: "details", summary: `level ${i}`, blocks: deep }];
    }
    const deepResult = validateInputRichMessage({ blocks: deep });
    expect(deepResult.ok).toBe(false);
    expect(deepResult.errors.join(" ")).toContain("nesting");

    const nestedQuote: InputRichMessage = {
      blocks: [
        {
          type: "expandable_blockquote",
          blocks: [
            {
              type: "expandable_blockquote",
              blocks: [{ type: "paragraph", text: "nested" }],
            },
          ],
        },
      ],
    };
    expect(validateInputRichMessage(nestedQuote).errors.join(" ")).toContain(
      "cannot be nested",
    );

    expect(
      validateInputRichMessage({
        blocks: [{ type: "paragraph", text: "x" }],
        html: "<b>x</b>",
      }).ok,
    ).toBe(false);

    const manyLegs = Array.from(
      { length: 100 },
      (_, i) => `Football #${1101 + i} Team${i} -2.5 -110 - For Game`,
    ).join(" ");
    const oversizedCard = formatTickerRowRichMessage(
      row({ wagerType: "P", shortDesc: manyLegs }),
    );
    expect(oversizedCard.blocks.length).toBeGreaterThan(500);
    const oversizedResult = validateInputRichMessage(oversizedCard);
    expect(oversizedResult.ok).toBe(false);
    expect(oversizedResult.errors.join(" ")).toContain("limit 500");
  });

  test("classifies only rich-payload rejections, not benign edit errors", () => {
    expect(
      isRichPayloadRejection("Bad Request: can't parse rich message", 400),
    ).toBe(true);
    expect(
      isRichPayloadRejection("Bad Request: invalid rich_message", 400),
    ).toBe(true);
    expect(
      isRichPayloadRejection("Bad Request: unsupported rich block", 400),
    ).toBe(true);
    expect(isRichPayloadRejection("Not Found", 404)).toBe(false);
    expect(isRichPayloadRejection("HTTP 404")).toBe(false);
    expect(isTelegramMethodNotFound("Not Found", 404)).toBe(true);
    expect(isTelegramMethodNotFound("HTTP 404")).toBe(true);
    expect(isTelegramMethodNotFound("Bad Request: unknown method", 400)).toBe(
      true,
    );
    expect(isTelegramMethodNotFound("Bad Request: method not found", 400)).toBe(
      true,
    );
    expect(
      isTelegramMethodNotFound("Bad Request: message to edit not found", 404),
    ).toBe(false);
    expect(isTelegramMethodNotFound("Bad Request: chat not found", 400)).toBe(
      false,
    );
    expect(
      isTelegramMessageNotModified("Bad Request: message is not modified"),
    ).toBe(true);
    expect(isRichPayloadRejection("Bad Request: message is not modified")).toBe(
      false,
    );
    expect(
      isRichPayloadRejection("Bad Request: message to edit not found"),
    ).toBe(false);
    expect(isRichPayloadRejection("Bad Request: message can't be edited")).toBe(
      false,
    );
    expect(isRichPayloadRejection("Bad Request: chat not found")).toBe(false);
  });

  test("rich feature flag defaults on and allows quick HTML-only rollback", () => {
    expect(parseRichMessagesEnabled(undefined)).toBe(true);
    expect(parseRichMessagesEnabled("")).toBe(true);
    expect(parseRichMessagesEnabled("1")).toBe(true);
    expect(parseRichMessagesEnabled("0")).toBe(false);
    expect(parseRichMessagesEnabled("off")).toBe(false);
    expect(parseRichMessagesEnabled("FALSE")).toBe(false);
  });

  test("fallback log records once per dedupe key and counts events", () => {
    const log = new RichFallbackLog();
    const lines: string[] = [];
    expect(log.noteOnce("alert:772832902:v1", (line) => lines.push(line))).toBe(
      true,
    );
    expect(log.noteOnce("alert:772832902:v1", (line) => lines.push(line))).toBe(
      false,
    );
    expect(
      log.noteOnce("reminder:772832902:1:v1", (line) => lines.push(line)),
    ).toBe(true);
    expect(log.count).toBe(2);
    expect(lines).toEqual([
      "rich message rejected; using HTML fallback key=alert:772832902:v1",
      "rich message rejected; using HTML fallback key=reminder:772832902:1:v1",
    ]);
  });

  test("locally invalid rich payload falls back to HTML without calling sendRichMessage", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const result = await sendTickerTelegramMessage("<b>fallback</b>", {
      botToken: "TESTTOKEN",
      chatId: "123",
      richMessage: {
        blocks: [{ type: "paragraph", text: "x".repeat(33_000) }],
      },
      fallbackText: "<b>fallback</b>",
      fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >,
        });
        return Response.json({ ok: true, result: { message_id: 91 } });
      }) as unknown as typeof fetch,
    });
    expect(result).toEqual({
      ok: true,
      messageId: 91,
      richFallback: true,
    });
    expect(calls.map((call) => call.url.split("/").pop())).toEqual([
      "sendMessage",
    ]);
  });

  test("TickerRichCapability latches once, logs one key, and resets", () => {
    const capability = new TickerRichCapability();
    const logs: string[] = [];
    expect(capability.available).toBe(true);
    expect(
      capability.latchOff("sendRichMessage_method_not_found", (line) =>
        logs.push(line),
      ),
    ).toBe(true);
    expect(capability.available).toBe(false);
    expect(capability.latched).toBe(true);
    expect(capability.latchKey).toBe("sendRichMessage_method_not_found");
    expect(
      capability.latchOff("editMessageText_method_not_found", (line) =>
        logs.push(line),
      ),
    ).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("sendRichMessage_method_not_found");
    expect(logs[0]).not.toContain("TESTTOKEN");
    capability.reset();
    expect(capability.available).toBe(true);
    expect(capability.latched).toBe(false);
  });

  test.each([
    "Bad Request: can't parse rich message",
    "Bad Request: invalid rich_message",
    "Bad Request: unsupported rich block",
  ])(
    "400 rich rejection %j retries sendRichMessage with html",
    async (description) => {
      const calls: { url: string; body: Record<string, unknown> }[] = [];
      const rich = formatTickerRowRichMessage(row());
      const richHtml = formatTickerRowRichHtml(row());
      const fetchFn = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        calls.push({ url: String(input), body });
        const richMessage = body.rich_message as Record<string, unknown>;
        if (richMessage.blocks !== undefined) {
          return new Response(JSON.stringify({ ok: false, description }), {
            status: 400,
          });
        }
        return Response.json({ ok: true, result: { message_id: 92 } });
      }) as unknown as typeof fetch;
      const result = await sendTickerTelegramMessage("<b>legacy</b>", {
        botToken: "TESTTOKEN",
        chatId: "123",
        richMessage: rich,
        richHtml,
        fallbackText: "<b>legacy</b>",
        fetchFn,
      });
      expect(result).toEqual({
        ok: true,
        messageId: 92,
        richFallback: true,
      });
      expect(calls.map((call) => call.url.split("/").pop())).toEqual([
        "sendRichMessage",
        "sendRichMessage",
      ]);
      expect(calls[0]?.body.rich_message).toEqual(rich);
      expect(calls[1]?.body.rich_message).toEqual({ html: richHtml });
      expect(
        String((calls[1]?.body.rich_message as { html?: string }).html),
      ).toContain("<table bordered compact>");
    },
  );

  test("sendRichMessage method-not-found latches rich off and routes future sends to legacy HTML", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const logs: string[] = [];
    let richAttempts = 0;
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      calls.push({
        url,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      if (url.endsWith("/sendRichMessage")) {
        richAttempts += 1;
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 404,
            description: "Not Found",
          }),
          { status: 404 },
        );
      }
      return Response.json({ ok: true, result: { message_id: 93 } });
    }) as unknown as typeof fetch;
    const options = {
      botToken: "TESTTOKEN",
      chatId: "123",
      richMessage: formatTickerRowRichMessage(row()),
      richHtml: formatTickerRowRichHtml(row()),
      fallbackText: "<b>legacy</b>",
      fetchFn,
      log: (line: string) => logs.push(line),
    };
    const first = await sendTickerTelegramMessage("<b>legacy</b>", options);
    expect(first).toEqual({ ok: true, messageId: 93 });
    expect(calls.map((call) => call.url.split("/").pop())).toEqual([
      "sendRichMessage",
      "sendMessage",
    ]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("sendRichMessage_method_not_found");
    expect(tickerRichCapability.available).toBe(false);
    expect(tickerRichCapability.latched).toBe(true);

    calls.length = 0;
    const second = await sendTickerTelegramMessage("<b>legacy</b>", options);
    expect(second).toEqual({ ok: true, messageId: 93 });
    expect(calls.map((call) => call.url.split("/").pop())).toEqual([
      "sendMessage",
    ]);
    expect(richAttempts).toBe(1);
    expect(logs).toHaveLength(1);
  });

  test("429 on rich send does not trigger HTML fallback", async () => {
    const calls: string[] = [];
    const result = await sendTickerTelegramMessage("<b>fallback</b>", {
      botToken: "TESTTOKEN",
      chatId: "123",
      richMessage: formatTickerRowRichMessage(row()),
      richHtml: formatTickerRowRichHtml(row()),
      fallbackText: "<b>fallback</b>",
      fetchFn: (async (input: string | URL | Request) => {
        calls.push(String(input));
        return new Response(
          JSON.stringify({ ok: false, parameters: { retry_after: 4 } }),
          { status: 429 },
        );
      }) as unknown as typeof fetch,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.endsWith("/sendRichMessage")).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      error: "rate_limited",
      retryAfterSec: 4,
      failureClass: "rate_limited",
    });
  });
});

describe("ticker confirmation cards", () => {
  test("open cards round-trip and drop a bad file", () => {
    const cards = new Map([["9101", { messageId: 32, row: row() }]]);
    const again = parseOpenTickerCards(serializeOpenTickerCards(cards));
    expect(again.get("9101")?.messageId).toBe(32);
    expect(again.get("9101")?.row.login).toBe("WATCH01");
    expect(parseOpenTickerCards("not json").size).toBe(0);
  });

  test("a Rebet tap in the configured chat rewrites the card and clears it", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(input), body });
      const method = String(input).split("/").pop();
      if (method === "getUpdates") {
        return Response.json({
          ok: true,
          result: [
            {
              update_id: 4,
              callback_query: {
                id: "q1",
                data: "c:r:9101",
                message: { message_id: 32, chat: { id: 123 } },
              },
            },
          ],
        });
      }
      return Response.json({ ok: true, result: true });
    }) as unknown as typeof fetch;
    const cards = new Map([["9101", { messageId: 32, row: row() }]]);
    const applied = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      fetchFn,
    });
    expect(applied).toEqual({ offset: 5, confirmed: 1 });
    expect(cards.size).toBe(0);
    const edit = calls.find((call) => call.url.endsWith("/editMessageText"));
    const rich = JSON.stringify(edit?.body.rich_message);
    expect(rich).toContain("Confirmed REBET");
    expect(rich).toContain("Lakers");
    expect(rich).toContain("-5.5");
    expect(edit?.body.reply_markup).toEqual({ inline_keyboard: [] });
    const answer = calls.find((call) =>
      call.url.endsWith("/answerCallbackQuery"),
    );
    expect(answer?.body.text).toBe("Confirmed REBET");
  });

  test("a tap from another chat does not edit the card", async () => {
    const methods: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      methods.push(String(input).split("/").pop() ?? "");
      if (String(input).endsWith("/getUpdates")) {
        return Response.json({
          ok: true,
          result: [
            {
              update_id: 1,
              callback_query: {
                id: "q2",
                data: "c:p:9101",
                message: { message_id: 32, chat: { id: 999 } },
              },
            },
          ],
        });
      }
      return Response.json({ ok: true, result: true });
    }) as unknown as typeof fetch;
    const cards = new Map([["9101", { messageId: 32, row: row() }]]);
    const applied = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      fetchFn,
    });
    expect(applied.confirmed).toBe(0);
    expect(cards.size).toBe(1);
    expect(methods).not.toContain("editMessageText");
    expect(methods).toContain("answerCallbackQuery");
  });

  test("a confirmed reminder keeps its banner and edits one live message in place", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      calls.push({
        url,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      if (url.endsWith("/getUpdates")) {
        return Response.json({
          ok: true,
          result: [
            {
              update_id: 7,
              callback_query: {
                id: "q7",
                data: "c:r:9101",
                message: { message_id: 32, chat: { id: 123 } },
              },
            },
          ],
        });
      }
      return Response.json({ ok: true, result: true });
    }) as unknown as typeof fetch;
    const cards = new Map([
      [
        "9101",
        {
          messageId: 32,
          row: row({ login: "CCC88412" }),
          firstNotifiedAtMs: 1_000,
          lastNotifiedAtMs: 60_000,
          reminderCount: 1,
          reminderIntervalMs: 60_000,
        },
      ],
    ]);
    const applied = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      fetchFn,
      now: () => 61_000,
    });
    expect(applied).toEqual({ offset: 8, confirmed: 1 });
    expect(cards.size).toBe(0);
    expect(calls.some((call) => call.url.endsWith("/sendMessage"))).toBe(false);
    const edits = calls.filter((call) => call.url.endsWith("/editMessageText"));
    expect(edits).toHaveLength(1);
    expect(edits[0]?.body.message_id).toBe(32);
    const rich = JSON.stringify(edits[0]?.body.rich_message);
    expect(rich).toContain("REMINDER 1 · ACKNOWLEDGED");
    expect(rich).toContain("Confirmed REBET");
    expect(rich).toContain("Responded in 1m");
  });

  test.each([
    {
      name: "message is not modified is idempotent success",
      description:
        "Bad Request: message is not modified: specified new message content and reply markup are exactly the same",
      confirmed: 1,
    },
    {
      name: "message to edit not found does not fall back",
      description: "Bad Request: message to edit not found",
      confirmed: 0,
    },
    {
      name: "message can't be edited does not fall back",
      description: "Bad Request: message can't be edited",
      confirmed: 0,
    },
  ])("$name", async ({ description, confirmed }) => {
    const methods: string[] = [];
    const edits: Record<string, unknown>[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      methods.push(url.split("/").pop() ?? "");
      if (url.endsWith("/getUpdates")) {
        return Response.json({
          ok: true,
          result: [
            {
              update_id: 4,
              callback_query: {
                id: "q1",
                data: "c:r:9101",
                message: { message_id: 32, chat: { id: 123 } },
              },
            },
          ],
        });
      }
      if (url.endsWith("/editMessageText")) {
        edits.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response(JSON.stringify({ ok: false, description }), {
          status: 400,
        });
      }
      return Response.json({ ok: true, result: true });
    }) as unknown as typeof fetch;
    const cards = new Map([["9101", { messageId: 32, row: row() }]]);
    const applied = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      fetchFn,
    });
    expect(applied.confirmed).toBe(confirmed);
    expect(edits).toHaveLength(1);
    expect(methods.filter((m) => m === "editMessageText")).toHaveLength(1);
    expect(cards.size).toBe(confirmed === 1 ? 0 : 1);
  });

  test("editMessageText method-not-found latches rich off and falls back to legacy text", async () => {
    const edits: Record<string, unknown>[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/getUpdates")) {
        return Response.json({
          ok: true,
          result: [
            {
              update_id: 4,
              callback_query: {
                id: "q1",
                data: "c:r:9101",
                message: { message_id: 32, chat: { id: 123 } },
              },
            },
          ],
        });
      }
      if (url.endsWith("/editMessageText")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        edits.push(body);
        if (body.rich_message !== undefined) {
          return Response.json(
            { ok: false, description: "Not Found" },
            { status: 404 },
          );
        }
        return Response.json({ ok: true, result: true });
      }
      return Response.json({ ok: true, result: true });
    }) as unknown as typeof fetch;
    const cards = new Map([["9101", { messageId: 32, row: row() }]]);
    const applied = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      fetchFn,
      log: () => {},
    });
    expect(applied.confirmed).toBe(1);
    expect(cards.size).toBe(0);
    expect(edits).toHaveLength(2);
    expect(edits[0]?.rich_message).toBeDefined();
    expect(edits[1]?.parse_mode).toBe("HTML");
    expect(edits[1]?.message_id).toBe(32);
    expect(tickerRichCapability.latched).toBe(true);
    expect(tickerRichCapability.latchKey).toBe(
      "editMessageText_method_not_found",
    );
  });

  test("a content-invalid rich edit falls back to HTML in place and keeps its banner", async () => {
    const edits: Record<string, unknown>[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/getUpdates")) {
        return Response.json({
          ok: true,
          result: [
            {
              update_id: 4,
              callback_query: {
                id: "q1",
                data: "c:p:9101",
                message: { message_id: 32, chat: { id: 123 } },
              },
            },
          ],
        });
      }
      if (url.endsWith("/editMessageText")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        edits.push(body);
        const rich =
          typeof body.rich_message === "object" && body.rich_message !== null
            ? (body.rich_message as Record<string, unknown>)
            : null;
        if (rich?.blocks !== undefined) {
          return new Response(
            JSON.stringify({
              ok: false,
              description: "Bad Request: can't parse rich message",
            }),
            { status: 400 },
          );
        }
        return Response.json({ ok: true, result: true });
      }
      return Response.json({ ok: true, result: true });
    }) as unknown as typeof fetch;
    const cards = new Map([
      [
        "9101",
        {
          messageId: 32,
          row: row({ login: "CCC88412" }),
          firstNotifiedAtMs: 1_000,
          lastNotifiedAtMs: 60_000,
          reminderCount: 1,
          reminderIntervalMs: 60_000,
        },
      ],
    ]);
    const applied = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      fetchFn,
      now: () => 61_000,
    });
    expect(applied.confirmed).toBe(1);
    expect(cards.size).toBe(0);
    expect(edits).toHaveLength(2);
    expect(edits[0]?.message_id).toBe(32);
    expect(edits[0]?.rich_message).toBeDefined();
    expect(edits[1]?.message_id).toBe(32);
    expect(edits[1]?.parse_mode).toBeUndefined();
    const richHtml = (edits[1]?.rich_message as Record<string, unknown>)?.html;
    expect(typeof richHtml).toBe("string");
    expect(String(richHtml)).toContain("REMINDER 1 · ACKNOWLEDGED");
    expect(String(richHtml)).toContain("Confirmed PASSED");
    expect(String(richHtml)).toContain("Responded in 1m");
    expect(String(richHtml)).toContain("<tg-time unix=");
  });
});

describe("desk confirm intents + confirmed ledger", () => {
  function confirmedEntry(
    overrides: Partial<ConfirmedTickerCard> = {},
  ): ConfirmedTickerCard {
    return {
      messageId: 32,
      decision: "rebet",
      confirmedAt: "2026-12-13T10:00:00.000Z",
      source: "desk",
      row: row(),
      ...overrides,
    };
  }

  function tapFetch(calls: { url: string; body: Record<string, unknown> }[]) {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      calls.push({ url: String(input), body });
      if (String(input).endsWith("/getUpdates")) {
        return Response.json({
          ok: true,
          result: [
            {
              update_id: 4,
              callback_query: {
                id: "q1",
                data: "c:r:9101",
                message: { message_id: 32, chat: { id: 123 } },
              },
            },
          ],
        });
      }
      return Response.json({ ok: true, result: true });
    }) as unknown as typeof fetch;
  }

  test("confirmed cards round-trip and drop invalid entries", () => {
    const cards = new Map<string, ConfirmedTickerCard>([
      ["9101", confirmedEntry()],
    ]);
    const again = parseConfirmedTickerCards(
      serializeConfirmedTickerCards(cards),
    );
    expect(again.get("9101")).toEqual(confirmedEntry());

    const raw = JSON.stringify({
      "9101": confirmedEntry(),
      "9102": { ...confirmedEntry(), decision: "maybe" },
      "9103": { ...confirmedEntry(), source: "elsewhere" },
      "9104": { ...confirmedEntry(), messageId: 1.5 },
      "9105": { ...confirmedEntry(), messageId: "32" },
      "9106": { ...confirmedEntry(), row: { login: "WATCH01" } },
      "9107": { ...confirmedEntry(), row: null },
      abc: confirmedEntry(),
    });
    const parsed = parseConfirmedTickerCards(raw);
    expect([...parsed.keys()]).toEqual(["9101"]);
    expect(parseConfirmedTickerCards("not json").size).toBe(0);

    const invalidMap = new Map<string, ConfirmedTickerCard>([
      ["9101", confirmedEntry()],
      [
        "9102",
        {
          ...confirmedEntry(),
          decision: "maybe",
        } as unknown as ConfirmedTickerCard,
      ],
      ["9103", { ...confirmedEntry(), messageId: Number.NaN }],
    ]);
    expect([
      ...parseConfirmedTickerCards(
        serializeConfirmedTickerCards(invalidMap),
      ).keys(),
    ]).toEqual(["9101"]);
  });

  test("serializeConfirmedTickerCards keeps only the newest 500", () => {
    const cards = new Map<string, ConfirmedTickerCard>();
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    for (let i = 0; i < 505; i += 1) {
      const wagerNumber = String(1000 + i);
      cards.set(wagerNumber, {
        messageId: 1000 + i,
        decision: i % 2 === 0 ? "rebet" : "passed",
        confirmedAt: new Date(base + i * 1000).toISOString(),
        source: "desk",
        row: row({ wagerNumber }),
      });
    }
    const parsed = parseConfirmedTickerCards(
      serializeConfirmedTickerCards(cards),
    );
    expect(parsed.size).toBe(500);
    expect(parsed.has("1504")).toBe(true);
    expect(parsed.has("1005")).toBe(true);
    expect(parsed.has("1004")).toBe(false);
    expect(parsed.has("1000")).toBe(false);
  });

  test("confirm intents round-trip and drop invalid entries", () => {
    const intents = new Map([
      [
        "9101",
        {
          decision: "passed" as const,
          requestedAt: "2026-12-13T10:00:00.000Z",
        },
      ],
    ]);
    expect(parseConfirmIntents(serializeConfirmIntents(intents))).toEqual(
      intents,
    );
    const parsed = parseConfirmIntents(
      JSON.stringify({
        "9101": { decision: "rebet", requestedAt: "2026-12-13T10:00:00.000Z" },
        "9102": { decision: "maybe", requestedAt: "2026-12-13T10:00:00.000Z" },
        "9103": { decision: "rebet", requestedAt: 42 },
        "9104": { decision: "rebet" },
        abc: { decision: "rebet", requestedAt: "2026-12-13T10:00:00.000Z" },
      }),
    );
    expect([...parsed.entries()]).toEqual([
      ["9101", { decision: "rebet", requestedAt: "2026-12-13T10:00:00.000Z" }],
    ]);
    expect(parseConfirmIntents("nope").size).toBe(0);
  });

  function editFetch(
    calls: { url: string; body: Record<string, unknown> }[],
    editOk: boolean,
  ) {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      calls.push({ url: String(input), body });
      return Response.json(
        editOk
          ? { ok: true, result: true }
          : { ok: false, description: "edit failed" },
      );
    }) as unknown as typeof fetch;
  }

  const intentNow = () => new Date("2026-12-13T12:00:00.000Z");

  test("applyTickerConfirmIntents applies a desk intent and edits the card", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const cards = new Map([["9101", { messageId: 32, row: row() }]]);
    const confirmed = new Map<string, ConfirmedTickerCard>();
    const intents = new Map([
      [
        "9101",
        { decision: "rebet" as const, requestedAt: "2026-12-13T11:00:00.000Z" },
      ],
    ]);
    const result = await applyTickerConfirmIntents({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      confirmed,
      intents,
      fetchFn: editFetch(calls, true),
      now: intentNow,
    });
    expect(result).toEqual({ applied: 1, dropped: 0, failed: 0 });
    expect(cards.size).toBe(0);
    expect(intents.size).toBe(0);
    expect(confirmed.get("9101")).toEqual({
      messageId: 32,
      decision: "rebet",
      confirmedAt: "2026-12-13T12:00:00.000Z",
      source: "desk",
      row: row(),
    });
    const edits = calls.filter((call) => call.url.endsWith("/editMessageText"));
    expect(edits).toHaveLength(1);
    expect(JSON.stringify(edits[0]?.body.rich_message)).toContain(
      "Confirmed REBET",
    );
    expect(edits[0]?.body.reply_markup).toEqual({ inline_keyboard: [] });
    expect(edits[0]?.body.chat_id).toBe("123");
    expect(edits[0]?.body.message_id).toBe(32);
  });

  test("applyTickerConfirmIntents records and renders the desk response time", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const cards = new Map([
      [
        "9101",
        {
          messageId: 32,
          row: row(),
          firstNotifiedAtMs: 1_000,
        },
      ],
    ]);
    const confirmed = new Map<string, ConfirmedTickerCard>();
    const intents = new Map([
      [
        "9101",
        {
          decision: "passed" as const,
          requestedAt: "2026-12-13T11:00:00.000Z",
        },
      ],
    ]);
    const result = await applyTickerConfirmIntents({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      confirmed,
      intents,
      fetchFn: editFetch(calls, true),
      now: () => new Date(61_000),
    });
    expect(result).toEqual({ applied: 1, dropped: 0, failed: 0 });
    expect(confirmed.get("9101")).toEqual({
      messageId: 32,
      decision: "passed",
      confirmedAt: new Date(61_000).toISOString(),
      source: "desk",
      row: row(),
      firstNotifiedAtMs: 1_000,
      respondedInMs: 60_000,
    });
    const edit = calls.find((call) => call.url.endsWith("/editMessageText"));
    const rich = JSON.stringify(edit?.body.rich_message);
    expect(rich).toContain("Confirmed PASSED");
    expect(rich).toContain("Responded in 1m");
  });

  test("applyTickerConfirmIntents drops already-confirmed and missing cards without editing", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = editFetch(calls, true);
    const cards = new Map([["9101", { messageId: 32, row: row() }]]);
    const existing = confirmedEntry({ decision: "passed", source: "telegram" });
    const confirmed = new Map<string, ConfirmedTickerCard>([
      ["9101", existing],
    ]);
    const intents = new Map([
      [
        "9101",
        { decision: "rebet" as const, requestedAt: "2026-12-13T11:00:00.000Z" },
      ],
      [
        "9999",
        { decision: "rebet" as const, requestedAt: "2026-12-13T11:00:00.000Z" },
      ],
    ]);
    const result = await applyTickerConfirmIntents({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      confirmed,
      intents,
      fetchFn,
      now: intentNow,
    });
    expect(result).toEqual({ applied: 0, dropped: 2, failed: 0 });
    expect(intents.size).toBe(0);
    expect(cards.size).toBe(1);
    expect(confirmed.get("9101")).toEqual(existing);
    expect(calls).toEqual([]);
  });

  test("applyTickerConfirmIntents keeps the intent when the edit fails", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const cards = new Map([["9101", { messageId: 32, row: row() }]]);
    const confirmed = new Map<string, ConfirmedTickerCard>();
    const intents = new Map([
      [
        "9101",
        {
          decision: "passed" as const,
          requestedAt: "2026-12-13T11:00:00.000Z",
        },
      ],
    ]);
    const result = await applyTickerConfirmIntents({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      confirmed,
      intents,
      fetchFn: editFetch(calls, false),
      now: intentNow,
    });
    expect(result).toEqual({ applied: 0, dropped: 0, failed: 1 });
    expect(intents.has("9101")).toBe(true);
    expect(cards.size).toBe(1);
    expect(confirmed.size).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.endsWith("/editMessageText")).toBe(true);
    expect(calls[0]?.body.rich_message).toBeDefined();
  });

  test("a permanently failing intent is dropped after bounded retries, and success resets the counter", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const cards = new Map([["9101", { messageId: 32, row: row() }]]);
    const confirmed = new Map<string, ConfirmedTickerCard>();
    const intents = new Map([
      [
        "9101",
        {
          decision: "passed" as const,
          requestedAt: "2026-12-13T11:00:00.000Z",
        },
      ],
    ]);
    const failures = new Map<string, number>();
    const failing = {
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      confirmed,
      intents,
      intentFailures: failures,
      fetchFn: editFetch(calls, false),
      now: intentNow,
    };
    // Attempts 1-2: kept, counter climbs.
    expect(await applyTickerConfirmIntents(failing)).toEqual({
      applied: 0,
      dropped: 0,
      failed: 1,
    });
    expect(intents.has("9101")).toBe(true);
    expect(await applyTickerConfirmIntents(failing)).toEqual({
      applied: 0,
      dropped: 0,
      failed: 1,
    });
    expect(intents.has("9101")).toBe(true);
    // Attempt 3 (cap): dropped terminally, counter cleared.
    expect(await applyTickerConfirmIntents(failing)).toEqual({
      applied: 0,
      dropped: 1,
      failed: 0,
    });
    expect(intents.has("9101")).toBe(false);
    expect(failures.size).toBe(0);
    expect(cards.size).toBe(1);
    expect(confirmed.size).toBe(0);

    // Success clears a partially accumulated counter.
    const cards2 = new Map([["9101", { messageId: 32, row: row() }]]);
    const confirmed2 = new Map<string, ConfirmedTickerCard>();
    const intents2 = new Map([
      [
        "9101",
        {
          decision: "rebet" as const,
          requestedAt: "2026-12-13T11:00:00.000Z",
        },
      ],
    ]);
    const failures2 = new Map<string, number>([["9101", 2]]);
    const recovered = await applyTickerConfirmIntents({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards: cards2,
      confirmed: confirmed2,
      intents: intents2,
      intentFailures: failures2,
      fetchFn: editFetch(calls, true),
      now: intentNow,
    });
    expect(recovered).toEqual({ applied: 1, dropped: 0, failed: 0 });
    expect(failures2.size).toBe(0);
  });

  test("rate-limit and transport failures do not count toward the intent drop cap", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const cards = new Map([["9101", { messageId: 32, row: row() }]]);
    const confirmed = new Map<string, ConfirmedTickerCard>();
    const intents = new Map([
      [
        "9101",
        {
          decision: "passed" as const,
          requestedAt: "2026-12-13T11:00:00.000Z",
        },
      ],
    ]);
    const failures = new Map<string, number>();
    const base = {
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      confirmed,
      intents,
      intentFailures: failures,
      now: intentNow,
    };
    const rateLimited = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          parameters: { retry_after: 7 },
        }),
        { status: 429 },
      );
    }) as unknown as typeof fetch;
    const throwing = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    // Branch: 429 twice — kept, counter untouched.
    for (let i = 0; i < 2; i++) {
      expect(
        await applyTickerConfirmIntents({ ...base, fetchFn: rateLimited }),
      ).toEqual({
        applied: 0,
        dropped: 0,
        failed: 1,
      });
    }
    expect(intents.has("9101")).toBe(true);
    expect(failures.size).toBe(0);
    // Branch: transport throw — kept, counter untouched.
    expect(
      await applyTickerConfirmIntents({ ...base, fetchFn: throwing }),
    ).toEqual({
      applied: 0,
      dropped: 0,
      failed: 1,
    });
    expect(intents.has("9101")).toBe(true);
    expect(failures.size).toBe(0);
    // Branch: content failures still cap-drop on the third.
    const content = { ...base, fetchFn: editFetch(calls, false) };
    expect(await applyTickerConfirmIntents(content)).toEqual({
      applied: 0,
      dropped: 0,
      failed: 1,
    });
    expect(await applyTickerConfirmIntents(content)).toEqual({
      applied: 0,
      dropped: 0,
      failed: 1,
    });
    expect(await applyTickerConfirmIntents(content)).toEqual({
      applied: 0,
      dropped: 1,
      failed: 0,
    });
    expect(intents.has("9101")).toBe(false);
  });

  test("mergeConfirmIntents keeps a re-posted intent but excludes the applied/dropped original", () => {
    const intent = (decision: "rebet" | "passed", requestedAt: string) => ({
      decision,
      requestedAt,
    });
    // Branch: re-post (newer requestedAt) after cap-drop survives the merge.
    const reposted = mergeConfirmIntents(
      new Map([["9101", intent("passed", "2026-12-13T11:00:00.000Z")]]),
      new Map([["9101", intent("rebet", "2026-12-13T12:00:00.000Z")]]),
      new Map(),
    );
    expect(reposted.get("9101")).toEqual(
      intent("rebet", "2026-12-13T12:00:00.000Z"),
    );
    // Branch: same requestedAt as snapshot (not a re-post) stays excluded.
    const applied = mergeConfirmIntents(
      new Map([["9101", intent("passed", "2026-12-13T11:00:00.000Z")]]),
      new Map([["9101", intent("passed", "2026-12-13T11:00:00.000Z")]]),
      new Map(),
    );
    expect(applied.has("9101")).toBe(false);
    // Branch: failed intent still in current but missing from fresh is restored.
    const restored = mergeConfirmIntents(
      new Map([["9101", intent("passed", "2026-12-13T11:00:00.000Z")]]),
      new Map(),
      new Map([["9101", intent("passed", "2026-12-13T11:00:00.000Z")]]),
    );
    expect(restored.get("9101")).toEqual(
      intent("passed", "2026-12-13T11:00:00.000Z"),
    );
    // Branch: fresh-only wager (never in snapshot) is kept.
    const freshOnly = mergeConfirmIntents(
      new Map(),
      new Map([["9102", intent("rebet", "2026-12-13T12:00:00.000Z")]]),
      new Map(),
    );
    expect(freshOnly.get("9102")).toEqual(
      intent("rebet", "2026-12-13T12:00:00.000Z"),
    );
  });

  test("applyTickerConfirmIntents with invalid token or chat returns zeros and touches nothing", async () => {
    for (const bad of [
      { botToken: "", chatId: "123" },
      { botToken: "TESTTOKEN", chatId: "not-a-chat" },
    ]) {
      const calls: { url: string; body: Record<string, unknown> }[] = [];
      const cards = new Map([["9101", { messageId: 32, row: row() }]]);
      const confirmed = new Map<string, ConfirmedTickerCard>();
      const intents = new Map([
        [
          "9101",
          {
            decision: "rebet" as const,
            requestedAt: "2026-12-13T11:00:00.000Z",
          },
        ],
      ]);
      const result = await applyTickerConfirmIntents({
        botToken: bad.botToken,
        chatId: bad.chatId,
        cards,
        confirmed,
        intents,
        fetchFn: editFetch(calls, true),
        now: intentNow,
      });
      expect(result).toEqual({ applied: 0, dropped: 0, failed: 0 });
      expect(cards.size).toBe(1);
      expect(confirmed.size).toBe(0);
      expect(intents.size).toBe(1);
      expect(calls).toEqual([]);
    }
  });

  test("applyTickerConfirmations calls onConfirmed once, and a throwing hook does not break it", async () => {
    const seen: {
      wagerNumber: string;
      messageId: number;
      decision: string;
      rowLogin: string;
    }[] = [];
    const cards = new Map([["9101", { messageId: 32, row: row() }]]);
    const applied = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards,
      fetchFn: tapFetch([]),
      onConfirmed: (entry) => {
        seen.push({
          wagerNumber: entry.wagerNumber,
          messageId: entry.messageId,
          decision: entry.decision,
          rowLogin: entry.row.login,
        });
      },
    });
    expect(applied).toEqual({ offset: 5, confirmed: 1 });
    expect(cards.size).toBe(0);
    expect(seen).toEqual([
      {
        wagerNumber: "9101",
        messageId: 32,
        decision: "rebet",
        rowLogin: "WATCH01",
      },
    ]);

    const cards2 = new Map([["9101", { messageId: 32, row: row() }]]);
    const applied2 = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards: cards2,
      fetchFn: tapFetch([]),
      onConfirmed: async () => {
        throw new Error("hook exploded");
      },
    });
    expect(applied2).toEqual({ offset: 5, confirmed: 1 });
    expect(cards2.size).toBe(0);

    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const responses: {
      confirmedAtMs: number;
      firstNotifiedAtMs?: number;
      respondedInMs: number | null;
    }[] = [];
    const cards3 = new Map([
      [
        "9101",
        {
          messageId: 32,
          row: row(),
          firstNotifiedAtMs: 1_000,
        },
      ],
    ]);
    const applied3 = await applyTickerConfirmations({
      botToken: "TESTTOKEN",
      chatId: "123",
      cards: cards3,
      fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >,
        });
        if (String(input).endsWith("/getUpdates")) {
          return Response.json({
            ok: true,
            result: [
              {
                update_id: 4,
                callback_query: {
                  id: "q1",
                  data: "c:r:9101",
                  message: { message_id: 32, chat: { id: 123 } },
                },
              },
            ],
          });
        }
        return Response.json({ ok: true, result: true });
      }) as unknown as typeof fetch,
      now: () => 134_000,
      onConfirmed: (entry) => {
        responses.push({
          confirmedAtMs: entry.confirmedAtMs,
          ...(entry.firstNotifiedAtMs === undefined
            ? {}
            : { firstNotifiedAtMs: entry.firstNotifiedAtMs }),
          respondedInMs: entry.respondedInMs,
        });
      },
    });
    expect(applied3).toEqual({ offset: 5, confirmed: 1 });
    const edit = calls.find((call) => call.url.endsWith("/editMessageText"));
    const rich = JSON.stringify(edit?.body.rich_message);
    expect(rich).toContain("Confirmed REBET");
    expect(rich).toContain("Responded in 2m 13s");
    expect(responses).toEqual([
      {
        confirmedAtMs: 134_000,
        firstNotifiedAtMs: 1_000,
        respondedInMs: 133_000,
      },
    ]);
  });
});

describe("chat id + session backoff guards", () => {
  test("only numeric Telegram chat ids are valid", () => {
    expect(isValidTelegramChatId("123456789")).toBe(true);
    expect(isValidTelegramChatId("-1001234567890")).toBe(true);
    expect(isValidTelegramChatId(" 42 ")).toBe(true);
    expect(isValidTelegramChatId("@somechannel")).toBe(false);
    expect(isValidTelegramChatId("12a3")).toBe(false);
    expect(isValidTelegramChatId("")).toBe(false);
  });

  test("session refresh backoff grows exponentially and caps at 30 minutes", () => {
    expect(sessionRefreshBackoffMs(0)).toBe(0);
    expect(sessionRefreshBackoffMs(-1)).toBe(0);
    expect(sessionRefreshBackoffMs(1)).toBe(30_000);
    expect(sessionRefreshBackoffMs(2)).toBe(60_000);
    expect(sessionRefreshBackoffMs(3)).toBe(120_000);
    expect(sessionRefreshBackoffMs(100)).toBe(1_800_000);
  });
});

describe("WatchedTickerTracker", () => {
  test("matches logins case-insensitively and skips sentinel channels", () => {
    const tracker = new WatchedTickerTracker(["watch01"]);
    const rows = [
      row(),
      row({ login: "OTHER9", wagerNumber: "9102" }),
      row({ wagerNumber: "9103", ticketWriter: "ALERT" }),
      row({ wagerNumber: "9104", ticketWriter: "BLOCKED" }),
    ];
    expect(tracker.watchedRows(rows).map((r) => r.wagerNumber)).toEqual([
      "9101",
    ]);
  });

  test("first drain is a silent baseline; later drains report only new rows", () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    expect(tracker.newWatchedRows([row()])).toEqual([]);
    expect(tracker.seenCount).toBe(1);
    expect(tracker.newWatchedRows([row()])).toEqual([]);
    const fresh = row({ wagerNumber: "9200" });
    expect(tracker.newWatchedRows([row(), fresh])).toEqual([fresh]);
  });

  test("publishBaseline returns the first drain's watched rows", () => {
    const tracker = new WatchedTickerTracker(["WATCH01"], {
      publishBaseline: true,
    });
    expect(tracker.newWatchedRows([row()]).map((r) => r.wagerNumber)).toEqual([
      "9101",
    ]);
  });

  test("watchedRowKey distinguishes channels for the same wager", () => {
    expect(watchedRowKey(row())).not.toBe(
      watchedRowKey(row({ ticketWriter: "ALERT" })),
    );
  });
});

describe("pollWatchedTickerOnce sender faults", () => {
  test("a throwing sender is a transport fault: batch stops, row retries next poll", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    const attempted: string[] = [];
    let shouldThrow = true;
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      attempted.push(r.wagerNumber);
      if (shouldThrow) throw new Error("sender exploded");
      return { ok: true };
    };
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([
        row({ wagerNumber: "9102" }),
        row({ wagerNumber: "9103" }),
      ]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      expect(outcome.error).toBe("sender exploded");
      expect(outcome.failedWagerNumber).toBe("9102");
      expect(outcome.sent).toBe(0);
    }
    // Transport-class: the second row was never attempted.
    expect(attempted).toEqual(["9102"]);

    shouldThrow = false;
    const retry = await pollWatchedTickerOnce({
      probe: probeReturning([
        row({ wagerNumber: "9102" }),
        row({ wagerNumber: "9103" }),
      ]),
      tracker,
      watermark: outcome.watermark,
      send,
    });
    expect(retry.status).toBe("sent");
    expect(attempted).toEqual(["9102", "9102", "9103"]);
  });

  test("credential-shaped sender errors are scrubbed before surfacing", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([row({ wagerNumber: "9105" })]),
      tracker,
      watermark: 9101,
      send: async () => {
        throw new Error(
          "POST https://api.telegram.org/bot123456:SECRETTOKEN/sendMessage failed Authorization: Bearer abcdefghij session=xyz98765",
        );
      },
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      expect(outcome.error).not.toContain("SECRETTOKEN");
      expect(outcome.error).not.toContain("abcdefghij");
      expect(outcome.error).not.toContain("xyz98765");
    }
  });

  test("a non-Error throw from the sender is stringified, not propagated", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([row({ wagerNumber: "9104" })]),
      tracker,
      watermark: 9101,
      send: async () => {
        throw "plain string failure";
      },
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      expect(outcome.error).toBe("plain string failure");
    }
  });
});

describe("pollWatchedTickerOnce malformed-wager handoff (cross-seam)", () => {
  test("non-numeric wagerNumber alerts once, then commits without freezing", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    const sent: string[] = [];
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      sent.push(r.wagerNumber);
      return { ok: true };
    };
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send,
    });
    const bad = row({ wagerNumber: "ABC123" });
    const first = await pollWatchedTickerOnce({
      probe: probeReturning([bad]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(first.status).toBe("sent");
    expect(sent).toEqual(["ABC123"]);
    const second = await pollWatchedTickerOnce({
      probe: probeReturning([bad]),
      tracker,
      watermark: first.watermark,
      send,
    });
    expect(second.status).toBe("noop");
    expect(sent).toEqual(["ABC123"]);
  });

  test("overflow wagerNumber alerts once, then commits without freezing", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    const sent: string[] = [];
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      sent.push(r.wagerNumber);
      return { ok: true };
    };
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send,
    });
    const big = row({ wagerNumber: "9999999999" });
    const first = await pollWatchedTickerOnce({
      probe: probeReturning([big]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(first.status).toBe("sent");
    expect(sent).toEqual(["9999999999"]);
    const second = await pollWatchedTickerOnce({
      probe: probeReturning([big]),
      tracker,
      watermark: first.watermark,
      send,
    });
    expect(second.status).toBe("noop");
    expect(sent).toEqual(["9999999999"]);
  });

  test("mixed page: valid rows alert, watermark advances, malformed does not re-alert", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    const sent: string[] = [];
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      sent.push(r.wagerNumber);
      return { ok: true };
    };
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send,
    });
    const bad = row({ wagerNumber: "XYZ9" });
    const good = row({ wagerNumber: "9200" });
    const first = await pollWatchedTickerOnce({
      probe: probeReturning([bad, good]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(first.status).toBe("sent");
    expect(first.watermark).toBe(9200);
    expect(sent).toEqual(expect.arrayContaining(["XYZ9", "9200"]));
    const second = await pollWatchedTickerOnce({
      probe: probeReturning([bad, good]),
      tracker,
      watermark: first.watermark,
      send,
    });
    expect(second.status).toBe("noop");
    expect(sent.filter((w) => w === "XYZ9")).toHaveLength(1);
  });
});

describe("pollWatchedTickerOnce", () => {
  test("sends only new watched rows after the baseline, committing each on success", async () => {
    const sent: string[] = [];
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      sent.push(r.wagerNumber);
      return { ok: true, messageId: 1 };
    };
    const tracker = new WatchedTickerTracker(["WATCH01"]);

    const baseline = await pollWatchedTickerOnce({
      probe: probeReturning([
        row(),
        row({ login: "OTHER9", wagerNumber: "1" }),
      ]),
      tracker,
      send,
    });
    expect(baseline.status).toBe("baseline");
    expect(sent).toEqual([]);

    const fresh = row({ wagerNumber: "9300" });
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([row(), fresh]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(outcome.status).toBe("sent");
    expect(sent).toEqual(["9300"]);

    // Same drain again: nothing re-sends.
    const again = await pollWatchedTickerOnce({
      probe: probeReturning([row(), fresh]),
      tracker,
      watermark: 9300,
      send,
    });
    expect(again.status).toBe("noop");
    expect(sent).toEqual(["9300"]);
  });

  test("a failed send is not committed and retries on the next poll", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });

    const fresh = row({ wagerNumber: "9400" });
    let attempts = 0;
    const flaky = async (): Promise<TelegramSendResult> => {
      attempts += 1;
      return attempts === 1
        ? { ok: false, error: "rate_limited", retryAfterSec: 7 }
        : { ok: true };
    };
    const failed = await pollWatchedTickerOnce({
      probe: probeReturning([fresh]),
      tracker,
      watermark: 9101,
      send: flaky,
    });
    expect(failed.status).toBe("send_failed");
    if (failed.status === "send_failed") {
      expect(failed.retryAfterSec).toBe(7);
      expect(failed.failedWagerNumber).toBe("9400");
    }

    const retried = await pollWatchedTickerOnce({
      probe: probeReturning([fresh]),
      tracker,
      watermark: 9400,
      send: flaky,
    });
    expect(retried.status).toBe("sent");
    expect(attempts).toBe(2);
  });

  test("a drain error sends nothing and advances nothing", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    let sends = 0;
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([], "HTTP 500"),
      tracker,
      watermark: 42,
      send: async () => {
        sends += 1;
        return { ok: true };
      },
    });
    expect(outcome.status).toBe("error");
    expect(outcome.watermark).toBe(42);
    expect(sends).toBe(0);
    expect(tracker.baselineEstablished).toBe(false);
  });

  test("a content-class send failure does not block later rows in the batch", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });

    const bad = row({ wagerNumber: "9500" });
    const good = row({ wagerNumber: "9501" });
    const sent: string[] = [];
    let badAttempts = 0;
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      if (r.wagerNumber === "9500") {
        badAttempts += 1;
        return badAttempts === 1
          ? { ok: false, error: "Bad Request: can't parse entities" }
          : { ok: true };
      }
      sent.push(r.wagerNumber);
      return { ok: true };
    };

    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([bad, good]),
      tracker,
      watermark: 9101,
      send,
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      expect(outcome.sent).toBe(1);
      expect(outcome.failedWagerNumber).toBe("9500");
    }
    // The good row after the bad one was still delivered and committed.
    expect(sent).toEqual(["9501"]);

    // Next poll: the bad row retries (now succeeds); the good row is not resent.
    const retry = await pollWatchedTickerOnce({
      probe: probeReturning([bad, good]),
      tracker,
      watermark: 9501,
      send,
    });
    expect(retry.status).toBe("sent");
    expect(sent).toEqual(["9501"]);
    expect(badAttempts).toBe(2);
  });

  test("a 429 stops the batch instead of burning the rate budget", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });

    const attempted: string[] = [];
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([
        row({ wagerNumber: "9600" }),
        row({ wagerNumber: "9601" }),
      ]),
      tracker,
      watermark: 9101,
      send: async (r) => {
        attempted.push(r.wagerNumber);
        return { ok: false, error: "rate_limited", retryAfterSec: 9 };
      },
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      expect(outcome.retryAfterSec).toBe(9);
      expect(outcome.sent).toBe(0);
    }
    expect(attempted).toEqual(["9600"]);
  });

  test("mixed failures still surface the batch's retryAfterSec", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });

    const attempted: string[] = [];
    const byWager: Record<string, TelegramSendResult> = {
      "9700": { ok: false, error: "Bad Request: can't parse entities" },
      "9701": { ok: false, error: "rate_limited", retryAfterSec: 42 },
      "9702": { ok: true },
    };
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([
        row({ wagerNumber: "9700" }),
        row({ wagerNumber: "9701" }),
        row({ wagerNumber: "9702" }),
      ]),
      tracker,
      watermark: 9101,
      send: async (r) => {
        attempted.push(r.wagerNumber);
        return byWager[r.wagerNumber]!;
      },
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status === "send_failed") {
      // The named failure is still the first (content) one…
      expect(outcome.failedWagerNumber).toBe("9700");
      // …but the 429's backoff must survive for the caller's sleep.
      expect(outcome.retryAfterSec).toBe(42);
      expect(outcome.sent).toBe(0);
    }
    expect(attempted).toEqual(["9700", "9701"]);
  });

  test("a transport-class failure stops the batch (no per-row retries into an outage)", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: async () => ({ ok: true }),
    });

    const attempted: string[] = [];
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([
        row({ wagerNumber: "9800" }),
        row({ wagerNumber: "9801" }),
      ]),
      tracker,
      watermark: 9101,
      send: async (r) => {
        attempted.push(r.wagerNumber);
        return {
          ok: false,
          error: "fetch failed",
          failureClass: "transport" as const,
        };
      },
    });
    expect(outcome.status).toBe("send_failed");
    expect(attempted).toEqual(["9800"]);
  });

  test("publishBaseline sends the first drain's watched rows", async () => {
    const tracker = new WatchedTickerTracker(["WATCH01"], {
      publishBaseline: true,
    });
    const sent: string[] = [];
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([
        row(),
        row({ login: "OTHER9", wagerNumber: "5" }),
      ]),
      tracker,
      send: async (r) => {
        sent.push(r.wagerNumber);
        return { ok: true };
      },
    });
    expect(outcome.status).toBe("baseline");
    expect(sent).toEqual(["9101"]);
  });
});

describe("sendTickerTelegramMessage", () => {
  test("posts HTML to the dedicated bot and returns the message id", async () => {
    let url = "";
    let body = "";
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      url = String(input);
      body = String(init?.body);
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 77 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const result = await sendTickerTelegramMessage("<b>x</b>", {
      botToken: "TESTTOKEN",
      chatId: "123",
      fetchFn,
    });
    expect(result).toEqual({ ok: true, messageId: 77 });
    expect(url).toBe("https://api.telegram.org/botTESTTOKEN/sendMessage");
    expect(JSON.parse(body)).toMatchObject({
      chat_id: "123",
      parse_mode: "HTML",
    });
  });

  test("sends rich_message through sendRichMessage and falls back to HTML on content failure", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const rich = formatTickerRowRichMessage(row());
    const richFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({ ok: true, result: { message_id: 88 } });
    }) as unknown as typeof fetch;
    const sent = await sendTickerTelegramMessage("<b>fallback</b>", {
      botToken: "TESTTOKEN",
      chatId: "123",
      fetchFn: richFetch,
      richMessage: rich,
      fallbackText: "<b>fallback</b>",
      replyMarkup: tickerConfirmationKeyboard("9101") ?? undefined,
    });
    expect(sent).toEqual({ ok: true, messageId: 88 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.endsWith("/sendRichMessage")).toBe(true);
    expect(calls[0]?.body.rich_message).toEqual(rich);
    expect(calls[0]?.body.reply_markup).toEqual(
      tickerConfirmationKeyboard("9101"),
    );
    expect(calls[0]?.body.parse_mode).toBeUndefined();

    const fallbackCalls: { url: string; body: Record<string, unknown> }[] = [];
    const fallbackFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      fallbackCalls.push({ url, body });
      if (url.endsWith("/sendRichMessage")) {
        return Response.json(
          { ok: false, description: "Bad Request: unsupported rich block" },
          { status: 400 },
        );
      }
      return Response.json({ ok: true, result: { message_id: 89 } });
    }) as unknown as typeof fetch;
    const degraded = await sendTickerTelegramMessage("<b>fallback</b>", {
      botToken: "TESTTOKEN",
      chatId: "123",
      fetchFn: fallbackFetch,
      richMessage: rich,
      fallbackText: "<b>fallback text</b>",
    });
    expect(degraded).toEqual({
      ok: true,
      messageId: 89,
      richFallback: true,
    });
    // With no richHtml supplied, the last-resort legacy fallback is used.
    expect(fallbackCalls.map((call) => call.url.split("/").pop())).toEqual([
      "sendRichMessage",
      "sendMessage",
    ]);
    expect(fallbackCalls[1]?.body).toMatchObject({
      text: "<b>fallback text</b>",
      parse_mode: "HTML",
    });

    const richHtml = formatTickerRowRichHtml(row());
    const richCalls: { url: string; body: Record<string, unknown> }[] = [];
    const richHtmlFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      richCalls.push({ url, body });
      const message = body.rich_message as Record<string, unknown> | undefined;
      if (message?.blocks !== undefined) {
        return Response.json(
          { ok: false, description: "Bad Request: can't parse rich message" },
          { status: 400 },
        );
      }
      return Response.json({ ok: true, result: { message_id: 90 } });
    }) as unknown as typeof fetch;
    const richDegraded = await sendTickerTelegramMessage("<b>fallback</b>", {
      botToken: "TESTTOKEN",
      chatId: "123",
      fetchFn: richHtmlFetch,
      richMessage: rich,
      richHtml,
      fallbackText: "<b>fallback text</b>",
    });
    expect(richDegraded).toEqual({
      ok: true,
      messageId: 90,
      richFallback: true,
    });
    expect(richCalls.map((call) => call.url.split("/").pop())).toEqual([
      "sendRichMessage",
      "sendRichMessage",
    ]);
    expect(richCalls[1]?.body.rich_message).toEqual({ html: richHtml });
  });

  test("sendRichMessage method-not-found latches rich capability off once", async () => {
    const logs: string[] = [];
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      calls.push({ url, body });
      if (url.endsWith("/sendRichMessage")) {
        return Response.json(
          { ok: false, description: "Not Found" },
          { status: 404 },
        );
      }
      return Response.json({ ok: true, result: { message_id: 92 } });
    }) as unknown as typeof fetch;
    const rich = formatTickerRowRichMessage(row());
    const richHtml = formatTickerRowRichHtml(row());
    const first = await sendTickerTelegramMessage("<b>fallback</b>", {
      botToken: "TESTTOKEN",
      chatId: "123",
      fetchFn,
      richMessage: rich,
      richHtml,
      fallbackText: "<b>fallback</b>",
      log: (line) => logs.push(line),
    });
    expect(first).toEqual({ ok: true, messageId: 92 });
    expect(tickerRichCapability.latched).toBe(true);
    expect(tickerRichCapability.latchKey).toBe(
      "sendRichMessage_method_not_found",
    );
    expect(logs).toEqual([
      "rich capability latched off key=sendRichMessage_method_not_found",
    ]);
    expect(calls.map((call) => call.url.split("/").pop())).toEqual([
      "sendRichMessage",
      "sendMessage",
    ]);

    const second = await sendTickerTelegramMessage("<b>fallback2</b>", {
      botToken: "TESTTOKEN",
      chatId: "123",
      fetchFn,
      richMessage: rich,
      richHtml,
      fallbackText: "<b>fallback2</b>",
      log: (line) => logs.push(line),
    });
    expect(second).toEqual({ ok: true, messageId: 92 });
    expect(calls.map((call) => call.url.split("/").pop())).toEqual([
      "sendRichMessage",
      "sendMessage",
      "sendMessage",
    ]);
    expect(logs).toHaveLength(1);
    const capability = new TickerRichCapability();
    expect(capability.available).toBe(true);
    expect(capability.latchOff("test_key", () => {})).toBe(true);
    expect(capability.latchOff("test_key", () => {})).toBe(false);
    expect(capability.latchKey).toBe("test_key");
  });

  test("content-invalid rich HTML stays in the rich path (no legacy sendMessage)", async () => {
    const calls: string[] = [];
    const result = await sendTickerTelegramMessage("<b>fallback</b>", {
      botToken: "TESTTOKEN",
      chatId: "123",
      richMessage: formatTickerRowRichMessage(row()),
      richHtml: formatTickerRowRichHtml(row()),
      fallbackText: "<b>fallback</b>",
      fetchFn: (async (input: string | URL | Request) => {
        calls.push(String(input).split("/").pop() ?? "");
        return Response.json(
          { ok: false, description: "Bad Request: can't parse rich message" },
          { status: 400 },
        );
      }) as unknown as typeof fetch,
    });
    expect(calls).toEqual(["sendRichMessage", "sendRichMessage"]);
    expect(result.ok).toBe(false);
    expect(result.failureClass).toBe("content");
  });

  test("rich send does not fall back on a transport failure", async () => {
    let calls = 0;
    const result = await sendTickerTelegramMessage("<b>fallback</b>", {
      botToken: "TESTTOKEN",
      chatId: "123",
      richMessage: formatTickerRowRichMessage(row()),
      fallbackText: "<b>fallback</b>",
      fetchFn: (async () => {
        calls += 1;
        throw new Error("offline");
      }) as unknown as typeof fetch,
    });
    expect(calls).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.failureClass).toBe("transport");
  });

  test("429 surfaces retry_after; missing credentials fail closed without a request", async () => {
    const limited = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "1",
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            ok: false,
            parameters: { retry_after: 12 },
          }),
          { status: 429 },
        )) as unknown as typeof fetch,
    });
    expect(limited).toEqual({
      ok: false,
      error: "rate_limited",
      retryAfterSec: 12,
      failureClass: "rate_limited",
    });

    let called = false;
    const unconfigured = await sendTickerTelegramMessage("x", {
      botToken: "",
      chatId: "",
      fetchFn: (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(unconfigured.ok).toBe(false);
    expect(called).toBe(false);
  });

  test("an invalid (non-numeric) chat id fails closed without a request", async () => {
    let called = false;
    const result = await sendTickerTelegramMessage("<b>x</b>", {
      botToken: "T",
      chatId: "@somechannel",
      fetchFn: (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(result).toEqual({
      ok: false,
      error: "invalid_chat_id",
      failureClass: "invalid_chat_id",
    });
    expect(called).toBe(false);
  });

  test("network failures are transport-class; Telegram rejections are content-class", async () => {
    const transport = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "123",
      fetchFn: (async () => {
        throw new Error("fetch failed");
      }) as unknown as typeof fetch,
    });
    expect(transport).toEqual({
      ok: false,
      error: "fetch failed",
      failureClass: "transport",
    });

    const content = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "123",
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            ok: false,
            description: "Bad Request: can't parse entities",
          }),
          { status: 400 },
        )) as unknown as typeof fetch,
    });
    expect(content).toEqual({
      ok: false,
      error: "Bad Request: can't parse entities",
      failureClass: "content",
    });
  });

  test("token-shaped text is scrubbed from thrown and described send errors", async () => {
    const token = "123456789:AAsecretsecretsecretsecret1";
    const thrown = await sendTickerTelegramMessage("x", {
      botToken: token,
      chatId: "123",
      fetchFn: (async () => {
        throw new Error(
          `fetch failed POST https://api.telegram.org/bot${token}/sendMessage`,
        );
      }) as unknown as typeof fetch,
    });
    expect(thrown.ok).toBe(false);
    expect(thrown.failureClass).toBe("transport");
    expect(thrown.error).toContain("<redacted>");
    expect(thrown.error).not.toContain(token);
    expect(thrown.error).not.toContain("AAsecretsecretsecretsecret1");

    const described = await sendTickerTelegramMessage("x", {
      botToken: token,
      chatId: "123",
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            ok: false,
            description: `Bad Request: bot${token} denied`,
          }),
          { status: 400 },
        )) as unknown as typeof fetch,
    });
    expect(described.ok).toBe(false);
    expect(described.error).toContain("<redacted>");
    expect(described.error).not.toContain(token);
  });

  test("a returned sender error carrying a token URL is scrubbed in the poll outcome", async () => {
    const token = "123456789:AAsecretsecretsecretsecret1";
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    const okSend = async (): Promise<TelegramSendResult> => ({ ok: true });
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      send: okSend,
    });
    const leakySend = async (): Promise<TelegramSendResult> => ({
      ok: false,
      error: `fetch failed https://api.telegram.org/bot${token}/sendMessage`,
      failureClass: "transport",
    });
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([row({ wagerNumber: "9102" })]),
      tracker,
      watermark: 9101,
      send: leakySend,
    });
    expect(outcome.status).toBe("send_failed");
    if (outcome.status !== "send_failed")
      throw new Error("expected send_failed");
    expect(outcome.error).toContain("<redacted>");
    expect(outcome.error).not.toContain(token);
    expect(outcome.error).not.toContain("AAsecretsecretsecretsecret1");
  });
});

describe("SessionBackoffProbe", () => {
  const unauthorized = (): F402Probe => ({
    endpoint: "test",
    httpStatus: 401,
    rows: 0,
    fields: [],
    ticks: [],
    durationMs: 0,
    fetchedAtIso: new Date().toISOString(),
    error: "unauthorized",
  });

  test("a refresh that succeeds while the ticker still 401s backs off the next refresh", async () => {
    let nowMs = 1_000_000;
    let refreshCalls = 0;
    let cached: { id: number } | null = { id: 0 };
    const probe = new SessionBackoffProbe<{ id: number }>({
      readSession: () => cached,
      refreshSession: async () => {
        refreshCalls += 1;
        cached = { id: refreshCalls };
        return cached;
      },
      runProbe: async () => unauthorized(),
      now: () => nowMs,
    });

    await probe.probe("0");
    expect(refreshCalls).toBe(1);

    // Same instant: the streak backs off, so no second login attempt.
    await probe.probe("0");
    expect(refreshCalls).toBe(1);
    expect(probe.unauthorizedStreak).toBe(1);

    // Past the first backoff (30s): exactly one more attempt, then backed off again.
    nowMs += 31_000;
    await probe.probe("0");
    expect(refreshCalls).toBe(2);
    await probe.probe("0");
    expect(refreshCalls).toBe(2);
    expect(probe.unauthorizedStreak).toBe(2);
  });

  test("a failing refresh backs off and reports a drain-visible unauthorized result", async () => {
    let nowMs = 1_000_000;
    let refreshCalls = 0;
    const probe = new SessionBackoffProbe<{ id: number }>({
      readSession: () => null,
      refreshSession: async () => {
        refreshCalls += 1;
        throw new Error("F402 live login disabled");
      },
      runProbe: async () => unauthorized(),
      now: () => nowMs,
    });

    const first = await probe.probe("0");
    // The attempted-and-failed refresh names its reason; only a call inside
    // the backoff window (no attempt) reports plain backing-off.
    expect(first.error).toContain("session refresh failed");
    expect(first.error).toContain("F402 live login disabled");
    expect(refreshCalls).toBe(1);

    const second = await probe.probe("0");
    expect(second.error).toContain("backing off");
    expect(refreshCalls).toBe(1);

    nowMs += 31_000;
    await probe.probe("0");
    expect(refreshCalls).toBe(2);
    expect(probe.refreshFailures).toBe(2);
  });

  test("unauthorized results carry HTTP status; refresh failure names its reason", async () => {
    const forbidden = (): F402Probe => ({
      ...unauthorized(),
      httpStatus: 403,
    });

    // Refresh succeeds but the ticker still rejects: status survives.
    const stillForbidden = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async () => forbidden(),
      now: () => 1_000_000,
    });
    const rejected = await stillForbidden.probe("0");
    expect(rejected.error).toContain("HTTP 403");

    // Refresh throws: status and the failure reason both survive.
    const refreshThrows = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => {
        throw new Error("F402 live login disabled");
      },
      runProbe: async () => forbidden(),
      now: () => 1_000_000,
    });
    const failed = await refreshThrows.probe("0");
    expect(failed.error).toContain("HTTP 403");
    expect(failed.error).toContain("session refresh failed");
    expect(failed.error).toContain("F402 live login disabled");
  });

  test("inside the backoff window, probes return synthetic results without network runs", async () => {
    let nowMs = 1_000_000;
    let runs = 0;
    const probe = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async () => {
        runs += 1;
        return { ...unauthorized(), httpStatus: 403 };
      },
      now: () => nowMs,
    });

    await probe.probe("0");
    expect(runs).toBe(2);

    // Same instant, several polls: no further network runs while backing off.
    await probe.probe("0");
    await probe.probe("0");
    expect(runs).toBe(2);

    // Past the first backoff (30s): exactly one more cycle runs.
    nowMs += 31_000;
    await probe.probe("0");
    expect(runs).toBe(4);
  });

  test("a non-401 probe result resets the unauthorized streak", async () => {
    let runs = 0;
    let nowMs = 1_000_000;
    const probe = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async () => {
        runs += 1;
        // Probe 1: both the cached-session run and the post-refresh run 401.
        // Probe 2: the cached-session run succeeds and resets the streak.
        return runs <= 2
          ? unauthorized()
          : {
              endpoint: "test",
              httpStatus: 200,
              rows: 0,
              fields: [],
              ticks: [],
              durationMs: 0,
              fetchedAtIso: new Date().toISOString(),
              error: null,
            };
      },
      now: () => nowMs,
    });

    await probe.probe("0");
    expect(probe.unauthorizedStreak).toBe(1);
    // Advance past the backoff window: inside it, no network run happens,
    // so the streak cannot reset until a real attempt runs.
    nowMs += 31_000;
    await probe.probe("0");
    expect(probe.unauthorizedStreak).toBe(0);
  });

  test("transport faults surface as error results, never throws (all three seams)", async () => {
    const ok = (id: number): F402Probe => ({
      endpoint: "test",
      httpStatus: id === 1 ? 401 : 200,
      rows: 0,
      fields: [],
      ticks: [],
      durationMs: 0,
      fetchedAtIso: new Date().toISOString(),
      error: id === 1 ? "unauthorized" : null,
    });

    // Seam 1: runProbe throws on the cached-session read.
    const p1 = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async () => {
        throw new Error("transport create failed");
      },
      now: () => 1_000_000,
    });
    const r1 = await p1.probe("0");
    expect(r1.error).toBe("transport: transport create failed");
    expect(r1.httpStatus).toBe(0);

    // Seam 2: resetTransport throws after a successful refresh.
    const p2 = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async (s) => ok(s.id),
      resetTransport: async () => {
        throw new Error("transport teardown failed");
      },
      now: () => 1_000_000,
    });
    const r2 = await p2.probe("0");
    expect(r2.error).toBe("transport: transport teardown failed");

    // Seam 3: runProbe throws on the post-refresh retry.
    const p3 = new SessionBackoffProbe<{ id: number }>({
      readSession: () => ({ id: 1 }),
      refreshSession: async () => ({ id: 2 }),
      runProbe: async (s) => {
        if (s.id === 2) throw new Error("transport recreate failed");
        return ok(1);
      },
      now: () => 1_000_000,
    });
    const r3 = await p3.probe("0");
    expect(r3.error).toBe("transport: transport recreate failed");
  });
});

describe("resolveTelegramApiBase (token-in-URL transport)", () => {
  test("https anywhere and http on loopback only; userinfo and garbage rejected", () => {
    expect(resolveTelegramApiBase(undefined)).toBe("https://api.telegram.org");
    expect(resolveTelegramApiBase("https://example.com/api/")).toBe(
      "https://example.com/api",
    );
    expect(resolveTelegramApiBase("http://127.0.0.1:4021")).toBe(
      "http://127.0.0.1:4021",
    );
    expect(resolveTelegramApiBase("http://localhost:9")).toBe(
      "http://localhost:9",
    );
    // Bun keeps IPv6 brackets in hostname; both spellings of ::1 are loopback,
    // and the returned base is the normalized href (expanded form compresses).
    expect(resolveTelegramApiBase("http://[::1]:9")).toBe("http://[::1]:9");
    expect(resolveTelegramApiBase("http://[0:0:0:0:0:0:0:1]:9")).toBe(
      "http://[::1]:9",
    );
    // The returned base is normalized, never the caller's raw spelling.
    expect(resolveTelegramApiBase("HTTPS://API.TELEGRAM.ORG/")).toBe(
      "https://api.telegram.org",
    );
    // One trailing dot canonicalizes; other loopback-ish spellings stay rejected.
    expect(resolveTelegramApiBase("http://localhost.:9")).toBe(
      "http://localhost.:9",
    );
    expect(resolveTelegramApiBase("http://sub.localhost:9")).toBeNull();
    expect(resolveTelegramApiBase("http://0.0.0.0:9")).toBeNull();
    // The canonical loopback policy is intentionally wider than a literal
    // four-host set: the whole 127.0.0.0/8 family and IPv4-mapped loopback
    // (both spellings normalize to the hex form) are local; mapped public
    // addresses are not. Pinned so a future narrowing is a deliberate change.
    expect(resolveTelegramApiBase("http://127.5.0.9:9")).toBe(
      "http://127.5.0.9:9",
    );
    expect(resolveTelegramApiBase("http://[::ffff:127.0.0.1]:9")).toBe(
      "http://[::ffff:7f00:1]:9",
    );
    expect(resolveTelegramApiBase("http://[::ffff:7f00:1]:9")).toBe(
      "http://[::ffff:7f00:1]:9",
    );
    expect(resolveTelegramApiBase("http://[::ffff:8.8.8.8]:9")).toBeNull();
    // Ports: present ports must be routable (1..65535); 0 and overflow reject.
    expect(resolveTelegramApiBase("http://localhost:0")).toBeNull();
    expect(resolveTelegramApiBase("http://[::1]:0")).toBeNull();
    expect(resolveTelegramApiBase("http://127.0.0.1:99999")).toBeNull();
    // Query/fragment would smuggle `?x=1` into the token URL path.
    expect(resolveTelegramApiBase("https://api.telegram.org?x=1")).toBeNull();
    expect(resolveTelegramApiBase("https://api.telegram.org#frag")).toBeNull();
    // A literal backslash is rejected rather than parser-dependent.
    expect(
      resolveTelegramApiBase("https://api.telegram.org\\@evil.example"),
    ).toBeNull();
    expect(resolveTelegramApiBase("http://api.telegram.org")).toBeNull();
    expect(resolveTelegramApiBase("http://127.0.0.1.evil.example")).toBeNull();
    expect(resolveTelegramApiBase("https://user:pass@example.com")).toBeNull();
    expect(resolveTelegramApiBase("not a url")).toBeNull();
    expect(resolveTelegramApiBase("ftp://127.0.0.1")).toBeNull();
    expect(resolveTelegramApiBase("")).toBeNull();
  });

  test("send fails closed without a request on a plaintext base", async () => {
    let called = false;
    const result = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "123",
      apiBaseUrl: "http://api.telegram.org",
      fetchFn: (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(result).toEqual({
      ok: false,
      error: "invalid_api_base_url",
      failureClass: "not_configured",
    });
    expect(called).toBe(false);
  });

  test("send fails closed without a request on a query-bearing base", async () => {
    let called = false;
    const result = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "123",
      apiBaseUrl: "https://api.telegram.org?x=1",
      fetchFn: (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(result.error).toBe("invalid_api_base_url");
    expect(called).toBe(false);
  });

  test("send still reaches a loopback http test double", async () => {
    let url = "";
    const result = await sendTickerTelegramMessage("x", {
      botToken: "T",
      chatId: "123",
      apiBaseUrl: "http://127.0.0.1:4021/",
      fetchFn: (async (input: string | URL | Request) => {
        url = String(input);
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 5 } }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    expect(url).toBe("http://127.0.0.1:4021/botT/sendMessage");
  });

  test("discover rejects a plaintext base before any request", async () => {
    let called = false;
    await expect(
      discoverTelegramChats({
        botToken: "T",
        apiBaseUrl: "http://api.telegram.org",
        fetchFn: (async () => {
          called = true;
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("invalid_api_base_url");
    expect(called).toBe(false);
  });
});

describe("RepeatedLogCoalescer", () => {
  test("first occurrence logs, repeats are counted silently, change emits a summary", () => {
    const log = new RepeatedLogCoalescer();
    expect(log.record("error: unauthorized")).toEqual(["error: unauthorized"]);
    expect(log.record("error: unauthorized")).toEqual([]);
    expect(log.record("error: unauthorized")).toEqual([]);
    expect(log.suppressedCount).toBe(2);
    expect(log.record("error: HTTP 500")).toEqual([
      "(previous error repeated 2 times suppressed)",
      "error: HTTP 500",
    ]);
    expect(log.suppressedCount).toBe(0);
  });

  test("clear flushes the pending summary once and re-arms the same key", () => {
    const log = new RepeatedLogCoalescer();
    log.record("error: unauthorized");
    log.record("error: unauthorized");
    log.record("error: unauthorized");
    log.record("error: unauthorized");
    expect(log.clear()).toEqual([
      "(previous error repeated 3 times suppressed)",
    ]);
    expect(log.clear()).toEqual([]);
    expect(log.record("error: unauthorized")).toEqual(["error: unauthorized"]);
  });

  test("singular wording and empty flush", () => {
    const log = new RepeatedLogCoalescer();
    expect(log.clear()).toEqual([]);
    log.record("error: x");
    log.record("error: x");
    expect(log.clear()).toEqual([
      "(previous error repeated 1 time suppressed)",
    ]);
  });
});

describe("discoverTelegramChats", () => {
  test("reports the chats that messaged the bot, de-duplicated", async () => {
    const chats = await discoverTelegramChats({
      botToken: "T",
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                message: {
                  chat: { id: 555, type: "private" },
                  from: { username: "op" },
                  text: "/start",
                },
              },
              {
                message: {
                  chat: { id: 555, type: "private" },
                  from: { username: "op" },
                  text: "hi",
                },
              },
              { callback_query: { id: "x" } },
            ],
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    // Only id + type survive: sender/message fields are deliberately dropped.
    expect(chats).toEqual([{ chatId: "555", chatType: "private" }]);
  });
});

describe("extractTeamFromCompactSingle", () => {
  test.each([
    ["Los Angeles RamsML +200", "Los Angeles Rams"],
    ["New York Jets +3 -105", "New York Jets"],
    ["New York Giants +9½ -105", "New York Giants"],
    ["Mavericks O 107.5 -115", "Mavericks"],
    ["Bruins ML", "Bruins"],
    ["", null],
  ] as const)("%j -> %j", (input, expected) => {
    expect(extractTeamFromCompactSingle(input)).toBe(expected);
  });

  test("normalizeTeamLookupKey trims, collapses whitespace, and upper-cases", () => {
    expect(normalizeTeamLookupKey("  los   angeles\trams ")).toBe(
      "LOS ANGELES RAMS",
    );
    expect(normalizeTeamLookupKey("")).toBe("");
  });
});

describe("parseF402SelectionField", () => {
  test("parses sub-sport, rotation, and period/market", () => {
    expect(
      parseF402SelectionField("NFL                  - 123 Game Spread"),
    ).toEqual({
      subSport: "NFL",
      rotNum: 123,
      periodAndMarket: "Game Spread",
    });
  });

  test("garbage returns null", () => {
    expect(parseF402SelectionField("garbage")).toBeNull();
    expect(parseF402SelectionField("")).toBeNull();
    expect(parseF402SelectionField("NFL Game Spread")).toBeNull();
  });
});

describe("parseGsliveSlashPayload", () => {
  test("G17102639 hockey example parses to the exact object", () => {
    expect(
      parseGsliveSlashPayload(
        "G17102639",
        "Hockey - Anaheim Ducks vs Toronto Maple Leafs / Match (Including OT) / Total Goals / Ryan Poehling Over 1.5 +5500",
      ),
    ).toEqual({
      betGroupId: "G17102639",
      sport: "Hockey",
      away: "Anaheim Ducks",
      home: "Toronto Maple Leafs",
      awayTeam: "Anaheim Ducks",
      homeTeam: "Toronto Maple Leafs",
      event: "Anaheim Ducks vs Toronto Maple Leafs",
      period: "Match (Including OT)",
      market: "Total Goals",
      selection: "Ryan Poehling Over 1.5",
      selectionWithOdds: "Ryan Poehling Over 1.5 +5500",
      odds: "+5500",
    });
  });

  test("G17086758 football example: market, selection, and odds", () => {
    // Teams are fixture filler here; only market/selection/odds are pinned.
    const parsed = parseGsliveSlashPayload(
      "G17086758",
      "Football - Away Team vs Home Team / Game / total player touchdowns / Ja'tavion Sanders Over 0.5 +1100",
    );
    if (parsed === null) throw new Error("expected a parsed gslive payload");
    expect(parsed.betGroupId).toBe("G17086758");
    expect(parsed.sport).toBe("Football");
    expect(parsed.market).toBe("total player touchdowns");
    expect(parsed.selection).toBe("Ja'tavion Sanders Over 0.5");
    expect(parsed.selectionWithOdds).toBe("Ja'tavion Sanders Over 0.5 +1100");
    expect(parsed.odds).toBe("+1100");
  });

  test("malformed payloads return null", () => {
    expect(parseGsliveSlashPayload("G1", "only / three / parts")).toBeNull();
    expect(parseGsliveSlashPayload("G1", "")).toBeNull();
    expect(
      parseGsliveSlashPayload(
        "G1",
        "Hockey - Anaheim Ducks Toronto Maple Leafs / Game / Total Goals / Pick +100",
      ),
    ).toBeNull();
  });
});

describe("MatchupBoardIndex", () => {
  test("upsert + lookupByRotation hits each team's own rotation separately", () => {
    const board = new MatchupBoardIndex();
    const entry: BoardMatchupEntry = {
      awayRot: 123,
      homeRot: 124,
      awayTeam: "New York Giants",
      homeTeam: "Seattle Seahawks",
    };
    expect(board.upsert(entry)).toBe("New York Giants vs Seattle Seahawks");
    expect(board.lookupByRotation(123)).toBe(
      "New York Giants vs Seattle Seahawks",
    );
    expect(board.lookupByRotation(124)).toBe(
      "New York Giants vs Seattle Seahawks",
    );
    // No derived sibling: rotations never learned miss, adjacent or not.
    expect(board.lookupByRotation(125)).toBeUndefined();
    expect(board.lookupByTeam("Seattle Seahawks")).toBe(
      "New York Giants vs Seattle Seahawks",
    );
  });

  test("canonicalization: alt/1H rotations hit the pair, custom props miss", () => {
    const board = new MatchupBoardIndex();
    board.upsert({
      awayRot: 123,
      homeRot: 124,
      awayTeam: "New York Giants",
      homeTeam: "Seattle Seahawks",
    });
    expect(board.lookupByRotation(5124)).toBe(
      "New York Giants vs Seattle Seahawks",
    );
    expect(board.lookupByRotation(1123)).toBe(
      "New York Giants vs Seattle Seahawks",
    );
    // Invalid-input probe: 12 is outside the 100–999 board, so it must miss.
    expect(board.lookupByRotation(12)).toBeUndefined();
  });

  test("learnFromExpandedF402 teaches team and rotation lookups", () => {
    const board = new MatchupBoardIndex();
    expect(
      board.learnFromExpandedF402(
        "Los Angeles Rams / San Francisco 49ers",
        "NFL - 125 Game Spread",
      ),
    ).toBe("Los Angeles Rams vs San Francisco 49ers");
    expect(board.lookupByTeam("los angeles rams")).toBe(
      "Los Angeles Rams vs San Francisco 49ers",
    );
    expect(board.lookupByRotation(125)).toBe(
      "Los Angeles Rams vs San Francisco 49ers",
    );
    const team = extractTeamFromCompactSingle("Los Angeles RamsML +200");
    expect(team).toBe("Los Angeles Rams");
    if (team === null) throw new Error("expected a team");
    expect(board.lookupByTeam(team)).toBe(
      "Los Angeles Rams vs San Francisco 49ers",
    );
  });

  test("learnFromRows learns from a slash row and a compact total row", () => {
    // Verified by running: the bare slash form parses via parseShortDesc and
    // teaches by team (it carries no rotation); the compact total row carries
    // #523, so lookupByRotation(523) comes from that row.
    const slash = row({
      wagerType: "P",
      shortDesc:
        "Football - Los Angeles Rams vs Los Angeles Chargers / Game / Winner (2 way) / Los Angeles Rams -140",
    });
    const compact = row({
      wagerNumber: "9102",
      wagerType: "L",
      shortDesc: "L.Basketball #523 Mavericks/Lakers O 107.5 -115 - For Game",
    });
    const board = new MatchupBoardIndex();
    board.learnFromRows([slash, compact]);
    expect(board.lookupByRotation(523)).toBe("Mavericks vs Lakers");
    // The pair was taught at the total leg's own rotation (#523) only; the
    // adjacent home rotation is a different team's number and must miss here
    // (it resolves via team lookup below, not rotation borrowing).
    expect(board.lookupByRotation(524)).toBeUndefined();
    expect(board.lookupByTeam("Los Angeles Rams")).toBe(
      "Los Angeles Rams vs Los Angeles Chargers",
    );
    expect(board.lookupByTeam("Mavericks")).toBe("Mavericks vs Lakers");
    // Scoped buckets are taught too (leg sport passes through learnFromRows);
    // a sported lookup never borrows the other sport's bucket.
    expect(board.lookupByRotation(523, "Basketball")).toBe(
      "Mavericks vs Lakers",
    );
    expect(board.lookupByTeam("Los Angeles Rams", "Football")).toBe(
      "Los Angeles Rams vs Los Angeles Chargers",
    );
    expect(board.lookupByRotation(523, "Football")).toBeUndefined();
  });

  test("intake bound: oversized teams are rejected with no partial writes", () => {
    const board = new MatchupBoardIndex();
    const big = "A".repeat(MAX_BOARD_TEAM_CHARS + 1);
    // Negative case (pre-fix probe stored this and HIT): oversized away team
    // must teach nothing — neither map may contain the entry.
    expect(
      board.upsert({ awayTeam: big, homeTeam: "Boston", awayRot: 123 }),
    ).toBeNull();
    expect(board.lookupByTeam(big)).toBeUndefined();
    expect(board.lookupByTeam("Boston")).toBeUndefined();
    expect(board.lookupByRotation(123)).toBeUndefined();
    // Oversized home team: the valid away team is not half-learned either.
    expect(
      board.upsert({ awayTeam: "Boston", homeTeam: big, awayRot: 123 }),
    ).toBeNull();
    expect(board.lookupByTeam("Boston")).toBeUndefined();
    expect(board.lookupByRotation(123)).toBeUndefined();
    // Boundary: exactly MAX chars is accepted.
    const exact = "C".repeat(MAX_BOARD_TEAM_CHARS);
    expect(board.upsert({ awayTeam: exact, homeTeam: "Boston" })).toBe(
      `${exact} vs Boston`,
    );
  });

  test("lookup bound: oversized candidates miss without normalizing", () => {
    const board = new MatchupBoardIndex();
    board.upsert({
      awayTeam: "A B",
      homeTeam: "Boston",
      awayRot: 123,
    });
    // Pre-gate, this whitespace-padded candidate normalized to key "A B" and HIT.
    expect(board.lookupByTeam(`A${" ".repeat(100)}B`)).toBeUndefined();
    expect(
      board.lookupByTeam("X".repeat(MAX_BOARD_TEAM_CHARS + 1)),
    ).toBeUndefined();
    // Normal candidates still resolve (trim + case-insensitive unchanged).
    expect(board.lookupByTeam("  boston  ")).toBe("A B vs Boston");
    expect(board.lookupByTeam("a b")).toBe("A B vs Boston");
  });

  test("boardSportKey maps NFL/Football and NHL/Hockey aliases; unknown stays unscoped", () => {
    expect(boardSportKey({ subSport: "NFL" })).toBe("FOOTBALL");
    expect(boardSportKey({ sport: "Football" })).toBe("FOOTBALL");
    // Actual implementation: "NHL" passed as `sport` still scopes to HOCKEY
    // (sportCategoryFor hints from sportSubType, and boardSportKey retries
    // with the sport spelling as the subtype hint).
    expect(boardSportKey({ sport: "NHL" })).toBe("HOCKEY");
    expect(boardSportKey({ subSport: "NHL" })).toBe("HOCKEY");
    expect(boardSportKey({ sport: "Hockey" })).toBe("HOCKEY");
    expect(boardSportKey({})).toBe("");
    expect(boardSportKey({ sport: "Quidditch" })).toBe("");
  });

  test("boardScopeKey prefers league shortcodes over the sport category", () => {
    expect(boardScopeKey({ subSport: "NFL" })).toBe("NFL");
    expect(boardScopeKey({ sport: "NBA" })).toBe("NBA");
    expect(boardScopeKey({ sport: "Football" })).toBe("FOOTBALL");
    expect(boardScopeKey({ sport: "Hockey" })).toBe("HOCKEY");
    expect(boardScopeKey({ sport: "Quidditch" })).toBe("");
  });

  test("league scoping: NFL and CFB entries at #540 coexist; category is the fallback", () => {
    const board = new MatchupBoardIndex();
    board.upsert({
      awayRot: 539,
      homeRot: 540,
      awayTeam: "Bills",
      homeTeam: "Chiefs",
      subSport: "NFL",
    });
    board.upsert({
      awayRot: 539,
      homeRot: 540,
      awayTeam: "Texas",
      homeTeam: "Oklahoma",
      subSport: "CFB",
    });
    expect(board.lookupByRotation(540, "NFL")).toBe("Bills vs Chiefs");
    expect(board.lookupByRotation(540, "CFB")).toBe("Texas vs Oklahoma");
    expect(board.lookupByRotation(5540, "NFL")).toBe("Bills vs Chiefs");
    // League-known lookup falls back league -> category (last learned there).
    expect(board.lookupByRotation(539, "Football")).toBe("Texas vs Oklahoma");
    // A different league in another category never borrows these buckets.
    expect(board.lookupByRotation(540, "NBA")).toBeUndefined();
    expect(board.lookupByTeam("Chiefs", "NBA")).toBeUndefined();
    // Same-category fallback: a CFB team lookup reaches the FOOTBALL bucket
    // (last learned there) when its own CFB bucket misses.
    expect(board.lookupByTeam("Chiefs", "CFB")).toBe("Bills vs Chiefs");
    expect(board.lookupByTeam("Chiefs", "NFL")).toBe("Bills vs Chiefs");
  });

  test("cross-sport rotation collision: Football #540 and Basketball #540 coexist", () => {
    // Real rotations from existing fixtures: Football #540 (Chiefs ladder
    // fixture) and Basketball #540 (default Lakers row) — same parent number.
    const board = new MatchupBoardIndex();
    // #540 is the home (even) rotation in both fixtures, so the away side is
    // 539; each team's rotation is keyed separately (no derived sibling).
    board.upsert({
      awayRot: 539,
      homeRot: 540,
      awayTeam: "Bills",
      homeTeam: "Chiefs",
      sport: "Football",
    });
    board.upsert({
      awayRot: 539,
      homeRot: 540,
      awayTeam: "Celtics",
      homeTeam: "Lakers",
      sport: "Basketball",
    });
    expect(board.lookupByRotation(540, "Football")).toBe("Bills vs Chiefs");
    expect(board.lookupByRotation(540, "Basketball")).toBe("Celtics vs Lakers");
    // NFL alias scopes to FOOTBALL, and alt rotation 5540 canonicalizes to 540.
    expect(board.lookupByRotation(5540, "NFL")).toBe("Bills vs Chiefs");
    // Away (odd) rotation of the scoped basketball pair.
    expect(board.lookupByRotation(539, "Basketball")).toBe("Celtics vs Lakers");
    // Scoped lookup never falls back to another sport's entry.
    expect(board.lookupByRotation(540, "Hockey")).toBeUndefined();
  });

  test("team scoping: real Panthers in two sports resolve per sport, cross-sport misses", () => {
    const board = new MatchupBoardIndex();
    board.upsert({
      awayTeam: "Carolina Panthers",
      homeTeam: "New Orleans Saints",
      sport: "Football",
    });
    board.upsert({
      awayTeam: "Florida Panthers",
      homeTeam: "Boston Bruins",
      sport: "Hockey",
    });
    expect(board.lookupByTeam("Florida Panthers", "NHL")).toBe(
      "Florida Panthers vs Boston Bruins",
    );
    expect(board.lookupByTeam("Carolina Panthers", "NFL")).toBe(
      "Carolina Panthers vs New Orleans Saints",
    );
    // Scoped-only: the hockey Panthers are invisible to a football lookup.
    expect(board.lookupByTeam("Florida Panthers", "Football")).toBeUndefined();
    expect(board.lookupByTeam("Carolina Panthers", "Hockey")).toBeUndefined();
    // Sport-less lookup falls back to the unscoped bucket, which dual-write
    // leaves holding the last-learned entry.
    expect(board.lookupByTeam("Florida Panthers")).toBe(
      "Florida Panthers vs Boston Bruins",
    );
  });

  test("learnFromRows scopes both sports at the same rotation and resolves each single", () => {
    // Real feed rotations: Football #124 Giants/Seahawks (live open card,
    // teaches 123/124), Football #125 Rams/49ers (the NFL-125 pair from the
    // learnFromExpandedF402 fixture, in the same compact-total form), and
    // Basketball #540 Lakers/Celtics (existing fixture rotation; teaching
    // total uses the compact A/B form proven by the existing learnFromRows
    // test). Scoped resolution must not cross sports.
    const board = new MatchupBoardIndex();
    board.learnFromRows([
      row({
        wagerType: "L",
        shortDesc: "L.Football #124 Giants/Seahawks U 40½ -110 - For Game",
      }),
      row({
        wagerNumber: "9105",
        wagerType: "L",
        shortDesc: "L.Football #125 Rams/49ers O 47.5 -110 - For Game",
      }),
      row({
        wagerNumber: "9102",
        wagerType: "L",
        shortDesc: "L.Basketball #540 Lakers/Celtics O 220.5 -110 - For Game",
      }),
    ]);
    // Totals teach only their own leg's rotation (124, 125) — the adjacent
    // team rotations (123, 126) are separate keys and miss by rotation;
    // singles at those numbers resolve via team lookup in resolveForLeg.
    expect(board.lookupByRotation(124, "Football")).toBe("Giants vs Seahawks");
    expect(board.lookupByRotation(123, "Football")).toBeUndefined();
    expect(board.lookupByRotation(125, "Football")).toBe("Rams vs 49ers");
    expect(board.lookupByRotation(126, "Football")).toBeUndefined();
    expect(board.lookupByRotation(540, "Basketball")).toBe("Lakers vs Celtics");
    expect(board.lookupByRotation(540, "Football")).toBeUndefined();
    expect(board.lookupByRotation(125, "Basketball")).toBeUndefined();

    const footballSingle = row({
      wagerNumber: "9103",
      wagerType: "S",
      shortDesc: "S.Football #123 Giants +9½ -105 - For Game",
    });
    const basketballSingle = row({
      wagerNumber: "9104",
      wagerType: "S",
      shortDesc: "S.Basketball #540 Lakers -5.5 -110 - For Game",
    });
    const footballLeg = parseShortDesc(footballSingle.shortDesc).legs[0];
    const basketballLeg = parseShortDesc(basketballSingle.shortDesc).legs[0];
    if (footballLeg === undefined || basketballLeg === undefined) {
      throw new Error("expected a leg for each single");
    }
    expect(board.resolveForLeg(footballLeg)).toBe("Giants vs Seahawks");
    expect(board.resolveForLeg(basketballLeg)).toBe("Lakers vs Celtics");

    const footballHtml = formatTickerRowHtml(footballSingle, undefined, board);
    const basketballHtml = formatTickerRowHtml(
      basketballSingle,
      undefined,
      board,
    );
    expect(footballHtml).toContain(
      "Football · Giants vs Seahawks · #123 · Away · Game · Spread",
    );
    expect(footballHtml).not.toContain("Lakers vs Celtics");
    expect(basketballHtml).toContain(
      "Basketball · Lakers vs Celtics · #540 · Home · Game · Spread",
    );
    expect(basketballHtml).not.toContain("Giants vs Seahawks");
  });

  test("sport-less entries resolve sport-less lookups only (scoped lookups never fall back)", () => {
    const board = new MatchupBoardIndex();
    board.upsert({
      awayRot: 523,
      awayTeam: "Mavericks",
      homeTeam: "Lakers",
    });
    expect(board.lookupByRotation(523)).toBe("Mavericks vs Lakers");
    expect(board.lookupByTeam("Mavericks")).toBe("Mavericks vs Lakers");
    // Scoped-only semantics: a sported lookup must not borrow the unscoped
    // bucket, or cross-sport collisions return through the fallback door.
    expect(board.lookupByRotation(523, "Basketball")).toBeUndefined();
    expect(board.lookupByTeam("Mavericks", "Basketball")).toBeUndefined();
  });

  test("learnFromRows skips oversized descriptions instead of parsing them", () => {
    // Negative case (pre-fix probe learned this row): a valid total padded
    // past the cap must teach nothing — neither rotation nor team keys.
    const board = new MatchupBoardIndex();
    board.learnFromRows([
      row({
        wagerType: "L",
        shortDesc:
          "L.Football #124 Giants/Seahawks U 40.5 -110 - For Game" +
          " ".repeat(MAX_BOARD_LEARN_DESC_CHARS),
      }),
    ]);
    expect(board.lookupByRotation(124)).toBeUndefined();
    expect(board.lookupByTeam("Giants")).toBeUndefined();
    // Same row at normal length teaches as before.
    board.learnFromRows([
      row({
        wagerType: "L",
        shortDesc: "L.Football #124 Giants/Seahawks U 40.5 -110 - For Game",
      }),
    ]);
    expect(board.lookupByRotation(124)).toBe("Giants vs Seahawks");
  });

  test("distinct team-key cap rejects new entries with no partial writes", () => {
    const board = new MatchupBoardIndex();
    // Each sport-less upsert adds 2 team keys; fill exactly to the cap.
    for (let i = 0; i < MAX_BOARD_TEAM_KEYS / 2; i++) {
      expect(
        board.upsert({
          awayTeam: `Team${i}`,
          homeTeam: `Opp${i}`,
          awayRot: 123,
        }),
      ).not.toBeNull();
    }
    // Negative case (pre-fix probe stored 5000 distinct teams): the next
    // new pair is rejected whole — no team or rotation writes.
    expect(
      board.upsert({ awayTeam: "Overflow", homeTeam: "Extra", awayRot: 124 }),
    ).toBeNull();
    expect(board.lookupByTeam("Overflow")).toBeUndefined();
    expect(board.lookupByRotation(124)).toBeUndefined();
    // Existing entries still resolve.
    expect(board.lookupByTeam("Team0")).toBe("Team0 vs Opp0");
  });

  test("unknown sport spellings resolve as sport-less (unscoped fallback)", () => {
    // Characterization: boardScopeKey only recognizes league codes via the
    // taxonomy hint table; an unrecognized sport string scopes to "" and the
    // lookup behaves sport-less (unscoped bucket). The 4096-scope cap branch
    // is unreachable via the public API because the 8192 team-key cap binds
    // first (4096 scopes need >=8192 league team keys alone), so the
    // fail-closed store/lookup split is pinned here only at this level.
    const board = new MatchupBoardIndex();
    board.upsert({ awayTeam: "UnewA", homeTeam: "UnewB", awayRot: 540 });
    expect(board.lookupByRotation(540, "OVERFLOW")).toBe("UnewA vs UnewB");
    // A hint-known league lookup misses scoped-only (no unscoped borrowing).
    expect(board.lookupByRotation(540, "NFL")).toBeUndefined();
    board.upsert({
      awayTeam: "NewA",
      homeTeam: "NewB",
      awayRot: 540,
      subSport: "NFL",
    });
    expect(board.lookupByRotation(540, "NFL")).toBe("NewA vs NewB");
    expect(board.lookupByRotation(540)).toBe("NewA vs NewB");
  });
});

describe("formatTickerRowHtml board Event injection", () => {
  const compactSingle = () =>
    row({
      wagerType: "S",
      shortDesc: "S.Basketball #524 Mavericks -5.5 -110 - For Game",
    });

  test("with a seeded board, the matchup folds into the coordinate line after Sport", () => {
    const board = new MatchupBoardIndex();
    board.upsert({
      awayRot: 524,
      awayTeam: "Mavericks",
      homeTeam: "Lakers",
      sport: "Basketball",
    });
    const html = formatTickerRowHtml(compactSingle(), undefined, board);
    const coordinate =
      "Basketball · Mavericks vs Lakers · #524 · Home · Game · Spread";
    expect(html).toContain(coordinate);
    expect(html).not.toContain("<b>Event</b>");
    expect(html.indexOf(TELEGRAM_CARD_SEPARATOR)).toBeLessThan(
      html.indexOf(coordinate),
    );
    expect(html.indexOf("Mavericks vs Lakers")).toBeGreaterThan(
      html.indexOf("Basketball"),
    );
    expect(html.indexOf("Mavericks vs Lakers")).toBeLessThan(
      html.indexOf("#524"),
    );
  });

  test("without a board there is no matchup in the coordinate line (unchanged card)", () => {
    expect(formatTickerRowHtml(compactSingle())).not.toContain("<b>Event</b>");
    expect(formatTickerRowHtml(compactSingle())).not.toContain(
      "Mavericks vs Lakers",
    );
    expect(
      formatTickerRowHtml(compactSingle(), undefined, new MatchupBoardIndex()),
    ).not.toContain("<b>Event</b>");
    expect(
      formatTickerRowHtml(compactSingle(), undefined, new MatchupBoardIndex()),
    ).not.toContain("Mavericks vs Lakers");
  });

  test("a slash row that already has a matchup gets no duplicate in its coordinate line", () => {
    const board = new MatchupBoardIndex();
    board.upsert({
      awayRot: 524,
      awayTeam: "Mavericks",
      homeTeam: "Lakers",
      sport: "Basketball",
    });
    const slash = row({
      wagerType: "P",
      shortDesc:
        "Football - Los Angeles Rams vs Los Angeles Chargers / Game / Winner (2 way) / Los Angeles Rams -140",
    });
    const html = formatTickerRowHtml(slash, undefined, board);
    expect(
      html.match(/Los Angeles Rams vs Los Angeles Chargers/gu),
    ).toHaveLength(1);
    expect(html).toContain(
      "Football · Los Angeles Rams vs Los Angeles Chargers · Game · Winner (2 way)",
    );
    expect(html).not.toContain("<b>Event</b>");
  });

  test("confirmed render contains both the coordinate matchup and Confirmed REBET", () => {
    const board = new MatchupBoardIndex();
    board.upsert({
      awayRot: 524,
      awayTeam: "Mavericks",
      homeTeam: "Lakers",
      sport: "Basketball",
    });
    const html = formatTickerRowHtml(compactSingle(), "rebet", board);
    expect(html).toContain(
      "Basketball · Mavericks vs Lakers · #524 · Home · Game · Spread",
    );
    expect(html).not.toContain("<b>Event</b>");
    expect(html).toContain("<b>Confirmed REBET</b>");
  });
});

describe("pollWatchedTickerOnce board learning", () => {
  test("boardIndex passed via options is populated after one poll", async () => {
    const board = new MatchupBoardIndex();
    const tracker = new WatchedTickerTracker(["WATCH01"]);
    const sentTexts: string[] = [];
    const send = async (r: F402TickerRow): Promise<TelegramSendResult> => {
      sentTexts.push(formatTickerRowHtml(r, undefined, board));
      return { ok: true };
    };
    await pollWatchedTickerOnce({
      probe: probeReturning([row()]),
      tracker,
      boardIndex: board,
      send,
    });
    const slash = row({
      wagerNumber: "9200",
      wagerType: "P",
      shortDesc:
        "Football - Los Angeles Rams vs Los Angeles Chargers / Game / Winner (2 way) / Los Angeles Rams -140",
    });
    const compact = row({
      wagerNumber: "9201",
      wagerType: "L",
      shortDesc: "L.Basketball #523 Mavericks/Lakers O 107.5 -115 - For Game",
    });
    const outcome = await pollWatchedTickerOnce({
      probe: probeReturning([slash, compact]),
      tracker,
      boardIndex: board,
      watermark: 9101,
      send,
    });
    expect(outcome.status).toBe("sent");
    expect(board.lookupByRotation(523)).toBe("Mavericks vs Lakers");
    expect(board.lookupByTeam("Los Angeles Rams")).toBe(
      "Los Angeles Rams vs Los Angeles Chargers",
    );
    // The poll also teaches the sport-scoped buckets (leg sport plumbed
    // through learnFromRows), so sported lookups resolve without the
    // sport-less fallback.
    expect(board.lookupByRotation(523, "Basketball")).toBe(
      "Mavericks vs Lakers",
    );
    expect(board.lookupByTeam("Los Angeles Rams", "Football")).toBe(
      "Los Angeles Rams vs Los Angeles Chargers",
    );
    // The compact single's card, formatted with the learned board, shows
    // the matchup folded into its coordinate line.
    expect(
      sentTexts.some((text) =>
        text.includes("Basketball · Mavericks vs Lakers · #523"),
      ),
    ).toBe(true);
    expect(sentTexts.some((text) => text.includes("<b>Event</b>"))).toBe(false);
  });
});
