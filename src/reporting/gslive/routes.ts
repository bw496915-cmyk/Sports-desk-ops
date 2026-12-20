/**
 * @file src/reporting/gslive/routes.ts
 * @description Canonical GSLive Manager Tools SPA report route builder (`#/reports/*`).
 *
 * Strictly isolated from `F402*`: validates partner, window, and mode parameters fail-closed
 * and emits deterministic query ordering (`bot`, `eventId`, `from`, `partnerId`, `searchBy`,
 * `t`, `to`) matching the observed GS Manager Tools hash routes.
 */

import { WallClock } from "../clocks.ts";

export const GSLIVE_REPORT_BASE_URL =
  "https://plive.sportswidgets.pro/manager-tools/";

export const GSLIVE_REPORT_KINDS = [
  "users",
  "summary",
  "markets",
  "events",
  "open-bet",
  "bettor",
] as const;

export type GSLiveReportKind = (typeof GSLIVE_REPORT_KINDS)[number];
export type GSLiveReportSearchBy = "agent" | "player";
export type GSLiveEventFilter = string;
export type GSLiveMarketKey = string;

export type GSLiveRouteErrorCode =
  | "ERR_GSLIVE_INVALID_ROUTE_KIND"
  | "ERR_GSLIVE_INVALID_PARTNER_ID"
  | "ERR_GSLIVE_INVALID_WINDOW"
  | "ERR_GSLIVE_INVALID_SEARCH_BY"
  | "ERR_GSLIVE_INVALID_TIMESTAMP";

export class GSLiveRouteError extends Error {
  readonly code: GSLiveRouteErrorCode;

  constructor(code: GSLiveRouteErrorCode, message: string) {
    super(message);
    this.name = "GSLiveRouteError";
    this.code = code;
  }
}

export interface GSLiveReportUrlParams {
  readonly kind: GSLiveReportKind;
  readonly partnerId: number;
  readonly fromIso: string;
  readonly toIso: string;
  readonly searchBy: GSLiveReportSearchBy;
  readonly bot: boolean;
  readonly eventId?: GSLiveEventFilter;
  readonly marketId?: GSLiveMarketKey;
  /** Epoch-millisecond cache-buster; defaults to `WallClock.nowMs()`. */
  readonly t?: number;
  readonly baseUrl?: string;
}

const VALID_KINDS: ReadonlySet<string> = new Set(GSLIVE_REPORT_KINDS);

export class GSLiveReportRoutes {
  static buildUrl(params: GSLiveReportUrlParams): string {
    if (!VALID_KINDS.has(params.kind)) {
      throw new GSLiveRouteError(
        "ERR_GSLIVE_INVALID_ROUTE_KIND",
        `Unsupported GSLive report kind: ${String(params.kind)}`,
      );
    }
    if (!Number.isSafeInteger(params.partnerId) || params.partnerId <= 0) {
      throw new GSLiveRouteError(
        "ERR_GSLIVE_INVALID_PARTNER_ID",
        `partnerId must be a positive integer, received ${String(params.partnerId)}`,
      );
    }
    if (params.searchBy !== "agent" && params.searchBy !== "player") {
      throw new GSLiveRouteError(
        "ERR_GSLIVE_INVALID_SEARCH_BY",
        `searchBy must be "agent" or "player", received ${String(params.searchBy)}`,
      );
    }
    const fromMs = Date.parse(params.fromIso);
    const toMs = Date.parse(params.toIso);
    if (
      params.fromIso.trim() === "" ||
      params.toIso.trim() === "" ||
      Number.isNaN(fromMs) ||
      Number.isNaN(toMs)
    ) {
      throw new GSLiveRouteError(
        "ERR_GSLIVE_INVALID_WINDOW",
        `fromIso and toIso must be valid ISO-8601 timestamps (from="${params.fromIso}", to="${params.toIso}")`,
      );
    }
    if (fromMs > toMs) {
      throw new GSLiveRouteError(
        "ERR_GSLIVE_INVALID_WINDOW",
        `fromIso (${params.fromIso}) must be <= toIso (${params.toIso})`,
      );
    }

    const cacheBusterMs = params.t ?? WallClock.nowMs();
    if (!Number.isSafeInteger(cacheBusterMs) || cacheBusterMs < 0) {
      throw new GSLiveRouteError(
        "ERR_GSLIVE_INVALID_TIMESTAMP",
        `Cache-buster timestamp t must be a non-negative integer, received ${String(cacheBusterMs)}`,
      );
    }

    const base = (params.baseUrl ?? GSLIVE_REPORT_BASE_URL).replace(/\/+$/, "");
    const marketId =
      params.marketId !== undefined ? params.marketId.trim() : "";
    const pairs: [string, string][] = [
      ["bot", String(params.bot)],
      ["eventId", params.eventId ?? ""],
      ["from", params.fromIso],
    ];
    if (marketId !== "") {
      pairs.push(["marketId", marketId]);
    }
    pairs.push(
      ["partnerId", String(params.partnerId)],
      ["searchBy", params.searchBy],
      ["t", String(cacheBusterMs)],
      ["to", params.toIso],
    );
    const query = new URLSearchParams(pairs);

    return `${base}/#/reports/${params.kind}?${query.toString()}`;
  }
}

export function buildGSLiveReportUrl(params: GSLiveReportUrlParams): string {
  return GSLiveReportRoutes.buildUrl(params);
}
