import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import {
  classifyLegIntoTaxonomy,
  SUBSPORT_CODES,
} from "../lib/market_taxonomy_catalog.ts";
import {
  DGS_ROTATION_OFFSETS,
  DGS_ROTATION_RANGES,
  isAltRotationNumber,
  isLiveRotationNumber,
  normalizeRotationNumber,
} from "../lib/rotation_normalizer.ts";
import { buildPairwiseStoreFromLiveTickerDoc } from "../scripts/publish_wagers_snapshot.ts";
import {
  LEG_FLAG_IS_ALT_SPREAD_PLUS_5000,
  LEG_FLAG_IS_LIVE_INPLAY,
  LIVE_WAGER_TYPE_CODE3,
  normalizeCanonicalRotation20,
} from "../src/lib/customer_pairwise_cross_ref.ts";
import {
  WAGER_TYPE_MASK,
  WAGER_TYPE_SHIFT,
} from "../src/lib/portal_taxonomy_normalizer.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

const ROTATION_RANGE_LITERALS = new Set([1000, 2000, 5000, 9000]);

/**
 * Reasoned baseline of untouched legacy files that still contain raw rotation-range
 * numeric comparisons. New files and migrated callers (`customer_pairwise_cross_ref.ts`,
 * `market_taxonomy_catalog.ts`, `publish_wagers_snapshot.ts`) must use `lib/rotation_normalizer.ts`.
 */
const ALLOWED_RAW_ROTATION_LITERAL_FILES: Readonly<Record<string, string>> = {
  "lib/bridge_and_channel_router.ts":
    "Legacy router guard (rawBoardRotationNumber >= 9000); outside this consolidation PR.",
  "lib/combo_identity.ts":
    "Bet-path-imported Rosetta Stone helper; intentionally untouched per B's instruction.",
  "lib/f402_pending_blob.ts":
    "Legacy pending blob alt-spread normalization (5_000..5_999); outside this consolidation PR.",
  "lib/f402_pending_rollup.ts":
    "Legacy pending rollup alt-spread normalization (5_000..5_999); outside this consolidation PR.",
  "lib/f402_weblog_pattern_tracker.ts":
    "NBAPlayerPro heuristic threshold (rotationNumber >= 1000); distinct from DGS 1H offset.",
  "lib/forensic_diagnostic_modes.ts":
    "Legacy forensic mode alt-child range check (>= 5000 && < 10000); outside this consolidation PR.",
};

const SKIP_PATH_PATTERNS: readonly RegExp[] = [
  /^lib\/rotation_normalizer\.ts$/,
  /^tests\//,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /\.d\.ts$/,
  /^verification\/manager-boot-oracle\/pinned\//,
  /^scratch\//,
  /^Scratch\//,
  /^dist\//,
];

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (
    filePath.endsWith(".js") ||
    filePath.endsWith(".mjs") ||
    filePath.endsWith(".cjs")
  ) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function isRotationNamedExpression(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) {
    return /rot/i.test(expr.text);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return /rot/i.test(expr.name.text);
  }
  return false;
}

function numericLiteralValue(expr: ts.Expression): number | null {
  if (ts.isNumericLiteral(expr)) {
    const n = Number(expr.text);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function enclosingNameMatchesRot(node: ts.Node): boolean {
  if (
    (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
    node.name &&
    ts.isIdentifier(node.name) &&
    /rot/i.test(node.name.text)
  ) {
    return true;
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    /rot/i.test(node.name.text) &&
    node.initializer &&
    (ts.isArrowFunction(node.initializer) ||
      ts.isFunctionExpression(node.initializer))
  ) {
    return true;
  }
  return false;
}

function findRawRotationLiteralViolations(
  source: string,
  filePath: string,
): string[] {
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const violations: string[] = [];

  const isComparisonOrOffsetOp = (kind: ts.SyntaxKind): boolean =>
    kind === ts.SyntaxKind.GreaterThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanToken ||
    kind === ts.SyntaxKind.LessThanEqualsToken ||
    kind === ts.SyntaxKind.LessThanToken ||
    kind === ts.SyntaxKind.MinusToken ||
    kind === ts.SyntaxKind.PlusToken;

  const visit = (node: ts.Node, inRotFn: boolean): void => {
    const nextInRotFn = inRotFn || enclosingNameMatchesRot(node);
    if (
      ts.isBinaryExpression(node) &&
      isComparisonOrOffsetOp(node.operatorToken.kind)
    ) {
      const leftRot = nextInRotFn || isRotationNamedExpression(node.left);
      const rightRot = nextInRotFn || isRotationNamedExpression(node.right);
      const rightVal = numericLiteralValue(node.right);
      const leftVal = numericLiteralValue(node.left);
      if (
        (leftRot &&
          rightVal !== null &&
          ROTATION_RANGE_LITERALS.has(rightVal)) ||
        (rightRot && leftVal !== null && ROTATION_RANGE_LITERALS.has(leftVal))
      ) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        const val = leftRot ? rightVal : leftVal;
        violations.push(
          `${filePath}:${line + 1} (raw rotation literal ${val})`,
        );
      }
    }
    ts.forEachChild(node, (child) => visit(child, nextInRotFn));
  };

  visit(sf, false);
  return violations;
}

describe("rotation range constants and caller differential pin", () => {
  test("DGS_ROTATION_RANGES and helpers match boundary values", () => {
    expect(DGS_ROTATION_OFFSETS.FIRST_HALF).toBe(1000);
    expect(DGS_ROTATION_OFFSETS.SECOND_HALF).toBe(2000);
    expect(DGS_ROTATION_OFFSETS.ALT_SPREAD_TOTAL).toBe(5000);
    expect(DGS_ROTATION_OFFSETS.LIVE_IN_PLAY).toBe(9000);
    expect(DGS_ROTATION_RANGES.LIVE_IN_PLAY).toEqual({ min: 9000, max: 9999 });
    expect(DGS_ROTATION_RANGES.ALT_SPREAD_TOTAL).toEqual({
      min: 5000,
      max: 5999,
    });

    expect(isLiveRotationNumber(8999)).toBe(false);
    expect(isLiveRotationNumber(9000)).toBe(true);
    expect(isLiveRotationNumber(9099)).toBe(true);
    expect(isLiveRotationNumber(9100)).toBe(true);
    expect(isLiveRotationNumber(9999)).toBe(true);
    expect(isLiveRotationNumber(10000)).toBe(false);

    expect(isAltRotationNumber(4999)).toBe(false);
    expect(isAltRotationNumber(5000)).toBe(true);
    expect(isAltRotationNumber(5999)).toBe(true);
    expect(isAltRotationNumber(6000)).toBe(false);
  });

  test("differential pin: rotation_normalizer vs customer_pairwise_cross_ref including the known 9000-9099 divergence", () => {
    // Known 9000..9099 divergence pinned verbatim (no behavior change):
    // - rotation_normalizer keeps parentRotation unchanged for 9000..9099 (< 9100)
    // - customer_pairwise_cross_ref subtracts 9000 across the entire 9000..9999 band
    for (const rot of [9000, 9050, 9099]) {
      const norm = normalizeRotationNumber(rot);
      expect(norm.isLive).toBe(true);
      expect(norm.rotationKind).toBe("LIVE_IN_PLAY");
      expect(norm.parentRotation).toBe(rot);

      const pair = normalizeCanonicalRotation20(rot);
      expect(pair.canonicalRot20).toBe(rot - 9000);
      expect(pair.flagMask32).toBe(LEG_FLAG_IS_LIVE_INPLAY);
    }

    // 9100..9999: both subtract 9000 and mark live
    for (const rot of [9100, 9501, 9999]) {
      const norm = normalizeRotationNumber(rot);
      expect(norm.isLive).toBe(true);
      expect(norm.parentRotation).toBe(rot - 9000);

      const pair = normalizeCanonicalRotation20(rot);
      expect(pair.canonicalRot20).toBe(rot - 9000);
      expect(pair.flagMask32).toBe(LEG_FLAG_IS_LIVE_INPLAY);
    }

    // 5000..5999: both subtract 5000 and mark alt
    for (const rot of [5000, 5451, 5999]) {
      const norm = normalizeRotationNumber(rot);
      expect(norm.isAlt).toBe(true);
      expect(norm.parentRotation).toBe(rot - 5000);

      const pair = normalizeCanonicalRotation20(rot);
      expect(pair.canonicalRot20).toBe(rot - 5000);
      expect(pair.flagMask32).toBe(LEG_FLAG_IS_ALT_SPREAD_PLUS_5000);
    }

    // 1000..2999: rotation_normalizer strips 1H/2H offsets; pairwise keeps rawRotation untouched
    expect(normalizeRotationNumber(1451).parentRotation).toBe(451);
    expect(normalizeRotationNumber(1451).period).toBe("1H");
    expect(normalizeCanonicalRotation20(1451)).toEqual({
      canonicalRot20: 1451,
      flagMask32: 0,
    });

    expect(normalizeRotationNumber(2451).parentRotation).toBe(451);
    expect(normalizeRotationNumber(2451).period).toBe("2H");
    expect(normalizeCanonicalRotation20(2451)).toEqual({
      canonicalRot20: 2451,
      flagMask32: 0,
    });

    // Outside ranges: pregame 451 and out-of-band 8999 / 10000
    for (const rot of [451, 8999, 10000]) {
      expect(normalizeCanonicalRotation20(rot)).toEqual({
        canonicalRot20: rot,
        flagMask32: 0,
      });
    }
  });

  test("differential pin: market_taxonomy_catalog promotes 9000..9999 (including 9050) to live subsport and keeps 8999/10000 pregame", () => {
    const classify = (rot: number): string => {
      const res = classifyLegIntoTaxonomy({
        sportCode: "Football",
        leagueName: "NFL",
        rawDescription: `NFL #${rot} Chiefs -3.5 -110`,
        hasPositiveBuyPoints: false,
      });
      return SUBSPORT_CODES[res.subSportId] ?? "UNKNOWN";
    };

    expect(classify(451)).toBe("NFL");
    expect(classify(8999)).toBe("NFL");
    expect(classify(9000)).toBe("NFL_Live");
    expect(classify(9050)).toBe("NFL_Live");
    expect(classify(9501)).toBe("NFL_Live");
    expect(classify(9999)).toBe("NFL_Live");
    expect(classify(10000)).toBe("NFL");
  });

  test("differential pin: publish_wagers_snapshot marks 9000..9999 (including 9050) as live and preserves 5000..5999 alt & 451 pregame", () => {
    const { store } = buildPairwiseStoreFromLiveTickerDoc({
      observedAt: "2026-11-01T12:00:00.000Z",
      LIST: [
        {
          WagerNumber: 1,
          CustomerID: "CUST1",
          TicketWriter: "INTERNET",
          AmountWagered: 10000,
          ShortDesc: "S.Football #9050 Chiefs -3.5 -110",
        },
        {
          WagerNumber: 2,
          CustomerID: "CUST1",
          TicketWriter: "INTERNET",
          AmountWagered: 10000,
          ShortDesc: "S.Football #9501 Chiefs -3.5 -110",
        },
        {
          WagerNumber: 3,
          CustomerID: "CUST1",
          TicketWriter: "INTERNET",
          AmountWagered: 10000,
          ShortDesc: "S.Football #5451 Chiefs -3.5 -110",
        },
        {
          WagerNumber: 4,
          CustomerID: "CUST1",
          TicketWriter: "INTERNET",
          AmountWagered: 10000,
          ShortDesc: "S.Football #451 Chiefs -3.5 -110",
        },
      ],
    });

    expect(store.length).toBe(4);
    const wagerTypeOf = (idx: number): number =>
      (store.packedComboKey15Col[idx]! >>> WAGER_TYPE_SHIFT) & WAGER_TYPE_MASK;

    // Row 0: #9050 -> canonicalRot20=50, live flag + live wagerTypeCode3
    expect(store.canonicalRot20Col[0]).toBe(50);
    expect(store.flagsBitSet32Col[0]! & LEG_FLAG_IS_LIVE_INPLAY).toBe(
      LEG_FLAG_IS_LIVE_INPLAY,
    );
    expect(wagerTypeOf(0)).toBe(LIVE_WAGER_TYPE_CODE3);

    // Row 1: #9501 -> canonicalRot20=501, live flag + live wagerTypeCode3
    expect(store.canonicalRot20Col[1]).toBe(501);
    expect(store.flagsBitSet32Col[1]! & LEG_FLAG_IS_LIVE_INPLAY).toBe(
      LEG_FLAG_IS_LIVE_INPLAY,
    );
    expect(wagerTypeOf(1)).toBe(LIVE_WAGER_TYPE_CODE3);

    // Row 2: #5451 -> canonicalRot20=451, alt flag, pregame wagerTypeCode3 (0)
    expect(store.canonicalRot20Col[2]).toBe(451);
    expect(store.flagsBitSet32Col[2]! & LEG_FLAG_IS_ALT_SPREAD_PLUS_5000).toBe(
      LEG_FLAG_IS_ALT_SPREAD_PLUS_5000,
    );
    expect(wagerTypeOf(2)).toBe(0);

    // Row 3: #451 -> canonicalRot20=451, no live/alt flags, pregame wagerTypeCode3 (0)
    expect(store.canonicalRot20Col[3]).toBe(451);
    expect(store.flagsBitSet32Col[3]).toBe(0);
    expect(wagerTypeOf(3)).toBe(0);
  });

  test("no raw 1000/2000/5000/9000 rotation-range literals exist outside lib/rotation_normalizer.ts and the reasoned baseline", () => {
    const proc = Bun.spawnSync(["git", "ls-files"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const tracked = new TextDecoder()
      .decode(proc.stdout)
      .split(/\r?\n/)
      .filter((p) => /\.[cm]?[jt]sx?$/u.test(p));

    const unexpected: string[] = [];
    const seenBaseline = new Set<string>();

    for (const rel of tracked) {
      if (SKIP_PATH_PATTERNS.some((re) => re.test(rel))) continue;
      const abs = resolve(REPO_ROOT, rel);
      if (!existsSync(abs)) continue;
      const source = readFileSync(abs, "utf8");
      if (!/rot/i.test(source)) continue;
      const hits = findRawRotationLiteralViolations(source, rel);
      if (hits.length === 0) continue;
      if (rel in ALLOWED_RAW_ROTATION_LITERAL_FILES) {
        seenBaseline.add(rel);
      } else {
        unexpected.push(...hits);
      }
    }

    expect(unexpected).toEqual([]);
    const staleBaseline = Object.keys(
      ALLOWED_RAW_ROTATION_LITERAL_FILES,
    ).filter((file) => !seenBaseline.has(file));
    expect(staleBaseline).toEqual([]);
  });
});
