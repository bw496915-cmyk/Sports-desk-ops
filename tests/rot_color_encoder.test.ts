import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  ERR_ROT_COLOR_CONFIG,
  ERR_UNKNOWN_MICRO_STRUCTURE,
  REGISTRY_RAW,
  REGISTRY_SHA,
  computeContrastTextHex,
  createRotColorEncoder,
  loadRotColorEncoderFromFile,
  parseRotColorConfigYaml,
  resolveAnsiMode,
  resolveColorEnabled,
  resolveDefaultRotYamlPath,
  resolveRotYamlOverridePath,
} from "../src/lib/rot_color_encoder.ts";

const SAMPLE_YAML = `
micro_structures:
  SGP:
    icon: "⚡"
    hex: "#FF00AA"
    truecolor:
      rgb: [255, 0, 170]
      hex_int: 0xff00aa
      ansi_fg: "\\x1b[38;2;255;0;170m"
    typography:
      weight: 700
  CORE:
    icon: "●"
    hex: "#1E3A5F"
    truecolor:
      rgb: [30, 58, 95]
      hex_int: 0x1e3a5f
rot_registry:
  teams:
    - team_id: "nfl_kc"
      rot: 101
      abbr: "KC"
      accent_hex: "#E31837"
      accent_truecolor:
        rgb: [227, 24, 55]
        ansi_fg: "\\x1b[38;2;227;24;55m"
`;

describe("rot_color_encoder", () => {
  test("parses YAML, bakes explicit ansi-16m / ansi-256 / ansi-16 badges, and strips ANSI for logs", () => {
    const cfg = parseRotColorConfigYaml(SAMPLE_YAML);

    const tc = createRotColorEncoder(cfg, {
      colorEnabled: true,
      ansiMode: "ansi-16m",
    });
    const sgp = tc.microBadge("SGP", "on");
    expect(sgp).toContain("\x1b[1m\x1b[38;2;255;0;170m");
    expect(sgp).toContain("SGP:ON");
    expect(tc.toPlainLog(sgp)).toBe("⚡ SGP:ON");

    const kc = tc.rotBadge(101);
    expect(kc).toContain("\x1b[38;2;227;24;55m");
    expect(tc.toPlainLog(kc)).toBe("[ROT 101 KC]");
    expect(tc.rotBadge(999)).toBe("[ROT 999]");

    const c256 = createRotColorEncoder(cfg, {
      colorEnabled: true,
      ansiMode: "ansi-256",
    });
    expect(c256.microBadge("SGP", "ok")).toContain("\x1b[38;5;199m");

    const c16 = createRotColorEncoder(cfg, {
      colorEnabled: true,
      ansiMode: "ansi-16",
    });
    expect(c16.microBadge("SGP", "ok")).toContain("\x1b[91m");

    expect(() => tc.microBadge("NOPE", "x")).toThrow(
      ERR_UNKNOWN_MICRO_STRUCTURE,
    );
  });

  test("validates integrity even when colorEnabled is false and emits clean ASCII", () => {
    const cfg = parseRotColorConfigYaml(SAMPLE_YAML);
    const plain = createRotColorEncoder(cfg, { colorEnabled: false });
    expect(plain.microBadge("SGP", "live")).toBe("⚡ SGP:LIVE");
    expect(plain.rotBadge(101)).toBe("[ROT 101 KC]");
    expect(plain.microBadge("CORE", "ok")).not.toContain("\x1b[");

    // RGB vs HEX mismatch must fail closed even with colorEnabled: false
    expect(() =>
      createRotColorEncoder(
        {
          micro_structures: {
            BAD: {
              icon: "!",
              hex: "#FFFFFF",
              truecolor: { rgb: [0, 0, 0] },
            },
          },
          rot_registry: { teams: [] },
        },
        { colorEnabled: false },
      ),
    ).toThrow("RGB [0,0,0]");

    // hex_int mismatch
    expect(() =>
      createRotColorEncoder(
        {
          micro_structures: {
            BAD: {
              icon: "!",
              hex: "#FF00AA",
              truecolor: { rgb: [255, 0, 170], hex_int: 0x123456 },
            },
          },
          rot_registry: { teams: [] },
        },
        { colorEnabled: false },
      ),
    ).toThrow("hex_int");

    // Schema guard
    expect(() => parseRotColorConfigYaml("not_a_config: 1")).toThrow(
      ERR_ROT_COLOR_CONFIG,
    );

    // Duplicate ROT guard
    expect(() =>
      createRotColorEncoder(
        {
          micro_structures: {},
          rot_registry: {
            teams: [
              {
                team_id: "nfl_buf",
                rot: 301,
                abbr: "BUF",
                accent_hex: "#00338D",
                accent_truecolor: { rgb: [0, 51, 141] },
              },
              {
                team_id: "nfl_dup",
                rot: 301,
                abbr: "DUP",
                accent_hex: "#E31837",
                accent_truecolor: { rgb: [227, 24, 55] },
              },
            ],
          },
        },
        { colorEnabled: false },
      ),
    ).toThrow("duplicate rot 301");
  });

  test("resolveColorEnabled, resolveAnsiMode, and computeContrastTextHex", () => {
    expect(resolveColorEnabled({ NO_COLOR: "1", FORCE_COLOR: "1" })).toBe(
      false,
    );
    expect(resolveColorEnabled({ NO_COLOR: "", FORCE_COLOR: "1" })).toBe(true);
    expect(resolveAnsiMode({ COLORTERM: "truecolor" })).toBe("ansi-16m");
    expect(resolveAnsiMode({ COLORTERM: "24bit" })).toBe("ansi-16m");
    expect(resolveAnsiMode({})).toBe("ansi-256");

    expect(computeContrastTextHex("#1E3A5F")).toBe("#FFFFFF");
    expect(computeContrastTextHex("#FFFFFF")).toBe("#000000");
    expect(computeContrastTextHex([255, 255, 0])).toBe("#000000");

    expect(resolveDefaultRotYamlPath({})).toMatch(/\/bun\.yaml$/);
    expect(resolveDefaultRotYamlPath({})).not.toContain("/src/lib/bun.yaml");
    expect(
      resolveDefaultRotYamlPath({
        BUN_YAML_PATH: join(tmpdir(), "custom.yaml"),
      }),
    ).toBe(join(tmpdir(), "custom.yaml"));
    expect(resolveRotYamlOverridePath(undefined, {})).toBeUndefined();
    expect(
      resolveRotYamlOverridePath(undefined, {
        BUN_YAML_PATH: join(tmpdir(), "custom.yaml"),
      }),
    ).toBe(join(tmpdir(), "custom.yaml"));
    expect(
      resolveRotYamlOverridePath(join(tmpdir(), "explicit.yaml"), {
        BUN_YAML_PATH: join(tmpdir(), "custom.yaml"),
      }),
    ).toBe(join(tmpdir(), "explicit.yaml"));
  });

  test('embeds repo-root bun.yaml via with { type: "text" } and exports its SHA-256', async () => {
    expect(typeof REGISTRY_RAW).toBe("string");
    expect(REGISTRY_RAW.startsWith("# bun.yaml")).toBe(true);
    expect(REGISTRY_RAW).toContain("micro_structures:");
    expect(REGISTRY_RAW).toContain("rot_registry:");
    const diskBytes = await Bun.file(resolveDefaultRotYamlPath({})).bytes();
    expect(REGISTRY_RAW).toBe(new TextDecoder("utf-8").decode(diskBytes));
    expect(REGISTRY_SHA).toMatch(/^[0-9a-f]{64}$/);
    // Hash raw disk bytes (not just REGISTRY_RAW) so a UTF-8 BOM stripped by the text loader cannot slip by.
    expect(REGISTRY_SHA).toBe(
      createHash("sha256").update(diskBytes).digest("hex"),
    );
    // Bun.sha is SHA-512/256 and rejects "sha256" on 1.4.5: this guards the wrong hash.
    expect(REGISTRY_SHA).not.toBe(Bun.sha(REGISTRY_RAW, "hex"));
  });

  test("default loader does not call Bun.file; BUN_YAML_PATH still reads the file", async () => {
    const moduleUrl = new URL(
      "../src/lib/rot_color_encoder.ts",
      import.meta.url,
    ).href;
    const probe = `
      const { loadRotColorEncoderFromFile } = await import(${JSON.stringify(moduleUrl)});
      const originalFile = Bun.file;
      let calls = 0;
      Bun.file = (...args) => {
        calls++;
        return originalFile(...args);
      };
      try {
        const enc = await loadRotColorEncoderFromFile(undefined, {
          colorEnabled: false,
        });
        console.log(
          JSON.stringify({ calls, hex: enc.resolveColorSpec("micro", "LIVE").hex }),
        );
      } finally {
        Bun.file = originalFile;
      }
    `;
    const baseEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && key !== "BUN_YAML_PATH") {
        baseEnv[key] = value;
      }
    }
    const runProbe = (extraEnv: Record<string, string>) => {
      const proc = Bun.spawnSync({
        cmd: [process.execPath, "-e", probe],
        cwd: process.cwd(),
        env: { ...baseEnv, ...extraEnv },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      return JSON.parse(new TextDecoder().decode(proc.stdout).trim()) as {
        calls: number;
        hex: string;
      };
    };
    // With no override, the embedded REGISTRY_RAW is used without touching Bun.file.
    expect(runProbe({})).toEqual({ calls: 0, hex: "#10B981" });
    // BUN_YAML_PATH still takes the file branch (and reads exactly once).
    expect(runProbe({ BUN_YAML_PATH: resolveDefaultRotYamlPath({}) })).toEqual({
      calls: 1,
      hex: "#10B981",
    });
  });

  test("default loader uses embedded YAML; BUN_YAML_PATH and explicit paths still override", async () => {
    const overrideYaml = `
micro_structures:
  ZED:
    icon: "●"
    hex: "#112233"
    truecolor:
      rgb: [17, 34, 51]
      hex_int: 0x112233
rot_registry:
  teams:
    - team_id: "nfl_zed"
      rot: 101
      abbr: "ZED"
      accent_hex: "#112233"
      accent_truecolor:
        rgb: [17, 34, 51]
`;
    const tempPath = join(
      tmpdir(),
      `rot-color-override-${Bun.randomUUIDv7()}.yaml`,
    );
    await Bun.write(tempPath, overrideYaml);
    const previous = process.env.BUN_YAML_PATH;
    try {
      delete process.env.BUN_YAML_PATH;
      const embedded = await loadRotColorEncoderFromFile(undefined, {
        colorEnabled: false,
      });
      expect(embedded.resolveColorSpec("micro", "LIVE").hex).toBe("#10B981");

      process.env.BUN_YAML_PATH = tempPath;
      const fromEnv = await loadRotColorEncoderFromFile(undefined, {
        colorEnabled: false,
      });
      expect(fromEnv.resolveColorSpec("micro", "ZED").hex).toBe("#112233");
      expect(fromEnv.toPlainLog(fromEnv.rotBadge(101))).toBe("[ROT 101 ZED]");
      expect(() => fromEnv.resolveColorSpec("micro", "LIVE")).toThrow(
        ERR_ROT_COLOR_CONFIG,
      );

      // validate:rot-yaml / demo:badges pass a relative BUN_YAML_PATH; that must stay valid.
      process.env.BUN_YAML_PATH = relative(
        process.cwd(),
        resolveDefaultRotYamlPath({}),
      );
      const fromRelative = await loadRotColorEncoderFromFile(undefined, {
        colorEnabled: false,
      });
      expect(fromRelative.resolveColorSpec("micro", "LIVE").hex).toBe(
        "#10B981",
      );

      // A missing override must fail, not silently fall back to the embedded default.
      process.env.BUN_YAML_PATH = join(
        tmpdir(),
        `rot-color-missing-${Bun.randomUUIDv7()}.yaml`,
      );
      await expect(loadRotColorEncoderFromFile(undefined)).rejects.toThrow();
      // An explicit path still wins over the env override.
      const explicit = await loadRotColorEncoderFromFile(tempPath, {
        colorEnabled: false,
      });
      expect(explicit.resolveColorSpec("micro", "ZED").hex).toBe("#112233");
    } finally {
      if (previous === undefined) delete process.env.BUN_YAML_PATH;
      else process.env.BUN_YAML_PATH = previous;
      rmSync(tempPath, { force: true });
    }
  });

  test("resolveColorSpec, encodeWagerRow, loadRotColorEncoderFromFile, and env subprocess behavior", async () => {
    const fullYaml = `
micro_structures:
  LIVE:
    icon: "◉"
    hex: "#FF00AA"
    truecolor: { rgb: [255, 0, 170], hex_int: 0xff00aa }
  OK:
    icon: "●"
    hex: "#2E7D32"
    truecolor: { rgb: [46, 125, 50], hex_int: 0x2e7d32 }
  GAP:
    icon: "▲"
    hex: "#E65100"
    truecolor: { rgb: [230, 81, 0], hex_int: 0xe65100 }
  EDGE:
    icon: "✦"
    hex: "#00B8D4"
    truecolor: { rgb: [0, 184, 212], hex_int: 0x00b8d4 }
rot_registry:
  teams:
    - team_id: "nfl_buf"
      rot: 301
      abbr: "BUF"
      accent_hex: "#00338D"
      accent_truecolor: { rgb: [0, 51, 141] }
    - team_id: "nfl_kc"
      rot: 302
      abbr: "KC"
      accent_hex: "#E31837"
      accent_truecolor: { rgb: [227, 24, 55] }
`;
    const tmpPath = join(tmpdir(), `rot-color-test-${Bun.randomUUIDv7()}.yaml`);
    await Bun.write(tmpPath, fullYaml);
    try {
      const enc = await loadRotColorEncoderFromFile(tmpPath, {
        colorEnabled: true,
        ansiMode: "ansi-16m",
      });
      const liveSpec = enc.resolveColorSpec("micro", "LIVE");
      expect(liveSpec.hex).toBe("#FF00AA");
      expect(liveSpec.hexInt).toBe(0xff00aa);
      expect(liveSpec.ansi16m).toBe("\x1b[38;2;255;0;170m");
      expect(enc.resolveColorSpec("team", 301).hex).toBe("#00338D");
      expect(() => enc.resolveColorSpec("micro", "MISSING")).toThrow(
        ERR_ROT_COLOR_CONFIG,
      );

      const line = enc.encodeWagerRow({
        fixture_id: "EVT-NFL-BUF@KC",
        away_rot: 301,
        home_rot: 302,
        selection_rot: 302,
        micro_structure: "LIVE",
        micro_value: "3Q_04:12",
        settlement_basis: "Q3_END_ONLY",
        gap_code: "BASIS_OT",
        edge_value: "+2.1%",
      });
      const plain = enc.toPlainLog(line);
      expect(plain).not.toContain("\x1b[");
      expect(plain).toContain("[ROT 301 BUF]");
      expect(plain).toContain("[ROT 302 KC]");
      expect(plain).toContain("◉ LIVE:3Q_04:12");
      expect(plain).toContain("● OK:Q3_END_ONLY");
      expect(plain).toContain("▲ GAP:BASIS_OT");
      expect(plain).toContain("✦ EDGE:+2.1%");
    } finally {
      rmSync(tmpPath, { force: true });
    }

    const probeExpr = `
      import { resolveColorEnabled } from "./src/lib/rot_color_encoder.ts";
      console.log(JSON.stringify(resolveColorEnabled()));
    `;
    const runEnv = (extra: Record<string, string>) => {
      const envCopy: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && k !== "NO_COLOR" && k !== "FORCE_COLOR") {
          envCopy[k] = v;
        }
      }
      const proc = Bun.spawnSync({
        cmd: [process.execPath, "-e", probeExpr],
        env: { ...envCopy, ...extra },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      return JSON.parse(new TextDecoder().decode(proc.stdout).trim());
    };
    expect(runEnv({ NO_COLOR: "1" })).toBe(false);
    expect(runEnv({ FORCE_COLOR: "1" })).toBe(true);
  });

  test("validates repo-root bun.yaml v6.0.0 (8 micro_structures, 114 teams, odd=away/even=home parity, zero dup ROTs)", async () => {
    const enc = await loadRotColorEncoderFromFile(undefined, {
      colorEnabled: true,
      ansiMode: "ansi-16m",
    });
    for (const code of [
      "FT",
      "LIVE",
      "PROP",
      "ALT",
      "SGP",
      "GAP",
      "EDGE",
      "OK",
    ]) {
      const spec = enc.resolveColorSpec("micro", code);
      // eslint-disable-next-line no-control-regex -- matching the emitted ANSI SGR bytes is the point.
      expect(spec.ansi16m).toMatch(/^\x1b\[38;2;\d+;\d+;\d+m$/);
    }
    expect(enc.toPlainLog(enc.rotBadge(301))).toBe("[ROT 301 BUF]");
    expect(enc.toPlainLog(enc.rotBadge(302))).toBe("[ROT 302 KC]");
    expect(enc.toPlainLog(enc.rotBadge(501))).toBe("[ROT 501 BOS]");
    expect(enc.toPlainLog(enc.rotBadge(701))).toBe("[ROT 701 BOS]");
    expect(enc.toPlainLog(enc.rotBadge(801))).toBe("[ROT 801 ARS]");
    expect(enc.toPlainLog(enc.rotBadge(820))).toBe("[ROT 820 IPS]");
    expect(enc.rotBadge(999)).toBe("[ROT 999]");

    // Verify raw YAML counts, namespaces, and odd=away/even=home parity
    const raw = Bun.YAML.parse(
      await Bun.file(resolveDefaultRotYamlPath()).text(),
    ) as {
      rot_registry: {
        namespaces: Record<string, { rot_min: number; rot_max: number }>;
        teams: Array<{
          team_id: string;
          league: string;
          rot: number;
          side: string;
        }>;
      };
    };
    expect(raw.rot_registry.teams).toHaveLength(114);
    const seen = new Set<number>();
    for (const t of raw.rot_registry.teams) {
      expect(seen.has(t.rot)).toBe(false);
      seen.add(t.rot);
      const ns = raw.rot_registry.namespaces[t.league]!;
      expect(t.rot).toBeGreaterThanOrEqual(ns.rot_min);
      expect(t.rot).toBeLessThanOrEqual(ns.rot_max);
      expect(t.side).toBe(t.rot % 2 === 1 ? "away" : "home");
    }
  });
});
