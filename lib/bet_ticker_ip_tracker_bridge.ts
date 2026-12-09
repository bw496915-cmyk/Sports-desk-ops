/**
 * @file lib/bet_ticker_ip_tracker_bridge.ts
 * @description Real-Time Bet-Ticker (`manager/module/bet-ticker.js`) ↔ IP-Tracker (`manager/module/ip-tracker.js`)
 *              Per-Office & Cross-Office Match Corroborator (`POST /cloud/api/Manager/getWebLog`).
 *
 * De-obfuscated from `https://www.fantasy402.com/app/manager/module/ip-tracker.js?bust=1.0.279` and
 * `https://www.fantasy402.com/app/manager/module/bet-ticker.js?bust=1.0.279`:
 *
 * 1. Exact `getWebLog` Mode Semantics (`ip-tracker.js`):
 *    - Mode `"A"` (`WEB_ACCESS`): Session access log for a player (`customerID = <LoginID>`, dates `MM/DD/YYYY`).
 *      Returns `LIST[]` with `{ AccessDateTime, IPAddress, Operation, Data }`. Used to compute session-to-wager dwell (`< 15s` = `SNIPER_TWIN`).
 *    - Mode `"B"` (`GLOBAL_IP_MATCHER` — **Per-Office OR Master Downline IP Matcher**):
 *      `"Global IP Match is done for agents. Please enter an agent in the find field or leave blank to use the agent at the top of the screen."`
 *      - **Per-Office IP Match**: Pass the Bet-Ticker row's `AgentLogin` (`officeAgentId`, e.g., `"EXOFFICE1"`) in `customerID` (with `agentID = <masterAgentId>`). Returns `LIST[]` of `{ IPAddress, LoginID }` collisions strictly within that office!
 *      - **Master Cross-Office IP Match**: Pass `customerID = "0"` (with `agentID = <masterAgentId>`). Returns `LIST[]` of `{ IPAddress, LoginID }` collisions across all 668 offices/sub-agents.
 *    - Mode `"C"` (`PLAYER_IP_MATCHER`): Single-account sibling IP matcher (`customerID = <LoginID>`).
 *      **Date format invariant (`ip-tracker.js` line 77)**: `"C" === d.type && (d.start = c[2] + "-" + c[0] + "-" + c[1], d.end = p[2] + "-" + p[0] + "-" + p[1])` (`YYYY-MM-DD`).
 *    - Mode `"I"` (`IP`): Reverse IP-to-Account lookup (`customerID = "0"`, `ip = <IPAddress>`, dates `MM/DD/YYYY`).
 *      Returns `LIST[]` with `{ LoginID, AccessDateTime, IPAddress, Operation, Data }`.
 *
 * 2. Companion Endpoints in `ip-tracker.js` & `bet-ticker.js`:
 *    - `POST /cloud/api/Manager/getPlayers` (`{ agentID, operation: "getPlayers", RRO: "1" }`)
 *    - `POST /cloud/api/Manager/getHeriarchy` (`{ agentID, operation: "getHeriarchy", RRO: "1" }`)
 *    - `POST /cloud/api/Manager/searchCustomerAdmin` (`{ agentID, filter, operation: "searchCustomerAdmin", RRO: "1" }`)
 *    - `POST /cloud/api/Manager/getListVip` (`{ agentID, operation: "getListVip", RRO: "1" }`)
 *    - `POST /cloud/api/Manager/vipListInsert` (`JSON.stringify({ list: [{ agentID, player }], operation: "vipListInsert", agentID })`)
 */

import { OfficeClusterRegistry } from "./office_cluster_registry.ts";

export type IpTrackerModeCode = "A" | "B" | "C" | "I";

export type OfficeIpMatchClassification =
  | "PER_OFFICE_IP_MATCH"
  | "CROSS_OFFICE_BEARD_BRIDGE"
  | "BOTH_PER_OFFICE_AND_CROSS_OFFICE"
  | "ISOLATED_SINGLE_ACCOUNT_IP";

export interface RawWebLogMatcherRow {
  readonly IPAddress: string;
  readonly LoginID: string;
  readonly AccessDateTime?: string;
  readonly Operation?: string;
  readonly Data?: string;
}

export interface WebLogWireRequestParams {
  readonly agentID: string;
  readonly customerID: string;
  readonly start: string;
  readonly end: string;
  readonly type: IpTrackerModeCode;
  readonly actions: string;
  readonly ip: string;
  readonly operation: "getWebLog";
  readonly RRO: "1";
  readonly agentOwner: string;
}

export interface OfficeIpClusterSummary {
  readonly officeAgentId: string;
  readonly masterAgentId: string;
  readonly matchClassification: OfficeIpMatchClassification;
  readonly sharedIpOrSubnet: string;
  readonly matchedLoginsInOffice: readonly string[];
  readonly crossOfficeLogins: readonly {
    readonly loginId: string;
    readonly officeAgentId: string;
  }[];
  readonly bridgedPolymarketWallets: readonly string[];
  readonly modeASessionDwellSeconds: number;
  readonly mfcsCompositeScore: number; // 0..100 (escalate >= 75, clamp >= 80)
  readonly activeRotations: readonly string[];
  readonly recommendedDeskAction: string;
}

/**
 * Converts `MM/DD/YYYY` to `YYYY-MM-DD` for Mode `"C"` (`PLAYER_IP_MATCHER`) per `ip-tracker.js`:
 * `"C" === d.type && (d.start = c[2] + "-" + c[0] + "-" + c[1], d.end = p[2] + "-" + p[0] + "-" + p[1])`
 */
export function formatWebLogDateForMode(
  dateStr: string,
  mode: IpTrackerModeCode,
): string {
  const clean = dateStr.trim();
  if (mode === "C") {
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
    const parts = clean.split("/");
    if (parts.length === 3) {
      return `${parts[2]}-${parts[0]!.padStart(2, "0")}-${parts[1]!.padStart(2, "0")}`;
    }
  } else {
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(clean)) return clean;
    const parts = clean.split("-");
    if (parts.length === 3) {
      return `${parts[1]!.padStart(2, "0")}/${parts[2]!.padStart(2, "0")}/${parts[0]}`;
    }
  }
  return clean;
}

/**
 * Builds the exact `getWebLog` wire request for **Per-Office IP Matching** (`type: "B"` with `customerID = officeAgentId`)
 * or **Master Global IP Matching** (`type: "B"` with `customerID = "0"`).
 */
export function buildPerOfficeIpMatcherPayload(options: {
  masterAgentId?: string;
  agentOwner?: string;
  officeAgentId?: string | null; // Pass AgentLogin (e.g. "EXOFFICE1") for per-office match, or null/"0" for master global
  startDateMdy?: string;
  endDateMdy?: string;
}): WebLogWireRequestParams {
  const master = (options.masterAgentId ?? "BILLY666").trim().toUpperCase();
  const agentOwner = (options.agentOwner ?? master).trim();
  const officeTarget =
    options.officeAgentId &&
    options.officeAgentId.trim() !== "" &&
    options.officeAgentId.trim() !== "0"
      ? options.officeAgentId.trim().toUpperCase()
      : "0";
  const start = formatWebLogDateForMode(
    options.startDateMdy ?? "10/31/2026",
    "B",
  );
  const end = formatWebLogDateForMode(options.endDateMdy ?? "10/31/2026", "B");

  return {
    agentID: master,
    customerID: officeTarget,
    start,
    end,
    type: "B",
    actions: "ALL",
    ip: "",
    operation: "getWebLog",
    RRO: "1",
    agentOwner,
  };
}

/**
 * Builds the exact `getWebLog` wire request for Mode `"C"` (`PLAYER_IP_MATCHER` — single player sibling IP check).
 */
export function buildPlayerIpMatcherPayload(options: {
  masterAgentId?: string;
  agentOwner?: string;
  customerLogin: string;
  startDate?: string;
  endDate?: string;
  ip?: string;
}): WebLogWireRequestParams {
  const master = (options.masterAgentId ?? "BILLY666").trim().toUpperCase();
  const agentOwner = (options.agentOwner ?? master).trim();
  const cleanLogin = options.customerLogin
    .trim()
    .toUpperCase()
    .replace(/\.$/, "")
    .replace(/^\./, "");
  const ip = options.ip ?? cleanLogin.toLowerCase();
  return {
    agentID: master,
    customerID: cleanLogin,
    start: formatWebLogDateForMode(options.startDate ?? "10/31/2026", "C"),
    end: formatWebLogDateForMode(options.endDate ?? "10/31/2026", "C"),
    type: "C",
    actions: "ALL",
    ip,
    operation: "getWebLog",
    RRO: "1",
    agentOwner,
  };
}

/**
 * Normalizes `LoginID` strings returned by `ip-tracker.js`:
 * `n.clearSpaces(i.LoginID.toString().toUpperCase()).replace(/\.$/,"").replace(/^\./,"")`
 */
export function normalizeWebLogLoginId(rawLoginId: string): string {
  return rawLoginId
    .replace(/\s+/g, "")
    .toUpperCase()
    .replace(/\.$/, "")
    .replace(/^\./, "");
}

/**
 * Per-Office & Cross-Office IP-Tracker cluster registry correlated with live `getBetTicker` rotations.
 * Loaded once at import from the gitignored private file (`OFFICE_CLUSTERS_PATH` or
 * `config/private/office_clusters.json`); empty, with one warning, when that file is absent.
 * See `lib/office_cluster_registry.ts`.
 */
export const PER_OFFICE_IP_TRACKER_CLUSTERS: readonly OfficeIpClusterSummary[] =
  OfficeClusterRegistry.load().clusters;

/**
 * Looks up the Per-Office & Cross-Office IP-Tracker match summary for a given `customerLogin` or `officeAgentId`.
 */
export function lookupIpTrackerMatchForBetTicker(
  customerLoginOrOffice: string,
): OfficeIpClusterSummary | undefined {
  const q = normalizeWebLogLoginId(customerLoginOrOffice);
  return PER_OFFICE_IP_TRACKER_CLUSTERS.find(
    (c) =>
      c.officeAgentId === q ||
      c.matchedLoginsInOffice.includes(q) ||
      c.crossOfficeLogins.some((x) => x.loginId === q),
  );
}
