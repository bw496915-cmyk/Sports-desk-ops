import { describe, expect, test } from "bun:test";
import {
  isPartner118Channel,
  isPartner118Skin,
  isWriterGroup,
  parseWriterGroupFilter,
  PARTNER_118_CHANNELS,
  PARTNER_118_SKINS,
  WAGER_CHANNEL_FAMILIES,
  WAGER_CHANNEL_LABELS,
  wagerChannelOf,
  WRITER_CHANNEL_CODES,
  writerChannelOf,
  WRITER_GROUP_BY_CHANNEL,
  WRITER_GROUP_LABELS,
  writerGroupLabel,
  writerGroupOf,
  WRITER_GROUPS,
} from "@sportsdesk-ops/contracts";
import { INGESTION_CHANNELS } from "../design/domain-branded-types.ts";
import { writerOf } from "../lib/live_wagers.ts";

/** `WAGER_TYPE_C` / `WAGER_TYPE_A` are wager-type codes, not `TicketWriter` values. */
const writerAliases = INGESTION_CHANNELS.flatMap((channel) =>
  channel.wireAliases
    .filter((alias) => !alias.startsWith("WAGER_TYPE_"))
    .map((alias) => [alias, channel.channelCode] as const),
);

describe("writerChannelOf", () => {
  test("maps every TicketWriter alias in tokens.toml to its channel code", () => {
    for (const [alias, code] of writerAliases) {
      expect(writerChannelOf(alias)).toBe(code);
    }
  });

  test("mirrors the generated SignalChannelCode exactly", () => {
    expect([...WRITER_CHANNEL_CODES].sort()).toEqual(
      INGESTION_CHANNELS.map((channel) => channel.channelCode).sort(),
    );
  });

  test("is prototype-safe and never invents a channel", () => {
    for (const key of [
      "constructor",
      "__proto__",
      "toString",
      "valueOf",
      "hasOwnProperty",
    ]) {
      expect(writerChannelOf(key)).toBeNull();
      expect(writerGroupOf(key)).toBe("other");
      expect(wagerChannelOf(key)).toBe("other");
    }
    expect(writerChannelOf("")).toBeNull();
    expect(writerChannelOf(null)).toBeNull();
    expect(writerChannelOf(42)).toBeNull();
  });
});

describe("writerGroupOf", () => {
  test("classifies the five wire writers and preserves spacing tolerance", () => {
    expect(writerGroupOf("GSLIVE")).toBe("gslive");
    expect(
      writerGroupOf("GSBUILDER                                         "),
    ).toBe("gsbuilder");
    expect(writerGroupOf("Internet")).toBe("internet");
    expect(writerGroupOf("alert")).toBe("alert");
    expect(writerGroupOf("BLOCKED   ")).toBe("blocked");
  });

  test("follows SSOT aliases instead of hardcoding one name per group", () => {
    expect(writerGroupOf("MOBILE")).toBe("internet");
    expect(writerGroupOf("WAP")).toBe("internet");
    // The six channel codes the desk has no pill for stay in Other.
    expect(writerGroupOf("PHONE")).toBe("other");
    expect(writerGroupOf("CLERK")).toBe("other");
    expect(writerGroupOf("CSLEVEL2")).toBe("other");
    expect(writerGroupOf("EZLIVE")).toBe("other");
  });

  test("never guesses a group for unknown or missing writers", () => {
    expect(writerGroupOf("EZL - INTERNET")).toBe("other");
    expect(writerGroupOf("KIOSK")).toBe("other");
    expect(writerGroupOf("")).toBe("other");
    expect(writerGroupOf(null)).toBe("other");
    expect(writerGroupOf(42)).toBe("other");
  });

  test("folds every channel code to a declared group", () => {
    for (const code of WRITER_CHANNEL_CODES) {
      expect(WRITER_GROUPS.includes(WRITER_GROUP_BY_CHANNEL[code])).toBe(true);
    }
    expect([...WRITER_GROUPS]).toEqual([
      "gslive",
      "gsbuilder",
      "internet",
      "alert",
      "blocked",
      "other",
    ]);
  });

  test("the ingest projection and the dashboard share one classifier", () => {
    for (const [alias] of writerAliases) {
      expect(writerOf(alias)).toBe(writerGroupOf(alias));
    }
    expect(writerOf("not-a-writer")).toBe(writerGroupOf("not-a-writer"));
  });
});

describe("writerGroupLabel", () => {
  test("labels groups and passes unknown values through", () => {
    expect(writerGroupLabel("gslive")).toBe("GSLIVE");
    expect(writerGroupLabel("GSBUILDER")).toBe("GS Builder");
    expect(writerGroupLabel(" GSLIVE ")).toBe("GSLIVE");
    expect(writerGroupLabel("ALL")).toBe("ALL");
    expect(writerGroupLabel("constructor")).toBe("constructor");
    expect(WRITER_GROUP_LABELS.gsbuilder).toBe("GS Builder");
  });
});

describe("parseWriterGroupFilter", () => {
  test("normalizes URL and pill values to the canonical filter vocabulary", () => {
    expect(parseWriterGroupFilter("ALL")).toBe("all");
    expect(parseWriterGroupFilter("")).toBe("all");
    expect(parseWriterGroupFilter(null)).toBe("all");
    expect(parseWriterGroupFilter("nope")).toBe("all");
    expect(parseWriterGroupFilter(" GSLIVE ")).toBe("gslive");
    expect(parseWriterGroupFilter("gsbuilder")).toBe("gsbuilder");
    expect(parseWriterGroupFilter("constructor")).toBe("all");
  });
});

describe("Partner 118", () => {
  test("is exactly gslive + gsbuilder", () => {
    expect([...PARTNER_118_SKINS]).toEqual(["gslive", "gsbuilder"]);
    expect(isPartner118Skin("gslive")).toBe(true);
    expect(isPartner118Skin("gsbuilder")).toBe(true);
    expect(isPartner118Skin("internet")).toBe(false);
    expect(isPartner118Skin("other")).toBe(false);
  });
});

describe("isWriterGroup", () => {
  test("accepts canonical group ids only", () => {
    expect(isWriterGroup("gslive")).toBe(true);
    expect(isWriterGroup("GSLIVE")).toBe(false);
    expect(isWriterGroup("constructor")).toBe(false);
    expect(isWriterGroup(null)).toBe(false);
  });
});

describe("deprecated aliases", () => {
  test("keep their previous identity and behaviour", () => {
    expect(WAGER_CHANNEL_FAMILIES).toBe(WRITER_GROUPS);
    expect(WAGER_CHANNEL_LABELS).toBe(WRITER_GROUP_LABELS);
    expect(wagerChannelOf).toBe(writerGroupOf);
    expect([...PARTNER_118_CHANNELS]).toEqual([...PARTNER_118_SKINS]);
    expect(isPartner118Channel("gslive")).toBe(true);
    expect(isPartner118Channel("internet")).toBe(false);
  });
});
