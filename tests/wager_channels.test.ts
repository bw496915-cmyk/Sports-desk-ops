import { describe, expect, test } from "bun:test";
import {
  GS_SKIN_GROUPS,
  isGsSkinGroup,
  WAGER_CHANNEL_LABELS,
  WRITER_GROUP_FILTERS,
  wagerChannelOf,
} from "@sportsdesk-ops/contracts";
import { writerOf } from "../lib/live_wagers.ts";

describe("wagerChannelOf", () => {
  test("classifies the four wire writers and preserves the raw label", () => {
    expect(wagerChannelOf("GSLIVE")).toBe("gslive");
    expect(
      wagerChannelOf("GSBUILDER                                         "),
    ).toBe("gsbuilder");
    expect(wagerChannelOf("Internet")).toBe("internet");
    expect(wagerChannelOf("alert")).toBe("alert");
  });

  test("never guesses a channel for unknown or missing writers", () => {
    expect(wagerChannelOf("EZL - INTERNET")).toBe("other");
    expect(wagerChannelOf("")).toBe("other");
    expect(wagerChannelOf(null)).toBe("other");
    expect(wagerChannelOf(42)).toBe("other");
  });

  test("the ingest projection and the dashboard share one classifier", () => {
    for (const writer of [
      "GSLIVE",
      "GSBUILDER",
      "Internet",
      "ALERT",
      "BLOCKED",
    ]) {
      expect(writerOf(writer)).toBe(wagerChannelOf(writer));
    }
    expect(writerOf("not-a-writer")).toBe(wagerChannelOf("not-a-writer"));
  });

  test("GS skin channels are exactly gslive + gsbuilder", () => {
    expect([...GS_SKIN_GROUPS]).toEqual(["gslive", "gsbuilder"]);
    expect(isGsSkinGroup("gslive")).toBe(true);
    expect(isGsSkinGroup("gsbuilder")).toBe(true);
    expect(isGsSkinGroup("internet")).toBe(false);
    // Canonical group-id check: display labels / unknown values are rejected.
    expect(isGsSkinGroup("GSLIVE")).toBe(false);
    expect(isGsSkinGroup("GSBUILDER")).toBe(false);
    expect(isGsSkinGroup("GS Builder")).toBe(false);
    expect(isGsSkinGroup(null)).toBe(false);
    expect(WAGER_CHANNEL_LABELS.gsbuilder).toBe("GS Builder");
    expect(Object.isFrozen(GS_SKIN_GROUPS)).toBe(true);
    expect(Object.isFrozen(WAGER_CHANNEL_LABELS)).toBe(true);
    expect(Object.isFrozen(WRITER_GROUP_FILTERS)).toBe(true);
  });
});
