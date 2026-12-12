/**
 * @file lib/shared_bets.ts
 * @description Names the four existing multi-account steam / co-bet definitions in the
 * repository as separate exported functions while preserving each implementation's exact
 * behavior unchanged.
 *
 * No behavior is consolidated or modified here; this surface exists so a future decision
 * (`docs/decisions/linking-markets-styles.md`) can select one canonical definition cleanly.
 */

import {
  detectCumulativeRotationBeards,
  detectSplitVolumeBeards,
  detectSynchronousBurstRing,
  type RotationBetEvent,
} from "@sportsdesk-ops/contracts/weblog-detectors";
import type { SubSportComboPackedKey15 } from "../src/lib/portal_taxonomy_normalizer.ts";
import {
  SyndicateTrackerArena,
  type SyndicateFollowEdge,
} from "../src/lib/syndicate_bot_detector.ts";
import type { PullProjection } from "./f402_analyze_ingest.ts";
import {
  linkAccounts,
  type AccountEdge,
  type EvidenceItem,
  type LinkOptions,
} from "./f402_analyze_link.ts";
import {
  evaluateWagersForBursts,
  type BurstGuardOptions,
  type QuarantineReport,
  type RawWagerInput,
} from "./syndicate_burst_guard.ts";

export const SHARED_BET_DEFINITION_NAMES = [
  "analyze_link_steam_chase",
  "burst_guard_syndicate_steam",
  "dual_regime_leader_follower",
  "weblog_rotation_co_bets",
] as const;

export type SharedBetDefinitionName =
  (typeof SHARED_BET_DEFINITION_NAMES)[number];

export interface AnalyzeLinkSteamChaseEdge {
  readonly a: string;
  readonly b: string;
  readonly edgeScore: number;
  readonly steamEvidence: readonly EvidenceItem[];
}

export interface DualRegimeWagerLegInput {
  readonly customerRow: number;
  readonly eventId32: number;
  readonly packedComboKey15: SubSportComboPackedKey15;
  readonly sideCode2: number;
  readonly linePoints100: number;
  readonly nowEpochMs: number;
  readonly isGsLiveBridge: boolean;
}

export interface WeblogRotationCoBetResult {
  /** Accounts flagged by `detectSynchronousBurstRing` (<= 3s, >= 3 distinct accounts, any stake). */
  readonly synchronousBurstAccounts: readonly string[];
  /** Accounts flagged by `detectSplitVolumeBeards` (<= 90s, >= 3 distinct accounts, >= $10,000 handle). */
  readonly splitVolumeBeardAccounts: readonly string[];
  /** Accounts flagged by `detectCumulativeRotationBeards` (lifetime, >= 3 distinct accounts, >= $25,000 handle). */
  readonly cumulativeRotationBeardAccounts: readonly string[];
}

/**
 * **Definition 1 — Account-linking `steam_chase` (`lib/f402_analyze_link.ts`).**
 *
 * Delegates directly to `linkAccounts(projection, options)` and extracts every pair with
 * `steam_chase` evidence, keeping scoring and window semantics unchanged:
 * - Window: `5 min` (`300_000 ms`, overridable via `options.steamWindowMs`).
 * - Account threshold: `>= 2` accounts when a line moved (`origLine !== adjLine` or `>= 2`
 *   distinct leg line values), OR `>= 3` accounts without a line move.
 * - Grouping key: `row.legs[0].lineKey`.
 * - Stake floor: none (`$0`).
 * - Broadcast-surge suppression: none.
 */
export function detectAnalyzeLinkSteamChase(
  projection: PullProjection,
  options: LinkOptions,
): readonly AnalyzeLinkSteamChaseEdge[] {
  const report = linkAccounts(projection, options);
  const out: AnalyzeLinkSteamChaseEdge[] = [];
  for (const edge of report.edges as readonly AccountEdge[]) {
    const steamEvidence = edge.evidence.filter(
      (item) => item.type === "steam_chase",
    );
    if (steamEvidence.length > 0) {
      out.push({
        a: edge.a,
        b: edge.b,
        edgeScore: edge.score,
        steamEvidence,
      });
    }
  }
  return out;
}

/**
 * **Definition 2 — Burst-guard `SYNCHRONIZED_STEAM_BURST` (`lib/syndicate_burst_guard.ts`).**
 *
 * Delegates directly to `evaluateWagersForBursts(wagers, options)`, keeping all thresholds
 * and directives unchanged:
 * - Window: `120 s` sliding window (overridable via `options.windowSeconds`).
 * - Account / wager threshold: `>= 3` distinct logins AND `>= 3` wagers.
 * - Handle floor: `>= $1,000` (`100_000` cents, overridable via `options.minHandleCents`).
 * - Cohesion gate: `>= 0.65` (overridable via `options.cohesionThreshold`).
 * - Grouping key: `${gameId}::${selection}` (case-normalized).
 * - Line-move check / broadcast-surge suppression: none.
 */
export function detectBurstGuardSyndicateSteam(
  wagers: RawWagerInput[],
  options?: BurstGuardOptions,
): QuarantineReport {
  return evaluateWagersForBursts(wagers, options);
}

/**
 * **Definition 3 — Dual-regime leader->follower (`src/lib/syndicate_bot_detector.ts`).**
 *
 * Feeds ordered wager legs into `SyndicateTrackerArena.observeWagerLeg` in dual-regime mode
 * and returns a snapshot of every emitted `SyndicateFollowEdge` (cloned from the arena's
 * reusable edge view) with exact runtime parity:
 * - `LIVE_IN_PLAY` regime: `<= 1.5 s` follow window, ignores `linePoints100` half-point tick
 *   drift, and suppresses broadcast-goal surges (`> 8` distinct accounts within `3 s`).
 * - `PREGAME` regime: `<= 5 s` (`PREGAME_API_BOT`) or `<= 90 s` (`PREGAME_TIP_CHANNEL`),
 *   requiring exact `linePoints100` match.
 * - Account threshold: `>= 2` (leader + follower pair).
 * - Grouping key: `(eventId32, packedComboKey15, sideCode2)` (+ `linePoints100` when pregame).
 * - Stake floor: none (`$0`).
 */
export function detectDualRegimeLeaderFollowerSteam(
  legs: readonly DualRegimeWagerLegInput[],
  maxCustomers: number,
): readonly SyndicateFollowEdge[] {
  const arena = new SyndicateTrackerArena(maxCustomers);
  const edges: SyndicateFollowEdge[] = [];
  for (const leg of legs) {
    const edge = arena.observeWagerLeg(
      leg.customerRow,
      leg.eventId32,
      leg.packedComboKey15,
      leg.sideCode2,
      leg.linePoints100,
      leg.nowEpochMs,
      leg.isGsLiveBridge,
    );
    if (edge !== null) {
      edges.push({ ...edge });
    }
  }
  return edges;
}

/**
 * **Definition 4 — Weblog rotation co-bet detectors (`@sportsdesk-ops/contracts/weblog-detectors`).**
 *
 * Delegates directly to `detectSynchronousBurstRing`, `detectSplitVolumeBeards`, and
 * `detectCumulativeRotationBeards` for a single rotation's events, keeping all thresholds
 * and outputs unchanged:
 * - `synchronousBurstAccounts`: `<= 3 s`, `>= 3` distinct accounts, no stake floor.
 * - `splitVolumeBeardAccounts`: `<= 90 s`, `>= 3` distinct accounts, `>= $10,000` (`1_000_000` cents).
 * - `cumulativeRotationBeardAccounts`: lifetime (unbounded window), `>= 3` distinct accounts,
 *   `>= $25,000` (`2_500_000` cents).
 * - Grouping key: caller-partitioned by rotation (`rotationEvents`).
 * - Line-move check / broadcast-surge suppression: none.
 */
export function detectWeblogRotationCoBets(
  rotationEvents: readonly RotationBetEvent[],
): WeblogRotationCoBetResult {
  return {
    synchronousBurstAccounts: detectSynchronousBurstRing(rotationEvents),
    splitVolumeBeardAccounts: detectSplitVolumeBeards(rotationEvents),
    cumulativeRotationBeardAccounts:
      detectCumulativeRotationBeards(rotationEvents),
  };
}
