import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import type { CompositeSharpnessTier } from "../lib/customer_profiling_enhanced.ts";
import {
  CASH_MATCH_WINDOW_MS,
  DETECTION_WINDOWS_MS,
  DEVICE_WINDOW_MS,
  LINK_DETECTION_WINDOWS_MS,
  LIVE_BOT_FOLLOW_WINDOW_MS,
  LIVE_BROADCAST_SURGE_WINDOW_MS,
  LOGIN_BET_WINDOW_MS,
  MIDDLE_WINDOW_MS,
  PARLAY_WINDOW_MS,
  PREGAME_API_BOT_WINDOW_MS,
  PREGAME_TIP_CHANNEL_WINDOW_MS,
  SHARED_IP_WINDOW_MS,
  STEAM_WINDOW_MS,
  SYNDICATE_DETECTION_WINDOWS_MS,
  TRANSFER_WINDOW_MS,
} from "../lib/detection_windows.ts";
import { DEFAULT_LINK_THRESHOLDS } from "../lib/f402_analyze_config.ts";
import * as f402AnalyzeLink from "../lib/f402_analyze_link.ts";
import type { HarvestedTier } from "../lib/live_profile_harvester.ts";
import * as pairwiseCrossRef from "../src/lib/customer_pairwise_cross_ref.ts";
import * as syndicateBotDetector from "../src/lib/syndicate_bot_detector.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : never;

const _assertHarvestedTierEqualsComposite: AssertEqual<
  HarvestedTier,
  CompositeSharpnessTier
> = true;

/**
 * Non-detector modules that declare a domain-specific `*_WINDOW_MS` constant
 * outside detector code. Detector files (`lib/f402_analyze_link.ts`,
 * `src/lib/syndicate_bot_detector.ts`, and any new detector) must never be
 * listed here and must import from `lib/detection_windows.ts`.
 */
const ALLOWED_NON_DETECTOR_WINDOW_FILES: Readonly<Record<string, string>> = {
  "lib/customer_profile.ts":
    "Non-detector live-context velocity label helper (LIVE_CONTEXT_VELOCITY_WINDOW_MS).",
  "lib/execution_decision.ts":
    "Non-detector order-execution deduplication window (DUPLICATE_WINDOW_MS).",
  "lib/f402_analyze_join.ts":
    "Non-detector ledger-to-wager join fallback window (TIME_AMOUNT_WINDOW_MS).",
};

const SKIP_PATH_PATTERNS: readonly RegExp[] = [
  /^lib\/detection_windows\.ts$/,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /\.d\.ts$/,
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

function findLocalWindowMsDeclarations(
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
  const hits: string[] = [];

  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text.endsWith("_WINDOW_MS")
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push(`${filePath}:${line + 1} (${node.name.text})`);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return hits;
}

describe("sharpness tier SSOT and detection windows policy", () => {
  test("HarvestedTier is a direct type alias of CompositeSharpnessTier (compile-time and AST)", () => {
    expect(_assertHarvestedTierEqualsComposite).toBe(true);

    const harvesterPath = resolve(REPO_ROOT, "lib/live_profile_harvester.ts");
    const source = readFileSync(harvesterPath, "utf8");
    const sf = ts.createSourceFile(
      "lib/live_profile_harvester.ts",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    let aliasNode: ts.TypeAliasDeclaration | undefined;
    ts.forEachChild(sf, (node) => {
      if (
        ts.isTypeAliasDeclaration(node) &&
        node.name.text === "HarvestedTier"
      ) {
        aliasNode = node;
      }
    });

    expect(aliasNode).toBeDefined();
    expect(ts.isTypeReferenceNode(aliasNode!.type)).toBe(true);
    expect(aliasNode!.type.getText(sf)).toBe("CompositeSharpnessTier");
  });

  test("detection window values are unchanged across detection_windows, f402_analyze_link, f402_analyze_config, syndicate_bot_detector, and customer_pairwise_cross_ref", () => {
    // Link detection windows (exact pre-consolidation values; zero cutpoint changes)
    expect(SHARED_IP_WINDOW_MS).toBe(2 * 60 * 60_000);
    expect(DEVICE_WINDOW_MS).toBe(15 * 60_000);
    expect(TRANSFER_WINDOW_MS).toBe(2 * 60 * 60_000);
    expect(CASH_MATCH_WINDOW_MS).toBe(24 * 60 * 60_000);
    expect(PARLAY_WINDOW_MS).toBe(60 * 60_000);
    expect(STEAM_WINDOW_MS).toBe(5 * 60_000);
    expect(MIDDLE_WINDOW_MS).toBe(24 * 60 * 60_000);
    expect(LOGIN_BET_WINDOW_MS).toBe(2 * 60 * 60_000);

    // Syndicate bot detection windows (exact pre-consolidation values)
    expect(LIVE_BROADCAST_SURGE_WINDOW_MS).toBe(3_000);
    expect(LIVE_BOT_FOLLOW_WINDOW_MS).toBe(1_500);
    expect(PREGAME_API_BOT_WINDOW_MS).toBe(5_000);
    expect(PREGAME_TIP_CHANNEL_WINDOW_MS).toBe(90_000);

    // Structured maps match individual exports
    expect(DETECTION_WINDOWS_MS).toEqual({
      ...LINK_DETECTION_WINDOWS_MS,
      ...SYNDICATE_DETECTION_WINDOWS_MS,
    });

    // f402_analyze_link re-exports stay identical
    expect(f402AnalyzeLink.SHARED_IP_WINDOW_MS).toBe(SHARED_IP_WINDOW_MS);
    expect(f402AnalyzeLink.DEVICE_WINDOW_MS).toBe(DEVICE_WINDOW_MS);
    expect(f402AnalyzeLink.TRANSFER_WINDOW_MS).toBe(TRANSFER_WINDOW_MS);
    expect(f402AnalyzeLink.CASH_MATCH_WINDOW_MS).toBe(CASH_MATCH_WINDOW_MS);
    expect(f402AnalyzeLink.PARLAY_WINDOW_MS).toBe(PARLAY_WINDOW_MS);
    expect(f402AnalyzeLink.STEAM_WINDOW_MS).toBe(STEAM_WINDOW_MS);

    // f402_analyze_config DEFAULT_LINK_THRESHOLDS match verbatim
    expect(DEFAULT_LINK_THRESHOLDS.sharedIpWindowMs).toBe(SHARED_IP_WINDOW_MS);
    expect(DEFAULT_LINK_THRESHOLDS.deviceWindowMs).toBe(DEVICE_WINDOW_MS);
    expect(DEFAULT_LINK_THRESHOLDS.transferWindowMs).toBe(TRANSFER_WINDOW_MS);
    expect(DEFAULT_LINK_THRESHOLDS.cashMatchWindowMs).toBe(
      CASH_MATCH_WINDOW_MS,
    );
    expect(DEFAULT_LINK_THRESHOLDS.parlayWindowMs).toBe(PARLAY_WINDOW_MS);
    expect(DEFAULT_LINK_THRESHOLDS.steamWindowMs).toBe(STEAM_WINDOW_MS);
    expect(DEFAULT_LINK_THRESHOLDS.middleWindowMs).toBe(MIDDLE_WINDOW_MS);
    expect(DEFAULT_LINK_THRESHOLDS.loginBetWindowMs).toBe(LOGIN_BET_WINDOW_MS);

    // syndicate_bot_detector and customer_pairwise_cross_ref re-exports stay identical
    expect(syndicateBotDetector.LIVE_BROADCAST_SURGE_WINDOW_MS).toBe(
      LIVE_BROADCAST_SURGE_WINDOW_MS,
    );
    expect(syndicateBotDetector.LIVE_BOT_FOLLOW_WINDOW_MS).toBe(
      LIVE_BOT_FOLLOW_WINDOW_MS,
    );
    expect(syndicateBotDetector.PREGAME_API_BOT_WINDOW_MS).toBe(
      PREGAME_API_BOT_WINDOW_MS,
    );
    expect(syndicateBotDetector.PREGAME_TIP_CHANNEL_WINDOW_MS).toBe(
      PREGAME_TIP_CHANNEL_WINDOW_MS,
    );
    expect(pairwiseCrossRef.LIVE_BROADCAST_SURGE_WINDOW_MS).toBe(
      LIVE_BROADCAST_SURGE_WINDOW_MS,
    );
    expect(pairwiseCrossRef.LIVE_BOT_FOLLOW_WINDOW_MS).toBe(
      LIVE_BOT_FOLLOW_WINDOW_MS,
    );
    expect(pairwiseCrossRef.PREGAME_API_BOT_WINDOW_MS).toBe(
      PREGAME_API_BOT_WINDOW_MS,
    );
    expect(pairwiseCrossRef.PREGAME_TIP_CHANNEL_WINDOW_MS).toBe(
      PREGAME_TIP_CHANNEL_WINDOW_MS,
    );
  });

  test("no local *_WINDOW_MS declarations exist in detector files under lib/ or src/", () => {
    const proc = Bun.spawnSync(["git", "ls-files", "lib/", "src/"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const files = proc.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && /\.[cm]?[jt]sx?$/.test(line));

    const unexpected: string[] = [];
    const seenAllowed = new Set<string>();

    for (const relPath of files) {
      if (SKIP_PATH_PATTERNS.some((re) => re.test(relPath))) continue;
      const absPath = resolve(REPO_ROOT, relPath);
      if (!existsSync(absPath)) continue;
      const source = readFileSync(absPath, "utf8");
      if (!source.includes("_WINDOW_MS")) continue;
      const hits = findLocalWindowMsDeclarations(source, relPath);
      if (hits.length === 0) continue;
      if (relPath in ALLOWED_NON_DETECTOR_WINDOW_FILES) {
        seenAllowed.add(relPath);
      } else {
        unexpected.push(...hits);
      }
    }

    expect(unexpected).toEqual([]);
    const staleAllowed = Object.keys(ALLOWED_NON_DETECTOR_WINDOW_FILES).filter(
      (file) => !seenAllowed.has(file),
    );
    expect(staleAllowed).toEqual([]);
  });
});
