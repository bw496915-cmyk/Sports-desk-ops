import { describe, expect, test } from "bun:test";
import {
  type DisplayLineSetLabel,
  GsliveShellConfigError,
  brandRawLineSet,
  buildDiffusionTopicKey,
  buildEventDiffusionTopics,
  buildLiveDiffusionTopicKey,
  buildPrematchDiffusionTopicKey,
  decodeLineSetDisplayLabel,
  normalizeGsliveBoolean,
  normalizeGsliveFlavor,
  normalizeGsliveInt,
  normalizeGsliveShellConfig,
  normalizeSafeWebSocketUrl,
  normalizeStatScoreIdV3,
  parseDiffusionTopicKey,
  parseGsliveShellHtml,
  scrubGsliveShellSecrets,
} from "../src/lib/gslive_shell_config.ts";

const SYNTHETIC_CRED = "SYNTHETIC_TEST_CRED_PLACEHOLDER";

function buildPrematchHtmlSample(): string {
  return `<!doctype html>
<html>
  <head>
    <title>GS Betting</title>
  </head>
  <body>
    <react-interface ng-if="layoutService.shouldShowSportsMenu()"
      config="{ component: 'LeftSideBar', prop: { asHorizontalMenu: true } }">
    </react-interface>
    <script type="module" charset="utf-8" id="gsLiveCfg">
      angular.module('gsLive')
        .constant('FLAVOR', 'prematch')
        .constant('LINE_SET', 'U0VWU1NWUkJSMFU9')
        .constant('PARTNER_ID', '118')
        .constant('INITIAL_GROUP_ID', '11869')
        .constant('ESPORTS_ID', '114')
        .constant('TRANSLATIONS_VERSION', '1797179821')
        .constant('PARTNER_NAME', 'BK2')
        .constant('PARTNER_COMPANY_NAME', 'the office')
        .constant('CURRENCY', 'USD')
        .constant('ROUND_US_ODDS_DOWN', false)
        .constant('DIFFUSION_HOST', 'production.us.diffusion.cloud')
        .constant('DIFFUSION_PRINCIPAL', 'reader')
        .constant('DIFFUSION_CREDENTIALS', '${SYNTHETIC_CRED}')
        .constant('HIDE_STATSCORE', false)
        .constant('IS_VERBOSE', '')
        .constant('IS_ANONYMOUS', !!0)
        .constant('PARTNER_PREFERENCES', {
          linesService: 'main',
          oddsFormat: 'american',
          roundUSOddsDown: 0,
          preferQueueMarketCoefficients: true,
          useCustomWebSocket: true,
          customWebSocketUrl: 'wss://pandora.ganchrow.com',
          statScoreIdv3: '51901',
          defaultWagerAmount: 50,
          defaultFreeBetId: 519,
          marketTagOrder: { "5": ["Goals", "Shots on Target", "Scoring"] },
          useHouseSettings: ['roundUSOddsDown', 'preferQueueMarketCoefficients']
        });
    </script>
  </body>
</html>`;
}

function buildLiveHtmlSample(): string {
  return `<!doctype html>
<html>
  <head>
    <title>GS Live In-Play</title>
  </head>
  <body>
    <react-interface config="{ component: 'LeftSideBar', props: { asHorizontalMenu: true } }">
    </react-interface>
    <script type="module" id="gsLiveCfg">
      angular.module('gsLive')
        .constant('FLAVOR', 'live')
        .constant('LINE_SET', 'U0VWU1NWUkJSMFU9')
        .constant('PARTNER_ID', 118)
        .constant('TRANSLATIONS_VERSION', 1797179900)
        .constant('HIDE_STATSCORE', !!1)
        .constant('DIFFUSION_HOST', 'production.us.diffusion.cloud')
        .constant('DIFFUSION_PRINCIPAL', 'reader')
        .constant('PARTNER_PREFERENCES', {
          linesService: 'main',
          oddsFormat: 'decimal',
          roundUSOddsDown: 1,
          preferQueueMarketCoefficients: false,
          useCustomWebSocket: true,
          customWebSocketUrl: 'wss://pandora.ganchrow.com',
          statScoreIdv3: 77412,
          defaultWagerAmount: 100
        });
    </script>
  </body>
</html>`;
}

describe("gslive_shell_config", () => {
  test("parses FLAVOR='prematch' shell, extracts StatScore fields, redacts credentials, and detects LeftSideBar prop typo", () => {
    const html = buildPrematchHtmlSample();
    const scrubbed = scrubGsliveShellSecrets(html);
    expect(scrubbed).not.toContain(SYNTHETIC_CRED);
    expect(scrubbed).toContain("[REDACTED_DIFFUSION_CREDENTIAL]");

    const cfg = parseGsliveShellHtml(html);
    expect(cfg.flavor).toBe("prematch");
    expect(cfg.linesService).toBe("main");
    expect(String(cfg.lineSetRaw)).toBe("U0VWU1NWUkJSMFU9");
    expect(String(cfg.lineSetDisplay)).toBe("HERITAGE");
    expect(cfg.partnerId).toBe(118);
    expect(cfg.initialGroupId).toBe(11869);
    expect(cfg.esportsId).toBe(114);
    expect(cfg.translationsVersion).toBe(1797179821);
    expect(cfg.partnerName).toBe("BK2");
    expect(cfg.companyName).toBe("the office");
    expect(cfg.currency).toBe("USD");
    expect(cfg.oddsFormat).toBe("american");
    expect(cfg.roundUsOddsDown).toBe(false);
    expect(cfg.roundUsOddsDownConflict).toBe(false);
    expect(cfg.preferQueueMarketCoefficients).toBe(true);
    expect(cfg.useCustomWebSocket).toBe(true);
    expect(cfg.customWebSocketUrl).toBe("wss://pandora.ganchrow.com");
    expect(cfg.diffusionHost).toBe("production.us.diffusion.cloud");
    expect(cfg.diffusionPrincipal).toBe("reader");
    expect(cfg.hasExposedDiffusionCredentials).toBe(true);
    expect(cfg.hideStatScore).toBe(false);
    expect(String(cfg.statScoreIdv3)).toBe("51901");
    expect(cfg.statScoreEnabled).toBe(true);
    expect(cfg.defaultWagerAmount).toBe(50);
    expect(cfg.defaultFreeBetId).toBe(519);
    expect(cfg.useHouseSettings).toEqual([
      "roundUSOddsDown",
      "preferQueueMarketCoefficients",
    ]);
    expect(cfg.leftSideBarPropTypoDetected).toBe(true);
    expect(cfg.pageTitle).toBe("GS Betting");

    // Plaintext credential never survives in normalized config
    expect(JSON.stringify(cfg)).not.toContain(SYNTHETIC_CRED);
    expect(Bun.inspect(cfg, { depth: 5 })).not.toContain(SYNTHETIC_CRED);
  });

  test("parses FLAVOR='live' shell with HIDE_STATSCORE=!!1 and numeric statScoreIdv3", () => {
    const cfg = parseGsliveShellHtml(buildLiveHtmlSample());
    expect(cfg.flavor).toBe("live");
    expect(cfg.linesService).toBe("main");
    expect(String(cfg.lineSetRaw)).toBe("U0VWU1NWUkJSMFU9");
    expect(String(cfg.lineSetDisplay)).toBe("HERITAGE");
    expect(cfg.partnerId).toBe(118);
    expect(cfg.oddsFormat).toBe("decimal");
    expect(cfg.roundUsOddsDown).toBe(true);
    expect(cfg.hasExposedDiffusionCredentials).toBe(false);
    expect(cfg.hideStatScore).toBe(true);
    expect(String(cfg.statScoreIdv3)).toBe("77412");
    expect(cfg.statScoreEnabled).toBe(false);
    expect(cfg.leftSideBarPropTypoDetected).toBe(false);
    expect(cfg.pageTitle).toBe("GS Live In-Play");
  });

  test("builds and parses live/prematch Diffusion topic keys using raw LINE_SET (never decoded)", () => {
    const prematchCfg = parseGsliveShellHtml(buildPrematchHtmlSample());
    const rawSet = brandRawLineSet("U0VWU1NWUkJSMFU9");
    const displayLabel = decodeLineSetDisplayLabel(rawSet);
    expect(String(displayLabel)).toBe("HERITAGE");

    const badDisplayArg: DisplayLineSetLabel = displayLabel;
    const forbiddenDisplayScope = {
      flavor: "live" as const,
      linesService: "main",
      lineSetRaw: badDisplayArg,
    };
    // @ts-expect-error DisplayLineSetLabel must never be used as raw wire LINE_SET in buildDiffusionTopicKey
    buildDiffusionTopicKey(forbiddenDisplayScope, "scores");
    // @ts-expect-error DisplayLineSetLabel must never be used as raw wire LINE_SET in buildLiveDiffusionTopicKey
    buildLiveDiffusionTopicKey(forbiddenDisplayScope, "scores");

    expect(
      String(
        buildDiffusionTopicKey(prematchCfg, "eventCoefficients", 197769761),
      ),
    ).toBe("prematch.main.U0VWU1NWUkJSMFU9.eventCoefficients.197769761");

    // Live Diffusion topic keys built directly from prematch shell config
    expect(
      String(
        buildLiveDiffusionTopicKey(prematchCfg, "eventCoefficients", 210157911),
      ),
    ).toBe("live.main.U0VWU1NWUkJSMFU9.eventCoefficients.210157911");
    expect(String(buildLiveDiffusionTopicKey(prematchCfg, "eventData"))).toBe(
      "live.main.U0VWU1NWUkJSMFU9.eventData",
    );
    expect(
      String(buildPrematchDiffusionTopicKey(prematchCfg, "eventData")),
    ).toBe("prematch.main.U0VWU1NWUkJSMFU9.eventData");

    const liveTopics = buildEventDiffusionTopics(
      prematchCfg,
      210767261,
      "live",
    );
    expect(liveTopics).toEqual({
      eventData:
        "live.main.U0VWU1NWUkJSMFU9.eventData" as typeof liveTopics.eventData,
      eventCoefficients:
        "live.main.U0VWU1NWUkJSMFU9.eventCoefficients.210767261" as typeof liveTopics.eventCoefficients,
      marketData:
        "live.main.U0VWU1NWUkJSMFU9.marketData.210767261" as typeof liveTopics.marketData,
      scores:
        "live.main.U0VWU1NWUkJSMFU9.scores.210767261" as typeof liveTopics.scores,
      liveStats:
        "live.main.U0VWU1NWUkJSMFU9.liveStats.210767261" as typeof liveTopics.liveStats,
    });

    const parsed = parseDiffusionTopicKey(liveTopics.scores);
    expect(parsed.flavor).toBe("live");
    expect(parsed.linesService).toBe("main");
    expect(String(parsed.lineSetRaw)).toBe("U0VWU1NWUkJSMFU9");
    expect(String(parsed.lineSetDisplay)).toBe("HERITAGE");
    expect(parsed.cacheName).toBe("scores");
    expect(String(parsed.eventId)).toBe("210767261");

    const parsedNoEvent = parseDiffusionTopicKey(liveTopics.eventData);
    expect(parsedNoEvent.eventId).toBeNull();
    expect(parsedNoEvent.cacheName).toBe("eventData");
  });

  test("normalizes constants, detects flag conflicts, scrubs JSON credentials, and fails closed on invalid inputs", () => {
    expect(normalizeGsliveFlavor("PREMATCH")).toBe("prematch");
    expect(normalizeGsliveFlavor(" live ")).toBe("live");
    expect(() => normalizeGsliveFlavor("future")).toThrow(
      GsliveShellConfigError,
    );
    expect(() => normalizeGsliveFlavor(null)).toThrow(
      /ERR_GSLIVE_SHELL_FLAVOR/,
    );

    expect(normalizeGsliveBoolean("")).toBe(false);
    expect(normalizeGsliveBoolean("!!0", true)).toBe(false);
    expect(normalizeGsliveBoolean("!!1")).toBe(true);
    expect(normalizeGsliveBoolean(0, true)).toBe(false);
    expect(normalizeGsliveBoolean(1)).toBe(true);
    expect(normalizeGsliveBoolean(undefined, true)).toBe(true);

    expect(normalizeGsliveInt("1797179821")).toBe(1797179821);
    expect(normalizeGsliveInt(118)).toBe(118);
    expect(normalizeGsliveInt("")).toBeNull();
    expect(normalizeGsliveInt("abc")).toBeNull();
    expect(normalizeGsliveInt(1.5)).toBeNull();

    expect(normalizeStatScoreIdV3("undefined")).toBeNull();
    expect(normalizeStatScoreIdV3("null")).toBeNull();
    expect(normalizeStatScoreIdV3("")).toBeNull();
    expect(normalizeStatScoreIdV3(0)).toBeNull();
    expect(String(normalizeStatScoreIdV3(" 99812 "))).toBe("99812");

    expect(normalizeSafeWebSocketUrl("wss://pandora.ganchrow.com/")).toBe(
      "wss://pandora.ganchrow.com",
    );
    expect(() => normalizeSafeWebSocketUrl("ws+unix:/var/run/sock")).toThrow(
      /ERR_GSLIVE_SHELL_WS_URL/,
    );
    expect(() => normalizeSafeWebSocketUrl("javascript:alert(1)")).toThrow(
      /ERR_GSLIVE_SHELL_WS_URL/,
    );
    expect(() => normalizeSafeWebSocketUrl("not-a-url")).toThrow(
      /ERR_GSLIVE_SHELL_WS_URL/,
    );

    const conflictCfg = normalizeGsliveShellConfig({
      FLAVOR: "live",
      LINE_SET: "U0VWU1NWUkJSMFU9",
      ROUND_US_ODDS_DOWN: false,
      DIFFUSION_CREDENTIALS: SYNTHETIC_CRED,
      PARTNER_PREFERENCES: {
        roundUSOddsDown: 1,
        HIDE_STATSCORE: "false",
        STATSCORE_ID_V3: "44210",
      },
    });
    expect(conflictCfg.roundUsOddsDownConflict).toBe(true);
    expect(conflictCfg.roundUsOddsDown).toBe(false);
    expect(conflictCfg.hasExposedDiffusionCredentials).toBe(true);
    expect(String(conflictCfg.statScoreIdv3)).toBe("44210");
    expect(conflictCfg.statScoreEnabled).toBe(true);
    expect(JSON.stringify(conflictCfg)).not.toContain(SYNTHETIC_CRED);

    const jsonLog = `{"DIFFUSION_CREDENTIALS":"${SYNTHETIC_CRED}"}`;
    expect(scrubGsliveShellSecrets(jsonLog)).toBe(
      '{"DIFFUSION_CREDENTIALS":"[REDACTED_DIFFUSION_CREDENTIAL]"}',
    );

    expect(() => brandRawLineSet("")).toThrow(/ERR_GSLIVE_SHELL_LINESET/);
    expect(() => brandRawLineSet("bad.token")).toThrow(
      /ERR_GSLIVE_SHELL_LINESET/,
    );
    expect(() => buildLiveDiffusionTopicKey(conflictCfg, "scores", 0)).toThrow(
      /ERR_GSLIVE_SHELL_EVENT_ID/,
    );
    expect(() =>
      buildLiveDiffusionTopicKey(conflictCfg, "scores", "abc"),
    ).toThrow(/ERR_GSLIVE_SHELL_EVENT_ID/);
    expect(() => parseDiffusionTopicKey("only.three.parts")).toThrow(
      /ERR_GSLIVE_SHELL_TOPIC_FORMAT/,
    );
    expect(() =>
      parseDiffusionTopicKey("live.main.U0VWU1NWUkJSMFU9.unknownCache"),
    ).toThrow(/ERR_GSLIVE_SHELL_CACHE_NAME/);
  });

  test("scans comments, escapes, double-quoted secrets, non-base64 LINE_SET, and company/siteName fallbacks", () => {
    const rawHtmlWithComments = `<!doctype html>
      <html>
        <head><title>  Sportsbook Desk\\u0020 </title></head>
        <body>
          <script id="gsLiveCfg">
            // leading comment before module
            angular.module("gsLive")
              /* block comment inside chain */
              .constant("FLAVOR", "live")
              .constant("LINE_SET", "HERITAGE_DIRECT")
              .constant("DIFFUSION_CREDENTIALS", "${SYNTHETIC_CRED}")
              .constant("HIDE_STATSCORE", !1)
              .constant("ROUND_US_ODDS_DOWN", !0)
              .constant("PARTNER_PREFERENCES", {
                // nested comment
                linesService: "alt1",
                siteName: "desk-office",
                oddsFormat: "Decimal",
                useCustomWebSocket: false,
                customWebSocketUrl: "",
                statScoreIdv3: "sc-771\\u0032"
              });
          </script>
        </body>
      </html>`;

    const scrubbed = scrubGsliveShellSecrets(rawHtmlWithComments);
    expect(scrubbed).toContain('"[REDACTED_DIFFUSION_CREDENTIAL]"');
    expect(scrubbed).not.toContain(SYNTHETIC_CRED);

    const parsed = parseGsliveShellHtml(rawHtmlWithComments);
    expect(parsed.flavor).toBe("live");
    expect(parsed.linesService).toBe("alt1");
    expect(String(parsed.lineSetRaw)).toBe("HERITAGE_DIRECT");
    expect(String(parsed.lineSetDisplay)).toBe("HERITAGE_DIRECT");
    expect(parsed.companyName).toBe("desk-office");
    expect(parsed.oddsFormat).toBe("decimal");
    expect(parsed.hideStatScore).toBe(false);
    expect(parsed.roundUsOddsDown).toBe(true);
    expect(parsed.roundUsOddsDownConflict).toBe(false);
    expect(parsed.useCustomWebSocket).toBe(false);
    expect(parsed.customWebSocketUrl).toBeNull();
    expect(String(parsed.statScoreIdv3)).toBe("sc-7712");
    expect(parsed.statScoreEnabled).toBe(true);
    expect(parsed.hasExposedDiffusionCredentials).toBe(true);
    expect(parsed.useHouseSettings).toEqual([]);
    expect(
      String(buildLiveDiffusionTopicKey(parsed, "marketData", 987654)),
    ).toBe("live.alt1.HERITAGE_DIRECT.marketData.987654");

    expect(() =>
      parseGsliveShellHtml(
        "<script id='gsLiveCfg'>.constant('FLAVOR', 'live')</script>",
      ),
    ).toThrow(/ERR_GSLIVE_SHELL_LINESET/);
    expect(() =>
      buildDiffusionTopicKey(parsed, "unknown" as unknown as "scores"),
    ).toThrow(/ERR_GSLIVE_SHELL_CACHE_NAME/);
    expect(() =>
      buildDiffusionTopicKey(
        {
          flavor: "live",
          linesService: "bad service",
          lineSetRaw: parsed.lineSetRaw,
        },
        "scores",
      ),
    ).toThrow(/ERR_GSLIVE_SHELL_TOPIC_SEGMENT/);
  });

  test("handles parser depth/syntax faults, topic permutation matrix, and non-string defaults", () => {
    // Reject unterminated string literal inside gsLiveCfg
    expect(() =>
      parseGsliveShellHtml(
        "<script id='gsLiveCfg'>.constant('FLAVOR', 'live);</script>",
      ),
    ).toThrow(/ERR_GSLIVE_SHELL_PARSE/);

    // Reject unsupported expression literal token
    expect(() =>
      parseGsliveShellHtml(
        "<script id='gsLiveCfg'>.constant('FLAVOR', window.foo);</script>",
      ),
    ).toThrow(/ERR_GSLIVE_SHELL_PARSE/);

    // Reject excessive nesting depth (> 16) safely
    const deepNested = `${"[".repeat(20)}1${"]".repeat(20)}`;
    expect(() =>
      parseGsliveShellHtml(
        `<script id='gsLiveCfg'>.constant('DEEP', ${deepNested});</script>`,
      ),
    ).toThrow(/ERR_GSLIVE_SHELL_PARSE/);

    // Handles non-array / non-object PARTNER_PREFERENCES gracefully
    const minimalCfg = normalizeGsliveShellConfig({
      FLAVOR: "prematch",
      LINE_SET: "U0VWU1NWUkJSMFU9",
      PARTNER_PREFERENCES: null,
      CURRENCY: "",
    });
    expect(minimalCfg.currency).toBe("USD");
    expect(minimalCfg.oddsFormat).toBe("american");
    expect(minimalCfg.linesService).toBe("main");
    expect(minimalCfg.statScoreEnabled).toBe(false);
    expect(minimalCfg.useHouseSettings).toEqual([]);

    // Non-string customWebSocketUrl rejects cleanly
    expect(() => normalizeSafeWebSocketUrl(12345)).toThrow(
      /ERR_GSLIVE_SHELL_WS_URL/,
    );
    expect(normalizeSafeWebSocketUrl("   ")).toBeNull();

    // Non-printable base64 decode stops safely before corrupting display label
    const binaryB64 = Buffer.from([0x00, 0x01, 0x02]).toString("base64");
    const rawBinToken = brandRawLineSet(binaryB64);
    expect(String(decodeLineSetDisplayLabel(rawBinToken))).toBe(binaryB64);

    // Every cacheName builds and round-trips identically for prematch and live
    const cacheNames = [
      "eventData",
      "eventCoefficients",
      "marketData",
      "scores",
      "liveStats",
    ] as const;
    for (const flavor of ["prematch", "live"] as const) {
      for (const cacheName of cacheNames) {
        const withEvent =
          flavor === "live"
            ? buildLiveDiffusionTopicKey(minimalCfg, cacheName, 555001)
            : buildPrematchDiffusionTopicKey(minimalCfg, cacheName, 555001);
        const reparsed = parseDiffusionTopicKey(withEvent);
        expect(reparsed.flavor).toBe(flavor);
        expect(reparsed.cacheName).toBe(cacheName);
        expect(String(reparsed.eventId)).toBe("555001");
        expect(String(reparsed.lineSetRaw)).toBe("U0VWU1NWUkJSMFU9");
        expect(String(reparsed.lineSetDisplay)).toBe("HERITAGE");
      }
    }
  });
});
