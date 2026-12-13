import { describe, expect, test } from "bun:test";
import {
  DEFAULT_NHL_PRETIP_CONFIG,
  OddsFeedNormalizer,
  OddsQuoteMath,
  PreTipMovementAnalyzer,
  PreTipOddsError,
  PreTipReportRenderer,
} from "./pretip_odds_movement.ts";

describe("OddsQuoteMath", () => {
  test("converts American <-> decimal and implied probability", () => {
    expect(OddsQuoteMath.americanToDecimal(-125)).toBeCloseTo(1.8, 6);
    expect(OddsQuoteMath.americanToDecimal(150)).toBeCloseTo(2.5, 6);
    expect(OddsQuoteMath.decimalToAmerican(1.8)).toBe(-125);
    expect(OddsQuoteMath.decimalToAmerican(2.5)).toBe(150);
    expect(OddsQuoteMath.americanToImpliedProbPct(-110)).toBeCloseTo(
      52.38095,
      3,
    );
    expect(() => OddsQuoteMath.americanToDecimal(0)).toThrow(PreTipOddsError);
    expect(() => OddsQuoteMath.americanToDecimal(-50)).toThrow(PreTipOddsError);
    expect(() => OddsQuoteMath.decimalToAmerican(1)).toThrow(PreTipOddsError);
  });
});

describe("OddsFeedNormalizer", () => {
  test("parses 4c flat JSONL, keeps full-game NHL ML + TOTAL, drops props/SPREAD/other leagues", () => {
    const startUtc = "2026-11-12T00:07:00.000Z";
    const lines = [
      JSON.stringify({
        gameExternalId: "nhl-1",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc,
        isLive: false,
        homeName: "Toronto Maple Leafs",
        awayName: "San Jose Sharks",
        marketType: "ml",
        side: "home",
        lineValue: null,
        bookCode: "PINNACLE",
        price: -180,
        openPrice: -165,
        observedAtMs: Date.parse("2026-11-11T23:20:00.000Z"),
        capturedAtMs: Date.parse("2026-11-11T23:21:00.000Z"),
        delayed: true,
      }),
      JSON.stringify({
        gameExternalId: "nhl-1",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc,
        isLive: false,
        homeName: "Toronto Maple Leafs",
        awayName: "San Jose Sharks",
        marketType: "tot",
        side: "over",
        lineValue: 6.0,
        bookCode: "DRAFTKINGS",
        price: -110,
        observedAtMs: Date.parse("2026-11-11T23:25:00.000Z"),
        delayed: true,
      }),
      // Excluded: puck line spread
      JSON.stringify({
        gameExternalId: "nhl-1",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc,
        isLive: false,
        homeName: "Toronto Maple Leafs",
        awayName: "San Jose Sharks",
        marketType: "sp",
        side: "home",
        lineValue: -1.5,
        bookCode: "PINNACLE",
        price: 135,
        observedAtMs: Date.parse("2026-11-11T23:20:00.000Z"),
      }),
      // Excluded: player prop
      JSON.stringify({
        gameExternalId: "nhl-1",
        sport: "hockey",
        league: "NHL",
        propSubject: "Auston Matthews",
        startUtc,
        isLive: false,
        homeName: "Toronto Maple Leafs",
        awayName: "San Jose Sharks",
        marketType: "tot",
        side: "over",
        lineValue: 0.5,
        bookCode: "FANDUEL",
        price: 115,
        observedAtMs: Date.parse("2026-11-11T23:20:00.000Z"),
      }),
      // Excluded: NBA
      JSON.stringify({
        gameExternalId: "nba-1",
        sport: "basketball",
        league: "NBA",
        propSubject: null,
        startUtc,
        isLive: false,
        homeName: "Boston Celtics",
        awayName: "New York Knicks",
        marketType: "ml",
        side: "home",
        lineValue: null,
        bookCode: "PINNACLE",
        price: -210,
        observedAtMs: Date.parse("2026-11-11T23:20:00.000Z"),
      }),
    ].join("\n");

    const batch = OddsFeedNormalizer.parseFlatTicksJsonl(lines, {
      sourceKey: "test-jsonl",
    });
    expect(batch.linesRead).toBe(5);
    expect(batch.ticksAccepted).toBe(2);
    expect(batch.filteredOut).toBe(3);
    expect(batch.malformedLines).toBe(0);
    expect(batch.ticks[0]?.eventKey).toBe("NHL|SJS|TOR|2026-11-12");
    expect(batch.ticks[0]?.market).toBe("ML");
    expect(batch.ticks[1]?.market).toBe("TOTAL");
    expect(batch.ticks[1]?.line).toBe(6);
  });

  test("parses nested board snapshot JSON and PPM prematch overlay onto matching canonical keys", () => {
    const startIso = "2026-12-13T00:07:00.000Z";
    const startUnix = Math.floor(Date.parse(startIso) / 1000);

    const boardJson = {
      source: "4c-public",
      delayed: true,
      capturedAt: "2026-12-12T23:30:00.000Z",
      games: [
        {
          id: "g-uta-chi",
          league: "NHL",
          away: "Utah Hockey Club",
          home: "Chicago Blackhawks",
          live: false,
          start: startIso,
          quotes: [
            {
              eventId: "g-uta-chi",
              league: "NHL",
              away: "Utah Hockey Club",
              home: "Chicago Blackhawks",
              live: false,
              start: startIso,
              market: "TOTAL",
              side: "over",
              line: 5.5,
              book: "PINNACLE",
              price: -115,
              ts: Date.parse("2026-12-12T23:15:00.000Z"),
            },
          ],
        },
      ],
    };

    const ppmCatalog = {
      leagues: [
        { league_id: 10, name: "NHL", slug: "nhl" },
        { league_id: 345, name: "NHL Props", slug: null },
        { league_id: 785, name: "NHL Grand Salami", slug: "nhl" },
      ],
      events: [
        {
          event_id: 212176191,
          sport_id: 4,
          league_id: 10,
          team1: "Utah Mammoth",
          team2: "Chicago Blackhawks",
          start_time_unix: startUnix,
          in_play: false,
        },
        {
          event_id: 999999,
          sport_id: 4,
          league_id: 785,
          team1: "Away Goals",
          team2: "Home Goals",
          start_time_unix: startUnix,
          in_play: false,
        },
      ],
    };

    const ppmLines = [
      JSON.stringify({
        event_id: 212176191,
        ts_ms: Date.parse("2026-12-12T23:25:00.000Z"),
        league_id: 10,
        market_kind: "TOTAL",
        period_kind: "FT",
        line: 5.5,
        odds_a: 1.85,
        odds_b: 1.98,
      }),
      // Excluded: 1P market
      JSON.stringify({
        event_id: 212176191,
        ts_ms: Date.parse("2026-12-12T23:25:00.000Z"),
        league_id: 10,
        market_kind: "TOTAL",
        period_kind: "1P",
        line: 1.5,
        odds_a: 1.9,
        odds_b: 1.9,
      }),
      // Excluded: NHL Grand Salami (slug is nhl, name is not NHL)
      JSON.stringify({
        event_id: 999999,
        ts_ms: Date.parse("2026-12-12T23:25:00.000Z"),
        league_id: 785,
        market_kind: "TOTAL",
        period_kind: "FG",
        line: 72.5,
        odds_a: 1.91,
        odds_b: 1.91,
      }),
    ].join("\n");

    const b1 = OddsFeedNormalizer.parseBoardSnapshotJson(boardJson);
    const b2 = OddsFeedNormalizer.parseReferencePrematchOverlay(
      ppmCatalog,
      ppmLines,
    );
    expect(b1.ticksAccepted).toBe(1);
    expect(b2.ticksAccepted).toBe(2);
    expect(b2.filteredOut).toBe(2);
    expect(b1.ticks[0]?.eventKey).toBe("NHL|UTA|CHI|2026-12-13");
    expect(b2.ticks[0]?.eventKey).toBe("NHL|UTA|CHI|2026-12-13");
    expect(b2.ticks[0]?.bookCode).toBe("PPM_P118");
  });
});

describe("PreTipMovementAnalyzer", () => {
  test("detects T-60m ML + Total waves, ranks first vs last mover, deduplicates paired sides, and computes roles", () => {
    const startMs = Date.parse("2026-11-12T00:00:00.000Z");
    const tPre = startMs - 70 * 60_000; // pre-window anchor (T-70m)
    const t45 = startMs - 45 * 60_000;
    const t42 = startMs - 42 * 60_000;
    const t35 = startMs - 35 * 60_000;
    const t30 = startMs - 30 * 60_000;
    const t28 = startMs - 28 * 60_000;
    const t20 = startMs - 20 * 60_000;
    const t12 = startMs - 12 * 60_000;
    const tPost = startMs + 5 * 60_000; // post-tip live tick -> excluded

    const makeJsonlTick = (
      eventId: string,
      away: string,
      home: string,
      marketType: "ml" | "tot",
      side: "home" | "away" | "over" | "under",
      lineValue: number | null,
      bookCode: string,
      price: number,
      observedAtMs: number,
      isLive = false,
    ) =>
      JSON.stringify({
        gameExternalId: eventId,
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: new Date(startMs).toISOString(),
        isLive,
        homeName: home,
        awayName: away,
        marketType,
        side,
        lineValue,
        bookCode,
        price,
        observedAtMs,
        delayed: true,
      });

    const jsonl = [
      // Wave 1 (Game 1 ML HOME_STEAM): PINNACLE moves at T-45m (anchor T-70m -130 -> -150),
      // 4C moves at T-42m (+180s lag), DRAFTKINGS moves cumulatively (-130 -> -134 -> -138 -> -150) at T-35m (+600s lag)
      makeJsonlTick("g1", "Edmonton Oilers", "Ottawa Senators", "ml", "home", null, "PINNACLE", -130, tPre),
      makeJsonlTick("g1", "Edmonton Oilers", "Ottawa Senators", "ml", "home", null, "PINNACLE", -150, t45),
      makeJsonlTick("g1", "Edmonton Oilers", "Ottawa Senators", "ml", "away", null, "PINNACLE", 118, tPre),
      makeJsonlTick("g1", "Edmonton Oilers", "Ottawa Senators", "ml", "away", null, "PINNACLE", 132, t45), // paired opposite-side echo -> deduped
      makeJsonlTick("g1", "Edmonton Oilers", "Ottawa Senators", "ml", "home", null, "4C", -130, tPre),
      makeJsonlTick("g1", "Edmonton Oilers", "Ottawa Senators", "ml", "home", null, "4C", -148, t42),
      makeJsonlTick("g1", "Edmonton Oilers", "Ottawa Senators", "ml", "home", null, "DRAFTKINGS", -130, tPre),
      makeJsonlTick("g1", "Edmonton Oilers", "Ottawa Senators", "ml", "home", null, "DRAFTKINGS", -134, t45),
      makeJsonlTick("g1", "Edmonton Oilers", "Ottawa Senators", "ml", "home", null, "DRAFTKINGS", -138, t42),
      makeJsonlTick("g1", "Edmonton Oilers", "Ottawa Senators", "ml", "home", null, "DRAFTKINGS", -150, t35),

      // Wave 2 (Game 2 TOTAL OVER_STEAM: 5.5 -> 6.0 even though Over juice goes -125 -> +100):
      // PINNACLE moves first at T-30m, 4C follows at T-28m (+120s), DRAFTKINGS last at T-20m (+600s)
      makeJsonlTick("g2", "Florida Panthers", "Detroit Red Wings", "tot", "over", 5.5, "PINNACLE", -125, t45),
      makeJsonlTick("g2", "Florida Panthers", "Detroit Red Wings", "tot", "over", 6.0, "PINNACLE", 100, t30),
      makeJsonlTick("g2", "Florida Panthers", "Detroit Red Wings", "tot", "over", 5.5, "4C", -122, t45),
      makeJsonlTick("g2", "Florida Panthers", "Detroit Red Wings", "tot", "over", 6.0, "4C", 102, t28),
      makeJsonlTick("g2", "Florida Panthers", "Detroit Red Wings", "tot", "over", 5.5, "DRAFTKINGS", -120, t45),
      makeJsonlTick("g2", "Florida Panthers", "Detroit Red Wings", "tot", "over", 6.0, "DRAFTKINGS", -105, t20),

      // Post-tip live tick should be ignored
      makeJsonlTick("g2", "Florida Panthers", "Detroit Red Wings", "tot", "over", 6.5, "FANDUEL", -110, tPost, true),
    ].join("\n");

    const batch = OddsFeedNormalizer.parseFlatTicksJsonl(jsonl);
    const report = PreTipMovementAnalyzer.analyze(
      batch.ticks,
      DEFAULT_NHL_PRETIP_CONFIG,
      { nowMs: t12 },
    );

    expect(report.provenance.eventCount).toBe(2);
    expect(report.provenance.bookCount).toBe(3);
    expect(report.provenance.delayedFeed).toBe(true);
    expect(report.provenance.isStale).toBe(false);
    expect(report.waves.length).toBe(2);

    const mlWave = report.waves.find((w) => w.market === "ML")!;
    expect(mlWave.direction).toBe("HOME_STEAM");
    expect(mlWave.firstMovers).toEqual(["PINNACLE"]);
    expect(mlWave.lastMovers).toEqual(["DRAFTKINGS"]);
    expect(mlWave.bookCount).toBe(3);
    expect(mlWave.sequence.map((s) => [s.bookCode, s.lagFromFirstSec])).toEqual([
      ["PINNACLE", 0],
      ["4C", 180],
      ["DRAFTKINGS", 600],
    ]);

    const totWave = report.waves.find((w) => w.market === "TOTAL")!;
    expect(totWave.direction).toBe("OVER_STEAM");
    expect(totWave.maxAbsLineDelta).toBe(0.5);
    expect(totWave.firstMovers).toEqual(["PINNACLE"]);
    expect(totWave.lastMovers).toEqual(["DRAFTKINGS"]);
    expect(totWave.spanSec).toBe(600);

    const pin = report.leaderboard.find((b) => b.bookCode === "PINNACLE")!;
    const dk = report.leaderboard.find((b) => b.bookCode === "DRAFTKINGS")!;
    const fourC = report.leaderboard.find((b) => b.bookCode === "4C")!;

    expect(pin.role).toBe("LEADER");
    expect(pin.firstMoverPct).toBe(100);
    expect(pin.medianLagSec).toBe(0);

    expect(fourC.role).toBe("FOLLOWER");
    expect(fourC.medianLagSec).toBe(150);

    expect(dk.role).toBe("LAGGARD");
    expect(dk.lastMoverPct).toBe(100);
    expect(dk.medianLagSec).toBe(600);

    const md = PreTipReportRenderer.formatMarkdown(report);
    expect(md).toContain("Sportsbook First/Last-Mover Leaderboard");
    expect(md).toContain("PINNACLE");
    expect(md).toContain("OVER_STEAM");

    const tg = PreTipReportRenderer.formatTelegramHtml(report);
    expect(tg).toContain("NHL T-60m Odds Movement");
    expect(tg).toContain("PINNACLE");
  });

  test("marks single-wave books as INSUFFICIENT_SAMPLE and stale when older than staleAfterMs", () => {
    const startMs = Date.parse("2026-11-12T01:00:00.000Z");
    const jsonl = [
      JSON.stringify({
        gameExternalId: "g-solo",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: new Date(startMs).toISOString(),
        isLive: false,
        homeName: "Dallas Stars",
        awayName: "St. Louis Blues",
        marketType: "ml",
        side: "home",
        lineValue: null,
        bookCode: "BETMGM",
        price: -140,
        observedAtMs: startMs - 40 * 60_000,
      }),
      JSON.stringify({
        gameExternalId: "g-solo",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: new Date(startMs).toISOString(),
        isLive: false,
        homeName: "Dallas Stars",
        awayName: "St. Louis Blues",
        marketType: "ml",
        side: "home",
        lineValue: null,
        bookCode: "BETMGM",
        price: -160,
        observedAtMs: startMs - 25 * 60_000,
      }),
      JSON.stringify({
        gameExternalId: "g-solo",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: new Date(startMs).toISOString(),
        isLive: false,
        homeName: "Dallas Stars",
        awayName: "St. Louis Blues",
        marketType: "ml",
        side: "home",
        lineValue: null,
        bookCode: "CAESARS",
        price: -140,
        observedAtMs: startMs - 40 * 60_000,
      }),
      JSON.stringify({
        gameExternalId: "g-solo",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: new Date(startMs).toISOString(),
        isLive: false,
        homeName: "Dallas Stars",
        awayName: "St. Louis Blues",
        marketType: "ml",
        side: "home",
        lineValue: null,
        bookCode: "CAESARS",
        price: -158,
        observedAtMs: startMs - 20 * 60_000,
      }),
    ].join("\n");

    const batch = OddsFeedNormalizer.parseFlatTicksJsonl(jsonl);
    const report = PreTipMovementAnalyzer.analyze(
      batch.ticks,
      DEFAULT_NHL_PRETIP_CONFIG,
      { nowMs: startMs + 5 * 3_600_000 },
    );
    expect(report.provenance.isStale).toBe(true);
    expect(report.leaderboard[0]?.role).toBe("INSUFFICIENT_SAMPLE");
  });

  test("updates startMs from later non-live ticks when puck drop pushes back, while ignoring subsequent live ticks", () => {
    const startEarly = "2026-11-11T00:07:00.000Z";
    const startPushed = "2026-11-11T00:15:00.000Z";
    const obsAnchor = Date.parse("2026-11-10T15:41:54.887Z"); // inside 12h anchor of 23:15Z window start
    const obsPushedPreLive = Date.parse("2026-11-11T00:13:39.440Z");
    const obsLive = Date.parse("2026-11-11T00:20:00.000Z");

    const jsonl = [
      JSON.stringify({
        gameExternalId: "nhl-shift",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: startEarly,
        isLive: false,
        homeName: "Montreal Canadiens",
        awayName: "Minnesota Wild",
        marketType: "ml",
        side: "home",
        lineValue: null,
        bookCode: "4C",
        price: 115,
        observedAtMs: obsAnchor,
      }),
      JSON.stringify({
        gameExternalId: "nhl-shift",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: startPushed,
        isLive: false,
        homeName: "Montreal Canadiens",
        awayName: "Minnesota Wild",
        marketType: "ml",
        side: "home",
        lineValue: null,
        bookCode: "4C",
        price: 123,
        observedAtMs: obsPushedPreLive,
      }),
      JSON.stringify({
        gameExternalId: "nhl-shift",
        sport: "hockey",
        league: "NHL",
        propSubject: null,
        startUtc: "2026-11-11T00:25:00.000Z",
        isLive: true,
        homeName: "Montreal Canadiens",
        awayName: "Minnesota Wild",
        marketType: "ml",
        side: "home",
        lineValue: null,
        bookCode: "4C",
        price: 109,
        observedAtMs: obsLive,
      }),
    ].join("\n");

    const batch = OddsFeedNormalizer.parseFlatTicksJsonl(jsonl);
    const report = PreTipMovementAnalyzer.analyze(
      batch.ticks,
      DEFAULT_NHL_PRETIP_CONFIG,
      { nowMs: Date.parse(startPushed) },
    );

    expect(report.events.length).toBe(1);
    expect(report.events[0]?.startIso).toBe(startPushed);
    expect(report.moves.length).toBe(1);
    expect(report.moves[0]?.fromPrice).toBe(115);
    expect(report.moves[0]?.toPrice).toBe(123);
  });
});
