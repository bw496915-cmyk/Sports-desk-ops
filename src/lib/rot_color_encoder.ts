/**
 * @file src/lib/rot_color_encoder.ts
 * @description Boundary-validated `Bun.color` + `Bun.YAML` + `stripANSI` badge
 * encoder for micro-structure codes and rotation (`ROT`) identifiers.
 *
 * Avoids `Bun.color(rgb, "ansi")` (which returns `""` on Bun 1.4.5 when
 * `COLORTERM` is unset) by targeting explicit `"ansi-16m"`, `"ansi-256"`, or
 * `"ansi-16"` output formats gated by `colorEnabled`.
 */

import { YAML, enableANSIColors, stripANSI } from "bun";
import rawYaml from "../../bun.yaml" with { type: "text" };

/**
 * Repo-root `bun.yaml` embedded via `with { type: "text" }` (works in `bun run`,
 * `bun test`, and `bun build` on Bun 1.4.5 — unlike `?raw`, which fails `bun build`).
 * Default registry text with zero runtime file read; `BUN_YAML_PATH` still overrides
 * it in `loadRotColorEncoderFromFile`.
 */
export const REGISTRY_RAW: string = rawYaml;

/**
 * Hex SHA-256 of REGISTRY_RAW for drift checks. Built with CryptoHasher because
 * `Bun.sha` is SHA-512/256 and rejects `"sha256"` on Bun 1.4.5.
 */
export const REGISTRY_SHA: string = new Bun.CryptoHasher("sha256")
  .update(REGISTRY_RAW)
  .digest("hex");

export type ExplicitAnsiFormat = "ansi-16m" | "ansi-256" | "ansi-16";
export type RgbTuple = readonly [r: number, g: number, b: number];

export interface TruecolorSpec {
  readonly rgb: RgbTuple;
  readonly hex_int?: number;
  readonly ansi_fg?: string;
}

export interface MicroStructureStyle {
  readonly icon: string;
  readonly hex: string;
  readonly truecolor: TruecolorSpec;
  readonly typography?: {
    readonly weight?: number;
  };
}

export interface RotTeamEntry {
  readonly team_id: string;
  readonly rot: number;
  readonly abbr: string;
  readonly accent_hex: string;
  readonly accent_truecolor: TruecolorSpec;
}

export interface RotColorConfig {
  readonly micro_structures: Readonly<Record<string, MicroStructureStyle>>;
  readonly rot_registry: {
    readonly teams: readonly RotTeamEntry[];
  };
}

export interface RotColorEncoderOptions {
  readonly colorEnabled?: boolean;
  readonly ansiMode?: ExplicitAnsiFormat;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface EncodedColorSpec {
  readonly hex: string;
  readonly rgb: RgbTuple;
  readonly hexInt: number;
  readonly ansi16m: string;
}

export interface WagerRowBadgeInput {
  readonly fixture_id: string;
  readonly away_rot: number;
  readonly home_rot: number;
  readonly selection_rot: number;
  readonly micro_structure: string;
  readonly micro_value: string;
  readonly settlement_basis?: string;
  readonly gap_code?: string;
  readonly edge_value?: string;
}

export interface RotColorEncoder {
  readonly colorEnabled: boolean;
  readonly ansiMode: ExplicitAnsiFormat;
  microBadge(code: string, value: string): string;
  rotBadge(rot: number): string;
  resolveColorSpec(
    kind: "micro" | "team",
    key: string | number,
  ): EncodedColorSpec;
  encodeWagerRow(input: WagerRowBadgeInput): string;
  toPlainLog(line: string): string;
}

export const ERR_ROT_COLOR_CONFIG = "ERR_ROT_COLOR_CONFIG" as const;
export const ERR_UNKNOWN_MICRO_STRUCTURE =
  "ERR_UNKNOWN_MICRO_STRUCTURE" as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isByte(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 255
  );
}

function parseRgbTuple(raw: unknown, label: string): RgbTuple {
  if (!Array.isArray(raw) || raw.length !== 3) {
    throw new Error(`${ERR_ROT_COLOR_CONFIG}: [${label}] rgb must be 3 bytes`);
  }
  const [r, g, b] = raw;
  if (!isByte(r) || !isByte(g) || !isByte(b)) {
    throw new Error(
      `${ERR_ROT_COLOR_CONFIG}: [${label}] rgb channels out of range 0..255`,
    );
  }
  return [r, g, b];
}

function parseTruecolorSpec(raw: unknown, label: string): TruecolorSpec {
  if (!isRecord(raw)) {
    throw new Error(`${ERR_ROT_COLOR_CONFIG}: [${label}] missing truecolor`);
  }
  const rgb = parseRgbTuple(raw.rgb, label);
  const hexInt = raw.hex_int;
  if (
    hexInt !== undefined &&
    (typeof hexInt !== "number" ||
      !Number.isInteger(hexInt) ||
      hexInt < 0 ||
      hexInt > 0xffffff)
  ) {
    throw new Error(
      `${ERR_ROT_COLOR_CONFIG}: [${label}] invalid hex_int (${String(hexInt)})`,
    );
  }
  const ansiFg = raw.ansi_fg;
  if (ansiFg !== undefined && typeof ansiFg !== "string") {
    throw new Error(`${ERR_ROT_COLOR_CONFIG}: [${label}] invalid ansi_fg`);
  }
  return {
    rgb,
    ...(hexInt !== undefined ? { hex_int: hexInt } : {}),
    ...(ansiFg !== undefined ? { ansi_fg: ansiFg } : {}),
  };
}

/** Parses and validates raw YAML text into a typed `RotColorConfig`. */
export function parseRotColorConfigYaml(yamlText: string): RotColorConfig {
  const parsed: unknown = YAML.parse(yamlText);
  if (!isRecord(parsed)) {
    throw new Error(`${ERR_ROT_COLOR_CONFIG}: root must be a YAML mapping`);
  }

  const rawMicro = parsed.micro_structures;
  if (!isRecord(rawMicro)) {
    throw new Error(`${ERR_ROT_COLOR_CONFIG}: missing micro_structures map`);
  }
  const microStructures: Record<string, MicroStructureStyle> = {};
  for (const [code, entry] of Object.entries(rawMicro)) {
    if (!isRecord(entry)) {
      throw new Error(
        `${ERR_ROT_COLOR_CONFIG}: [${code}] micro_structure must be a mapping`,
      );
    }
    if (typeof entry.icon !== "string" || typeof entry.hex !== "string") {
      throw new Error(
        `${ERR_ROT_COLOR_CONFIG}: [${code}] icon and hex must be strings`,
      );
    }
    const weight = isRecord(entry.typography)
      ? entry.typography.weight
      : undefined;
    if (weight !== undefined && typeof weight !== "number") {
      throw new Error(
        `${ERR_ROT_COLOR_CONFIG}: [${code}] typography.weight must be a number`,
      );
    }
    microStructures[code] = {
      icon: entry.icon,
      hex: entry.hex,
      truecolor: parseTruecolorSpec(entry.truecolor, code),
      ...(weight !== undefined ? { typography: { weight } } : {}),
    };
  }

  const rawRegistry = parsed.rot_registry;
  if (!isRecord(rawRegistry) || !Array.isArray(rawRegistry.teams)) {
    throw new Error(`${ERR_ROT_COLOR_CONFIG}: missing rot_registry.teams list`);
  }
  const teams: RotTeamEntry[] = [];
  for (let i = 0; i < rawRegistry.teams.length; i++) {
    const t: unknown = rawRegistry.teams[i];
    if (!isRecord(t)) {
      throw new Error(`${ERR_ROT_COLOR_CONFIG}: teams[${i}] must be a mapping`);
    }
    if (
      typeof t.team_id !== "string" ||
      typeof t.abbr !== "string" ||
      typeof t.accent_hex !== "string" ||
      typeof t.rot !== "number" ||
      !Number.isInteger(t.rot) ||
      t.rot <= 0
    ) {
      throw new Error(`${ERR_ROT_COLOR_CONFIG}: invalid team entry at [${i}]`);
    }
    teams.push({
      team_id: t.team_id,
      rot: t.rot,
      abbr: t.abbr,
      accent_hex: t.accent_hex,
      accent_truecolor: parseTruecolorSpec(t.accent_truecolor, t.team_id),
    });
  }

  return {
    micro_structures: microStructures,
    rot_registry: { teams },
  };
}

/** Resolves effective color enablement respecting `NO_COLOR`, `FORCE_COLOR`, and `Bun.enableANSIColors`. */
export function resolveColorEnabled(
  envMap: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (envMap.NO_COLOR !== undefined && envMap.NO_COLOR !== "") return false;
  if (envMap.FORCE_COLOR !== undefined && envMap.FORCE_COLOR !== "0") {
    return true;
  }
  return enableANSIColors;
}

/** Resolves an explicit non-empty ANSI color mode (`"ansi-16m"` or `"ansi-256"`). */
export function resolveAnsiMode(
  envMap: Readonly<Record<string, string | undefined>> = process.env,
): ExplicitAnsiFormat {
  const colorTerm = (envMap.COLORTERM ?? "").toLowerCase();
  return colorTerm === "truecolor" || colorTerm === "24bit"
    ? "ansi-16m"
    : "ansi-256";
}

/**
 * Picks `#000000` or `#FFFFFF` foreground text using WCAG-style relative
 * luminance derived from `Bun.color(input, "{rgb}")`.
 */
export function computeContrastTextHex(
  bgInput: string | number | RgbTuple,
): "#000000" | "#FFFFFF" {
  // typeof narrows RgbTuple; Array.isArray does not narrow readonly tuples (TS2322).
  const input: string | number | [number, number, number] =
    typeof bgInput === "object"
      ? [bgInput[0], bgInput[1], bgInput[2]]
      : bgInput;
  const rgb = Bun.color(input, "{rgb}");
  if (rgb === null) {
    throw new Error(
      `${ERR_ROT_COLOR_CONFIG}: unparseable color ${String(bgInput)}`,
    );
  }
  const linearize = (channel: number): number => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum =
    0.2126 * linearize(rgb.r) +
    0.7152 * linearize(rgb.g) +
    0.0722 * linearize(rgb.b);
  return lum > 0.179 ? "#000000" : "#FFFFFF";
}

function validateAndBakeColor(
  label: string,
  hex: string,
  spec: TruecolorSpec,
  colorEnabled: boolean,
  ansiMode: ExplicitAnsiFormat,
): string {
  const rgbTuple: [number, number, number] = [
    spec.rgb[0],
    spec.rgb[1],
    spec.rgb[2],
  ];
  const normHex = Bun.color(hex, "HEX");
  const fromRgb = Bun.color(rgbTuple, "HEX");
  const parsedInt = Bun.color(hex, "number");
  const ansi16m = Bun.color(rgbTuple, "ansi-16m");

  if (normHex === null || normHex !== hex.toUpperCase()) {
    throw new Error(`[${label}] Invalid HEX: ${hex}`);
  }
  if (fromRgb !== normHex) {
    throw new Error(
      `[${label}] RGB [${rgbTuple.join(",")}] (${String(fromRgb)}) != HEX ${normHex}`,
    );
  }
  if (spec.hex_int !== undefined && parsedInt !== spec.hex_int) {
    throw new Error(
      `[${label}] hex_int 0x${spec.hex_int.toString(16)} != ${String(parsedInt)}`,
    );
  }
  if (spec.ansi_fg !== undefined && ansi16m !== spec.ansi_fg) {
    throw new Error(
      `[${label}] ansi_fg mismatch: got ${JSON.stringify(ansi16m)}`,
    );
  }

  if (!colorEnabled) return "";
  return Bun.color(rgbTuple, ansiMode) ?? "";
}

/**
 * Validates every color entry at startup (even when `colorEnabled` is `false`)
 * and returns pre-baked badge renderers plus `stripANSI` log sanitization.
 */
export function createRotColorEncoder(
  config: RotColorConfig,
  opts: RotColorEncoderOptions = {},
): RotColorEncoder {
  const envMap = opts.env ?? process.env;
  const colorEnabled = opts.colorEnabled ?? resolveColorEnabled(envMap);
  const ansiMode = opts.ansiMode ?? resolveAnsiMode(envMap);
  const reset = colorEnabled ? "\x1b[0m" : "";
  const bold = colorEnabled ? "\x1b[1m" : "";

  const bakedMicro = new Map<string, { icon: string; prefix: string }>();
  const microSpecs = new Map<string, EncodedColorSpec>();
  for (const [code, style] of Object.entries(config.micro_structures)) {
    const fg = validateAndBakeColor(
      code,
      style.hex,
      style.truecolor,
      colorEnabled,
      ansiMode,
    );
    const weight =
      colorEnabled && (style.typography?.weight ?? 400) >= 700 ? bold : "";
    bakedMicro.set(code, { icon: style.icon, prefix: `${weight}${fg}` });
    const rgbTuple: [number, number, number] = [
      style.truecolor.rgb[0],
      style.truecolor.rgb[1],
      style.truecolor.rgb[2],
    ];
    microSpecs.set(code, {
      hex: Bun.color(style.hex, "HEX")!,
      rgb: style.truecolor.rgb,
      hexInt: Bun.color(style.hex, "number")!,
      ansi16m: Bun.color(rgbTuple, "ansi-16m")!,
    });
  }

  const bakedTeams = new Map<number, string>();
  const teamSpecs = new Map<number, EncodedColorSpec>();
  for (const team of config.rot_registry.teams) {
    if (bakedTeams.has(team.rot)) {
      throw new Error(
        `${ERR_ROT_COLOR_CONFIG}: duplicate rot ${team.rot} (${team.team_id})`,
      );
    }
    const fg = validateAndBakeColor(
      team.team_id,
      team.accent_hex,
      team.accent_truecolor,
      colorEnabled,
      ansiMode,
    );
    bakedTeams.set(
      team.rot,
      `${bold}${fg}[ROT ${team.rot} ${team.abbr}]${reset}`,
    );
    const rgbTuple: [number, number, number] = [
      team.accent_truecolor.rgb[0],
      team.accent_truecolor.rgb[1],
      team.accent_truecolor.rgb[2],
    ];
    teamSpecs.set(team.rot, {
      hex: Bun.color(team.accent_hex, "HEX")!,
      rgb: team.accent_truecolor.rgb,
      hexInt: Bun.color(team.accent_hex, "number")!,
      ansi16m: Bun.color(rgbTuple, "ansi-16m")!,
    });
  }

  const microBadge = (code: string, value: string): string => {
    const entry = bakedMicro.get(code);
    if (entry === undefined) {
      throw new Error(`${ERR_UNKNOWN_MICRO_STRUCTURE}: ${code}`);
    }
    return `${entry.prefix}${entry.icon} ${code}:${value.toUpperCase()}${reset}`;
  };

  const rotBadge = (rot: number): string =>
    bakedTeams.get(rot) ?? `[ROT ${rot}]`;

  return {
    colorEnabled,
    ansiMode,
    microBadge,
    rotBadge,
    resolveColorSpec(
      kind: "micro" | "team",
      key: string | number,
    ): EncodedColorSpec {
      const spec =
        kind === "micro"
          ? microSpecs.get(String(key))
          : teamSpecs.get(Number(key));
      if (spec === undefined) {
        throw new Error(
          `${ERR_ROT_COLOR_CONFIG}: unknown ${kind} key ${String(key)}`,
        );
      }
      return spec;
    },
    encodeWagerRow(input: WagerRowBadgeInput): string {
      const parts: string[] = [
        `${rotBadge(input.away_rot)} @ ${rotBadge(input.home_rot)}`,
        `SEL:${rotBadge(input.selection_rot)}`,
        microBadge(input.micro_structure, input.micro_value),
      ];
      if (input.settlement_basis !== undefined) {
        parts.push(microBadge("OK", input.settlement_basis));
      }
      if (input.gap_code !== undefined) {
        parts.push(microBadge("GAP", input.gap_code));
      }
      if (input.edge_value !== undefined) {
        parts.push(microBadge("EDGE", input.edge_value));
      }
      return `${input.fixture_id} | ${parts.join(" ")}`;
    },
    toPlainLog(line: string): string {
      return stripANSI(line);
    },
  };
}

/** Explicit path wins over BUN_YAML_PATH; undefined means use the embedded default text. */
export function resolveRotYamlOverridePath(
  yamlPath?: string,
  envMap: Readonly<Record<string, string | undefined>> = Bun.env,
): string | undefined {
  return yamlPath ?? envMap.BUN_YAML_PATH;
}

/** Resolves the default `bun.yaml` path via `BUN_YAML_PATH` or repo-root-relative `import.meta.url`. */
export function resolveDefaultRotYamlPath(
  envMap: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  return (
    resolveRotYamlOverridePath(undefined, envMap) ??
    Bun.fileURLToPath(new URL("../../bun.yaml", import.meta.url))
  );
}

/**
 * Convenience loader for the ROT/color registry. With no explicit path and no
 * `BUN_YAML_PATH`, uses the transpile-time `REGISTRY_RAW` (no disk I/O). An explicit path or
 * the env override still reads that file; relative overrides resolve from cwd, matching the
 * existing validate:rot-yaml / demo:badges scripts.
 */
export async function loadRotColorEncoderFromFile(
  yamlPath?: string,
  opts: RotColorEncoderOptions = {},
): Promise<RotColorEncoder> {
  const override = resolveRotYamlOverridePath(yamlPath);
  const text =
    override === undefined ? REGISTRY_RAW : await Bun.file(override).text();
  return createRotColorEncoder(parseRotColorConfigYaml(text), opts);
}
