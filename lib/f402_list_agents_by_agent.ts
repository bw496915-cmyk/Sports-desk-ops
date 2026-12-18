/**
 * Parse Manager `getListAgenstByAgent` responses (`{ GENERAL, PLAYERS, EXTRA }`).
 * `GENERAL` is the flat agent tree; `PLAYERS` may include plaintext passwords — redact before logs.
 */

import { sqlCol, type Brand, type SqlColumnName } from "./brand.ts";
import { toFiniteNumberOrNaN as num } from "./number_math.ts";

export type F402AgentTypeWire = "A" | "M" | (string & {});

/** Known portal agent classification codes on `GENERAL.AgentType`. */
export const KNOWN_AGENT_TYPE_CODES = ["A", "M"] as const;
export type GeneralAgentTypeCode = (typeof KNOWN_AGENT_TYPE_CODES)[number];
export type GeneralAgentType = GeneralAgentTypeCode | "unknown";

/** Generic display labels for known `AgentType` codes. */
export const AGENT_TYPE_LABELS: Readonly<Record<GeneralAgentType, string>> = {
  A: "Agent",
  M: "Master",
  unknown: "Unknown",
};

/**
 * Branded nominal primitives for normalized `GENERAL` hierarchy rows.
 *
 * `GeneralAgentId` and `GeneralAgentLogin` intentionally accept 1-char and punctuation/symbol
 * IDs seen in production snapshots (`"W"`, `"JAY222%40"`, `"MACH777$"`, `"NV/HENNY"`, `"BRANDON.."`),
 * unlike the narrower `AgentIdentifier` (`{2,32}` `[A-Z0-9_.-]`) in `design/domain-branded-types.ts`.
 */
export type GeneralAgentId = Brand<string, "GeneralAgentId">;
export type GeneralAgentLogin = Brand<string, "GeneralAgentLogin">;
export type GeneralSeqNumber = Brand<number, "GeneralSeqNumber">;
export type GeneralAgentLevel = Brand<number, "GeneralAgentLevel">;
export type GeneralCommissionRate = Brand<number, "GeneralCommissionRate">;

/** Commission / product rate columns on `GENERAL` rows (PascalCase on wire). */
export interface ListAgentsByAgentGeneralWireRates {
  readonly AmigoTechRate?: number;
  readonly BetBuilderRate?: number;
  readonly CasinoHeadCountRateM?: number;
  readonly CrashRate?: number;
  readonly ExtPropsRate?: number;
  readonly FantasyRate?: number;
  readonly FlashBetsRate?: number;
  readonly GitCasinoRate?: number;
  readonly HeadCountRateM?: number;
  readonly InetHeadCountRateM?: number;
  readonly LiveBetting2RateM?: number;
  readonly LiveBettingRateM?: number;
  readonly LiveCasinoRateM?: number;
  readonly PropBuilderRateM?: number;
}

/** Normalized commission rates (camelCase, branded finite non-negative numbers). */
export interface AgentTreeGeneralRates {
  readonly amigoTechRate: GeneralCommissionRate;
  readonly betBuilderRate: GeneralCommissionRate;
  readonly casinoHeadCountRateM: GeneralCommissionRate;
  readonly crashRate: GeneralCommissionRate;
  readonly extPropsRate: GeneralCommissionRate;
  readonly fantasyRate: GeneralCommissionRate;
  readonly flashBetsRate: GeneralCommissionRate;
  readonly gitCasinoRate: GeneralCommissionRate;
  readonly headCountRateM: GeneralCommissionRate;
  readonly inetHeadCountRateM: GeneralCommissionRate;
  readonly liveBetting2RateM: GeneralCommissionRate;
  readonly liveBettingRateM: GeneralCommissionRate;
  readonly liveCasinoRateM: GeneralCommissionRate;
  readonly propBuilderRateM: GeneralCommissionRate;
}

export type GeneralRateWireKey = keyof ListAgentsByAgentGeneralWireRates;
export type GeneralRateCamelKey = keyof AgentTreeGeneralRates;

export interface GeneralRateColumnSpec<
  TWire extends GeneralRateWireKey = GeneralRateWireKey,
  TCamel extends GeneralRateCamelKey = GeneralRateCamelKey,
  TSql extends SqlColumnName = SqlColumnName,
> {
  readonly wireKey: TWire;
  readonly camelKey: TCamel;
  readonly sqlColumn: TSql;
  /** True for wire fields carrying the `M` (master-scoped) suffix. */
  readonly masterScoped: boolean;
}

/** Canonical SQLite column identifiers for the 6 core `agents` columns. */
export const GENERAL_CORE_SQL_COLUMNS = [
  sqlCol("agent_id"),
  sqlCol("login"),
  sqlCol("level"),
  sqlCol("agent_type"),
  sqlCol("seq_number"),
  sqlCol("parent_id"),
] as const;

export type GeneralCoreSqlColumn = (typeof GENERAL_CORE_SQL_COLUMNS)[number];

/** Single-source-of-truth mapping across wire, normalized camelCase, and SQLite snake_case. */
export const GENERAL_RATE_COLUMNS = [
  {
    wireKey: "AmigoTechRate",
    camelKey: "amigoTechRate",
    sqlColumn: sqlCol("amigo_tech_rate"),
    masterScoped: false,
  },
  {
    wireKey: "BetBuilderRate",
    camelKey: "betBuilderRate",
    sqlColumn: sqlCol("bet_builder_rate"),
    masterScoped: false,
  },
  {
    wireKey: "CasinoHeadCountRateM",
    camelKey: "casinoHeadCountRateM",
    sqlColumn: sqlCol("casino_head_count_rate_m"),
    masterScoped: true,
  },
  {
    wireKey: "CrashRate",
    camelKey: "crashRate",
    sqlColumn: sqlCol("crash_rate"),
    masterScoped: false,
  },
  {
    wireKey: "ExtPropsRate",
    camelKey: "extPropsRate",
    sqlColumn: sqlCol("ext_props_rate"),
    masterScoped: false,
  },
  {
    wireKey: "FantasyRate",
    camelKey: "fantasyRate",
    sqlColumn: sqlCol("fantasy_rate"),
    masterScoped: false,
  },
  {
    wireKey: "FlashBetsRate",
    camelKey: "flashBetsRate",
    sqlColumn: sqlCol("flash_bets_rate"),
    masterScoped: false,
  },
  {
    wireKey: "GitCasinoRate",
    camelKey: "gitCasinoRate",
    sqlColumn: sqlCol("git_casino_rate"),
    masterScoped: false,
  },
  {
    wireKey: "HeadCountRateM",
    camelKey: "headCountRateM",
    sqlColumn: sqlCol("head_count_rate_m"),
    masterScoped: true,
  },
  {
    wireKey: "InetHeadCountRateM",
    camelKey: "inetHeadCountRateM",
    sqlColumn: sqlCol("inet_head_count_rate_m"),
    masterScoped: true,
  },
  {
    wireKey: "LiveBetting2RateM",
    camelKey: "liveBetting2RateM",
    sqlColumn: sqlCol("live_betting_2_rate_m"),
    masterScoped: true,
  },
  {
    wireKey: "LiveBettingRateM",
    camelKey: "liveBettingRateM",
    sqlColumn: sqlCol("live_betting_rate_m"),
    masterScoped: true,
  },
  {
    wireKey: "LiveCasinoRateM",
    camelKey: "liveCasinoRateM",
    sqlColumn: sqlCol("live_casino_rate_m"),
    masterScoped: true,
  },
  {
    wireKey: "PropBuilderRateM",
    camelKey: "propBuilderRateM",
    sqlColumn: sqlCol("prop_builder_rate_m"),
    masterScoped: true,
  },
] as const satisfies readonly GeneralRateColumnSpec[];

export type GeneralRateSqlColumn =
  (typeof GENERAL_RATE_COLUMNS)[number]["sqlColumn"];

export type GeneralSqlRateRecord = Readonly<
  Record<GeneralRateSqlColumn, GeneralCommissionRate>
>;

export type GeneralRowValidationCode =
  | "ERR_INVALID_AGENT_ID"
  | "ERR_INVALID_AGENT_LOGIN"
  | "ERR_INVALID_AGENT_TYPE"
  | "ERR_INVALID_AGENT_SEQ"
  | "ERR_INVALID_AGENT_LEVEL"
  | "ERR_INVALID_AGENT_RATE";

/** Fail-closed validation error carrying a stable error code. */
export class GeneralRowValidationError extends Error {
  readonly code: GeneralRowValidationCode;
  readonly field: string;

  constructor(code: GeneralRowValidationCode, field: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "GeneralRowValidationError";
    this.code = code;
    this.field = field;
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const KNOWN_AGENT_TYPE_SET: ReadonlySet<string> = new Set(
  KNOWN_AGENT_TYPE_CODES,
);

/** Raw wire row (PascalCase keys from JSON). */
export interface ListAgentsByAgentGeneralWireRow extends ListAgentsByAgentGeneralWireRates {
  readonly AgentID?: string;
  readonly Login?: string;
  readonly SeqNumber?: number;
  readonly Level?: number;
  readonly AgentType?: F402AgentTypeWire;
  readonly [key: string]: unknown;
}

export interface ListAgentsByAgentPlayerWireRow {
  readonly customerID?: string;
  readonly Login?: string;
  readonly NameFirst?: string;
  readonly Password?: string;
  readonly Agent?: string;
  readonly [key: string]: unknown;
}

/** Normalized player row — never includes `Password` (use wire + redact for audits). */
export interface AgentTreePlayerRow {
  readonly customerId: string;
  readonly login: string;
  readonly nameFirst: string;
  readonly agent: string;
}

/** Observed manager-boot capture scale (~5.7k PLAYERS, ~2.5k GENERAL — not ~57k). */
export const F402_PLAYERS_TYPICAL_COUNT = 5763;

export interface PlayerCustomerIdShape {
  readonly trimmed: string;
  readonly hasNumericSuffix: boolean;
  readonly suffix: string | null;
  readonly hasEllipsis: boolean;
}

export function parsePlayerCustomerIdShape(
  customerId: string,
): PlayerCustomerIdShape {
  const trimmed = customerId.trim();
  const suffixMatch = trimmed.match(/_(\d+)$/);
  return {
    trimmed,
    hasNumericSuffix: suffixMatch !== null,
    suffix: suffixMatch?.[1] ?? null,
    hasEllipsis: trimmed.includes(".."),
  };
}

export function isBlankPaddedField(raw: string | undefined): boolean {
  return trimPaddedField(raw) === "";
}

export function normalizeAgentTreePlayerRow(
  wire: ListAgentsByAgentPlayerWireRow,
): AgentTreePlayerRow | null {
  const customerId = trimPaddedField(wire.customerID);
  const login = trimPaddedField(wire.Login);
  if (customerId === "" && login === "") return null;
  return {
    customerId: customerId || login,
    login: login || customerId,
    nameFirst: trimPaddedField(wire.NameFirst),
    agent: trimPaddedField(wire.Agent),
  };
}

export function normalizeAgentTreePlayerRows(
  wireRows: readonly ListAgentsByAgentPlayerWireRow[],
): AgentTreePlayerRow[] {
  const out: AgentTreePlayerRow[] = [];
  for (const row of wireRows) {
    const normalized = normalizeAgentTreePlayerRow(row);
    if (normalized !== null) out.push(normalized);
  }
  return out;
}

export interface ListAgentsByAgentPlayerSummary {
  readonly playerCount: number;
  readonly distinctAgents: number;
  readonly emptyNameFirstCount: number;
  readonly blankPasswordCount: number;
  readonly hasPortalDummyRow: boolean;
  readonly customerIdWithSuffixCount: number;
  readonly customerIdEllipsisCount: number;
}

export function summarizeListAgentsByAgentPlayers(
  players: readonly ListAgentsByAgentPlayerWireRow[],
): ListAgentsByAgentPlayerSummary {
  const agents = new Set<string>();
  let emptyNameFirstCount = 0;
  let blankPasswordCount = 0;
  let customerIdWithSuffixCount = 0;
  let customerIdEllipsisCount = 0;

  for (const wire of players) {
    const normalized = normalizeAgentTreePlayerRow(wire);
    if (normalized?.agent) agents.add(normalized.agent);
    if (normalized && normalized.nameFirst === "") emptyNameFirstCount += 1;
    if (isBlankPaddedField(wire.Password)) blankPasswordCount += 1;
    const id = trimPaddedField(wire.customerID);
    if (id !== "") {
      const shape = parsePlayerCustomerIdShape(id);
      if (shape.hasNumericSuffix) customerIdWithSuffixCount += 1;
      if (shape.hasEllipsis) customerIdEllipsisCount += 1;
    }
  }

  const first = normalizeAgentTreePlayerRow(players[0] ?? {});
  const hasPortalDummyRow =
    first !== null && first.customerId === "1_0" && first.nameFirst === "Dummy";

  return {
    playerCount: players.length,
    distinctAgents: agents.size,
    emptyNameFirstCount,
    blankPasswordCount,
    hasPortalDummyRow,
    customerIdWithSuffixCount,
    customerIdEllipsisCount,
  };
}

export interface ListAgentsByAgentEnvelope {
  readonly GENERAL: ListAgentsByAgentGeneralWireRow[];
  readonly PLAYERS: ListAgentsByAgentPlayerWireRow[];
  readonly EXTRA?: boolean;
}

/** Normalized agent tree row (camelCase branded primitives for TS consumers). */
export interface AgentTreeGeneralRow {
  readonly seqNumber: GeneralSeqNumber;
  readonly level: GeneralAgentLevel;
  readonly agentType: GeneralAgentType;
  readonly agentId: GeneralAgentId;
  readonly login: GeneralAgentLogin;
  readonly rates: AgentTreeGeneralRates;
}

export function trimPaddedField(raw: string | undefined): string {
  return (raw ?? "").trim();
}

/** Static validation, branding, and wire↔camel↔SQL rate mapping for `GENERAL` rows. */
export class GeneralRowSchema {
  static isAgentId(value: unknown): value is GeneralAgentId {
    return (
      typeof value === "string" &&
      value.length > 0 &&
      value === value.trim() &&
      !hasControlChar(value)
    );
  }

  static isAgentLogin(value: unknown): value is GeneralAgentLogin {
    return (
      typeof value === "string" &&
      value.length > 0 &&
      value === value.trim() &&
      !hasControlChar(value)
    );
  }

  static isAgentTypeCode(value: unknown): value is GeneralAgentTypeCode {
    return typeof value === "string" && KNOWN_AGENT_TYPE_SET.has(value);
  }

  static isSeqNumber(value: unknown): value is GeneralSeqNumber {
    return typeof value === "number" && Number.isInteger(value) && value >= 0;
  }

  static isLevel(value: unknown): value is GeneralAgentLevel {
    return typeof value === "number" && Number.isInteger(value) && value >= 1;
  }

  static isCommissionRate(value: unknown): value is GeneralCommissionRate {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
  }

  static parseAgentId(raw: unknown, field = "AgentID"): GeneralAgentId {
    if (typeof raw !== "string") {
      throw new GeneralRowValidationError(
        "ERR_INVALID_AGENT_ID",
        field,
        `expected string for ${field}`,
      );
    }
    const trimmed = raw.trim();
    if (!GeneralRowSchema.isAgentId(trimmed)) {
      throw new GeneralRowValidationError(
        "ERR_INVALID_AGENT_ID",
        field,
        `invalid ${field}: ${JSON.stringify(raw)}`,
      );
    }
    return trimmed;
  }

  static parseAgentLogin(raw: unknown, field = "Login"): GeneralAgentLogin {
    if (typeof raw !== "string") {
      throw new GeneralRowValidationError(
        "ERR_INVALID_AGENT_LOGIN",
        field,
        `expected string for ${field}`,
      );
    }
    const trimmed = raw.trim();
    if (!GeneralRowSchema.isAgentLogin(trimmed)) {
      throw new GeneralRowValidationError(
        "ERR_INVALID_AGENT_LOGIN",
        field,
        `invalid ${field}: ${JSON.stringify(raw)}`,
      );
    }
    return trimmed;
  }

  static parseAgentTypeCode(
    raw: unknown,
    field = "AgentType",
  ): GeneralAgentTypeCode {
    if (typeof raw !== "string") {
      throw new GeneralRowValidationError(
        "ERR_INVALID_AGENT_TYPE",
        field,
        `expected string for ${field}`,
      );
    }
    const trimmed = raw.trim();
    if (!GeneralRowSchema.isAgentTypeCode(trimmed)) {
      throw new GeneralRowValidationError(
        "ERR_INVALID_AGENT_TYPE",
        field,
        `expected one of [${KNOWN_AGENT_TYPE_CODES.join(", ")}] for ${field}, got ${JSON.stringify(raw)}`,
      );
    }
    return trimmed;
  }

  static parseAgentType(raw: unknown): GeneralAgentType {
    if (typeof raw !== "string") return "unknown";
    const trimmed = raw.trim();
    return GeneralRowSchema.isAgentTypeCode(trimmed) ? trimmed : "unknown";
  }

  static describeAgentType(agentType: GeneralAgentType): string {
    return AGENT_TYPE_LABELS[agentType];
  }

  static parseSeqNumber(raw: unknown, field = "SeqNumber"): GeneralSeqNumber {
    const parsed = typeof raw === "bigint" ? Number(raw) : num(raw);
    if (!GeneralRowSchema.isSeqNumber(parsed)) {
      throw new GeneralRowValidationError(
        "ERR_INVALID_AGENT_SEQ",
        field,
        `expected integer >= 0 for ${field}, got ${String(raw)}`,
      );
    }
    return parsed;
  }

  static parseLevel(raw: unknown, field = "Level"): GeneralAgentLevel {
    const parsed = typeof raw === "bigint" ? Number(raw) : num(raw);
    if (!GeneralRowSchema.isLevel(parsed)) {
      throw new GeneralRowValidationError(
        "ERR_INVALID_AGENT_LEVEL",
        field,
        `expected integer >= 1 for ${field}, got ${String(raw)}`,
      );
    }
    return parsed;
  }

  /** Validate one wire or SQLite rate: `undefined`/`null` default to `0`; invalid defined values throw. */
  static parseRate(raw: unknown, field: string): GeneralCommissionRate {
    if (raw === undefined || raw === null) {
      return GeneralRowSchema.zeroRate();
    }
    let numeric: unknown = raw;
    if (typeof raw === "bigint") {
      if (raw < 0n || raw > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new GeneralRowValidationError(
          "ERR_INVALID_AGENT_RATE",
          field,
          `expected safe non-negative integer bigint for ${field}, got ${raw.toString()}`,
        );
      }
      numeric = Number(raw);
    }
    if (
      typeof numeric !== "number" ||
      !GeneralRowSchema.isCommissionRate(numeric)
    ) {
      throw new GeneralRowValidationError(
        "ERR_INVALID_AGENT_RATE",
        field,
        `expected finite number >= 0 for ${field}, got ${String(raw)}`,
      );
    }
    return numeric;
  }

  static zeroRate(): GeneralCommissionRate {
    const zero = 0;
    if (!GeneralRowSchema.isCommissionRate(zero)) {
      throw new GeneralRowValidationError(
        "ERR_INVALID_AGENT_RATE",
        "zero",
        "zero rate invariant failed",
      );
    }
    return zero;
  }

  private static rateOrZero(raw: unknown): GeneralCommissionRate {
    const parsed = num(raw);
    return GeneralRowSchema.isCommissionRate(parsed)
      ? parsed
      : GeneralRowSchema.zeroRate();
  }

  static normalizeRates(
    wire: ListAgentsByAgentGeneralWireRates,
  ): AgentTreeGeneralRates {
    return {
      amigoTechRate: GeneralRowSchema.rateOrZero(wire.AmigoTechRate),
      betBuilderRate: GeneralRowSchema.rateOrZero(wire.BetBuilderRate),
      casinoHeadCountRateM: GeneralRowSchema.rateOrZero(
        wire.CasinoHeadCountRateM,
      ),
      crashRate: GeneralRowSchema.rateOrZero(wire.CrashRate),
      extPropsRate: GeneralRowSchema.rateOrZero(wire.ExtPropsRate),
      fantasyRate: GeneralRowSchema.rateOrZero(wire.FantasyRate),
      flashBetsRate: GeneralRowSchema.rateOrZero(wire.FlashBetsRate),
      gitCasinoRate: GeneralRowSchema.rateOrZero(wire.GitCasinoRate),
      headCountRateM: GeneralRowSchema.rateOrZero(wire.HeadCountRateM),
      inetHeadCountRateM: GeneralRowSchema.rateOrZero(wire.InetHeadCountRateM),
      liveBetting2RateM: GeneralRowSchema.rateOrZero(wire.LiveBetting2RateM),
      liveBettingRateM: GeneralRowSchema.rateOrZero(wire.LiveBettingRateM),
      liveCasinoRateM: GeneralRowSchema.rateOrZero(wire.LiveCasinoRateM),
      propBuilderRateM: GeneralRowSchema.rateOrZero(wire.PropBuilderRateM),
    };
  }

  /** Strict rate parser: omitted/`null` become `0`; negative, `NaN`, `Infinity`, or non-number throw. */
  static parseRatesStrict(
    wire: ListAgentsByAgentGeneralWireRates,
  ): AgentTreeGeneralRates {
    return {
      amigoTechRate: GeneralRowSchema.parseRate(
        wire.AmigoTechRate,
        "AmigoTechRate",
      ),
      betBuilderRate: GeneralRowSchema.parseRate(
        wire.BetBuilderRate,
        "BetBuilderRate",
      ),
      casinoHeadCountRateM: GeneralRowSchema.parseRate(
        wire.CasinoHeadCountRateM,
        "CasinoHeadCountRateM",
      ),
      crashRate: GeneralRowSchema.parseRate(wire.CrashRate, "CrashRate"),
      extPropsRate: GeneralRowSchema.parseRate(
        wire.ExtPropsRate,
        "ExtPropsRate",
      ),
      fantasyRate: GeneralRowSchema.parseRate(wire.FantasyRate, "FantasyRate"),
      flashBetsRate: GeneralRowSchema.parseRate(
        wire.FlashBetsRate,
        "FlashBetsRate",
      ),
      gitCasinoRate: GeneralRowSchema.parseRate(
        wire.GitCasinoRate,
        "GitCasinoRate",
      ),
      headCountRateM: GeneralRowSchema.parseRate(
        wire.HeadCountRateM,
        "HeadCountRateM",
      ),
      inetHeadCountRateM: GeneralRowSchema.parseRate(
        wire.InetHeadCountRateM,
        "InetHeadCountRateM",
      ),
      liveBetting2RateM: GeneralRowSchema.parseRate(
        wire.LiveBetting2RateM,
        "LiveBetting2RateM",
      ),
      liveBettingRateM: GeneralRowSchema.parseRate(
        wire.LiveBettingRateM,
        "LiveBettingRateM",
      ),
      liveCasinoRateM: GeneralRowSchema.parseRate(
        wire.LiveCasinoRateM,
        "LiveCasinoRateM",
      ),
      propBuilderRateM: GeneralRowSchema.parseRate(
        wire.PropBuilderRateM,
        "PropBuilderRateM",
      ),
    };
  }

  static ratesToSqlColumns(
    rates: AgentTreeGeneralRates,
  ): GeneralSqlRateRecord {
    return {
      amigo_tech_rate: rates.amigoTechRate,
      bet_builder_rate: rates.betBuilderRate,
      casino_head_count_rate_m: rates.casinoHeadCountRateM,
      crash_rate: rates.crashRate,
      ext_props_rate: rates.extPropsRate,
      fantasy_rate: rates.fantasyRate,
      flash_bets_rate: rates.flashBetsRate,
      git_casino_rate: rates.gitCasinoRate,
      head_count_rate_m: rates.headCountRateM,
      inet_head_count_rate_m: rates.inetHeadCountRateM,
      live_betting_2_rate_m: rates.liveBetting2RateM,
      live_betting_rate_m: rates.liveBettingRateM,
      live_casino_rate_m: rates.liveCasinoRateM,
      prop_builder_rate_m: rates.propBuilderRateM,
    };
  }

  static ratesFromSqlRow(
    row: Readonly<Partial<Record<GeneralRateSqlColumn, unknown>>>,
  ): AgentTreeGeneralRates {
    return {
      amigoTechRate: GeneralRowSchema.parseRate(
        row.amigo_tech_rate,
        "amigo_tech_rate",
      ),
      betBuilderRate: GeneralRowSchema.parseRate(
        row.bet_builder_rate,
        "bet_builder_rate",
      ),
      casinoHeadCountRateM: GeneralRowSchema.parseRate(
        row.casino_head_count_rate_m,
        "casino_head_count_rate_m",
      ),
      crashRate: GeneralRowSchema.parseRate(row.crash_rate, "crash_rate"),
      extPropsRate: GeneralRowSchema.parseRate(
        row.ext_props_rate,
        "ext_props_rate",
      ),
      fantasyRate: GeneralRowSchema.parseRate(row.fantasy_rate, "fantasy_rate"),
      flashBetsRate: GeneralRowSchema.parseRate(
        row.flash_bets_rate,
        "flash_bets_rate",
      ),
      gitCasinoRate: GeneralRowSchema.parseRate(
        row.git_casino_rate,
        "git_casino_rate",
      ),
      headCountRateM: GeneralRowSchema.parseRate(
        row.head_count_rate_m,
        "head_count_rate_m",
      ),
      inetHeadCountRateM: GeneralRowSchema.parseRate(
        row.inet_head_count_rate_m,
        "inet_head_count_rate_m",
      ),
      liveBetting2RateM: GeneralRowSchema.parseRate(
        row.live_betting_2_rate_m,
        "live_betting_2_rate_m",
      ),
      liveBettingRateM: GeneralRowSchema.parseRate(
        row.live_betting_rate_m,
        "live_betting_rate_m",
      ),
      liveCasinoRateM: GeneralRowSchema.parseRate(
        row.live_casino_rate_m,
        "live_casino_rate_m",
      ),
      propBuilderRateM: GeneralRowSchema.parseRate(
        row.prop_builder_rate_m,
        "prop_builder_rate_m",
      ),
    };
  }

  static hasAnyNonZeroRate(rates: AgentTreeGeneralRates): boolean {
    return GENERAL_RATE_COLUMNS.some((col) => rates[col.camelKey] > 0);
  }

  static nonZeroRates(
    rates: AgentTreeGeneralRates,
  ): Partial<AgentTreeGeneralRates> {
    const out: Partial<Record<GeneralRateCamelKey, GeneralCommissionRate>> = {};
    for (const col of GENERAL_RATE_COLUMNS) {
      const val = rates[col.camelKey];
      if (val > 0) out[col.camelKey] = val;
    }
    return out;
  }
}

export function normalizeAgentTreeGeneralRates(
  wire: ListAgentsByAgentGeneralWireRates,
): AgentTreeGeneralRates {
  return GeneralRowSchema.normalizeRates(wire);
}

export function parseListAgentsByAgentEnvelope(
  raw: unknown,
): ListAgentsByAgentEnvelope {
  if (typeof raw !== "object" || raw === null)
    throw new Error("getListAgenstByAgent envelope must be an object");
  const obj = raw as Record<string, unknown>;
  const general = obj.GENERAL;
  const players = obj.PLAYERS;
  if (!Array.isArray(general)) throw new Error("GENERAL must be an array");
  if (!Array.isArray(players)) throw new Error("PLAYERS must be an array");
  const extra = obj.EXTRA;
  return {
    GENERAL: general as ListAgentsByAgentGeneralWireRow[],
    PLAYERS: players as ListAgentsByAgentPlayerWireRow[],
    ...(extra === undefined ? {} : { EXTRA: Boolean(extra) }),
  };
}

export function normalizeAgentTreeGeneralRow(
  wire: ListAgentsByAgentGeneralWireRow,
): AgentTreeGeneralRow | null {
  const seqRaw = num(wire.SeqNumber);
  const levelRaw = num(wire.Level);
  if (
    !GeneralRowSchema.isSeqNumber(seqRaw) ||
    !GeneralRowSchema.isLevel(levelRaw)
  ) {
    return null;
  }
  const agentTypeRaw = trimPaddedField(wire.AgentType);
  const agentIdRaw = trimPaddedField(wire.AgentID);
  const loginRaw = trimPaddedField(wire.Login);
  if (agentTypeRaw === "" && agentIdRaw === "" && loginRaw === "") return null;
  const resolvedId = agentIdRaw || loginRaw;
  const resolvedLogin = loginRaw || agentIdRaw;
  if (
    !GeneralRowSchema.isAgentId(resolvedId) ||
    !GeneralRowSchema.isAgentLogin(resolvedLogin)
  ) {
    return null;
  }
  return {
    seqNumber: seqRaw,
    level: levelRaw,
    agentType: GeneralRowSchema.parseAgentType(agentTypeRaw),
    agentId: resolvedId,
    login: resolvedLogin,
    rates: GeneralRowSchema.normalizeRates(wire),
  };
}

export function normalizeAgentTreeGeneralRows(
  wireRows: readonly ListAgentsByAgentGeneralWireRow[],
): AgentTreeGeneralRow[] {
  const out: AgentTreeGeneralRow[] = [];
  for (const row of wireRows) {
    const normalized = normalizeAgentTreeGeneralRow(row);
    if (normalized !== null) out.push(normalized);
  }
  return out;
}

/** First `GENERAL` row in live captures is typically `5183` (= seq at array index 0). */
export const F402_GENERAL_SEQ_BASE_AT_INDEX_ZERO = 5183;

export interface GeneralSeqIndexCheck {
  readonly ok: boolean;
  readonly base: number;
  readonly firstMismatch: {
    readonly index: number;
    readonly expected: number;
    readonly actual: number;
  } | null;
}

/** True when each row’s `SeqNumber` equals `base + arrayIndex` (default base = row 0 seq). */
export function generalSeqNumbersMatchBasePlusIndex(
  general: readonly ListAgentsByAgentGeneralWireRow[],
  base?: number,
): GeneralSeqIndexCheck {
  if (general.length === 0) {
    return {
      ok: true,
      base: base ?? F402_GENERAL_SEQ_BASE_AT_INDEX_ZERO,
      firstMismatch: null,
    };
  }
  const resolvedBase =
    base ??
    (Number.isFinite(num(general[0]!.SeqNumber))
      ? num(general[0]!.SeqNumber)
      : F402_GENERAL_SEQ_BASE_AT_INDEX_ZERO);
  for (let i = 0; i < general.length; i++) {
    const actual = num(general[i]!.SeqNumber);
    const expected = resolvedBase + i;
    if (actual !== expected) {
      return {
        ok: false,
        base: resolvedBase,
        firstMismatch: { index: i, expected, actual },
      };
    }
  }
  return { ok: true, base: resolvedBase, firstMismatch: null };
}

export interface ListAgentsByAgentSummary {
  readonly generalCount: number;
  readonly playerCount: number;
  readonly players: ListAgentsByAgentPlayerSummary;
  readonly agentTypeCounts: Readonly<Record<string, number>>;
  readonly levelMin: number | null;
  readonly levelMax: number | null;
  readonly seqNumberMin: number | null;
  readonly seqNumberMax: number | null;
  readonly seqNumberStrictlyConsecutive: boolean;
  readonly seqNumberEqualsBasePlusIndex: boolean;
  readonly seqNumberBase: number | null;
  readonly duplicateSeqNumbers: readonly number[];
}

export function summarizeListAgentsByAgent(
  envelope: ListAgentsByAgentEnvelope,
): ListAgentsByAgentSummary {
  const normalized = normalizeAgentTreeGeneralRows(envelope.GENERAL);
  const agentTypeCounts: Record<string, number> = {};
  let levelMin: number | null = null;
  let levelMax: number | null = null;
  let seqMin: number | null = null;
  let seqMax: number | null = null;
  const seqSeen = new Map<number, number>();

  for (const row of normalized) {
    agentTypeCounts[row.agentType] = (agentTypeCounts[row.agentType] ?? 0) + 1;
    levelMin = levelMin === null ? row.level : Math.min(levelMin, row.level);
    levelMax = levelMax === null ? row.level : Math.max(levelMax, row.level);
    seqMin = seqMin === null ? row.seqNumber : Math.min(seqMin, row.seqNumber);
    seqMax = seqMax === null ? row.seqNumber : Math.max(seqMax, row.seqNumber);
    seqSeen.set(row.seqNumber, (seqSeen.get(row.seqNumber) ?? 0) + 1);
  }

  let seqNumberStrictlyConsecutive = normalized.length <= 1;
  if (normalized.length > 1) {
    seqNumberStrictlyConsecutive = true;
    for (let i = 1; i < normalized.length; i++) {
      if (normalized[i]!.seqNumber !== normalized[i - 1]!.seqNumber + 1) {
        seqNumberStrictlyConsecutive = false;
        break;
      }
    }
  }

  const duplicateSeqNumbers = [...seqSeen.entries()]
    .filter(([, count]) => count > 1)
    .map(([seq]) => seq)
    .sort((a, b) => a - b);

  const seqIndexCheck = generalSeqNumbersMatchBasePlusIndex(envelope.GENERAL);

  return {
    generalCount: envelope.GENERAL.length,
    playerCount: envelope.PLAYERS.length,
    players: summarizeListAgentsByAgentPlayers(envelope.PLAYERS),
    agentTypeCounts,
    levelMin,
    levelMax,
    seqNumberMin: seqMin,
    seqNumberMax: seqMax,
    seqNumberStrictlyConsecutive,
    seqNumberEqualsBasePlusIndex: seqIndexCheck.ok,
    seqNumberBase: envelope.GENERAL.length > 0 ? seqIndexCheck.base : null,
    duplicateSeqNumbers,
  };
}

/** One-line probe hint (no PII; safe for stderr). */
export function describeListAgentsByAgentProbeResponse(
  rawBody: string,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    // ignore: non-JSON response body returns null summary
    return null;
  }
  try {
    const envelope = parseListAgentsByAgentEnvelope(parsed);
    const summary = summarizeListAgentsByAgent(envelope);
    const parts = [
      `GENERAL=${summary.generalCount}`,
      `PLAYERS=${summary.playerCount}`,
      `seqBase=${summary.seqNumberBase ?? "?"}`,
      `seqIndex=${summary.seqNumberEqualsBasePlusIndex ? "ok" : "mismatch"}`,
      `level=${summary.levelMin ?? "?"}-${summary.levelMax ?? "?"}`,
      `dummyRow=${summary.players.hasPortalDummyRow}`,
    ];
    return parts.join(" ");
  } catch {
    // ignore: non-conforming list-agents envelope returns null summary
    return null;
  }
}

/** Shallow-copy envelope with player `Password` redacted. */
export function redactListAgentsByAgentEnvelope(
  envelope: ListAgentsByAgentEnvelope,
): ListAgentsByAgentEnvelope {
  return {
    ...envelope,
    PLAYERS: envelope.PLAYERS.map((row) => {
      if (!("Password" in row)) return row;
      return { ...row, Password: "<redacted>" };
    }),
  };
}
