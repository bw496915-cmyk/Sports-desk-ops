#!/usr/bin/env bun
/**
 * Search and inspect SportsDesk taxonomy, market-mask, profile, sport, and period codes.
 */

import {
  type BridgeDomainFilter,
  type PpmCatalogScope,
  type TaxonomyCodeEntry,
  type TaxonomyCodeKind,
  TaxonomyCliError,
  VALID_BRIDGE_DOMAINS,
  VALID_TAXONOMY_KINDS,
  buildTaxonomyCodeRegistry,
  decodeMarketMaskDetails,
  findExactTaxonomyCode,
  formatTaxonomyTable,
  normalizeSearchToken,
  parseMarketIdValue,
  parseMaskValue,
  parsePpmScopeValue,
  resolvePpmClassColor,
  searchTaxonomyCodes,
} from "../src/lib/taxonomy_code_registry.ts";

export interface TaxonomyCliIo {
  readonly stdout?: ((chunk: string) => void) | undefined;
  readonly stderr?: ((chunk: string) => void) | undefined;
  readonly stdinText?: string | undefined;
  readonly isTTY?: boolean | undefined;
}

const VALID_KINDS_SET = new Set<string>(VALID_TAXONOMY_KINDS);
const VALID_BRIDGES_SET = new Set<string>(VALID_BRIDGE_DOMAINS);

function printRootHelp(out: (chunk: string) => void): void {
  out(`Search and inspect SportsDesk taxonomy, market-mask, profile, sport, and period codes

Usage: sportsdesk-taxonomy <search|list|show|decode-mask> [options]

Commands:
  search [query]       Search codes, aliases, descriptions (supports --stdin)
  list                 List all codes matching structured filters
  show <code>          Inspect one exact code, profile ID, or hex mask
  decode-mask <mask>   Decode MarketClassMask8 (0x30 or 48) into bits & profiles

Filter Options:
  -q, --query <text>         Fuzzy query ("throwins", "throw-ins", "345", "202")
  --kind <k>                 Comma/repeat: taxonomy_family,sport,subsport,period,
                             market,market_bit,profile,channel,stat_token,
                             p118_market_topic,p118_market_code,f402_subsport
  --sport <name>             Filter by sport ("soccer", "basketball", "football", "hockey")
  --bridge <domain>          PARTNER_118 | FANTASY_402 | PM
  --channel <name>           GSBUILDER | GSLIVE | INTERNET | ALERT | BLOCKED | GATEWAY
  --category <name>          TEAM_PROP | MATCH_PROP | PLAYER_PROP | CORE_LINE | MICRO ...
  --mask <hex|int>           MarketClassMask8 filter (e.g. 0x30 or 48)
  --market-id <int>          Partner 118 numeric market type ID filter (e.g. 345, 986)
  --profile <code|num>       Linked profile filter (202 or GSLIVE_MICRO_MARKET_SNIPER)
  --include-ppm-map          Include all 2,821 Partner 118 PPM market codes (1..2,975)
  --ppm-map <path>           Custom PPM map path (.jsonl, .json, or ppm-market-map.html)
  --ppm-scope <scope>        both | prematch | live (or b | p | l; implies --include-ppm-map)
  --market-class <class>     MAIN_LINES | GAME_PROPS | SCORE_PROPS | PLAYER_PROPS |
                             OUTRIGHTS | SGP | PARLAY_SPECIALS (implies --include-ppm-map)
  --include-f402-catalog     Include captured 230-subSport Fantasy402 portal tree
  --catalog <path>           Custom Fantasy402 catalog JSON path
  --stdin                    Read newline-delimited queries from stdin
  --limit <n>                Max rows returned
  --codes-only               Print one matching code per line (pipe-friendly)
  --ids-only                 Print unique numeric Partner 118 market IDs (one per line)
  --color / --no-color       Enable or suppress 24-bit ansi-16m PPM class colors (auto-TTY)
  --json                     Machine-readable JSON output
  -h, --help                 Show help

Examples:
  sportsdesk-taxonomy search throwins
  sportsdesk-taxonomy search TOTAL_THROWINS
  sportsdesk-taxonomy search throwins --ids-only
  sportsdesk-taxonomy search --sport soccer --kind p118_market_topic
  sportsdesk-taxonomy list --ppm-scope live --json
  sportsdesk-taxonomy list --market-class SGP
  sportsdesk-taxonomy list --market-id 986
  sportsdesk-taxonomy show 986
  sportsdesk-taxonomy show 345 --kind p118_market_topic
  sportsdesk-taxonomy decode-mask 0x30
  printf "throwins\\nsog\\n" | sportsdesk-taxonomy search --stdin --codes-only
`);
}

function printSubcommandHelp(sub: string, out: (chunk: string) => void): void {
  if (sub === "search" || sub === "list") {
    out(`sportsdesk-taxonomy ${sub}

Usage: sportsdesk-taxonomy ${sub} ${sub === "search" ? "[query] " : ""}[options]

Options:
  -q, --query <text>         Search term or alias ("throwins", "pra", "sog")
  --kind <k>                 Filter by entry kind (repeatable or comma-separated)
  --sport <name>             Filter by sport ("Soccer", "Football", ...)
  --bridge <domain>          PARTNER_118 | FANTASY_402 | PM
  --channel <name>           GSBUILDER | GSLIVE | INTERNET | ALERT | BLOCKED | GATEWAY
  --category <name>          Category filter (TEAM_PROP, PLAYER_PROP, STAT_CAT, ...)
  --mask <hex|int>           Filter entries matching MarketClassMask8 (e.g. 0x30)
  --market-id <int>          Filter topics/codes containing Partner 118 market ID
  --profile <code|num>       Filter by profile code or numeric ID (202)
  --include-ppm-map          Include all 2,821 Partner 118 PPM market codes (1..2,975)
  --ppm-map <path>           Custom PPM map path (.jsonl, .json, or .html)
  --ppm-scope <scope>        both | prematch | live (or b | p | l)
  --market-class <class>     MAIN_LINES | GAME_PROPS | SCORE_PROPS | PLAYER_PROPS |
                             OUTRIGHTS | SGP | PARLAY_SPECIALS
  --include-f402-catalog     Include 230 raw Fantasy402 subSport rows
  --catalog <path>           Load custom Fantasy402 catalog JSON
  --stdin                    Read one query per line from stdin
  --limit <n>                Maximum rows to emit
  --codes-only               Emit bare code identifiers (one per line)
  --ids-only                 Emit unique numeric market IDs (one per line)
  --color / --no-color       Enable or suppress ansi-16m PPM class colors (auto-TTY)
  --json                     Emit JSON object

Examples:
  sportsdesk-taxonomy ${sub} throwins --ids-only
  sportsdesk-taxonomy ${sub} TOTAL_THROWINS
  sportsdesk-taxonomy ${sub} --ppm-scope live --json
  sportsdesk-taxonomy ${sub} --market-class SGP
  sportsdesk-taxonomy ${sub} --market-id 345 --json
  sportsdesk-taxonomy ${sub} --bridge PARTNER_118 --mask 0x30
  sportsdesk-taxonomy ${sub} --kind period --sport Football --codes-only
`);
    return;
  }

  if (sub === "show") {
    out(`sportsdesk-taxonomy show

Usage: sportsdesk-taxonomy show <code|profileNumber|marketId|hexMask> [options]

Options:
  --kind <k>                 Disambiguate exact lookup (p118_market_code vs p118_market_topic)
  --include-ppm-map          Include all 2,821 Partner 118 PPM market codes (auto on show)
  --ppm-map <path>           Custom PPM map path (.jsonl, .json, or .html)
  --include-f402-catalog     Include captured 230-subSport Fantasy402 portal tree
  --catalog <path>           Custom Fantasy402 catalog JSON
  --ids-only                 Emit unique numeric market IDs (one per line)
  --color / --no-color       Enable or suppress ansi-16m PPM class colors (auto-TTY)
  --json                     Emit JSON object

Exit: 0 found · 1 not found (with fuzzy suggestions) · 2 usage error

Examples:
  sportsdesk-taxonomy show 986
  sportsdesk-taxonomy show TOTAL_THROWINS
  sportsdesk-taxonomy show 345 --kind p118_market_topic
  sportsdesk-taxonomy show 101 --kind p118_market_code
  sportsdesk-taxonomy show SOCCER_TEAM_THROW_INS
  sportsdesk-taxonomy show 202 --json
  sportsdesk-taxonomy show 0x30
`);
    return;
  }

  if (sub === "decode-mask") {
    out(`sportsdesk-taxonomy decode-mask

Usage: sportsdesk-taxonomy decode-mask <hex|int> [--json]

Decodes an 8-bit MarketClassMask8 (e.g. 0x30 or 48) into its set bits,
matching [f402]/[gslive]/[pm] profiles, and matching Taxonomy Families.

Examples:
  sportsdesk-taxonomy decode-mask 0x30
  sportsdesk-taxonomy decode-mask 42 --json
`);
    return;
  }

  printRootHelp(out);
}

interface ParsedCliArgs {
  readonly command: "search" | "list" | "show" | "decode-mask" | null;
  readonly help: boolean;
  readonly json: boolean;
  readonly codesOnly: boolean;
  readonly idsOnly: boolean;
  readonly useStdin: boolean;
  readonly colorMode: "auto" | "always" | "never";
  readonly includeF402Catalog: boolean;
  readonly catalogPath?: string | undefined;
  readonly includePpmMap: boolean;
  readonly ppmMapPath?: string | undefined;
  readonly ppmScope?: PpmCatalogScope | undefined;
  readonly marketClass?: string | undefined;
  readonly queryParts: string[];
  readonly positional: string[];
  readonly kinds: TaxonomyCodeKind[];
  readonly sport?: string | undefined;
  readonly bridge?: BridgeDomainFilter | undefined;
  readonly channel?: string | undefined;
  readonly category?: string | undefined;
  readonly mask?: number | undefined;
  readonly marketId?: number | undefined;
  readonly profile?: string | undefined;
  readonly limit?: number | undefined;
}

const KNOWN_COMMANDS = new Set(["search", "list", "show", "decode-mask"]);

function parseKindsFlag(raw: string): TaxonomyCodeKind[] {
  const out: TaxonomyCodeKind[] = [];
  for (const part of raw.split(",")) {
    const candidate = part.trim().toLowerCase();
    if (candidate.length === 0) continue;
    if (!VALID_KINDS_SET.has(candidate)) {
      throw new TaxonomyCliError(
        "ERR_TAXONOMY_INVALID_KIND",
        `Unknown --kind "${part.trim()}". Valid: ${VALID_TAXONOMY_KINDS.join(", ")}. Example: sportsdesk-taxonomy list --kind taxonomy_family`,
      );
    }
    out.push(candidate as TaxonomyCodeKind);
  }
  return out;
}

function parseBridgeFlag(raw: string): BridgeDomainFilter {
  const upper = raw.trim().toUpperCase();
  if (!VALID_BRIDGES_SET.has(upper)) {
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_INVALID_BRIDGE",
      `Unknown --bridge "${raw}". Valid: ${VALID_BRIDGE_DOMAINS.join(", ")}. Example: sportsdesk-taxonomy list --bridge PARTNER_118`,
    );
  }
  return upper as BridgeDomainFilter;
}

function parseLimitFlag(raw: string): number {
  const val = Number(raw);
  if (!Number.isInteger(val) || val <= 0) {
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_INVALID_LIMIT",
      `--limit must be a positive integer. Example: sportsdesk-taxonomy list --limit 10`,
    );
  }
  return val;
}

function readNextValue(
  argv: readonly string[],
  index: number,
  flag: string,
): string {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new TaxonomyCliError(
      "ERR_TAXONOMY_MISSING_VALUE",
      `Flag "${flag}" requires a value. Example: sportsdesk-taxonomy search ${flag} throwins`,
    );
  }
  return next;
}

function parseTaxonomyCliArgs(argv: readonly string[]): ParsedCliArgs {
  let command: ParsedCliArgs["command"] = null;
  let help = false;
  let json = false;
  let codesOnly = false;
  let idsOnly = false;
  let useStdin = false;
  let colorMode: "auto" | "always" | "never" = "auto";
  let includeF402Catalog = false;
  let catalogPath: string | undefined;
  let includePpmMap = false;
  let ppmMapPath: string | undefined;
  let ppmScope: PpmCatalogScope | undefined;
  let marketClass: string | undefined;
  let sport: string | undefined;
  let bridge: BridgeDomainFilter | undefined;
  let channel: string | undefined;
  let category: string | undefined;
  let mask: number | undefined;
  let marketId: number | undefined;
  let profile: string | undefined;
  let limit: number | undefined;
  const queryParts: string[] = [];
  const positional: string[] = [];
  const kinds: TaxonomyCodeKind[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;

    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--codes-only") {
      codesOnly = true;
      continue;
    }
    if (arg === "--ids-only") {
      idsOnly = true;
      continue;
    }
    if (arg === "--stdin") {
      useStdin = true;
      continue;
    }
    if (arg === "--color") {
      colorMode = "always";
      continue;
    }
    if (arg === "--no-color") {
      colorMode = "never";
      continue;
    }
    if (arg === "--include-f402-catalog") {
      includeF402Catalog = true;
      continue;
    }
    if (arg === "--include-ppm-map") {
      includePpmMap = true;
      continue;
    }

    const eqIdx = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;
    const takeVal = (): string => {
      if (inlineVal !== undefined) return inlineVal;
      const v = readNextValue(argv, i, flagName);
      i++;
      return v;
    };

    switch (flagName) {
      case "-q":
      case "--query":
        queryParts.push(takeVal());
        continue;
      case "--kind":
        kinds.push(...parseKindsFlag(takeVal()));
        continue;
      case "--sport":
        sport = takeVal();
        continue;
      case "--bridge":
        bridge = parseBridgeFlag(takeVal());
        continue;
      case "--channel":
        channel = takeVal();
        continue;
      case "--category":
        category = takeVal();
        continue;
      case "--mask":
        mask = parseMaskValue(takeVal());
        continue;
      case "--market-id":
        marketId = parseMarketIdValue(takeVal());
        continue;
      case "--profile":
        profile = takeVal();
        continue;
      case "--catalog":
        catalogPath = takeVal();
        includeF402Catalog = true;
        continue;
      case "--ppm-map":
        ppmMapPath = takeVal();
        includePpmMap = true;
        continue;
      case "--ppm-scope":
        ppmScope = parsePpmScopeValue(takeVal());
        includePpmMap = true;
        continue;
      case "--market-class":
        marketClass = takeVal();
        includePpmMap = true;
        continue;
      case "--limit":
        limit = parseLimitFlag(takeVal());
        continue;
    }

    if (arg.startsWith("-")) {
      throw new TaxonomyCliError(
        "ERR_TAXONOMY_UNKNOWN_FLAG",
        `Unknown flag "${arg}".\nExample: sportsdesk-taxonomy search throwins`,
      );
    }

    if (command === null && positional.length === 0) {
      if (KNOWN_COMMANDS.has(arg)) {
        command = arg as ParsedCliArgs["command"];
        continue;
      }
      throw new TaxonomyCliError(
        "ERR_TAXONOMY_UNKNOWN_COMMAND",
        `Unknown command "${arg}". Expected one of search, list, show, decode-mask.\nExample: sportsdesk-taxonomy search ${arg}`,
      );
    }
    positional.push(arg);
  }

  if (
    command === null &&
    (queryParts.length > 0 ||
      kinds.length > 0 ||
      sport ||
      bridge ||
      channel ||
      category ||
      mask !== undefined ||
      marketId !== undefined ||
      ppmScope !== undefined ||
      marketClass ||
      includePpmMap ||
      profile ||
      useStdin)
  ) {
    command = "search";
  }

  return {
    command,
    help,
    json,
    codesOnly,
    idsOnly,
    useStdin,
    colorMode,
    includeF402Catalog,
    catalogPath,
    includePpmMap,
    ppmMapPath,
    ppmScope,
    marketClass,
    queryParts,
    positional,
    kinds,
    sport,
    bridge,
    channel,
    category,
    mask,
    marketId,
    profile,
    limit,
  };
}

function collectUniqueMarketIds(
  entries: readonly TaxonomyCodeEntry[],
): number[] {
  const ids = new Set<number>();
  for (const entry of entries) {
    if (!entry.marketIds) continue;
    for (const id of entry.marketIds) ids.add(id);
  }
  return [...ids].sort((a, b) => a - b);
}

function buildFilterObject(parsed: ParsedCliArgs, queryOverride?: string) {
  const joinedQuery =
    queryOverride ??
    ([...parsed.queryParts, ...parsed.positional].join(" ").trim() ||
      undefined);
  return {
    query: joinedQuery,
    kinds: parsed.kinds.length > 0 ? parsed.kinds : undefined,
    sport: parsed.sport,
    bridge: parsed.bridge,
    channel: parsed.channel,
    category: parsed.category,
    mask: parsed.mask,
    marketId: parsed.marketId,
    ppmScope: parsed.ppmScope,
    marketClass: parsed.marketClass,
    profile: parsed.profile,
    limit: parsed.limit,
  };
}

/** Executes the `sportsdesk-taxonomy` CLI cleanly for both interactive runs and unit tests. */
export async function runTaxonomyCli(
  argv: readonly string[],
  io?: TaxonomyCliIo,
): Promise<number> {
  const stdout = io?.stdout ?? ((msg: string) => console.log(msg));
  const stderr = io?.stderr ?? ((msg: string) => console.error(msg));

  let parsed: ParsedCliArgs;
  try {
    parsed = parseTaxonomyCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`Error: ${message}`);
    return 2;
  }

  if (parsed.help || parsed.command === null) {
    if (parsed.command !== null) {
      printSubcommandHelp(parsed.command, stdout);
    } else {
      printRootHelp(stdout);
    }
    return 0;
  }

  const useColor =
    parsed.colorMode === "always"
      ? true
      : parsed.colorMode === "never"
        ? false
        : (io?.isTTY ?? Boolean(process.stdout.isTTY)) &&
          Bun.env.NO_COLOR === undefined;

  const autoLoadPpm =
    parsed.includePpmMap ||
    Boolean(parsed.ppmMapPath) ||
    parsed.ppmScope !== undefined ||
    parsed.marketClass !== undefined ||
    parsed.marketId !== undefined ||
    parsed.kinds.includes("p118_market_code") ||
    parsed.command === "show";

  let registry;
  try {
    registry = await buildTaxonomyCodeRegistry({
      includeF402Catalog: parsed.includeF402Catalog,
      catalogPath: parsed.catalogPath,
      includePpmMap: autoLoadPpm,
      ppmMapPath: parsed.ppmMapPath,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`Error: ${message}`);
    return 2;
  }

  if (parsed.command === "show") {
    const target = parsed.positional[0] ?? parsed.queryParts[0];
    if (!target) {
      stderr(
        "Error: Missing code argument for `show`.\nExample: sportsdesk-taxonomy show SOCCER_TEAM_THROW_INS",
      );
      return 2;
    }
    const showPool =
      parsed.kinds.length > 0
        ? registry.filter((e) => parsed.kinds.includes(e.kind))
        : registry;
    const found = findExactTaxonomyCode(showPool, target);
    if (!found.match) {
      if (parsed.json) {
        stdout(
          JSON.stringify(
            {
              ok: false,
              query: target,
              match: null,
              suggestions: found.suggestions,
            },
            null,
            2,
          ),
        );
      } else {
        stderr(`Code "${target}" not found.`);
        if (found.suggestions.length > 0) {
          stderr(
            `Closest matches:\n${formatTaxonomyTable(found.suggestions, { color: useColor })}`,
          );
        }
      }
      return 1;
    }

    if (parsed.json) {
      stdout(JSON.stringify({ ok: true, match: found.match }, null, 2));
    } else if (parsed.idsOnly) {
      const ids = collectUniqueMarketIds([found.match]);
      for (const id of ids) stdout(String(id));
      return ids.length === 0 ? 1 : 0;
    } else if (parsed.codesOnly) {
      stdout(found.match.code);
    } else {
      const m = found.match;
      const lines = [
        `${m.code} (${m.kind})`,
        `label: ${m.label}`,
        `sport: ${m.sport ?? "-"}`,
        `category: ${m.category ?? "-"}`,
        `bridges: ${m.bridges.join(", ") || "-"}`,
        `channels: ${m.channels.join(", ") || "-"}`,
        `mask: ${m.marketMaskHex ?? "-"}`,
        `profile: ${m.profileCode ? `${m.profileCode} (#${m.profileNumber ?? "-"})` : "-"}`,
      ];
      if (m.marketIds) {
        const spanText = m.marketIdSpan
          ? `${m.marketIdSpan[0]}-${m.marketIdSpan[1]}`
          : "-";
        lines.push(
          `market_ids: [${m.marketIdCoverage ?? "exact"} ${m.marketIds.length}/${m.marketIdTotalCount ?? m.marketIds.length} span ${spanText}] ${m.marketIds.join(", ")}`,
        );
      }
      if (m.ppmCatalogScope) {
        const colorSpec = resolvePpmClassColor(m.ppmMarketClass);
        const classDisplay =
          useColor && colorSpec
            ? `${colorSpec.ansi16m}${m.ppmMarketClass}\x1b[0m`
            : (m.ppmMarketClass ?? "-");
        const hexSuffix = colorSpec ? ` (${colorSpec.hex})` : "";
        lines.push(
          `ppm_catalog: ${m.ppmCatalogScope} · class: ${classDisplay}${hexSuffix}`,
        );
      }
      lines.push(
        `aliases: ${m.aliases.join(", ") || "-"}`,
        `source: ${m.source}`,
        `summary: ${m.summary}`,
      );
      stdout(lines.join("\n"));
    }
    return 0;
  }

  if (parsed.command === "decode-mask") {
    const rawMask = parsed.positional[0] ?? parsed.queryParts[0];
    if (!rawMask) {
      stderr(
        "Error: Missing mask value for `decode-mask`.\nExample: sportsdesk-taxonomy decode-mask 0x30",
      );
      return 2;
    }
    try {
      const decoded = decodeMarketMaskDetails(registry, rawMask);
      if (parsed.json) {
        stdout(JSON.stringify(decoded, null, 2));
      } else if (parsed.codesOnly) {
        for (const f of decoded.flags) {
          stdout(f.code);
        }
      } else {
        const lines = [
          `Mask: ${decoded.hex} (decimal ${decoded.mask})`,
          `Bits: ${decoded.flags.length === 0 ? "none (0x00 sentinel/core)" : decoded.flags.map((f) => `${f.code} (${f.hex})`).join(", ")}`,
        ];
        if (decoded.matchingProfiles.length > 0) {
          lines.push("\nMatching Profiles:");
          lines.push(
            formatTaxonomyTable(decoded.matchingProfiles, { color: useColor }),
          );
        }
        if (decoded.matchingFamilies.length > 0) {
          lines.push("\nMatching Taxonomy Families:");
          lines.push(
            formatTaxonomyTable(decoded.matchingFamilies, { color: useColor }),
          );
        }
        stdout(lines.join("\n"));
      }
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stderr(
        `Error: ${message}\nExample: sportsdesk-taxonomy decode-mask 0x30`,
      );
      return 2;
    }
  }

  // `search` or `list`
  if (parsed.useStdin) {
    const rawStdin = io?.stdinText ?? (await Bun.stdin.text());
    const queries = rawStdin
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const seen = new Set<string>();
    const combined = [];
    for (const q of queries) {
      for (const hit of searchTaxonomyCodes(
        registry,
        buildFilterObject(parsed, q),
      )) {
        const dedupeKey = `${hit.kind}:${hit.code}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          combined.push(hit);
        }
      }
    }
    const finalRows =
      parsed.limit !== undefined && parsed.limit > 0
        ? combined.slice(0, parsed.limit)
        : combined;
    if (parsed.json) {
      stdout(
        JSON.stringify(
          { count: finalRows.length, queries, results: finalRows },
          null,
          2,
        ),
      );
    } else if (parsed.idsOnly) {
      const ids = collectUniqueMarketIds(finalRows);
      for (const id of ids) stdout(String(id));
      return ids.length === 0 ? 1 : 0;
    } else if (parsed.codesOnly) {
      for (const row of finalRows) stdout(row.code);
    } else {
      stdout(formatTaxonomyTable(finalRows, { color: useColor }));
    }
    return finalRows.length === 0 ? 1 : 0;
  }

  const filterObj = buildFilterObject(parsed);
  if (
    parsed.command === "search" &&
    !filterObj.query &&
    !filterObj.kinds &&
    !filterObj.sport &&
    !filterObj.bridge &&
    !filterObj.channel &&
    !filterObj.category &&
    filterObj.mask === undefined &&
    filterObj.marketId === undefined &&
    filterObj.ppmScope === undefined &&
    !filterObj.marketClass &&
    !filterObj.profile
  ) {
    stderr(
      "Error: `search` requires a query or filter flag.\nExample: sportsdesk-taxonomy search throwins\n         sportsdesk-taxonomy list --kind taxonomy_family",
    );
    return 2;
  }

  let results = searchTaxonomyCodes(registry, filterObj);
  if (
    !autoLoadPpm &&
    parsed.command === "search" &&
    parsed.kinds.length === 0 &&
    filterObj.query !== undefined &&
    !results.some(
      (r) =>
        normalizeSearchToken(r.code) ===
        normalizeSearchToken(filterObj.query ?? ""),
    )
  ) {
    const withPpm = await buildTaxonomyCodeRegistry({
      includeF402Catalog: parsed.includeF402Catalog,
      catalogPath: parsed.catalogPath,
      includePpmMap: true,
      ppmMapPath: parsed.ppmMapPath,
    });
    results = searchTaxonomyCodes(withPpm, filterObj);
  }
  if (parsed.json) {
    stdout(JSON.stringify({ count: results.length, results }, null, 2));
  } else if (parsed.idsOnly) {
    const ids = collectUniqueMarketIds(results);
    for (const id of ids) stdout(String(id));
    return ids.length === 0 ? 1 : 0;
  } else if (parsed.codesOnly) {
    for (const row of results) {
      stdout(row.code);
    }
  } else {
    stdout(formatTaxonomyTable(results, { color: useColor }));
  }
  return results.length === 0 && Boolean(filterObj.query) ? 1 : 0;
}

if (import.meta.main) {
  const exitCode = await runTaxonomyCli(Bun.argv.slice(2));
  process.exit(exitCode);
}
