/**
 * @file tests/contracts_channel_ssot.test.ts
 * @description Pins the contracts copy of `tokens.toml` to the root SSOT and the derived channel
 * columns to the generated ones. The package cannot import `design/`, so these parity checks are
 * what keep the copy honest.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  CHANNEL_BRIDGE_ID2_COL,
  CHANNEL_BY_ID,
  CHANNEL_META_PACKED32_COL,
  CHANNEL_TOKEN_MAP,
  classifyTicketWriter,
  isGsSkinSurface,
  isVolumeCountedChannel,
  normalizeTicketWriterToken,
  packChannelRowHandle32,
  PLACEMENT_SURFACES,
  SIGNAL_CHANNEL_CODES,
  TICKET_DISPOSITIONS,
  TICKET_WRITER_MAX_LENGTH,
  WRITER_FAMILIES,
  writerGroupLabel,
} from "@sportsdesk-ops/contracts";
import {
  CHANNEL_META_PACKED32_COL as GENERATED_META_COL,
  INGESTION_CHANNELS,
} from "../design/domain-branded-types.ts";
import {
  INGESTION_DISPOSITIONS,
  INGESTION_FAMILIES,
  INGESTION_SURFACES,
  parseTokensToml,
} from "../lib/gen_tokens/tokens_ssot.ts";
import { unpackChannelHandle32 } from "../lib/nsh_frame_schema.ts";

const ROOT_TOML = resolve(import.meta.dir, "../design/tokens.toml");
const PACKAGE_TOML = resolve(
  import.meta.dir,
  "../packages/contracts/src/tokens.toml",
);

async function sha256(path: string): Promise<string> {
  return createHash("sha256")
    .update(await Bun.file(path).bytes())
    .digest("hex");
}

describe("contracts tokens.toml copy", () => {
  test("is byte-identical to design/tokens.toml", async () => {
    expect(await sha256(PACKAGE_TOML)).toBe(await sha256(ROOT_TOML));
  });

  test("node-target build inlines tokens.toml without a runtime loader", async () => {
    const outdir = mkdtempSync(join(tmpdir(), "contracts-node-build-"));
    try {
      const result = await Bun.build({
        entrypoints: [
          resolve(import.meta.dir, "../packages/contracts/src/index.ts"),
        ],
        root: resolve(import.meta.dir, "../packages/contracts/src"),
        outdir,
        format: "esm",
        target: "node",
      });
      expect(result.success, result.logs.map(String).join("\n")).toBe(true);
      const entry =
        result.outputs.find((output) => output.path.endsWith("index.js")) ??
        result.outputs[0];
      expect(entry).toBeDefined();
      if (entry === undefined) throw new Error("missing build output");
      const code = await entry.text();
      expect(code).toContain("GS_SKIN_GSLIVE_L23");
      expect(code).toContain("GS_SKIN_BRIDGE_3C");
      expect(code).not.toMatch(
        /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)["'][^"']*tokens\.toml["']/,
      );
      expect(code).not.toMatch(/with\s*\{\s*type:\s*["']toml["']\s*\}/);
      expect(code).not.toContain("Bun.TOML.parse");
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  });

  test("matches the parsed SSOT channel-by-channel", async () => {
    const ssot = parseTokensToml(await Bun.file(ROOT_TOML).text());
    for (const channel of ssot.ingestion) {
      const spec = CHANNEL_TOKEN_MAP.get(channel.channel_code.toUpperCase());
      expect(spec).toBeDefined();
      expect(spec?.surface).toBe(channel.surface);
      expect(spec?.disposition).toBe(channel.disposition);
      expect(spec?.family).toBe(channel.family);
      expect(spec?.sla_tens_of_ms).toBe(channel.sla_tens_of_ms);
      expect(Number(spec?.source_bridge_id)).toBe(channel.source_bridge_id);

      const generated = INGESTION_CHANNELS.find(
        (candidate) => candidate.channelId === channel.channel_id,
      );
      expect(generated).toBeDefined();
      expect(generated?.surface).toBe(channel.surface);
      expect(generated?.disposition).toBe(channel.disposition);
      expect(generated?.family).toBe(channel.family);
    }
  });

  test("mirrors the parser's surface/disposition/family vocabularies", () => {
    expect([...PLACEMENT_SURFACES].sort()).toEqual(
      [...INGESTION_SURFACES].sort(),
    );
    expect([...TICKET_DISPOSITIONS].sort()).toEqual(
      [...INGESTION_DISPOSITIONS].sort(),
    );
    expect([...WRITER_FAMILIES]).toEqual([...INGESTION_FAMILIES]);
  });
});

describe("packed channel columns", () => {
  test("match the generated column and keep row bits 0..19 clear", () => {
    for (const channel of INGESTION_CHANNELS) {
      const generatedIndex = INGESTION_CHANNELS.findIndex(
        (candidate) => candidate.channelId === channel.channelId,
      );
      expect(generatedIndex).toBeGreaterThanOrEqual(0);
      const word = CHANNEL_META_PACKED32_COL[channel.channelId]!;
      expect(word).toBe(GENERATED_META_COL[generatedIndex]!);
      expect(word & 0x000f_ffff).toBe(0);
      expect(CHANNEL_BRIDGE_ID2_COL[channel.channelId]).toBe(
        channel.sourceBridgeId,
      );
    }
  });

  test("packChannelRowHandle32 round-trips through the frame codec", () => {
    for (const channel of INGESTION_CHANNELS) {
      const unpacked = unpackChannelHandle32(
        packChannelRowHandle32(channel.channelId, 0xabcde),
      );
      expect(unpacked.channelId4).toBe(channel.channelId);
      expect(unpacked.slaDivide10Ms8).toBe(channel.slaTensOfMs);
      expect(unpacked.rowIndex20).toBe(0xabcde);
    }
  });

  test("rejects out-of-range channel ids and row indices", () => {
    expect(() =>
      packChannelRowHandle32(CHANNEL_META_PACKED32_COL.length, 0),
    ).toThrow(RangeError);
    expect(() => packChannelRowHandle32(0, 0x100000)).toThrow(RangeError);
  });
});

describe("classifyTicketWriter", () => {
  test("splits surface, disposition and family from the SSOT", () => {
    expect(classifyTicketWriter("GSLIVE")).toMatchObject({
      surface: "gslive",
      disposition: "counted",
      family: "gslive",
      channel: "GSLIVE",
    });
    expect(classifyTicketWriter("  gsbuilder  ")).toMatchObject({
      surface: "gsbuilder",
      disposition: "counted",
      family: "gsbuilder",
    });
    expect(classifyTicketWriter("ALERT")).toMatchObject({
      surface: "unknown",
      disposition: "alert_mirror",
      family: "alert",
    });
    expect(classifyTicketWriter("BLOCKED")).toMatchObject({
      disposition: "blocked",
      family: "blocked",
    });
    expect(classifyTicketWriter("CASINO")).toMatchObject({
      surface: "unknown",
      disposition: "non_sports_drop",
      family: "other",
    });
    expect(classifyTicketWriter("GATEWAY")).toMatchObject({
      disposition: "control_plane",
      family: "other",
    });
    expect(classifyTicketWriter("PHONE")).toMatchObject({
      surface: "phone",
      family: "other",
    });
  });

  test("preserves a CLERK_<login> writer as phone metadata", () => {
    expect(classifyTicketWriter("CLERK_JDOE")).toMatchObject({
      surface: "phone",
      disposition: "counted",
      clerkLogin: "JDOE",
      family: "other",
      channel: "PHONE",
    });
  });

  test("never guesses a surface for unknown or prototype-shaped tokens", () => {
    for (const token of ["KIOSK", "constructor", "__proto__", ""]) {
      const classified = classifyTicketWriter(token);
      expect(classified.surface).toBe("unknown");
      expect(classified.family).toBe("other");
      expect(classified.channel).toBeNull();
    }
    expect(classifyTicketWriter(null).family).toBe("other");
    expect(classifyTicketWriter(42).surface).toBe("unknown");
  });

  test("rejects coercion, spoofed objects, and oversized writer cells", () => {
    const throwing = {
      toString(): string {
        throw new Error("must not stringify");
      },
    };
    for (const raw of [
      ["GSLIVE"],
      { toString: () => "GSLIVE" },
      throwing,
      Symbol("GSLIVE"),
      true,
      42,
    ]) {
      expect(normalizeTicketWriterToken(raw)).toBe("");
      expect(classifyTicketWriter(raw).surface).toBe("unknown");
      expect(classifyTicketWriter(raw).channel).toBeNull();
    }

    const maxPadded = `GSLIVE${" ".repeat(Math.max(0, TICKET_WRITER_MAX_LENGTH - 6))}`;
    expect(maxPadded).toHaveLength(TICKET_WRITER_MAX_LENGTH);
    expect(classifyTicketWriter(maxPadded).channel).toBe("GSLIVE");
    const oversized = `GSLIVE${" ".repeat(Math.max(0, TICKET_WRITER_MAX_LENGTH - 5))}`;
    expect(oversized.length).toBe(TICKET_WRITER_MAX_LENGTH + 1);
    expect(normalizeTicketWriterToken(oversized)).toBe("");
    expect(classifyTicketWriter(oversized).surface).toBe("unknown");
  });

  test("writerGroupLabel bounds unknown oversized cells and fails closed", () => {
    expect(writerGroupLabel(" GSLIVE ")).toBe("GSLIVE");
    expect(writerGroupLabel("gsbuilder")).toBe("GS Builder");
    const huge = "x".repeat(TICKET_WRITER_MAX_LENGTH + 1);
    expect(writerGroupLabel(huge)).toBe(huge);
    expect(
      writerGroupLabel({ toString: () => "GSLIVE" } as unknown as string),
    ).toBe("");
  });

  test("keeps the exported channel vocabularies immutable at runtime", () => {
    for (const frozen of [
      PLACEMENT_SURFACES,
      TICKET_DISPOSITIONS,
      WRITER_FAMILIES,
      SIGNAL_CHANNEL_CODES,
      CHANNEL_BY_ID,
    ]) {
      expect(Object.isFrozen(frozen)).toBe(true);
    }
  });

  test("exposes CHANNEL_TOKEN_MAP as a runtime read-only facade", () => {
    const keys = [...CHANNEL_TOKEN_MAP.keys()].sort();
    const snapshot = new Map(CHANNEL_TOKEN_MAP);
    expect(Object.isFrozen(CHANNEL_TOKEN_MAP)).toBe(true);
    expect("set" in CHANNEL_TOKEN_MAP).toBe(false);
    expect("delete" in CHANNEL_TOKEN_MAP).toBe(false);
    expect("clear" in CHANNEL_TOKEN_MAP).toBe(false);
    expect(Reflect.set(CHANNEL_TOKEN_MAP, "injected", {})).toBe(false);
    let visited = 0;
    CHANNEL_TOKEN_MAP.forEach((value, key) => {
      visited += 1;
      expect(snapshot.get(key)).toBe(value);
    });
    expect(visited).toBe(snapshot.size);
    expect([...CHANNEL_TOKEN_MAP.keys()].sort()).toEqual(keys);
    expect([...CHANNEL_TOKEN_MAP].length).toBe(snapshot.size);
  });

  test("only counted dispositions contribute volume", () => {
    for (const token of ["GSLIVE", "GSBUILDER", "Internet", "PHONE"]) {
      expect(isVolumeCountedChannel(classifyTicketWriter(token))).toBe(true);
    }
    for (const token of ["ALERT", "BLOCKED", "CASINO", "GATEWAY"]) {
      expect(isVolumeCountedChannel(classifyTicketWriter(token))).toBe(false);
    }
  });

  test("should validate surface semantics independently of family against the SSOT spec", () => {
    expect(CHANNEL_TOKEN_MAP.size).toBeGreaterThan(0);
    for (const [key, spec] of CHANNEL_TOKEN_MAP.entries()) {
      expect(isGsSkinSurface(spec), `channel=${String(key)}`).toBe(
        spec.surface === "gslive" || spec.surface === "gsbuilder",
      );
    }
  });

  test("GS skin channels are exactly the gslive and gsbuilder surfaces", () => {
    expect(isGsSkinSurface(classifyTicketWriter("GSLIVE"))).toBe(true);
    expect(isGsSkinSurface(classifyTicketWriter("GSBUILDER"))).toBe(true);
    expect(isGsSkinSurface(classifyTicketWriter("Internet"))).toBe(false);
    // Surface check takes a classification; a raw writer token is not a surface match.
    expect(
      isGsSkinSurface(
        "GSLIVE" as unknown as ReturnType<typeof classifyTicketWriter>,
      ),
    ).toBe(false);
    expect(
      isGsSkinSurface({
        surface: "gslive",
      } as unknown as ReturnType<typeof classifyTicketWriter>),
    ).toBe(false);
    expect(
      isGsSkinSurface({
        surface: "gslive",
        family: "gsbuilder",
      } as unknown as ReturnType<typeof classifyTicketWriter>),
    ).toBe(false);
    expect(
      isGsSkinSurface({
        surface: "gslive",
        family: "gslive",
      } as unknown as ReturnType<typeof classifyTicketWriter>),
    ).toBe(false);
    expect(
      isGsSkinSurface({
        surface: "gslive",
        family: "gslive",
        channel: "GSLIVE",
      } as unknown as ReturnType<typeof classifyTicketWriter>),
    ).toBe(false);
    const hostile = new Proxy(
      {},
      {
        has() {
          throw new Error("hostile has trap");
        },
        get() {
          throw new Error("hostile get trap");
        },
      },
    );
    expect(
      isGsSkinSurface(
        hostile as unknown as ReturnType<typeof classifyTicketWriter>,
      ),
    ).toBe(false);
  });

  test("SIGNAL_CHANNEL_CODES covers every SSOT channel", () => {
    expect([...SIGNAL_CHANNEL_CODES].sort()).toEqual(
      INGESTION_CHANNELS.map((channel) => channel.channelCode).sort(),
    );
  });
});
