import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runTaxonomyCli } from "../cli/sportsdesk_taxonomy_cli.ts";
import {
  PPM_MARKET_CLASS_HEX,
  TaxonomyCliError,
  buildBaseTaxonomyCodeRegistry,
  buildTaxonomyCodeRegistry,
  decodeMarketMaskDetails,
  expandIdSpec,
  findExactTaxonomyCode,
  formatTaxonomyTable,
  loadPpmMarketMapEntries,
  normalizeSearchToken,
  parseMarketIdValue,
  parseMaskValue,
  parsePpmScopeValue,
  resolvePpmClassColor,
  searchTaxonomyCodes,
} from "../src/lib/taxonomy_code_registry.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLI_PATH = resolve(REPO_ROOT, "cli/sportsdesk_taxonomy_cli.ts");

function runCapture(
  argv: readonly string[],
  stdinOrOpts?:
    | string
    | {
        readonly stdinText?: string | undefined;
        readonly isTTY?: boolean | undefined;
      },
) {
  const out: string[] = [];
  const err: string[] = [];
  const opts =
    typeof stdinOrOpts === "string"
      ? { stdinText: stdinOrOpts }
      : (stdinOrOpts ?? {});
  return runTaxonomyCli(argv, {
    stdout: (chunk) => out.push(chunk),
    stderr: (chunk) => err.push(chunk),
    stdinText: opts.stdinText,
    isTTY: opts.isTTY ?? false,
  }).then((exitCode) => ({
    exitCode,
    stdout: out.join("\n"),
    stderr: err.join("\n"),
  }));
}

describe("taxonomy_code_registry", () => {
  test("finds throwins across Taxonomy Family, aliases, and STAT_CAT tokens regardless of punctuation", () => {
    const entries = buildBaseTaxonomyCodeRegistry();

    expect(normalizeSearchToken("throw-ins")).toBe("throwins");
    expect(normalizeSearchToken("THROW_INS")).toBe("throwins");

    const q1 = searchTaxonomyCodes(entries, { query: "throwins" });
    const q2 = searchTaxonomyCodes(entries, { query: "throw-in" });
    const q3 = searchTaxonomyCodes(entries, { query: "THROW_INS" });

    expect(q1.map((e) => e.code)).toContain("SOCCER_TEAM_THROW_INS");
    expect(q1.map((e) => e.code)).toContain("SOCCER_MATCH_THROW_INS");
    expect(q1.map((e) => e.code)).toContain("THROW_INS");
    expect(q2.map((e) => e.code)).toContain("SOCCER_TEAM_THROW_INS");
    expect(q3.map((e) => e.code)).toContain("THROW_INS");
    expect(q3.map((e) => e.code)).toContain("SOCCER_TEAM_THROW_INS");
  });

  test("filters cleanly by sport, bridge, channel, category, mask, profile, period, and subsport", () => {
    const entries = buildBaseTaxonomyCodeRegistry();

    const soccerFamilies = searchTaxonomyCodes(entries, {
      sport: "soccer",
      kinds: ["taxonomy_family"],
    });
    expect(soccerFamilies.length).toBeGreaterThanOrEqual(8);
    expect(soccerFamilies.every((e) => e.sport === "Soccer")).toBe(true);

    const p118Micro = searchTaxonomyCodes(entries, {
      bridge: "PARTNER_118",
      mask: 0x30,
      kinds: ["taxonomy_family"],
    });
    expect(p118Micro.map((e) => e.code)).toContain("SOCCER_TEAM_THROW_INS");
    expect(p118Micro.map((e) => e.code)).toContain("SOCCER_MATCH_TACKLES");
    expect(p118Micro.map((e) => e.code)).not.toContain("FOOTBALL_ROUND_ROBIN");

    const f402Internet = searchTaxonomyCodes(entries, {
      bridge: "FANTASY_402",
      channel: "INTERNET",
      mask: 0x04,
      kinds: ["taxonomy_family"],
    });
    expect(f402Internet.map((e) => e.code)).toContain("FOOTBALL_ROUND_ROBIN");

    const profile202 = searchTaxonomyCodes(entries, {
      profile: "202",
      kinds: ["taxonomy_family", "profile"],
    });
    expect(profile202.map((e) => e.code)).toContain(
      "GSLIVE_MICRO_MARKET_SNIPER",
    );
    expect(profile202.map((e) => e.code)).toContain("SOCCER_TEAM_THROW_INS");

    const periods = searchTaxonomyCodes(entries, { kinds: ["period"] });
    expect(periods.map((e) => e.code)).toEqual(
      expect.arrayContaining(["game", "1h", "2h", "1q", "4q", "p1", "f5"]),
    );

    const subSports = searchTaxonomyCodes(entries, {
      kinds: ["subsport"],
      sport: "Football",
    });
    expect(subSports.map((e) => e.code)).toEqual(
      expect.arrayContaining(["NFL", "NCAAF"]),
    );

    const liveSubSports = searchTaxonomyCodes(entries, {
      kinds: ["subsport"],
      sport: "LIVE",
    });
    expect(liveSubSports.map((e) => e.code)).toEqual(
      expect.arrayContaining(["NFL_Live", "NCAAF_Live"]),
    );

    const teamProps = searchTaxonomyCodes(entries, {
      category: "TEAM_PROP",
      channel: "GSBUILDER",
    });
    expect(teamProps.map((e) => e.code)).toContain("SOCCER_TEAM_THROW_INS");
  });

  test("decodes MarketClassMask8 bits and matches profiles + families deterministically", () => {
    const entries = buildBaseTaxonomyCodeRegistry();

    expect(parseMaskValue("0x30")).toBe(48);
    expect(parseMaskValue("48")).toBe(48);
    expect(() => parseMaskValue("")).toThrow(TaxonomyCliError);
    expect(() => parseMaskValue("999")).toThrow(TaxonomyCliError);
    expect(() => parseMaskValue("0xgg")).toThrow(TaxonomyCliError);

    const micro = decodeMarketMaskDetails(entries, "0x30");
    expect(micro.mask).toBe(0x30);
    expect(micro.hex).toBe("0x30");
    expect(micro.flags.map((f) => f.code)).toEqual([
      "MKT_MICRO_MARKET",
      "MKT_NO_SHARP_ORACLE",
    ]);
    expect(micro.matchingProfiles.map((p) => p.code)).toContain(
      "GSLIVE_MICRO_MARKET_SNIPER",
    );
    expect(micro.matchingFamilies.map((f) => f.code)).toContain(
      "SOCCER_TEAM_THROW_INS",
    );

    const sgp = decodeMarketMaskDetails(entries, 0x2a);
    expect(sgp.flags.map((f) => f.code)).toEqual([
      "MKT_BETBUILDER_SGP",
      "MKT_PLAYER_PROP",
      "MKT_NO_SHARP_ORACLE",
    ]);
    expect(sgp.matchingProfiles.map((p) => p.code)).toContain(
      "GSLIVE_BETBUILDER_SGP",
    );

    const sentinel = decodeMarketMaskDetails(entries, "0x00");
    expect(sentinel.flags).toEqual([]);
    expect(sentinel.matchingProfiles.map((p) => p.code)).toContain(
      "F402_SENTINEL_MIRROR",
    );
  });

  test("hydrates captured 230-subSport Fantasy402 catalog when includeF402Catalog is enabled", async () => {
    const entries = await buildTaxonomyCodeRegistry({
      includeF402Catalog: true,
    });
    const f402Subs = entries.filter((e) => e.kind === "f402_subsport");
    expect(f402Subs.length).toBeGreaterThanOrEqual(200);

    const nflHits = searchTaxonomyCodes(entries, {
      kinds: ["f402_subsport"],
      query: "NFL",
    });
    expect(nflHits.map((e) => e.code)).toContain("Football/NFL");

    await expect(
      buildTaxonomyCodeRegistry({ catalogPath: "/nonexistent/catalog.json" }),
    ).rejects.toThrow(/ERR_TAXONOMY_CATALOG_READ/);
  });

  test("findExactTaxonomyCode matches code, profileNumber, or hex mask and emits bounded <= 88 char tables", () => {
    const entries = buildBaseTaxonomyCodeRegistry();

    expect(
      findExactTaxonomyCode(entries, "SOCCER_TEAM_THROW_INS").match?.code,
    ).toBe("SOCCER_TEAM_THROW_INS");
    expect(findExactTaxonomyCode(entries, "202").match?.code).toBe(
      "GSLIVE_MICRO_MARKET_SNIPER",
    );
    expect(findExactTaxonomyCode(entries, "0x30").match?.code).toBe(
      "GSLIVE_MICRO_MARKET_SNIPER",
    );

    const miss = findExactTaxonomyCode(entries, "throwinss");
    expect(miss.match).toBeNull();
    expect(miss.suggestions.length).toBeGreaterThan(0);

    const table = formatTaxonomyTable(entries.slice(0, 12));
    for (const line of table.split("\n")) {
      if (line.startsWith("|")) {
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(88);
      }
    }
    expect(formatTaxonomyTable([])).toContain("No matching taxonomy codes.");
  });
});

describe("sportsdesk-taxonomy CLI", () => {
  test("prints layered --help with copy-pasteable Examples on root and every subcommand", async () => {
    for (const argv of [
      [],
      ["--help"],
      ["search", "--help"],
      ["list", "--help"],
      ["show", "--help"],
      ["decode-mask", "--help"],
    ]) {
      const res = await runCapture(argv);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("Examples:");
    }
  });

  test("executes search, list, show, decode-mask, --stdin, --codes-only, and --json cleanly", async () => {
    const searchRes = await runCapture(["search", "throwins"]);
    expect(searchRes.exitCode).toBe(0);
    expect(searchRes.stdout).toContain("SOCCER_TEAM_THROW_INS");
    for (const line of searchRes.stdout.split("\n")) {
      if (line.startsWith("|")) {
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(88);
      }
    }

    const codesOnlyRes = await runCapture([
      "search",
      "throwins",
      "--kind",
      "taxonomy_family",
      "--codes-only",
    ]);
    expect(codesOnlyRes.exitCode).toBe(0);
    expect(codesOnlyRes.stdout.trim().split("\n")).toEqual([
      "SOCCER_MATCH_THROW_INS",
      "SOCCER_TEAM_THROW_INS",
    ]);

    const listJsonRes = await runCapture([
      "list",
      "--bridge",
      "PARTNER_118",
      "--mask=0x30",
      "--kind=taxonomy_family",
      "--json",
    ]);
    expect(listJsonRes.exitCode).toBe(0);
    const parsedList = JSON.parse(listJsonRes.stdout) as {
      count: number;
      results: Array<{ code: string }>;
    };
    expect(parsedList.count).toBeGreaterThanOrEqual(7);
    expect(parsedList.results.map((r) => r.code)).toContain(
      "SOCCER_TEAM_THROW_INS",
    );

    const showRes = await runCapture([
      "show",
      "SOCCER_TEAM_THROW_INS",
      "--json",
    ]);
    expect(showRes.exitCode).toBe(0);
    const parsedShow = JSON.parse(showRes.stdout) as {
      ok: boolean;
      match: { code: string; marketMaskHex: string };
    };
    expect(parsedShow.ok).toBe(true);
    expect(parsedShow.match.marketMaskHex).toBe("0x30");

    const showMiss = await runCapture(["show", "throwin_missing"]);
    expect(showMiss.exitCode).toBe(1);
    expect(showMiss.stderr).toContain("not found");

    const decodeRes = await runCapture(["decode-mask", "0x30", "--json"]);
    expect(decodeRes.exitCode).toBe(0);
    const parsedDecode = JSON.parse(decodeRes.stdout) as {
      hex: string;
      flags: Array<{ code: string }>;
    };
    expect(parsedDecode.hex).toBe("0x30");
    expect(parsedDecode.flags.map((f) => f.code)).toEqual([
      "MKT_MICRO_MARKET",
      "MKT_NO_SHARP_ORACLE",
    ]);

    const stdinRes = await runCapture(
      ["search", "--stdin", "--kind", "taxonomy_family", "--codes-only"],
      "throwins\nsog\nround robin\n",
    );
    expect(stdinRes.exitCode).toBe(0);
    const stdinLines = stdinRes.stdout.trim().split("\n");
    expect(stdinLines).toContain("SOCCER_TEAM_THROW_INS");
    expect(stdinLines).toContain("HOCKEY_PLAYER_SOG");
    expect(stdinLines).toContain("FOOTBALL_ROUND_ROBIN");
  });

  test("fails fast with exit 2 and actionable examples on invalid flags or arguments", async () => {
    for (const argv of [
      ["--bogus-flag"],
      ["boguscmd"],
      ["list", "--kind", "invalid_kind"],
      ["list", "--bridge", "UNKNOWN_BRIDGE"],
      ["list", "--mask", "0xzz"],
      ["list", "--limit", "0"],
      ["search"],
      ["show"],
      ["decode-mask"],
    ]) {
      const res = await runCapture(argv);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("Example:");
    }
  });

  test("executes directly as a subprocess CLI script (cli/sportsdesk_taxonomy_cli.ts)", () => {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        CLI_PATH,
        "search",
        "throwins",
        "--kind",
        "taxonomy_family",
        "--json",
      ],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    const payload = JSON.parse(proc.stdout.toString()) as {
      count: number;
      results: Array<{ code: string }>;
    };
    expect(payload.count).toBeGreaterThanOrEqual(2);
    expect(payload.results.map((r) => r.code)).toContain(
      "SOCCER_TEAM_THROW_INS",
    );
  });

  test("covers all 12 kinds, equals-form flags, short -q flag, limit, plain show/decode, and linked bin execution", async () => {
    const entries = await buildTaxonomyCodeRegistry({
      includeF402Catalog: true,
      includePpmMap: true,
    });
    const expectedKinds = [
      "taxonomy_family",
      "sport",
      "subsport",
      "period",
      "market",
      "market_bit",
      "profile",
      "channel",
      "stat_token",
      "p118_market_topic",
      "p118_market_code",
      "f402_subsport",
    ] as const;
    for (const kind of expectedKinds) {
      const byKind = searchTaxonomyCodes(entries, { kinds: [kind] });
      expect(byKind.length).toBeGreaterThan(0);
    }

    // Bare query flag without explicit verb routes to search
    const shortQ = await runCapture(["-q", "pra", "--codes-only"]);
    expect(shortQ.exitCode).toBe(0);
    expect(shortQ.stdout).toContain("BASKETBALL_PLAYER_COMBO");

    // Equals-form filter variants + --limit
    const eqRes = await runCapture([
      "list",
      "--query=throw",
      "--kind=taxonomy_family,stat_token",
      "--sport=soccer",
      "--bridge=PARTNER_118",
      "--channel=GSBUILDER",
      "--category=TEAM_PROP",
      "--profile=202",
      "--limit=1",
      "--json",
    ]);
    expect(eqRes.exitCode).toBe(0);
    const eqParsed = JSON.parse(eqRes.stdout) as {
      count: number;
      results: Array<{ code: string }>;
    };
    expect(eqParsed.count).toBe(1);
    expect(eqParsed.results[0]?.code).toBe("SOCCER_TEAM_THROW_INS");

    // Plain-text show (human + codes-only + json miss)
    const showPlain = await runCapture(["show", "SOCCER_TEAM_THROW_INS"]);
    expect(showPlain.exitCode).toBe(0);
    expect(showPlain.stdout).toContain(
      "SOCCER_TEAM_THROW_INS (taxonomy_family)",
    );
    expect(showPlain.stdout).toContain("mask: 0x30");

    const showCodeOnly = await runCapture(["show", "202", "--codes-only"]);
    expect(showCodeOnly.exitCode).toBe(0);
    expect(showCodeOnly.stdout.trim()).toBe("GSLIVE_MICRO_MARKET_SNIPER");

    const showMissJson = await runCapture([
      "show",
      "nonexistent_code_xyz",
      "--json",
    ]);
    expect(showMissJson.exitCode).toBe(1);
    const missPayload = JSON.parse(showMissJson.stdout) as {
      ok: boolean;
      match: unknown;
    };
    expect(missPayload.ok).toBe(false);
    expect(missPayload.match).toBeNull();

    // Plain-text & codes-only decode-mask
    const decodePlain = await runCapture(["decode-mask", "0x30"]);
    expect(decodePlain.exitCode).toBe(0);
    expect(decodePlain.stdout).toContain("Mask: 0x30 (decimal 48)");
    expect(decodePlain.stdout).toContain("Matching Profiles:");
    expect(decodePlain.stdout).toContain("Matching Taxonomy Families:");

    const decodeCodesOnly = await runCapture([
      "decode-mask",
      "0x2a",
      "--codes-only",
    ]);
    expect(decodeCodesOnly.exitCode).toBe(0);
    expect(decodeCodesOnly.stdout.trim().split("\n")).toEqual([
      "MKT_BETBUILDER_SGP",
      "MKT_PLAYER_PROP",
      "MKT_NO_SHARP_ORACLE",
    ]);

    // Catalog load via --include-f402-catalog & missing catalog error
    const f402Res = await runCapture([
      "search",
      "Football/NFL",
      "--include-f402-catalog",
      "--kind=f402_subsport",
      "--codes-only",
    ]);
    expect(f402Res.exitCode).toBe(0);
    expect(f402Res.stdout.trim().split("\n")[0]).toBe("Football/NFL");

    const badCat = await runCapture([
      "list",
      "--catalog=/nonexistent/f402.json",
    ]);
    expect(badCat.exitCode).toBe(2);
    expect(badCat.stderr).toContain("ERR_TAXONOMY_CATALOG_READ");
  });

  test("covers all 36 taxonomy families by alias, linked bin execution, and stdin edge cases", async () => {
    const entries = buildBaseTaxonomyCodeRegistry();
    const families = entries.filter((e) => e.kind === "taxonomy_family");
    expect(families).toHaveLength(36);

    const sampleAliases: ReadonlyArray<readonly [string, string]> = [
      ["throwins", "SOCCER_TEAM_THROW_INS"],
      ["match tackles", "SOCCER_MATCH_TACKLES"],
      ["corners", "SOCCER_CORNERS"],
      ["cards", "SOCCER_CARDS"],
      ["shots on target", "SOCCER_SHOTS"],
      ["pra", "BASKETBALL_PLAYER_COMBO"],
      ["3pm", "BASKETBALL_PLAYER_THREES"],
      ["anytime td", "FOOTBALL_PLAYER_TOUCHDOWNS"],
      ["passing", "FOOTBALL_PLAYER_PASSING"],
      ["rushing", "FOOTBALL_PLAYER_RUSHING"],
      ["receptions", "FOOTBALL_PLAYER_RECEIVING"],
      ["sog parlay", "HOCKEY_PLAYER_SOG"],
      ["saves", "HOCKEY_PLAYER_SAVES"],
      ["mlb prop", "BASEBALL_PLAYER_PROP"],
      ["team total", "CORE_TEAM_TOTAL"],
      ["6pt teaser", "MULTI_TEASER"],
      ["blocked", "SENTINEL_BLOCKED"],
    ];
    for (const [alias, expectedCode] of sampleAliases) {
      const hits = searchTaxonomyCodes(entries, {
        query: alias,
        kinds: ["taxonomy_family"],
      });
      expect(hits.map((h) => h.code)).toContain(expectedCode);
    }

    // Linked bin execution via node_modules/.bin/sportsdesk-taxonomy
    const linkedBin = resolve(
      REPO_ROOT,
      "node_modules/.bin/sportsdesk-taxonomy",
    );
    const linkedProc = Bun.spawnSync(
      [linkedBin, "decode-mask", "0x30", "--codes-only"],
      {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(linkedProc.exitCode).toBe(0);
    expect(linkedProc.stdout.toString().trim().split("\n")).toEqual([
      "MKT_MICRO_MARKET",
      "MKT_NO_SHARP_ORACLE",
    ]);

    // Stdin empty / miss returns exit 1
    const emptyStdin = await runCapture(
      ["search", "--stdin", "--json"],
      "no_match_zzz\n",
    );
    expect(emptyStdin.exitCode).toBe(1);
    expect(JSON.parse(emptyStdin.stdout).count).toBe(0);
  });

  test("validates complete registry invariants across market_bit, profile, channel, stat_token, period, and subsport", () => {
    const entries = buildBaseTaxonomyCodeRegistry();

    const marketBits = entries.filter((e) => e.kind === "market_bit");
    expect(marketBits.map((e) => [e.code, e.marketMaskHex])).toEqual([
      ["MKT_LIVE_IN_PLAY", "0x01"],
      ["MKT_BETBUILDER_SGP", "0x02"],
      ["MKT_CROSS_GAME_PARLAY", "0x04"],
      ["MKT_PLAYER_PROP", "0x08"],
      ["MKT_MICRO_MARKET", "0x10"],
      ["MKT_NO_SHARP_ORACLE", "0x20"],
    ]);

    const profiles = entries.filter((e) => e.kind === "profile");
    expect(
      profiles.map((e) => [e.profileNumber, e.code, e.bridges[0]]),
    ).toEqual([
      [101, "F402_REC_ROUND_ROBIN", "FANTASY_402"],
      [102, "F402_SENTINEL_MIRROR", "FANTASY_402"],
      [201, "GSLIVE_INPLAY_SHARP", "PARTNER_118"],
      [202, "GSLIVE_MICRO_MARKET_SNIPER", "PARTNER_118"],
      [203, "GSLIVE_BETBUILDER_SGP", "PARTNER_118"],
      [204, "GSLIVE_STANDARD_PLAYER_PROP", "PARTNER_118"],
      [301, "PM_ARB_GATEWAY_BRIDGE", "PM"],
    ]);
    for (const p of profiles) {
      expect(p.channels.length).toBeGreaterThan(0);
      expect(p.marketMaskHex).toMatch(/^0x[0-9a-f]{2}$/);
    }

    const channels = entries.filter((e) => e.kind === "channel");
    expect(channels.map((e) => [e.code, e.bridges[0], e.numericCode])).toEqual([
      ["GSBUILDER", "PARTNER_118", 5],
      ["GSLIVE", "PARTNER_118", 6],
      ["INTERNET", "FANTASY_402", 0],
      ["ALERT", "FANTASY_402", 1],
      ["BLOCKED", "PARTNER_118", 2],
      ["GATEWAY", "PM", 3],
      ["CSLEVEL2", "FANTASY_402", 4],
    ]);

    const statTokens = entries.filter((e) => e.kind === "stat_token");
    expect(statTokens.filter((e) => e.category === "STAT_CAT")).toHaveLength(
      10,
    );
    expect(statTokens.filter((e) => e.category === "PROP_SCOPE")).toHaveLength(
      5,
    );
    expect(statTokens.filter((e) => e.category === "ORACLE_TIER")).toHaveLength(
      4,
    );

    const periods = entries.filter((e) => e.kind === "period");
    expect(periods.length).toBeGreaterThanOrEqual(10);
    for (const period of periods) {
      expect(period.category).toMatch(/^PORTAL_P\d+$/);
      expect(period.label.length).toBeGreaterThan(0);
    }

    const subSports = entries.filter((e) => e.kind === "subsport");
    expect(subSports.map((e) => e.code)).toEqual(
      expect.arrayContaining(["NFL", "NCAAF", "NBA", "NCAAB", "NHL", "MLB"]),
    );

    const markets = entries.filter((e) => e.kind === "market");
    expect(markets.length).toBeGreaterThanOrEqual(4);
    expect(markets.every((m) => m.category === "MARKET_KIND")).toBe(true);

    const sports = entries.filter((e) => e.kind === "sport");
    expect(sports.length).toBeGreaterThanOrEqual(5);
    expect(sports.every((s) => s.category === "SPORT")).toBe(true);
  });

  test("decodes multi-bit MarketClassMask8 combinations and exact show lookups across profile IDs", () => {
    const entries = buildBaseTaxonomyCodeRegistry();

    const cases: ReadonlyArray<{
      readonly input: string | number;
      readonly expectedHex: string;
      readonly expectedBits: readonly string[];
      readonly expectedProfile?: string;
    }> = [
      {
        input: "0x01",
        expectedHex: "0x01",
        expectedBits: ["MKT_LIVE_IN_PLAY"],
        expectedProfile: "GSLIVE_INPLAY_SHARP",
      },
      {
        input: "0x03",
        expectedHex: "0x03",
        expectedBits: ["MKT_LIVE_IN_PLAY", "MKT_BETBUILDER_SGP"],
      },
      {
        input: "0x0b",
        expectedHex: "0x0b",
        expectedBits: [
          "MKT_LIVE_IN_PLAY",
          "MKT_BETBUILDER_SGP",
          "MKT_PLAYER_PROP",
        ],
      },
      {
        input: 48,
        expectedHex: "0x30",
        expectedBits: ["MKT_MICRO_MARKET", "MKT_NO_SHARP_ORACLE"],
        expectedProfile: "GSLIVE_MICRO_MARKET_SNIPER",
      },
      {
        input: "0x31",
        expectedHex: "0x31",
        expectedBits: [
          "MKT_LIVE_IN_PLAY",
          "MKT_MICRO_MARKET",
          "MKT_NO_SHARP_ORACLE",
        ],
      },
      {
        input: "0x3f",
        expectedHex: "0x3f",
        expectedBits: [
          "MKT_LIVE_IN_PLAY",
          "MKT_BETBUILDER_SGP",
          "MKT_CROSS_GAME_PARLAY",
          "MKT_PLAYER_PROP",
          "MKT_MICRO_MARKET",
          "MKT_NO_SHARP_ORACLE",
        ],
      },
    ];

    for (const c of cases) {
      const report = decodeMarketMaskDetails(entries, c.input);
      expect(report.hex).toBe(c.expectedHex);
      expect(report.flags.map((f) => f.code)).toEqual([...c.expectedBits]);
      if (c.expectedProfile) {
        expect(report.matchingProfiles.map((p) => p.code)).toContain(
          c.expectedProfile,
        );
      }
    }

    for (const bad of ["-1", "256", "0x100", "not-a-mask"]) {
      expect(() => parseMaskValue(bad)).toThrow(TaxonomyCliError);
    }

    expect(
      findExactTaxonomyCode(entries, "soccer_team_throw_ins").match?.code,
    ).toBe("SOCCER_TEAM_THROW_INS");
    expect(findExactTaxonomyCode(entries, "101").match?.code).toBe(
      "F402_REC_ROUND_ROBIN",
    );
    expect(findExactTaxonomyCode(entries, "301").match?.code).toBe(
      "PM_ARB_GATEWAY_BRIDGE",
    );
    expect(findExactTaxonomyCode(entries, "0x04").match?.code).toBe(
      "MKT_CROSS_GAME_PARLAY",
    );
  });

  test("rejects missing flag values, invalid filter values, and handles stdin/list edge cases", async () => {
    const valueFlags = [
      "-q",
      "--query",
      "--kind",
      "--sport",
      "--bridge",
      "--channel",
      "--category",
      "--mask",
      "--market-id",
      "--profile",
      "--catalog",
      "--ppm-map",
      "--ppm-scope",
      "--market-class",
      "--limit",
    ];
    for (const flag of valueFlags) {
      const eofRes = await runCapture(["list", flag]);
      expect(eofRes.exitCode).toBe(2);
      expect(eofRes.stderr).toContain("ERR_TAXONOMY_MISSING_VALUE");

      const nextFlagRes = await runCapture(["list", flag, "--json"]);
      expect(nextFlagRes.exitCode).toBe(2);
      expect(nextFlagRes.stderr).toContain("ERR_TAXONOMY_MISSING_VALUE");
    }

    for (const badLimit of ["0", "-2", "1.5", "abc"]) {
      const res = await runCapture(["list", `--limit=${badLimit}`]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("ERR_TAXONOMY_INVALID_LIMIT");
    }

    const partialBadKind = await runCapture([
      "list",
      "--kind=taxonomy_family,unknown",
    ]);
    expect(partialBadKind.exitCode).toBe(2);
    expect(partialBadKind.stderr).toContain("ERR_TAXONOMY_INVALID_KIND");

    const badInlineJson = await runCapture(["list", "--json=yes"]);
    expect(badInlineJson.exitCode).toBe(2);
    expect(badInlineJson.stderr).toContain("ERR_TAXONOMY_UNKNOWN_FLAG");

    const badHelp = await runCapture(["decode-mask", "0xzz"]);
    expect(badHelp.exitCode).toBe(2);
    expect(badHelp.stderr).toContain("ERR_TAXONOMY_INVALID_MASK");

    // Stdin with blank lines skips blanks and deduplicates matching entries
    const stdinBlanks = await runCapture(
      ["search", "--stdin", "--kind", "stat_token", "--codes-only"],
      "\n  \nthrowins\nTHROW_INS\n  corners \n",
    );
    expect(stdinBlanks.exitCode).toBe(0);
    expect(stdinBlanks.stdout.trim().split("\n")).toEqual([
      "THROW_INS",
      "TEAM",
      "CORNERS",
    ]);

    // Filter-only search without positional query succeeds and fits <= 88 char table
    const filterOnlySearch = await runCapture([
      "search",
      "--sport",
      "Soccer",
      "--kind",
      "taxonomy_family",
    ]);
    expect(filterOnlySearch.exitCode).toBe(0);
    expect(filterOnlySearch.stdout).toContain("SOCCER_TEAM_THROW_INS");
    for (const line of filterOnlySearch.stdout.split("\n")) {
      if (line.startsWith("|")) {
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(88);
      }
    }

    // List all base entries without filters
    const listAll = await runCapture(["list", "--json"]);
    expect(listAll.exitCode).toBe(0);
    const listPayload = JSON.parse(listAll.stdout) as {
      count: number;
      results: unknown[];
    };
    expect(listPayload.count).toBeGreaterThanOrEqual(90);

    // decode-mask plain output on full 0x3f mask matches all masked profiles & bounded width
    const fullMaskPlain = await runCapture(["decode-mask", "0x3f"]);
    expect(fullMaskPlain.exitCode).toBe(0);
    expect(fullMaskPlain.stdout).toContain("Mask: 0x3f (decimal 63)");
    expect(fullMaskPlain.stdout).toContain("Matching Profiles:");
    expect(fullMaskPlain.stdout).toContain("GSLIVE_INPLAY_SHARP");
    expect(fullMaskPlain.stdout).toContain("GSLIVE_MICRO_MARKET_SNIP");
    for (const line of fullMaskPlain.stdout.split("\n")) {
      if (line.startsWith("|")) {
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(88);
      }
    }
  });

  test("indexes all 36 Partner 118 Sport x Topic market ID rows with exact vs summary_partial provenance", () => {
    expect(expandIdSpec("101-103, 149, 45–47")).toEqual([
      45, 46, 47, 101, 102, 103, 149,
    ]);
    expect(parseMarketIdValue("345")).toBe(345);
    for (const badId of ["", "0", "-1", "1.5", "0x10", "abc"]) {
      expect(() => parseMarketIdValue(badId)).toThrow(TaxonomyCliError);
    }

    const entries = buildBaseTaxonomyCodeRegistry();
    const topics = entries.filter((e) => e.kind === "p118_market_topic");
    expect(topics).toHaveLength(36);

    const exactTopics = topics.filter((e) => e.marketIdCoverage === "exact");
    const partialTopics = topics.filter(
      (e) => e.marketIdCoverage === "summary_partial",
    );
    expect(exactTopics).toHaveLength(26);
    expect(partialTopics).toHaveLength(10);

    for (const topic of exactTopics) {
      expect(topic.bridges).toEqual(["PARTNER_118"]);
      expect(topic.marketIds).toBeDefined();
      expect(topic.marketIdTotalCount).toBe(topic.marketIds?.length);
      expect(topic.marketIdSpan).toBeDefined();
      expect(topic.marketIds?.[0]).toBe(topic.marketIdSpan?.[0]);
      expect(topic.marketIds?.[topic.marketIds.length - 1]).toBe(
        topic.marketIdSpan?.[1],
      );
    }

    for (const topic of partialTopics) {
      expect(topic.bridges).toEqual(["PARTNER_118"]);
      expect(topic.marketIds).toBeDefined();
      expect(topic.marketIds?.length).toBeLessThan(
        topic.marketIdTotalCount ?? 0,
      );
    }

    // Verify summary_partial rows contain ONLY documented notable IDs (zero fabricated intermediates)
    const passing = topics.find((e) => e.code === "P118_FOOTBALL_PASSING");
    expect(passing?.marketIds).toEqual([2686, 2687]);
    expect(passing?.marketIdTotalCount).toBe(84);
    expect(passing?.marketIdSpan).toEqual([86, 2970]);

    const rushing = topics.find((e) => e.code === "P118_FOOTBALL_RUSHING");
    expect(rushing?.marketIds).toEqual([1261, 1262, 1263, 1264, 1265, 1266]);

    const soccerGoals = topics.find((e) => e.code === "P118_SOCCER_GOALS");
    expect(soccerGoals?.marketIds).toEqual([1916, 1917, 1918, 1919]);
    expect(soccerGoals?.summary).toContain("field-goal");

    // Spot-check exact IDs across every Sport in the 36-row table
    const idExpectations: ReadonlyArray<readonly [number, string]> = [
      [2232, "P118_BASEBALL_HITS"],
      [884, "P118_BASEBALL_HOME_RUNS"],
      [2880, "P118_BASEBALL_WALKS"],
      [386, "P118_BASKETBALL_ASSISTS"],
      [812, "P118_BASKETBALL_REBOUNDS"],
      [1447, "P118_BASKETBALL_STEALS"],
      [2871, "P118_BASKETBALL_THREES"],
      [23, "P118_CRICKET_OVERS"],
      [58, "P118_CRICKET_OVERS"],
      [541, "P118_DARTS_180S"],
      [104, "P118_ESPORTS_KILLS"],
      [110, "P118_ESPORTS_KILLS"],
      [598, "P118_ESPORTS_OBJECTIVES"],
      [229, "P118_FOOTBALL_FIRST_DOWNS"],
      [2704, "P118_FOOTBALL_PUNTS"],
      [2968, "P118_FOOTBALL_RECEIVING"],
      [2608, "P118_FOOTBALL_SACKS"],
      [699, "P118_FOOTBALL_SAFETIES"],
      [173, "P118_FOOTBALL_TOUCHDOWNS"],
      [318, "P118_FOOTBALL_TURNOVERS"],
      [1930, "P118_HOCKEY_FACEOFFS"],
      [216, "P118_HOCKEY_POWER_PLAY"],
      [2950, "P118_SOCCER_CARDS"],
      [101, "P118_SOCCER_CORNERS"],
      [1221, "P118_SOCCER_FOULS"],
      [361, "P118_SOCCER_FREE_KICKS"],
      [362, "P118_SOCCER_GOAL_KICKS"],
      [344, "P118_SOCCER_OFFSIDES"],
      [2258, "P118_SOCCER_PENALTIES"],
      [2057, "P118_SOCCER_SHOTS"],
      [207, "P118_SOCCER_SHOTS_ON_TARGET"],
      [2972, "P118_SOCCER_TACKLES"],
      [345, "P118_SOCCER_THROW_INS"],
      [986, "P118_SOCCER_THROW_INS"],
      [1228, "P118_SOCCER_THROW_INS"],
      [440, "P118_TENNIS_ACES"],
      [445, "P118_TENNIS_DOUBLE_FAULTS"],
    ];
    for (const [marketId, expectedCode] of idExpectations) {
      const hits = searchTaxonomyCodes(entries, {
        kinds: ["p118_market_topic"],
        marketId,
      });
      expect(hits.map((h) => h.code)).toContain(expectedCode);
    }
  });

  test("supports --market-id, --ids-only, numeric show lookup & disambiguation via CLI", async () => {
    const idsOnlyThrowins = await runCapture([
      "search",
      "throwins",
      "--ids-only",
    ]);
    expect(idsOnlyThrowins.exitCode).toBe(0);
    expect(idsOnlyThrowins.stdout.trim().split("\n")).toEqual([
      "345",
      "355",
      "363",
      "986",
      "987",
      "988",
      "989",
      "1228",
    ]);

    const showThrowInCode = await runCapture(["show", "345"]);
    expect(showThrowInCode.exitCode).toBe(0);
    expect(showThrowInCode.stdout).toContain("ML_THROWINS (p118_market_code)");
    expect(showThrowInCode.stdout).toContain(
      "ppm_catalog: both · class: GAME_PROPS",
    );

    const showThrowInTopic = await runCapture([
      "show",
      "345",
      "--kind",
      "p118_market_topic",
    ]);
    expect(showThrowInTopic.exitCode).toBe(0);
    expect(showThrowInTopic.stdout).toContain(
      "P118_SOCCER_THROW_INS (p118_market_topic)",
    );
    expect(showThrowInTopic.stdout).toContain(
      "market_ids: [exact 8/8 span 345-1228]",
    );

    const showSingleIdOnly = await runCapture(["show", "986", "--ids-only"]);
    expect(showSingleIdOnly.exitCode).toBe(0);
    expect(showSingleIdOnly.stdout.trim().split("\n")).toEqual(["986"]);

    const showTopicIdsOnly = await runCapture([
      "show",
      "986",
      "--kind",
      "p118_market_topic",
      "--ids-only",
    ]);
    expect(showTopicIdsOnly.exitCode).toBe(0);
    expect(showTopicIdsOnly.stdout.trim().split("\n")).toEqual([
      "345",
      "355",
      "363",
      "986",
      "987",
      "988",
      "989",
      "1228",
    ]);

    // Profile 101 remains default on bare `show 101`; `--kind` disambiguates TCNR vs P118_SOCCER_CORNERS
    const show101Profile = await runCapture(["show", "101", "--codes-only"]);
    expect(show101Profile.exitCode).toBe(0);
    expect(show101Profile.stdout.trim()).toBe("F402_REC_ROUND_ROBIN");

    const show101PpmCode = await runCapture([
      "show",
      "101",
      "--kind",
      "p118_market_code",
      "--codes-only",
    ]);
    expect(show101PpmCode.exitCode).toBe(0);
    expect(show101PpmCode.stdout.trim()).toBe("TCNR");

    const show101Topic = await runCapture([
      "show",
      "101",
      "--kind",
      "p118_market_topic",
      "--codes-only",
    ]);
    expect(show101Topic.exitCode).toBe(0);
    expect(show101Topic.stdout.trim()).toBe("P118_SOCCER_CORNERS");

    const listMarketId = await runCapture([
      "list",
      "--market-id=101",
      "--json",
    ]);
    expect(listMarketId.exitCode).toBe(0);
    const listParsed = JSON.parse(listMarketId.stdout) as {
      count: number;
      results: Array<{ code: string }>;
    };
    expect(listParsed.count).toBe(2);
    expect(listParsed.results.map((r) => r.code)).toEqual([
      "TCNR",
      "P118_SOCCER_CORNERS",
    ]);

    const listSoccerTopics = await runCapture([
      "list",
      "--kind",
      "p118_market_topic",
      "--sport",
      "Soccer",
    ]);
    expect(listSoccerTopics.exitCode).toBe(0);
    expect(listSoccerTopics.stdout).toContain("P118_SOCCER_THROW_INS");
    expect(listSoccerTopics.stdout).toContain("p118_market_topic");
    for (const line of listSoccerTopics.stdout.split("\n")) {
      if (line.startsWith("|")) {
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(88);
      }
    }

    const stdinIds = await runCapture(
      ["search", "--stdin", "--ids-only"],
      "faceoffs\naces\n",
    );
    expect(stdinIds.exitCode).toBe(0);
    expect(stdinIds.stdout.trim().split("\n")).toEqual([
      "440",
      "441",
      "442",
      "1930",
      "1931",
      "1932",
    ]);

    const showNoIdsExit = await runCapture([
      "show",
      "SOCCER_TEAM_THROW_INS",
      "--ids-only",
    ]);
    expect(showNoIdsExit.exitCode).toBe(1);

    for (const badIdArg of ["abc", "0", "-5"]) {
      const badRes = await runCapture(["list", `--market-id=${badIdArg}`]);
      expect(badRes.exitCode).toBe(2);
      expect(badRes.stderr).toContain("ERR_TAXONOMY_INVALID_MARKET_ID");
    }
  });

  test("hydrates the 2,821-row PPM market map fixture, parses HTML/JSON variants, and supports PPM CLI filters", async () => {
    expect(parsePpmScopeValue("b")).toBe("both");
    expect(parsePpmScopeValue("prematch")).toBe("prematch");
    expect(parsePpmScopeValue("L")).toBe("live");
    expect(() => parsePpmScopeValue("invalid")).toThrow(TaxonomyCliError);

    const ppmEntries = await loadPpmMarketMapEntries();
    expect(ppmEntries).toHaveLength(2821);
    expect(ppmEntries.filter((e) => e.ppmCatalogScope === "both")).toHaveLength(
      2815,
    );
    expect(
      ppmEntries.filter((e) => e.ppmCatalogScope === "prematch"),
    ).toHaveLength(1);
    expect(ppmEntries.filter((e) => e.ppmCatalogScope === "live")).toHaveLength(
      5,
    );
    expect(ppmEntries.filter((e) => e.ppmMarketClass === "SGP")).toHaveLength(
      20,
    );
    expect(
      ppmEntries.filter((e) => e.ppmMarketClass === "MAIN_LINES"),
    ).toHaveLength(36);

    const throwIn986 = ppmEntries.find((e) => e.numericCode === 986);
    expect(throwIn986?.code).toBe("TOTAL_THROWINS");
    expect(throwIn986?.sport).toBe("Soccer");
    expect(throwIn986?.label).toBe("Throw-ins");

    // HTML & JSON custom --ppm-map parsing without external filesystem coupling
    const scratchDir = mkdtempSync(join(tmpdir(), "ppm-map-test-"));
    try {
      const htmlPath = join(scratchDir, "ppm-sample.html");
      await Bun.write(
        htmlPath,
        '<!doctype html><html><body><script id="markets" type="application/json">[[986,"TOTAL_THROWINS","b","GAME_PROPS","Soccer","Throw-ins"],[541,"LAST_180","p","GAME_PROPS","Darts","180s"]]</script></body></html>',
      );
      const htmlEntries = await loadPpmMarketMapEntries(htmlPath);
      expect(htmlEntries).toHaveLength(2);
      expect(
        htmlEntries.map((e) => [e.numericCode, e.code, e.ppmCatalogScope]),
      ).toEqual([
        [986, "TOTAL_THROWINS", "both"],
        [541, "LAST_180", "prematch"],
      ]);

      const customHtmlCli = await runCapture([
        "list",
        `--ppm-map=${htmlPath}`,
        "--kind",
        "p118_market_code",
        "--codes-only",
      ]);
      expect(customHtmlCli.exitCode).toBe(0);
      expect(customHtmlCli.stdout.trim().split("\n")).toEqual([
        "LAST_180",
        "TOTAL_THROWINS",
      ]);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }

    await expect(
      loadPpmMarketMapEntries("/nonexistent/ppm-map.jsonl"),
    ).rejects.toThrow(/ERR_TAXONOMY_PPM_MAP_READ/);

    // Auto-fallback search finds exact PPM wire code without needing --include-ppm-map
    const autoSearch = await runCapture([
      "search",
      "TOTAL_THROWINS",
      "--codes-only",
    ]);
    expect(autoSearch.exitCode).toBe(0);
    expect(autoSearch.stdout.trim().split("\n")).toContain("TOTAL_THROWINS");

    const liveOnly = await runCapture([
      "list",
      "--ppm-scope",
      "live",
      "--codes-only",
    ]);
    expect(liveOnly.exitCode).toBe(0);
    expect(liveOnly.stdout.trim().split("\n")).toEqual([
      "BEST_ACTOR",
      "DELETEME",
      "HORIZON_CONF_RS",
      "REP_NOM",
      "WIN_INSIDE_DIST",
    ]);

    const prematchOnly = await runCapture([
      "list",
      "--ppm-scope=p",
      "--ids-only",
    ]);
    expect(prematchOnly.exitCode).toBe(0);
    expect(prematchOnly.stdout.trim().split("\n")).toEqual(["541"]);

    const sgpJson = await runCapture([
      "list",
      "--market-class",
      "SGP",
      "--json",
    ]);
    expect(sgpJson.exitCode).toBe(0);
    const sgpPayload = JSON.parse(sgpJson.stdout) as { count: number };
    expect(sgpPayload.count).toBe(20);

    const list986 = await runCapture([
      "list",
      "--market-id",
      "986",
      "--codes-only",
    ]);
    expect(list986.exitCode).toBe(0);
    expect(list986.stdout.trim().split("\n")).toEqual([
      "TOTAL_THROWINS",
      "P118_SOCCER_THROW_INS",
    ]);

    const badScope = await runCapture(["list", "--ppm-scope", "bogus"]);
    expect(badScope.exitCode).toBe(2);
    expect(badScope.stderr).toContain("ERR_TAXONOMY_INVALID_PPM_SCOPE");

    const limitedPpm = await runCapture([
      "list",
      "--kind",
      "p118_market_code",
      "--limit=25",
    ]);
    expect(limitedPpm.exitCode).toBe(0);
    for (const line of limitedPpm.stdout.split("\n")) {
      if (line.startsWith("|")) {
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(88);
      }
    }
  });

  test("renders TTY-aware Bun.color ansi-16m PPM market class swatches while preserving width and plain fallback", async () => {
    const classNames = Object.keys(PPM_MARKET_CLASS_HEX);
    expect(classNames).toHaveLength(7);

    const ansiSet = new Set<string>();
    for (const cls of classNames) {
      const spec = resolvePpmClassColor(cls.toLowerCase());
      expect(spec).not.toBeNull();
      expect(spec?.ansi16m.startsWith("\x1b[38;2;")).toBe(true);
      expect(spec?.ansi16m.slice(2)).toMatch(/^38;2;\d+;\d+;\d+m$/);
      expect(spec?.wcagContrastWhite).toBeGreaterThanOrEqual(4.5);
      expect(spec?.contrastText).toBe("#FFFFFF");
      if (spec) ansiSet.add(spec.ansi16m);
    }
    expect(ansiSet.size).toBe(7);
    expect(resolvePpmClassColor("UNKNOWN_CLASS")).toBeNull();
    expect(resolvePpmClassColor(null)).toBeNull();

    const ppmEntries = await loadPpmMarketMapEntries();
    const sample = searchTaxonomyCodes(ppmEntries, {
      kinds: ["p118_market_code"],
      limit: 10,
    });
    const plain = formatTaxonomyTable(sample, { color: false });
    const colored = formatTaxonomyTable(sample, { color: true });

    expect(plain).not.toContain("\x1b[");
    expect(colored).toContain("\x1b[38;2;");
    expect(Bun.stripANSI(colored)).toBe(plain);
    for (const line of colored.split("\n")) {
      if (line.startsWith("|")) {
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(88);
      }
    }

    // Explicit --color and simulated TTY emit 24-bit GAME_PROPS (#8a5a12 -> 138;90;18)
    const ttyTable = await runCapture(
      ["list", "--kind", "p118_market_code", "--market-id", "986"],
      { isTTY: true },
    );
    expect(ttyTable.exitCode).toBe(0);
    expect(ttyTable.stdout).toContain("\x1b[38;2;138;90;18m");

    const forcedNoColor = await runCapture(
      [
        "list",
        "--kind",
        "p118_market_code",
        "--market-id",
        "986",
        "--no-color",
      ],
      { isTTY: true },
    );
    expect(forcedNoColor.exitCode).toBe(0);
    expect(forcedNoColor.stdout).not.toContain("\x1b[");

    const forcedColorShow = await runCapture(["show", "986", "--color"], {
      isTTY: false,
    });
    expect(forcedColorShow.exitCode).toBe(0);
    expect(forcedColorShow.stdout).toContain(
      "\x1b[38;2;138;90;18mGAME_PROPS\x1b[0m (#8a5a12)",
    );

    const jsonIgnoresColor = await runCapture(
      ["show", "986", "--color", "--json"],
      { isTTY: true },
    );
    expect(jsonIgnoresColor.exitCode).toBe(0);
    expect(jsonIgnoresColor.stdout).not.toContain("\x1b[");
    expect(JSON.parse(jsonIgnoresColor.stdout).match.code).toBe(
      "TOTAL_THROWINS",
    );
  });
});
