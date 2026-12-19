/**
 * SQLite persistence and idempotent upsert layer for live GSLive suspected-bot intelligence.
 *
 * Keeps two complementary, provenance-stamped tables isolated from raw Fantasy402 wager ledgers:
 *   1. `gslive_player_risk_roster` — authoritative current state per normalized `partner_user_id`
 *      from `GET /manager-tools/usersList/` and optional single-player enrichment from
 *      `GET /manager-tools/users/?includeGroups=true&partnerUser=<LOGIN>`.
 *   2. `gslive_bot_window_activity` — windowed `users-report?player=*BOTS*` betting metrics
 *      (`wager_count`, `risk_usd`, `profit_usd`) keyed by `(partner_user_id, from_epoch_sec,
 *      to_epoch_sec, partner_id)` so 7d/30d/90d/daily pulls coexist cleanly.
 *   3. `gslive_bot_ingest_runs` — deterministic (`Bun.randomUUIDv5`) provenance log recording
 *      `raw_sha256`, `source`, window bounds, row counts, and capture timestamps.
 */

import type { Database } from "bun:sqlite";

import type {
  GsliveUserDetail,
  GsliveUsersListResult,
} from "./gslive_users_directory.ts";
import type { SuspectedBotsReportResult } from "./gslive_users_report.ts";

/** Fixed UUIDv5 namespace for deterministic ingest run idempotency IDs. */
const GSLIVE_BOT_RUN_NAMESPACE = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

export const GSLIVE_BOT_STORE_SCHEMA_VERSION = 1 as const;

export const GSLIVE_BOT_STORE_DDL = `
CREATE TABLE IF NOT EXISTS gslive_bot_ingest_runs (
  run_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  url TEXT NOT NULL,
  raw_sha256 TEXT NOT NULL,
  from_epoch_sec INTEGER,
  to_epoch_sec INTEGER,
  partner_id INTEGER,
  total_directory_count INTEGER,
  row_count INTEGER NOT NULL DEFAULT 0,
  session_source TEXT NOT NULL DEFAULT 'unknown',
  captured_at TEXT NOT NULL,
  ingested_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gslive_player_risk_roster (
  partner_user_id TEXT PRIMARY KEY,
  gslive_user_id TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT '',
  group_id TEXT NOT NULL DEFAULT '',
  profile_kind TEXT NOT NULL DEFAULT '',
  is_suspected_bot INTEGER NOT NULL DEFAULT 0,
  is_blocked INTEGER NOT NULL DEFAULT 0,
  reject_all INTEGER NOT NULL DEFAULT 0,
  frozen_group INTEGER NOT NULL DEFAULT 0,
  rating TEXT NOT NULL DEFAULT '',
  total_ev REAL,
  reg_date TEXT,
  currency TEXT,
  store TEXT,
  source TEXT NOT NULL,
  raw_sha256 TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gslive_roster_bot_agent
  ON gslive_player_risk_roster (is_suspected_bot, agent);

CREATE INDEX IF NOT EXISTS idx_gslive_roster_gslive_uid
  ON gslive_player_risk_roster (gslive_user_id);

CREATE TABLE IF NOT EXISTS gslive_bot_window_activity (
  partner_user_id TEXT NOT NULL,
  from_epoch_sec INTEGER NOT NULL,
  to_epoch_sec INTEGER NOT NULL,
  partner_id INTEGER NOT NULL DEFAULT 118,
  gslive_user_id TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT '',
  is_suspected_bot INTEGER NOT NULL DEFAULT 1,
  wager_count INTEGER NOT NULL DEFAULT 0,
  leg_count INTEGER NOT NULL DEFAULT 0,
  bet_usd REAL NOT NULL DEFAULT 0,
  risk_usd REAL NOT NULL DEFAULT 0,
  to_win_usd REAL NOT NULL DEFAULT 0,
  profit_usd REAL NOT NULL DEFAULT 0,
  premium_usd REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'users_report_bots',
  raw_sha256 TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (partner_user_id, from_epoch_sec, to_epoch_sec, partner_id)
);

CREATE INDEX IF NOT EXISTS idx_gslive_bot_activity_window
  ON gslive_bot_window_activity (to_epoch_sec DESC, partner_user_id);

CREATE INDEX IF NOT EXISTS idx_gslive_bot_activity_agent
  ON gslive_bot_window_activity (agent);
`;

export interface BotRosterUpsertSummary {
  readonly runId: string;
  readonly source: "users_list";
  readonly upsertedRows: number;
  readonly suspectedBotCount: number;
  readonly totalDirectoryCount: number;
  readonly rawSha256: string;
}

export interface BotDetailUpsertSummary {
  readonly runId: string;
  readonly source: "user_detail";
  readonly partnerUserId: string;
  readonly isSuspectedBot: boolean;
  readonly rawSha256: string;
}

export interface BotWindowUpsertSummary {
  readonly runId: string;
  readonly source: "users_report_bots";
  readonly upsertedRows: number;
  readonly fromEpochSec: number;
  readonly toEpochSec: number;
  readonly rawSha256: string;
}

export interface SuspectedBotJoinedView {
  readonly partnerUserId: string;
  readonly gsliveUserId: string;
  readonly agent: string;
  readonly groupName: string;
  readonly profileKind: string;
  readonly isSuspectedBot: boolean;
  readonly isBlocked: boolean;
  readonly rejectAll: boolean;
  readonly frozenGroup: boolean;
  readonly rating: string;
  readonly totalEv: number | null;
  readonly regDate: string | null;
  readonly store: string | null;
  readonly latestWagerCount: number | null;
  readonly latestRiskUsd: number | null;
  readonly latestProfitUsd: number | null;
  readonly latestWindowFrom: number | null;
  readonly latestWindowTo: number | null;
  readonly rosterUpdatedAt: string;
}

function normalizePartnerKey(value: string): string {
  return value
    .trim()
    .replace(/^player_/i, "")
    .toUpperCase();
}

function deterministicRunId(
  parts: readonly (string | number | null)[],
): string {
  const payload = parts
    .map((part) => (part === null ? "" : String(part)))
    .join("|");
  return Bun.randomUUIDv5(payload, GSLIVE_BOT_RUN_NAMESPACE);
}

/** Idempotently create the GSLive bot roster, activity, and run-provenance tables. */
export function ensureGsliveBotStoreSchema(db: Database): void {
  db.exec(GSLIVE_BOT_STORE_DDL);
}

/**
 * Upsert a `GET /manager-tools/usersList/` pull into `gslive_player_risk_roster`.
 *
 * Defaults to storing suspected bots only (`suspectedBotsOnly: true`) to keep local SQLite lean,
 * or pass `{ suspectedBotsOnly: false }` to mirror all 30k+ directory rows. Preserves `rating`,
 * `total_ev`, and `frozen_group` enriched via `fetchGsliveUser()`.
 */
export function upsertGsliveUsersListRoster(
  db: Database,
  result: GsliveUsersListResult,
  options: {
    readonly suspectedBotsOnly?: boolean;
    readonly nowIso?: string;
  } = {},
): BotRosterUpsertSummary {
  ensureGsliveBotStoreSchema(db);
  const suspectedBotsOnly = options.suspectedBotsOnly ?? true;
  const rowsToWrite = suspectedBotsOnly ? result.suspectedBots : result.rows;
  const nowIso = options.nowIso ?? new Date().toISOString();
  const runId = deterministicRunId([
    "users_list",
    result.rawSha256,
    suspectedBotsOnly ? "bots_only" : "full",
  ]);

  const insertRun = db.query(`
    INSERT INTO gslive_bot_ingest_runs (
      run_id, source, url, raw_sha256, from_epoch_sec, to_epoch_sec, partner_id,
      total_directory_count, row_count, session_source, captured_at, ingested_at
    ) VALUES (?, 'users_list', ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      row_count = excluded.row_count,
      ingested_at = excluded.ingested_at
  `);

  const upsertRow = db.query(`
    INSERT INTO gslive_player_risk_roster (
      partner_user_id, gslive_user_id, username, agent, group_name, group_id,
      profile_kind, is_suspected_bot, is_blocked, reject_all, frozen_group,
      rating, total_ev, reg_date, currency, store, source, raw_sha256,
      first_seen_at, last_seen_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', NULL, ?, ?, ?, 'users_list', ?, ?, ?, ?)
    ON CONFLICT(partner_user_id) DO UPDATE SET
      gslive_user_id = CASE WHEN excluded.gslive_user_id <> '' THEN excluded.gslive_user_id ELSE gslive_player_risk_roster.gslive_user_id END,
      username = CASE WHEN excluded.username <> '' THEN excluded.username ELSE gslive_player_risk_roster.username END,
      agent = excluded.agent,
      group_name = excluded.group_name,
      group_id = excluded.group_id,
      profile_kind = excluded.profile_kind,
      is_suspected_bot = excluded.is_suspected_bot,
      is_blocked = excluded.is_blocked,
      reject_all = excluded.reject_all,
      reg_date = COALESCE(excluded.reg_date, gslive_player_risk_roster.reg_date),
      currency = COALESCE(excluded.currency, gslive_player_risk_roster.currency),
      store = COALESCE(excluded.store, gslive_player_risk_roster.store),
      source = 'users_list',
      raw_sha256 = excluded.raw_sha256,
      last_seen_at = excluded.last_seen_at,
      updated_at = excluded.updated_at
  `);

  const clearClearedBots = db.query(`
    UPDATE gslive_player_risk_roster
    SET is_suspected_bot = 0, updated_at = ?
    WHERE is_suspected_bot = 1 AND raw_sha256 <> ?
  `);

  const tx = db.transaction(() => {
    insertRun.run(
      runId,
      result.url,
      result.rawSha256,
      result.totalCount,
      rowsToWrite.length,
      result.sessionSource,
      result.capturedAt,
      nowIso,
    );
    for (const row of rowsToWrite) {
      const key = normalizePartnerKey(row.partnerUserId || row.username);
      if (key === "") continue;
      upsertRow.run(
        key,
        row.id,
        row.username,
        row.agent,
        row.groupName,
        row.groupId,
        row.kind,
        row.isSuspectedBot ? 1 : 0,
        row.isBlocked ? 1 : 0,
        row.rejectAll ? 1 : 0,
        row.regDate,
        row.currency,
        row.store,
        result.rawSha256,
        result.capturedAt,
        result.capturedAt,
        nowIso,
      );
    }
    // When ingesting a complete unfiltered usersList directory, reconcile any previously flagged
    // accounts that GSLive has since cleared (`notSuspectedBot`) so no stale bot flags linger.
    if (result.totalCount > 0 && !result.url.includes("Names=")) {
      clearClearedBots.run(nowIso, result.rawSha256);
    }
  });
  tx();

  return {
    runId,
    source: "users_list",
    upsertedRows: rowsToWrite.length,
    suspectedBotCount: result.suspectedBotCount,
    totalDirectoryCount: result.totalCount,
    rawSha256: result.rawSha256,
  };
}

/**
 * Enrich one account in `gslive_player_risk_roster` from `fetchGsliveUser()` (`users/`),
 * preserving directory-only fields (`agent`, `store`, `currency`, `reject_all`).
 */
export function upsertGsliveUserDetail(
  db: Database,
  detail: GsliveUserDetail,
  options: { readonly nowIso?: string } = {},
): BotDetailUpsertSummary {
  ensureGsliveBotStoreSchema(db);
  const nowIso = options.nowIso ?? new Date().toISOString();
  const key = normalizePartnerKey(detail.partnerUserId || detail.username);
  const runId = deterministicRunId(["user_detail", detail.rawSha256, key]);

  const insertRun = db.query(`
    INSERT INTO gslive_bot_ingest_runs (
      run_id, source, url, raw_sha256, from_epoch_sec, to_epoch_sec, partner_id,
      total_directory_count, row_count, session_source, captured_at, ingested_at
    ) VALUES (?, 'user_detail', ?, ?, NULL, NULL, NULL, NULL, 1, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET ingested_at = excluded.ingested_at
  `);

  const upsertRow = db.query(`
    INSERT INTO gslive_player_risk_roster (
      partner_user_id, gslive_user_id, username, agent, group_name, group_id,
      profile_kind, is_suspected_bot, is_blocked, reject_all, frozen_group,
      rating, total_ev, reg_date, currency, store, source, raw_sha256,
      first_seen_at, last_seen_at, updated_at
    ) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, NULL, NULL, 'user_detail', ?, ?, ?, ?)
    ON CONFLICT(partner_user_id) DO UPDATE SET
      gslive_user_id = CASE WHEN excluded.gslive_user_id <> '' THEN excluded.gslive_user_id ELSE gslive_player_risk_roster.gslive_user_id END,
      username = CASE WHEN excluded.username <> '' THEN excluded.username ELSE gslive_player_risk_roster.username END,
      group_name = CASE WHEN excluded.group_name <> '' THEN excluded.group_name ELSE gslive_player_risk_roster.group_name END,
      group_id = CASE WHEN excluded.group_id <> '' THEN excluded.group_id ELSE gslive_player_risk_roster.group_id END,
      profile_kind = CASE WHEN excluded.profile_kind <> '' THEN excluded.profile_kind ELSE gslive_player_risk_roster.profile_kind END,
      is_suspected_bot = excluded.is_suspected_bot,
      is_blocked = excluded.is_blocked,
      frozen_group = excluded.frozen_group,
      rating = excluded.rating,
      total_ev = excluded.total_ev,
      reg_date = COALESCE(excluded.reg_date, gslive_player_risk_roster.reg_date),
      last_seen_at = excluded.last_seen_at,
      updated_at = excluded.updated_at
  `);

  const tx = db.transaction(() => {
    insertRun.run(
      runId,
      detail.url,
      detail.rawSha256,
      detail.sessionSource,
      detail.capturedAt,
      nowIso,
    );
    upsertRow.run(
      key,
      detail.id,
      detail.username,
      detail.assignedProfileName ?? "",
      detail.sportGroup,
      detail.assignedProfileKind ?? "",
      detail.isSuspectedBot ? 1 : 0,
      detail.isBlocked ? 1 : 0,
      detail.frozenGroup ? 1 : 0,
      detail.rating,
      detail.totalEv,
      detail.regDate,
      detail.rawSha256,
      detail.capturedAt,
      detail.capturedAt,
      nowIso,
    );
  });
  tx();

  return {
    runId,
    source: "user_detail",
    partnerUserId: key,
    isSuspectedBot: detail.isSuspectedBot,
    rawSha256: detail.rawSha256,
  };
}

/**
 * Upsert a windowed `fetchSuspectedBotsReport()` pull into `gslive_bot_window_activity`
 * and record its provenance in `gslive_bot_ingest_runs`.
 */
export function upsertSuspectedBotsActivity(
  db: Database,
  report: SuspectedBotsReportResult,
  options: { readonly nowIso?: string } = {},
): BotWindowUpsertSummary {
  ensureGsliveBotStoreSchema(db);
  const nowIso = options.nowIso ?? new Date().toISOString();
  const runId = deterministicRunId([
    "users_report_bots",
    report.rawSha256,
    report.fromEpochSec,
    report.toEpochSec,
    report.partnerId,
  ]);

  const insertRun = db.query(`
    INSERT INTO gslive_bot_ingest_runs (
      run_id, source, url, raw_sha256, from_epoch_sec, to_epoch_sec, partner_id,
      total_directory_count, row_count, session_source, captured_at, ingested_at
    ) VALUES (?, 'users_report_bots', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      row_count = excluded.row_count,
      ingested_at = excluded.ingested_at
  `);

  const upsertActivity = db.query(`
    INSERT INTO gslive_bot_window_activity (
      partner_user_id, from_epoch_sec, to_epoch_sec, partner_id,
      gslive_user_id, agent, group_name, is_suspected_bot,
      wager_count, leg_count, bet_usd, risk_usd, to_win_usd, profit_usd, premium_usd,
      source, raw_sha256, captured_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'users_report_bots', ?, ?, ?)
    ON CONFLICT(partner_user_id, from_epoch_sec, to_epoch_sec, partner_id) DO UPDATE SET
      gslive_user_id = excluded.gslive_user_id,
      agent = excluded.agent,
      group_name = excluded.group_name,
      wager_count = excluded.wager_count,
      leg_count = excluded.leg_count,
      bet_usd = excluded.bet_usd,
      risk_usd = excluded.risk_usd,
      to_win_usd = excluded.to_win_usd,
      profit_usd = excluded.profit_usd,
      premium_usd = excluded.premium_usd,
      raw_sha256 = excluded.raw_sha256,
      captured_at = excluded.captured_at,
      updated_at = excluded.updated_at
  `);

  const tx = db.transaction(() => {
    insertRun.run(
      runId,
      report.url,
      report.rawSha256,
      report.fromEpochSec,
      report.toEpochSec,
      report.partnerId,
      report.rows.length,
      report.sessionSource,
      report.capturedAt,
      nowIso,
    );
    for (const row of report.rows) {
      const key = normalizePartnerKey(row.partnerUserId || row.userId);
      if (key === "") continue;
      upsertActivity.run(
        key,
        row.fromEpochSec,
        row.toEpochSec,
        row.partnerId,
        row.userId,
        row.agent,
        row.groupName,
        row.wagerCount,
        row.legCount,
        row.betUsd,
        row.riskUsd,
        row.toWinUsd,
        row.profitUsd,
        row.premiumUsd,
        report.rawSha256,
        row.capturedAt,
        nowIso,
      );
    }
  });
  tx();

  return {
    runId,
    source: "users_report_bots",
    upsertedRows: report.rows.length,
    fromEpochSec: report.fromEpochSec,
    toEpochSec: report.toEpochSec,
    rawSha256: report.rawSha256,
  };
}

/** Query the authoritative suspected-bot roster joined to each player's latest activity window. */
export function querySuspectedBotsJoined(
  db: Database,
): readonly SuspectedBotJoinedView[] {
  ensureGsliveBotStoreSchema(db);
  const rows = db
    .query(
      `
      SELECT
        r.partner_user_id,
        r.gslive_user_id,
        r.agent,
        r.group_name,
        r.profile_kind,
        r.is_suspected_bot,
        r.is_blocked,
        r.reject_all,
        r.frozen_group,
        r.rating,
        r.total_ev,
        r.reg_date,
        r.store,
        r.updated_at AS roster_updated_at,
        a.wager_count AS latest_wager_count,
        a.risk_usd AS latest_risk_usd,
        a.profit_usd AS latest_profit_usd,
        a.from_epoch_sec AS latest_window_from,
        a.to_epoch_sec AS latest_window_to
      FROM gslive_player_risk_roster r
      LEFT JOIN gslive_bot_window_activity a
        ON a.partner_user_id = r.partner_user_id
       AND a.rowid = (
         SELECT a2.rowid
         FROM gslive_bot_window_activity a2
         WHERE a2.partner_user_id = r.partner_user_id
         ORDER BY a2.to_epoch_sec DESC, (a2.to_epoch_sec - a2.from_epoch_sec) ASC
         LIMIT 1
       )
      WHERE r.is_suspected_bot = 1
      ORDER BY COALESCE(a.risk_usd, -1) DESC, r.partner_user_id ASC
    `,
    )
    .all() as Record<string, unknown>[];

  return rows.map((row) => ({
    partnerUserId: String(row["partner_user_id"] ?? ""),
    gsliveUserId: String(row["gslive_user_id"] ?? ""),
    agent: String(row["agent"] ?? ""),
    groupName: String(row["group_name"] ?? ""),
    profileKind: String(row["profile_kind"] ?? ""),
    isSuspectedBot: Number(row["is_suspected_bot"] ?? 0) === 1,
    isBlocked: Number(row["is_blocked"] ?? 0) === 1,
    rejectAll: Number(row["reject_all"] ?? 0) === 1,
    frozenGroup: Number(row["frozen_group"] ?? 0) === 1,
    rating: String(row["rating"] ?? ""),
    totalEv:
      typeof row["total_ev"] === "number" ? (row["total_ev"] as number) : null,
    regDate:
      typeof row["reg_date"] === "string" ? (row["reg_date"] as string) : null,
    store: typeof row["store"] === "string" ? (row["store"] as string) : null,
    latestWagerCount:
      typeof row["latest_wager_count"] === "number"
        ? (row["latest_wager_count"] as number)
        : null,
    latestRiskUsd:
      typeof row["latest_risk_usd"] === "number"
        ? (row["latest_risk_usd"] as number)
        : null,
    latestProfitUsd:
      typeof row["latest_profit_usd"] === "number"
        ? (row["latest_profit_usd"] as number)
        : null,
    latestWindowFrom:
      typeof row["latest_window_from"] === "number"
        ? (row["latest_window_from"] as number)
        : null,
    latestWindowTo:
      typeof row["latest_window_to"] === "number"
        ? (row["latest_window_to"] as number)
        : null,
    rosterUpdatedAt: String(row["roster_updated_at"] ?? ""),
  }));
}
