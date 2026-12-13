/**
 * @file src/lib/profile_sorter.ts
 * @description Pick the profiles a ticket matches, from the CSR-sliced tables.
 *
 * Two independent tests per row, and they stay separate:
 *   - `PROFILE_CHANNEL_MASK_COL` is the vendor/bridge (which engine carried it).
 *   - `PROFILE_REQUIRED_MARKET_MASK_COL` / `PROFILE_FORBIDDEN_MARKET_MASK_COL` are
 *     what the bet is. A profile never derives one from the other.
 *
 * The domain slice means the loop reads only rows that can match: no per-row
 * domain mask, no cross-domain branch in the hot path.
 */

import {
  DOMAIN_PROFILE_LEN_COL,
  DOMAIN_PROFILE_OFFSET_COL,
  PROFILE_CHANNEL_MASK_COL,
  PROFILE_CHANNELS,
  PROFILE_CODE_COL,
  PROFILE_DELAY_TIER_COL,
  PROFILE_FORBIDDEN_MARKET_MASK_COL,
  PROFILE_ID_COL,
  PROFILE_MAX_CV_PERMILLE_COL,
  PROFILE_MAX_TO_WIN_CENTS_COL,
  PROFILE_MIN_CLV_BPS_COL,
  PROFILE_MIN_TICKETS_COL,
  PROFILE_REQUIRED_MARKET_MASK_COL,
  type ProfileDomainCode,
} from "./profiles.generated.ts";

export interface ProfileQuery {
  readonly domain: ProfileDomainCode;
  readonly channels: readonly string[];
  /** MarketClassMask8 for this ticket; see src/lib/market_class_bits.ts. */
  readonly marketMask: number;
  readonly tickets: number;
  readonly clvBps: number;
  /** Defaults to "no ceiling" (65535), the same value a profile defaults to. */
  readonly targetWinCvPermille?: number;
}

export interface ProfileSelection {
  readonly domain: ProfileDomainCode;
  /** One bit per matched profile, indexed from the domain slice start. */
  readonly matchedMask: number;
  readonly primaryId: number | null;
  readonly primaryCode: string | null;
  readonly delayTier: number | null;
  /** Smallest positive cap among the matches; null when no match caps to-win. */
  readonly maxToWinCents: number | null;
  readonly matches: number;
}

/** Bit mask for a ticket's channel names, using the generated channel order. */
export function channelMaskOf(channels: readonly string[]): number {
  let mask = 0;
  for (const channel of channels) {
    const index = PROFILE_CHANNELS.indexOf(
      channel as (typeof PROFILE_CHANNELS)[number],
    );
    if (index < 0) continue;
    mask |= 1 << index;
  }
  return mask;
}

export function selectProfile(query: ProfileQuery): ProfileSelection {
  const start = DOMAIN_PROFILE_OFFSET_COL[query.domain] ?? 0;
  const end = start + (DOMAIN_PROFILE_LEN_COL[query.domain] ?? 0);
  const channelMask = channelMaskOf(query.channels);
  const cv = query.targetWinCvPermille ?? 65535;
  let matchedMask = 0;
  let primaryId: number | null = null;
  let primaryCode: string | null = null;
  let delayTier: number | null = null;
  let maxToWinCents: number | null = null;
  let matches = 0;

  for (let p = start; p < end; p++) {
    if ((PROFILE_CHANNEL_MASK_COL[p]! & channelMask) === 0) continue;
    const required = PROFILE_REQUIRED_MARKET_MASK_COL[p]!;
    if ((query.marketMask & required) !== required) continue;
    if ((PROFILE_FORBIDDEN_MARKET_MASK_COL[p]! & query.marketMask) !== 0) {
      continue;
    }
    if (query.tickets < PROFILE_MIN_TICKETS_COL[p]!) continue;
    if (query.clvBps < PROFILE_MIN_CLV_BPS_COL[p]!) continue;
    if (cv > PROFILE_MAX_CV_PERMILLE_COL[p]!) continue;

    matches += 1;
    matchedMask |= 1 << (p - start);
    if (primaryId === null) {
      primaryId = PROFILE_ID_COL[p]!;
      primaryCode = PROFILE_CODE_COL[p] ?? null;
    }
    const tier = PROFILE_DELAY_TIER_COL[p]!;
    delayTier = delayTier === null ? tier : Math.min(delayTier, tier);
    const cap = PROFILE_MAX_TO_WIN_CENTS_COL[p]!;
    // A zero cap means "no cap for this profile", not "$0 to win".
    if (cap > 0) {
      maxToWinCents =
        maxToWinCents === null ? cap : Math.min(maxToWinCents, cap);
    }
  }

  return {
    domain: query.domain,
    matchedMask,
    primaryId,
    primaryCode,
    delayTier,
    maxToWinCents,
    matches,
  };
}
