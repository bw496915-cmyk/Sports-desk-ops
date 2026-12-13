import { color } from "bun";
import { describe, expect, test } from "bun:test";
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
  SessionBackoffProbe,
  WatchedTickerTracker,
  clipTickerHtml,
  discoverTelegramChats,
  applyTickerConfirmations,
  applyTickerConfirmIntents,
  mergeConfirmIntents,
  colorNumber,
  colorRgb,
  colorRgba,
  rgbaColorBytes,
  rgbaColorHex,
  formatParlayTicketCard,
  formatTickerRowHtml,
  isTickerFieldLabel,
  tickerWidgetRows,
  parlayComboLadder,
  tickerLegFields,
  isValidTelegramChatId,
  parseConfirmIntents,
  parseConfirmedTickerCards,
  parseOpenTickerCards,
  parseTickerConfirmationCallback,
  serializeConfirmIntents,
  serializeConfirmedTickerCards,
  serializeOpenTickerCards,
  tickerConfirmationKeyboard,
  parseWatchLogins,
  pollWatchedTickerOnce,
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
  type TelegramSendResult,
} from "./f402_ticker_telegram.ts";
import { TELEGRAM_CARD_SEPARATOR } from "./f402_ticker_telegram.ts";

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
    amountWagered: 3500,
    toWinAmount: 2188,
    volumeAmount: 3500,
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
        `<b>WATCH01 · #9101</b>\n\n<b>Type:</b> Parlay\n${TELEGRAM_CARD_SEPARATOR}\nBasketball · #540 · Home · Game · Spread\n<b>Leg 1</b>`,
      ),
    ).toBe(true);
    expect(html).not.toContain("<blockquote");
    expect(html).not.toContain("rebet or pass");
    expect(html).toContain("Basketball · #540 · Home · Game · Spread");
    expect(html).toContain("Hockey · #12 · Game · Moneyline");
    expect(html).toContain("<b>Selection:</b> Lakers");
    expect(html).toContain("<b>Line:</b> -5.5");
    expect(html).toContain("<b>Leg 1</b>");
    expect(html).toContain("<b>Leg 2</b>");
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
        `<b>WATCH01 · #9101</b>\n\n<b>Type:</b> Parlay\n${TELEGRAM_CARD_SEPARATOR}\nBasketball · #540 · Home · Game · Spread\n<b>Leg 1</b>`,
      ),
    ).toBe(true);
    expect(html).not.toContain("<blockquote");
    expect(html).toContain("<b>Leg 1</b>");
    expect(html).toContain("<b>Leg 2</b>");
    expect(html).toContain("<b>Risk:</b> —");
  });

  test.each([
    {
      name: "live 9000-series moneyline keeps the price and has no board parent",
      wagerType: "M",
      shortDesc: "M.LIVE #9038 Sabres (Live) +210 - For Game",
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
  ])("$name", ({ wagerType, shortDesc, card, atPrice }) => {
    const html = formatTickerRowHtml(row({ wagerType, shortDesc }));
    const lines = html.split("\n");
    const expected = [
      "<b>WATCH01 · #9101</b>",
      "",
      ...card,
      atPrice,
      TELEGRAM_CARD_SEPARATOR,
      "<b>Risk:</b> $3,500 · <b>To win:</b> $2,188",
      "2026-12-09 14:32:11 · Internet · Agent AGENT01",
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
        volumeAmount: 9000,
        toWinAmount: 7350,
      }),
    );
    const expected = [
      "<b>WATCH01 · #9101</b>",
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
      "2026-12-09 14:32:11",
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
      "<b>WATCH01 · #9101</b>",
      "",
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
      "2026-12-09 14:32:11 · Internet · Agent AGENT01",
    ]);
    expect(steals.split("\n")).toStrictEqual([
      "<b>WATCH01 · #9101</b>",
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
      "2026-12-09 14:32:11 · Internet · Agent AGENT01",
    ]);
    const parlayExpected = [
      "<b>WATCH01 · #9101</b>",
      "",
      "<b>Type:</b> Parlay",
      TELEGRAM_CARD_SEPARATOR,
      "Football · #1101 · 101 · Away · 1H · Spread",
      "<b>Leg 1</b>",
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
      "<b>Leg 2</b>",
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
      "2026-12-09 14:32:11 · Internet · Agent AGENT01",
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
      amountWagered: 23300,
      toWinAmount: 21181.82,
      volumeAmount: 23300,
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
    expect(tickerConfirmationKeyboard("9101")).toEqual({
      inline_keyboard: [
        [
          { text: "Rebet", callback_data: "c:r:9101" },
          { text: "Pass", callback_data: "c:p:9101" },
        ],
        [{ text: "Copy #9101", copy_text: { text: "9101" } }],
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
    expect(edit?.body.text).toContain("<b>Confirmed REBET</b>");
    expect(edit?.body.text).toContain("<b>Selection:</b> Lakers");
    expect(edit?.body.text).toContain("<b>Line:</b> -5.5");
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
    expect(edits[0]?.body.text).toContain("Confirmed REBET");
    expect(edits[0]?.body.reply_markup).toEqual({ inline_keyboard: [] });
    expect(edits[0]?.body.chat_id).toBe("123");
    expect(edits[0]?.body.message_id).toBe(32);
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
