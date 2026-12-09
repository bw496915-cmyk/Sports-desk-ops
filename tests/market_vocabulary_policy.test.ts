import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import type {
  MarketCode as ShadowPricingMarketCode,
  PeriodCode as ShadowPricingPeriodCode,
} from "@sportsdesk-ops/contracts/shadow-pricing";
import type { ParsedMarket } from "../lib/bet_market_parse.ts";
import type { ComboMarketKind } from "../lib/canonical_combo_index.ts";
import type { F402ReportWagerTypeCode } from "../lib/combo_identity.ts";
import type { WagerLeg } from "../lib/f402_analyze_ingest.ts";
import type { MarketKey as GameAdminMarketKey } from "../lib/game_admin_board.ts";
import type {
  CanonicalPeriod as LegTaxonomyPeriod,
  MarketKind as LegTaxonomyMarketKind,
} from "../lib/leg_taxonomy.ts";
import {
  CANONICAL_MARKET_KINDS,
  CANONICAL_PERIODS,
  MarketVocabulary,
  type MarketKind,
  type Period,
} from "../lib/market_vocabulary.ts";
import type { NormalizedObservationTicket } from "../lib/signatures/types.ts";
import {
  MarketKind as PatternMaskMarketKindEnum,
  Period as PatternMaskPeriodEnum,
  type MarketKind as PatternMaskMarketKind,
  type Period as PatternMaskPeriod,
} from "../src/pricing/resolvePatternMask.ts";
import type { PpmMarketKind } from "../workers/ppm-live-ticks/src/spandora_wire.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const VALID_MARKETS = new Set<string>(CANONICAL_MARKET_KINDS);
const VALID_PERIODS = new Set<string>(CANONICAL_PERIODS);

function parseSource(relPath: string): ts.SourceFile {
  const text = readFileSync(resolve(REPO_ROOT, relPath), "utf8");
  return ts.createSourceFile(
    relPath,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
}

function extractStringUnionFromTypeAlias(
  relPath: string,
  aliasName: string,
): string[] {
  const sf = parseSource(relPath);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === aliasName) {
      const collect = (t: ts.TypeNode): void => {
        if (ts.isUnionTypeNode(t)) {
          for (const member of t.types) collect(member);
        } else if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) {
          out.push(t.literal.text);
        }
      };
      collect(node.type);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function extractStringUnionFromInterfaceProperty(
  relPath: string,
  interfaceName: string,
  propertyName: string,
): string[] {
  const sf = parseSource(relPath);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (
          ts.isPropertySignature(member) &&
          ts.isIdentifier(member.name) &&
          member.name.text === propertyName &&
          member.type !== undefined
        ) {
          const collect = (t: ts.TypeNode): void => {
            if (ts.isUnionTypeNode(t)) {
              for (const part of t.types) collect(part);
            } else if (
              ts.isLiteralTypeNode(t) &&
              ts.isStringLiteral(t.literal)
            ) {
              out.push(t.literal.text);
            }
          };
          collect(member.type);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

describe("MarketVocabulary exhaustive mapping policy", () => {
  test("every value of every market vocabulary maps exhaustively to a canonical MarketKind", () => {
    // 1. lib/leg_taxonomy.ts MarketKind
    const legMarkets = extractStringUnionFromTypeAlias(
      "lib/leg_taxonomy.ts",
      "MarketKind",
    );
    expect(legMarkets.length).toBeGreaterThan(0);
    for (const v of legMarkets) {
      const mapped: MarketKind = MarketVocabulary.fromLegTaxonomyMarketKind(
        v as LegTaxonomyMarketKind,
      );
      expect(VALID_MARKETS.has(mapped), `leg_taxonomy:${v}`).toBe(true);
    }

    // 2. packages/contracts/src/shadow_pricing.ts MarketCode
    const shadowMarkets = extractStringUnionFromTypeAlias(
      "packages/contracts/src/shadow_pricing.ts",
      "MarketCode",
    );
    expect(shadowMarkets.length).toBeGreaterThan(0);
    for (const v of shadowMarkets) {
      const mapped: MarketKind = MarketVocabulary.fromShadowPricingMarketCode(
        v as ShadowPricingMarketCode,
      );
      expect(VALID_MARKETS.has(mapped), `shadow_pricing:${v}`).toBe(true);
    }

    // 3. data/market_type_registry.json marketTypes[].id
    const registry = JSON.parse(
      readFileSync(
        resolve(REPO_ROOT, "data/market_type_registry.json"),
        "utf8",
      ),
    ) as {
      marketTypes: Array<{ id: string; periods: string[] }>;
      periods: { tokens: Record<string, string[]> };
    };
    expect(registry.marketTypes.length).toBeGreaterThan(0);
    for (const entry of registry.marketTypes) {
      const mapped = MarketVocabulary.fromRegistryMarketId(entry.id);
      expect(mapped, `market_type_registry:${entry.id}`).not.toBeNull();
      expect(VALID_MARKETS.has(mapped!)).toBe(true);
    }
    // Negative / fail-closed proof for unmapped registry market id
    expect(
      MarketVocabulary.fromRegistryMarketId("__unmapped_market_vocab__"),
    ).toBeNull();

    // 4. lib/bet_market_parse.ts ParsedMarket["marketType"]
    const betParseMarkets = extractStringUnionFromInterfaceProperty(
      "lib/bet_market_parse.ts",
      "ParsedMarket",
      "marketType",
    );
    expect(betParseMarkets.length).toBeGreaterThan(0);
    for (const v of betParseMarkets) {
      const mapped: MarketKind = MarketVocabulary.fromBetMarketParseType(
        v as ParsedMarket["marketType"],
      );
      expect(VALID_MARKETS.has(mapped), `bet_market_parse:${v}`).toBe(true);
    }

    // 5. lib/signatures/types.ts NormalizedObservationTicket["marketKind"]
    const sigMarkets = extractStringUnionFromInterfaceProperty(
      "lib/signatures/types.ts",
      "NormalizedObservationTicket",
      "marketKind",
    );
    expect(sigMarkets.length).toBeGreaterThan(0);
    for (const v of sigMarkets) {
      const mapped: MarketKind = MarketVocabulary.fromSignatureMarketKind(
        v as NormalizedObservationTicket["marketKind"],
      );
      expect(VALID_MARKETS.has(mapped), `signatures/types:${v}`).toBe(true);
    }

    // 6. lib/game_admin_board.ts MarketKey
    const gameAdminMarkets = extractStringUnionFromTypeAlias(
      "lib/game_admin_board.ts",
      "MarketKey",
    );
    expect(gameAdminMarkets.length).toBeGreaterThan(0);
    for (const v of gameAdminMarkets) {
      const mapped: MarketKind = MarketVocabulary.fromGameAdminMarketKey(
        v as GameAdminMarketKey,
      );
      expect(VALID_MARKETS.has(mapped), `game_admin_board:${v}`).toBe(true);
    }
    expect(MarketVocabulary.fromGameAdminMarketKey("money")).toBe("moneyline");
    expect(MarketVocabulary.fromGameAdminMarketKey("teamTotal")).toBe(
      "team_total",
    );

    // 7. lib/f402_analyze_ingest.ts WagerLeg["lineType"]
    const ingestLineTypes = extractStringUnionFromInterfaceProperty(
      "lib/f402_analyze_ingest.ts",
      "WagerLeg",
      "lineType",
    );
    expect(ingestLineTypes.length).toBeGreaterThan(0);
    for (const v of ingestLineTypes) {
      const mapped: MarketKind = MarketVocabulary.fromAnalyzeIngestLineType(
        v as WagerLeg["lineType"],
      );
      expect(VALID_MARKETS.has(mapped), `f402_analyze_ingest:${v}`).toBe(true);
    }

    // 8. combo: lib/canonical_combo_index.ts ComboMarketKind & lib/combo_identity.ts F402ReportWagerTypeCode
    const comboMarkets = extractStringUnionFromTypeAlias(
      "lib/canonical_combo_index.ts",
      "ComboMarketKind",
    );
    expect(comboMarkets.length).toBeGreaterThan(0);
    for (const v of comboMarkets) {
      const mapped: MarketKind = MarketVocabulary.fromComboMarketKind(
        v as ComboMarketKind,
      );
      expect(VALID_MARKETS.has(mapped), `canonical_combo_index:${v}`).toBe(
        true,
      );
    }
    const wagerCodes = extractStringUnionFromTypeAlias(
      "lib/combo_identity.ts",
      "F402ReportWagerTypeCode",
    );
    expect(wagerCodes.length).toBeGreaterThan(0);
    for (const v of wagerCodes) {
      const mapped: MarketKind = MarketVocabulary.fromF402WagerTypeCode(
        v as F402ReportWagerTypeCode,
      );
      expect(VALID_MARKETS.has(mapped), `combo_identity:${v}`).toBe(true);
    }

    // 9. workers/ppm-live-ticks/src/spandora_wire.ts PpmMarketKind
    const ppmMarkets = extractStringUnionFromTypeAlias(
      "workers/ppm-live-ticks/src/spandora_wire.ts",
      "PpmMarketKind",
    );
    expect(ppmMarkets.length).toBeGreaterThan(0);
    for (const v of ppmMarkets) {
      const mapped: MarketKind = MarketVocabulary.fromPpmMarketKind(
        v as PpmMarketKind,
      );
      expect(VALID_MARKETS.has(mapped), `spandora_wire:${v}`).toBe(true);
    }

    // 10. src/pricing/resolvePatternMask.ts MarketKind
    const patternMarkets = Object.values(PatternMaskMarketKindEnum);
    expect(patternMarkets.length).toBeGreaterThan(0);
    for (const v of patternMarkets) {
      const mapped: MarketKind = MarketVocabulary.fromPatternMaskMarketKind(
        v as PatternMaskMarketKind,
      );
      expect(VALID_MARKETS.has(mapped), `resolvePatternMask:${v}`).toBe(true);
    }
  });

  test("every value of every period vocabulary maps exhaustively to a canonical Period", () => {
    // 1. lib/leg_taxonomy.ts CanonicalPeriod
    const legPeriods = extractStringUnionFromTypeAlias(
      "lib/leg_taxonomy.ts",
      "CanonicalPeriod",
    );
    expect(legPeriods.length).toBeGreaterThan(0);
    for (const v of legPeriods) {
      const mapped: Period = MarketVocabulary.fromLegTaxonomyPeriod(
        v as LegTaxonomyPeriod,
      );
      expect(VALID_PERIODS.has(mapped), `leg_taxonomy:${v}`).toBe(true);
    }

    // 2. packages/contracts/src/shadow_pricing.ts PeriodCode
    const shadowPeriods = extractStringUnionFromTypeAlias(
      "packages/contracts/src/shadow_pricing.ts",
      "PeriodCode",
    );
    expect(shadowPeriods.length).toBeGreaterThan(0);
    for (const v of shadowPeriods) {
      const mapped: Period = MarketVocabulary.fromShadowPricingPeriodCode(
        v as ShadowPricingPeriodCode,
      );
      expect(VALID_PERIODS.has(mapped), `shadow_pricing:${v}`).toBe(true);
    }
    expect(MarketVocabulary.fromShadowPricingPeriodCode("p1")).toBe("1p");
    expect(MarketVocabulary.fromShadowPricingPeriodCode("p2")).toBe("2p");
    expect(MarketVocabulary.fromShadowPricingPeriodCode("p3")).toBe("3p");

    // 3. data/market_type_registry.json periods.tokens keys & marketTypes[].periods
    const registry = JSON.parse(
      readFileSync(
        resolve(REPO_ROOT, "data/market_type_registry.json"),
        "utf8",
      ),
    ) as {
      marketTypes: Array<{ id: string; periods: string[] }>;
      periods: { tokens: Record<string, string[]> };
    };
    const registryPeriodKeys = new Set<string>([
      ...Object.keys(registry.periods.tokens),
      ...registry.marketTypes.flatMap((m) => m.periods),
    ]);
    expect(registryPeriodKeys.size).toBeGreaterThan(0);
    for (const key of registryPeriodKeys) {
      const mapped = MarketVocabulary.fromRegistryPeriodToken(key);
      expect(mapped, `market_type_registry period:${key}`).not.toBeNull();
      expect(VALID_PERIODS.has(mapped!)).toBe(true);
    }
    expect(MarketVocabulary.fromRegistryPeriodToken("match")).toBe("game");
    expect(
      MarketVocabulary.fromRegistryPeriodToken("__unmapped_period_vocab__"),
    ).toBeNull();

    // 4. src/pricing/resolvePatternMask.ts Period
    const patternPeriods = Object.values(PatternMaskPeriodEnum);
    expect(patternPeriods.length).toBeGreaterThan(0);
    for (const v of patternPeriods) {
      const mapped: Period = MarketVocabulary.fromPatternMaskPeriod(
        v as PatternMaskPeriod,
      );
      expect(VALID_PERIODS.has(mapped), `resolvePatternMask period:${v}`).toBe(
        true,
      );
    }
    expect(
      MarketVocabulary.fromPatternMaskPeriod(PatternMaskPeriodEnum.FG),
    ).toBe("game");
    expect(
      MarketVocabulary.fromPatternMaskPeriod(PatternMaskPeriodEnum.H1),
    ).toBe("1h");
    expect(
      MarketVocabulary.fromPatternMaskPeriod(PatternMaskPeriodEnum.Q1),
    ).toBe("1q");
  });
});
