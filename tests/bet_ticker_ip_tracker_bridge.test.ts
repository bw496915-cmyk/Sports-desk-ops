import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  formatWebLogDateForMode,
  buildPerOfficeIpMatcherPayload,
  buildPlayerIpMatcherPayload,
  normalizeWebLogLoginId,
  lookupIpTrackerMatchForBetTicker,
  PER_OFFICE_IP_TRACKER_CLUSTERS,
} from "../lib/bet_ticker_ip_tracker_bridge.ts";

// Cluster data comes from the fake config/private/office_clusters.example.json
// (tests/support/office_clusters_preload.ts), never the real private registry.
describe("bet_ticker_ip_tracker_bridge (ip-tracker.js & bet-ticker.js)", () => {
  test("Mode B Per-Office IP Matcher passes officeAgentId in customerID and MM/DD/YYYY dates", () => {
    const perOffice = buildPerOfficeIpMatcherPayload({
      masterAgentId: "EXMASTER1",
      officeAgentId: "exoffice1",
      startDateMdy: "10/31/2026",
      endDateMdy: "10/31/2026",
    });
    assert.equal(perOffice.type, "B");
    assert.equal(perOffice.agentID, "EXMASTER1");
    assert.equal(perOffice.customerID, "EXOFFICE1");
    assert.equal(perOffice.start, "10/31/2026");
    assert.equal(perOffice.operation, "getWebLog");

    const globalMaster = buildPerOfficeIpMatcherPayload({
      masterAgentId: "EXMASTER1",
      officeAgentId: null,
    });
    assert.equal(globalMaster.customerID, "0");
  });

  test("Mode C Player IP Matcher converts MM/DD/YYYY to YYYY-MM-DD per ip-tracker.js line 77", () => {
    assert.equal(formatWebLogDateForMode("10/31/2026", "C"), "2026-10-31");
    assert.equal(formatWebLogDateForMode("2026-10-31", "B"), "10/31/2026");

    const modeC = buildPlayerIpMatcherPayload({
      masterAgentId: "EXMASTER1",
      agentOwner: "EXOWNER1",
      customerLogin: ".example1.",
      startDate: "2026-11-06",
      endDate: "2026-11-20",
    });
    assert.equal(modeC.type, "C");
    assert.equal(modeC.agentID, "EXMASTER1");
    assert.equal(modeC.agentOwner, "EXOWNER1");
    assert.equal(modeC.customerID, "EXAMPLE1");
    assert.equal(modeC.ip, "example1");
    assert.equal(modeC.start, "2026-11-06");
    assert.equal(modeC.end, "2026-11-20");
    assert.deepEqual(Object.keys(modeC), [
      "agentID",
      "customerID",
      "start",
      "end",
      "type",
      "actions",
      "ip",
      "operation",
      "RRO",
      "agentOwner",
    ]);
    assert.equal(
      new URLSearchParams(
        modeC as unknown as Record<string, string>,
      ).toString(),
      "agentID=EXMASTER1&customerID=EXAMPLE1&start=2026-11-06&end=2026-11-20&type=C&actions=ALL&ip=example1&operation=getWebLog&RRO=1&agentOwner=EXOWNER1",
    );
  });

  test("normalizes LoginID strings and resolves Per-Office & Cross-Office IP matches for Bet-Ticker rows", () => {
    assert.equal(normalizeWebLogLoginId(" .example2. "), "EXAMPLE2");
    assert.equal(PER_OFFICE_IP_TRACKER_CLUSTERS.length, 13);

    const perOfficeMatch = lookupIpTrackerMatchForBetTicker("example2");
    assert.ok(perOfficeMatch);
    assert.equal(perOfficeMatch.officeAgentId, "EXOFFICE1");
    assert.equal(perOfficeMatch.matchClassification, "PER_OFFICE_IP_MATCH");
    assert.equal(
      perOfficeMatch.matchedLoginsInOffice.includes("EXAMPLE1"),
      true,
    );
    assert.equal(
      perOfficeMatch.matchedLoginsInOffice.includes("EXAMPLE2"),
      true,
    );
    assert.equal(perOfficeMatch.mfcsCompositeScore, 98);

    const crossOfficeMatch = lookupIpTrackerMatchForBetTicker("EXAMPLE15");
    assert.equal(
      crossOfficeMatch?.matchClassification,
      "BOTH_PER_OFFICE_AND_CROSS_OFFICE",
    );
    assert.equal(
      crossOfficeMatch?.crossOfficeLogins.some(
        (x) => x.officeAgentId === "EXOFFICE4",
      ),
      true,
    );
    assert.equal(
      lookupIpTrackerMatchForBetTicker("EXOFFICE3"),
      crossOfficeMatch,
    );
    assert.equal(lookupIpTrackerMatchForBetTicker("NOT_A_LOGIN"), undefined);
  });
});
