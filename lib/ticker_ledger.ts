/**
 * @file ticker_ledger.ts
 * @description SQLite ledger for Telegram forum topics + write-ahead create ops,
 * dedupe seen-set, and ingestion meta (offset/watermark). bun:sqlite, WAL.
 *
 * Why a ledger: the Bot API has no list-topics method and a bot receives no
 * `forum_topic_created` echo for its own creates, so the `message_thread_id`
 * from a create response is the only record of a bot-created topic.
 * `createForumTopic` has no idempotency key: a timeout is unknowable, so the
 * op lands in `uncertain` and only a human `reconcile` (supplying the thread
 * id from the Telegram UI) may confirm it. Retrying a create blindly can
 * mint duplicate topics that cannot be enumerated or merged.
 *
 * Single-writer assumption is NOT made: the daemon and the management CLI
 * (telegram:ticker:ctl) can both call ensure; BEGIN IMMEDIATE + the
 * UNIQUE(chat_id, slug) constraint serialize claims.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { Database } from "bun:sqlite";

import { isValidTopicSlug, validateTopicDisplayName } from "./ticker_rules.ts";

export interface TopicRow {
  readonly chatId: string;
  readonly threadId: number;
  readonly slug: string;
  readonly name: string | null;
  readonly iconColor: number | null;
  readonly iconCustomEmojiId: string | null;
  readonly isClosed: boolean;
  readonly isGeneral: boolean;
  readonly createdBy: string | null;
  readonly source: "api" | "update" | "message" | "manual";
  readonly confidence: "confirmed" | "observed";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly deletedAt: number | null;
}

export type TopicOpState = "pending" | "confirmed" | "failed" | "uncertain";

export type TicketState =
  | "seen"
  | "baselined"
  | "alerted"
  | "send_failed"
  | "poisoned"
  | "confirmed"
  | "expired";

export interface TicketRow {
  readonly rowKey: string;
  readonly wagerNumber: string;
  readonly login: string;
  readonly state: TicketState | string;
  readonly routeKey: string | null;
  readonly destChatId: string | null;
  readonly destThreadId: number | null;
  readonly messageId: number | null;
  readonly family: string | null;
  readonly subtype: string | null;
  readonly sport: string | null;
  readonly leagues: string | null;
  /** Canonical period label frozen at alert time ("Game", "1H", …); null when unrecorded. */
  readonly period: string | null;
  /** Display structure ("single"/"parlay"/"teaser"/"if-bet"/"round-robin"); null when unrecorded. */
  readonly structure: string | null;
  /** Display market ("prop"/"spread"/"total"/"moneyline"/"team-total"); null for multi-leg/unrecorded. */
  readonly market: string | null;
  readonly amountCents: number | null;
  readonly decision: string | null;
  readonly decisionSource: string | null;
  readonly decidedByUserId: number | null;
  readonly reminderCount: number;
  readonly sendFailures: number;
  readonly firstSeenAt: number;
  readonly alertedAt: number | null;
  readonly lastReminderAt: number | null;
  readonly confirmedAt: number | null;
  /** Last poll drain that contained this row on the tape; null until observed live. */
  readonly lastSeenAt: number | null;
  readonly updatedAt: number;
}

interface TicketPatch {
  readonly rowKey: string;
  readonly wagerNumber?: string | undefined;
  readonly login?: string | undefined;
  readonly nowMs: number;
  readonly state?: TicketState | undefined;
  readonly routeKey?: string | null | undefined;
  readonly destChatId?: string | null | undefined;
  readonly destThreadId?: number | null | undefined;
  readonly messageId?: number | null | undefined;
  readonly family?: string | null | undefined;
  readonly subtype?: string | null | undefined;
  readonly sport?: string | null | undefined;
  readonly leagues?: string | null | undefined;
  readonly period?: string | null | undefined;
  readonly structure?: string | null | undefined;
  readonly market?: string | null | undefined;
  readonly amountCents?: number | null | undefined;
  readonly decision?: string | null | undefined;
  readonly decisionSource?: string | null | undefined;
  readonly decidedByUserId?: number | null | undefined;
  readonly reminderCount?: number | undefined;
  readonly sendFailures?: number | undefined;
  readonly incrementSendFailures?: boolean | undefined;
  readonly alertedAt?: number | null | undefined;
  readonly lastReminderAt?: number | null | undefined;
  readonly confirmedAt?: number | null | undefined;
  readonly lastSeenAt?: number | null | undefined;
}

function toTicket(r: Raw): TicketRow {
  return {
    rowKey: String(r.row_key),
    wagerNumber: String(r.wager_number),
    login: String(r.login),
    state: String(r.state),
    routeKey: str(r.route_key),
    destChatId: str(r.dest_chat_id),
    destThreadId: num(r.dest_thread_id),
    messageId: num(r.message_id),
    family: str(r.family),
    subtype: str(r.subtype),
    sport: str(r.sport),
    leagues: str(r.leagues),
    period: str(r.period),
    structure: str(r.structure),
    market: str(r.market),
    amountCents: num(r.amount_cents),
    decision: str(r.decision),
    decisionSource: str(r.decision_source),
    decidedByUserId: num(r.decided_by_user_id),
    reminderCount: Number(r.reminder_count ?? 0),
    sendFailures: Number(r.send_failures ?? 0),
    firstSeenAt: Number(r.first_seen_at ?? 0),
    alertedAt: num(r.alerted_at),
    lastReminderAt: num(r.last_reminder_at),
    confirmedAt: num(r.confirmed_at),
    lastSeenAt: num(r.last_seen_at),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

export interface TopicOpRow {
  readonly opId: string;
  readonly chatId: string;
  readonly slug: string;
  readonly kind: string;
  readonly state: TopicOpState;
  readonly attempt: number;
  readonly leaseUntil: number | null;
  readonly createdAt: number;
  readonly confirmedAt: number | null;
  readonly lastError: string | null;
}

export type BeginEnsureResult =
  | { readonly state: "exists"; readonly topic: TopicRow }
  | { readonly state: "claimed"; readonly opId: string }
  | { readonly state: "pending"; readonly opId: string }
  | { readonly state: "uncertain"; readonly opId: string }
  | { readonly state: "tombstoned" };

export type CreateTopicOutcome =
  | { readonly ok: true; readonly threadId: number }
  | {
      readonly ok: false;
      readonly httpStatus?: number;
      readonly description?: string;
    };

export type EnsureResult =
  | { readonly status: "exists" | "confirmed"; readonly topic: TopicRow }
  | { readonly status: "pending" | "uncertain"; readonly opId: string }
  | {
      readonly status: "failed";
      readonly opId: string;
      readonly errorClass: string;
      readonly description: string;
    }
  | { readonly status: "tombstoned" };

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : null;
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

function toTopic(r: Raw): TopicRow {
  return {
    chatId: String(r.chat_id),
    threadId: Number(r.thread_id),
    slug: String(r.slug),
    name: str(r.name),
    iconColor: num(r.icon_color),
    iconCustomEmojiId: str(r.icon_custom_emoji_id),
    isClosed: Number(r.is_closed ?? 0) === 1,
    isGeneral: Number(r.is_general ?? 0) === 1,
    createdBy: str(r.created_by),
    source: (r.source as TopicRow["source"]) ?? "manual",
    confidence: (r.confidence as TopicRow["confidence"]) ?? "observed",
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
    deletedAt: num(r.deleted_at),
  };
}

function toOp(r: Raw): TopicOpRow {
  return {
    opId: String(r.op_id),
    chatId: String(r.chat_id),
    slug: String(r.slug),
    kind: String(r.kind),
    state: r.state as TopicOpState,
    attempt: Number(r.attempt ?? 1),
    leaseUntil: num(r.lease_until),
    createdAt: Number(r.created_at ?? 0),
    confirmedAt: num(r.confirmed_at),
    lastError: str(r.last_error),
  };
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS topics (
  chat_id TEXT NOT NULL,
  thread_id INTEGER NOT NULL,
  slug TEXT NOT NULL,
  name TEXT,
  icon_color INTEGER,
  icon_custom_emoji_id TEXT,
  is_closed INTEGER NOT NULL DEFAULT 0,
  is_general INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  source TEXT NOT NULL,
  confidence TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (chat_id, thread_id),
  UNIQUE (chat_id, slug)
);
CREATE TABLE IF NOT EXISTS topic_ops (
  op_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  kind TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  lease_until INTEGER,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  last_error TEXT,
  api_result TEXT
);
CREATE INDEX IF NOT EXISTS idx_topic_ops_slug ON topic_ops(chat_id, slug, kind, state);
CREATE TABLE IF NOT EXISTS topic_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  thread_id INTEGER,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  source TEXT NOT NULL,
  update_id INTEGER,
  received_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tickets (
  row_key TEXT PRIMARY KEY,
  wager_number TEXT NOT NULL,
  login TEXT NOT NULL,
  state TEXT NOT NULL,
  route_key TEXT,
  dest_chat_id TEXT,
  dest_thread_id INTEGER,
  message_id INTEGER,
  family TEXT,
  subtype TEXT,
  sport TEXT,
  leagues TEXT,
  period TEXT,
  structure TEXT,
  market TEXT,
  amount_cents INTEGER,
  decision TEXT,
  decision_source TEXT,
  decided_by_user_id INTEGER,
  reminder_count INTEGER NOT NULL DEFAULT 0,
  send_failures INTEGER NOT NULL DEFAULT 0,
  first_seen_at INTEGER NOT NULL,
  alerted_at INTEGER,
  last_reminder_at INTEGER,
  confirmed_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_wager ON tickets(wager_number);
CREATE INDEX IF NOT EXISTS idx_tickets_state ON tickets(state);
CREATE TABLE IF NOT EXISTS dedupe_seen (
  row_key TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);`;

export class TickerLedger {
  readonly #db: Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.#db = new Database(path, { create: true });
    this.#db.exec(SCHEMA);
    // Migrations for DBs created before last_seen_at / period existed.
    const cols = this.#db.query("PRAGMA table_info(tickets)").all() as Array<
      Record<string, unknown>
    >;
    if (!cols.some((c) => c.name === "last_seen_at")) {
      this.#db.exec("ALTER TABLE tickets ADD COLUMN last_seen_at INTEGER");
    }
    if (!cols.some((c) => c.name === "period")) {
      this.#db.exec("ALTER TABLE tickets ADD COLUMN period TEXT");
    }
    if (!cols.some((c) => c.name === "structure")) {
      this.#db.exec("ALTER TABLE tickets ADD COLUMN structure TEXT");
    }
    if (!cols.some((c) => c.name === "market")) {
      this.#db.exec("ALTER TABLE tickets ADD COLUMN market TEXT");
    }
  }

  close(): void {
    this.#db.close();
  }

  /** Consistent single-file snapshot (sqlite serialize, WAL-safe) for backup. */
  snapshotTo(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, this.#db.serialize());
  }

  // ---- topics ------------------------------------------------------------
  getTopicBySlug(chatId: string, slug: string): TopicRow | null {
    const r = this.#db
      .query("SELECT * FROM topics WHERE chat_id = ? AND slug = ?")
      .get(chatId, slug) as Raw | null;
    return r === null || r === undefined ? null : toTopic(r);
  }

  getTopicByThread(chatId: string, threadId: number): TopicRow | null {
    const r = this.#db
      .query("SELECT * FROM topics WHERE chat_id = ? AND thread_id = ?")
      .get(chatId, threadId) as Raw | null;
    return r === null || r === undefined ? null : toTopic(r);
  }

  listTopics(chatId: string): TopicRow[] {
    const rows = this.#db
      .query(
        "SELECT * FROM topics WHERE chat_id = ? AND deleted_at IS NULL ORDER BY thread_id",
      )
      .all(chatId) as Raw[];
    return rows.map(toTopic);
  }

  /** Insert a topic learned from an update/message/manual seed. No-op if slug or thread already known. */
  observeTopic(input: {
    readonly chatId: string;
    readonly threadId: number;
    readonly slug?: string;
    readonly name?: string | null;
    readonly iconColor?: number | null;
    readonly iconCustomEmojiId?: string | null;
    readonly isGeneral?: boolean;
    readonly createdBy?: string | null;
    readonly source: TopicRow["source"];
    readonly confidence: TopicRow["confidence"];
    readonly nowMs: number;
  }): TopicRow | null {
    const slug = input.isGeneral
      ? "general"
      : (input.slug ?? `thread-${input.threadId}`);
    const existing =
      this.getTopicBySlug(input.chatId, slug) ??
      this.getTopicByThread(input.chatId, input.threadId);
    if (existing !== null) return existing;
    this.#db
      .query(
        `INSERT INTO topics (chat_id, thread_id, slug, name, icon_color, icon_custom_emoji_id,
         is_closed, is_general, created_by, source, confidence, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        input.chatId,
        input.threadId,
        slug,
        input.name ?? null,
        input.iconColor ?? null,
        input.iconCustomEmojiId ?? null,
        input.isGeneral ? 1 : 0,
        input.createdBy ?? null,
        input.source,
        input.confidence,
        input.nowMs,
        input.nowMs,
      );
    return this.getTopicBySlug(input.chatId, slug);
  }

  applyTopicEdited(
    chatId: string,
    threadId: number,
    name: string | null,
    iconCustomEmojiId: string | null | undefined,
    nowMs: number,
  ): void {
    const topic = this.getTopicByThread(chatId, threadId);
    if (topic === null || topic.deletedAt !== null) return;
    this.#db
      .query(
        "UPDATE topics SET name = ?, icon_custom_emoji_id = ?, updated_at = ? WHERE chat_id = ? AND thread_id = ?",
      )
      .run(
        name ?? topic.name,
        iconCustomEmojiId === undefined
          ? topic.iconCustomEmojiId
          : iconCustomEmojiId,
        nowMs,
        chatId,
        threadId,
      );
  }

  applyTopicClosed(
    chatId: string,
    threadId: number,
    closed: boolean,
    nowMs: number,
  ): void {
    this.#db
      .query(
        "UPDATE topics SET is_closed = ?, updated_at = ? WHERE chat_id = ? AND thread_id = ?",
      )
      .run(closed ? 1 : 0, nowMs, chatId, threadId);
  }

  markTopicDeleted(chatId: string, threadId: number, nowMs: number): void {
    this.#db
      .query(
        "UPDATE topics SET deleted_at = ?, updated_at = ? WHERE chat_id = ? AND thread_id = ?",
      )
      .run(nowMs, nowMs, chatId, threadId);
  }

  // ---- write-ahead ensure --------------------------------------------------
  beginEnsure(
    chatId: string,
    slug: string,
    requestHash: string,
    nowMs: number,
    allowRecreate = false,
  ): BeginEnsureResult {
    const db = this.#db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const topic = this.getTopicBySlug(chatId, slug);
      if (topic !== null && topic.deletedAt === null) {
        db.exec("COMMIT");
        return { state: "exists", topic };
      }
      if (topic !== null && topic.deletedAt !== null && !allowRecreate) {
        db.exec("COMMIT");
        return { state: "tombstoned" };
      }
      const open = db
        .query(
          "SELECT * FROM topic_ops WHERE chat_id = ? AND slug = ? AND kind = 'create' AND state IN ('pending','uncertain') ORDER BY created_at DESC LIMIT 1",
        )
        .get(chatId, slug) as Raw | null;
      if (open !== null && open !== undefined) {
        db.exec("COMMIT");
        const op = toOp(open);
        return op.state === "uncertain"
          ? { state: "uncertain", opId: op.opId }
          : { state: "pending", opId: op.opId };
      }
      const opId = crypto.randomUUID();
      db.query(
        `INSERT INTO topic_ops (op_id, chat_id, slug, kind, request_hash, state, attempt, lease_until, created_at, confirmed_at, last_error, api_result)
         VALUES (?, ?, ?, 'create', ?, 'pending', 1, ?, ?, NULL, NULL, NULL)`,
      ).run(opId, chatId, slug, requestHash, nowMs + 120_000, nowMs);
      db.exec("COMMIT");
      return { state: "claimed", opId };
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already committed */
      }
      throw e;
    }
  }

  confirmEnsure(
    opId: string,
    input: {
      readonly threadId: number;
      readonly name: string | null;
      readonly iconColor: number | null;
      readonly nowMs: number;
    },
  ): TopicRow {
    const db = this.#db;
    const op = this.#requireOp(opId);
    db.exec("BEGIN IMMEDIATE");
    try {
      const existingBySlug = this.getTopicBySlug(op.chatId, op.slug);
      if (existingBySlug !== null && existingBySlug.deletedAt === null) {
        db.query(
          "UPDATE topic_ops SET state = 'confirmed', confirmed_at = ?, lease_until = NULL, api_result = ? WHERE op_id = ?",
        ).run(
          input.nowMs,
          `thread=${input.threadId} (slug already existed)`,
          opId,
        );
        db.exec("COMMIT");
        return existingBySlug;
      }
      if (existingBySlug !== null) {
        db.query(
          `UPDATE topics SET thread_id = ?, name = ?, icon_color = ?, is_closed = 0, source = 'api',
             confidence = 'confirmed', created_by = 'bot', updated_at = ?, deleted_at = NULL
           WHERE chat_id = ? AND slug = ?`,
        ).run(
          input.threadId,
          input.name,
          input.iconColor,
          input.nowMs,
          op.chatId,
          op.slug,
        );
      } else {
        db.query(
          `INSERT INTO topics (chat_id, thread_id, slug, name, icon_color, icon_custom_emoji_id,
             is_closed, is_general, created_by, source, confidence, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, NULL, 0, 0, 'bot', 'api', 'confirmed', ?, ?, NULL)`,
        ).run(
          op.chatId,
          input.threadId,
          op.slug,
          input.name,
          input.iconColor,
          input.nowMs,
          input.nowMs,
        );
      }
      db.query(
        "UPDATE topic_ops SET state = 'confirmed', confirmed_at = ?, lease_until = NULL, api_result = ? WHERE op_id = ?",
      ).run(input.nowMs, `thread=${input.threadId}`, opId);
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }
    const topic = this.getTopicBySlug(op.chatId, op.slug);
    if (topic === null) throw new Error(`ledger confirm failed for op ${opId}`);
    return topic;
  }

  failEnsure(opId: string, errorClass: string, description: string): void {
    this.#db
      .query(
        "UPDATE topic_ops SET state = 'failed', lease_until = NULL, last_error = ? WHERE op_id = ?",
      )
      .run(`${errorClass}: ${description}`, opId);
  }

  markUncertain(opId: string, error: string): void {
    this.#db
      .query(
        "UPDATE topic_ops SET state = 'uncertain', lease_until = NULL, last_error = ? WHERE op_id = ?",
      )
      .run(error, opId);
  }

  /** The ONLY exit from uncertain: a human supplies the thread id observed in the UI. */
  reconcile(
    opId: string,
    threadId: number,
    name: string | null,
    iconColor: number | null,
    nowMs: number,
  ): TopicRow {
    const op = this.#requireOp(opId);
    if (op.state !== "uncertain" && op.state !== "pending") {
      throw new Error(`cannot reconcile op in state ${op.state}`);
    }
    return this.confirmEnsure(opId, { threadId, name, iconColor, nowMs });
  }

  getOp(opId: string): TopicOpRow | null {
    const r = this.#db
      .query("SELECT * FROM topic_ops WHERE op_id = ?")
      .get(opId) as Raw | null;
    return r === null || r === undefined ? null : toOp(r);
  }

  #requireOp(opId: string): TopicOpRow {
    const op = this.getOp(opId);
    if (op === null) throw new Error(`unknown topic op ${opId}`);
    return op;
  }

  pendingCounts(): { pending: number; uncertain: number } {
    const row = this.#db
      .query(
        "SELECT SUM(state='pending') AS p, SUM(state='uncertain') AS u FROM topic_ops",
      )
      .get() as Raw;
    return { pending: Number(row.p ?? 0), uncertain: Number(row.u ?? 0) };
  }

  recordEvent(input: {
    readonly chatId: string;
    readonly threadId: number | null;
    readonly type: string;
    readonly payload: string;
    readonly source: string;
    readonly updateId: number | null;
    readonly nowMs: number;
  }): void {
    this.#db
      .query(
        "INSERT INTO topic_events (chat_id, thread_id, type, payload, source, update_id, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        input.chatId,
        input.threadId,
        input.type,
        input.payload,
        input.source,
        input.updateId,
        input.nowMs,
      );
  }

  // ---- per-ticket lifecycle state -------------------------------------------
  // One row per watchedRowKey: baselined → alerted → (reminded)* →
  // confirmed | send_failed → poisoned. Facts summary frozen at alert time.
  noteTicketBaselined(input: {
    readonly rowKey: string;
    readonly wagerNumber: string;
    readonly login: string;
    readonly nowMs: number;
  }): TicketRow {
    return this.#upsertTicket({ ...input, state: "baselined" });
  }

  noteTicketAlerted(input: {
    readonly rowKey: string;
    readonly wagerNumber: string;
    readonly login: string;
    readonly routeKey: string;
    readonly destChatId: string;
    readonly destThreadId: number | null;
    readonly messageId: number;
    readonly family: string | null;
    readonly subtype: string | null;
    readonly sport: string | null;
    readonly leagues: string | null;
    readonly period?: string | null | undefined;
    readonly structure?: string | null | undefined;
    readonly market?: string | null | undefined;
    readonly amountCents: number | null;
    readonly reminderCount?: number | undefined;
    readonly lastReminderAt?: number | null | undefined;
    readonly nowMs: number;
  }): TicketRow {
    return this.#upsertTicket({
      ...input,
      state: "alerted",
      alertedAt: input.nowMs,
      sendFailures: 0,
    });
  }

  /** Fill missing display facts (period/structure/market) on an existing
   * ticket (startup backfill for tickets alerted before they were recorded).
   * Each field fills only when currently null; never overwrites a value.
   * Returns true when at least one field was filled. */
  backfillTicketFacts(input: {
    readonly rowKey: string;
    readonly wagerNumber: string;
    readonly login: string;
    readonly period?: string | null | undefined;
    readonly structure?: string | null | undefined;
    readonly market?: string | null | undefined;
    readonly nowMs: number;
  }): boolean {
    const existing = this.getTicketByKey(input.rowKey);
    if (existing === null) return false;
    let period: string | undefined;
    let structure: string | undefined;
    let market: string | undefined;
    if (existing.period === null && input.period != null) period = input.period;
    if (existing.structure === null && input.structure != null) {
      structure = input.structure;
    }
    if (existing.market === null && input.market != null) market = input.market;
    const fills =
      period !== undefined || structure !== undefined || market !== undefined;
    if (fills) {
      this.#upsertTicket({
        rowKey: input.rowKey,
        wagerNumber: input.wagerNumber,
        login: input.login,
        nowMs: input.nowMs,
        period,
        structure,
        market,
      });
    }
    return fills;
  }

  noteTicketSendFailed(input: {
    readonly rowKey: string;
    readonly wagerNumber: string;
    readonly login: string;
    readonly nowMs: number;
  }): TicketRow {
    const existing = this.getTicketByKey(input.rowKey);
    return this.#upsertTicket({
      ...input,
      state: existing?.state === "confirmed" ? "confirmed" : "send_failed",
      incrementSendFailures: true,
    });
  }

  noteTicketPoisoned(input: {
    readonly rowKey: string;
    readonly wagerNumber: string;
    readonly login: string;
    readonly nowMs: number;
  }): TicketRow {
    return this.#upsertTicket({ ...input, state: "poisoned" });
  }

  noteTicketReminder(input: {
    readonly rowKey: string;
    readonly wagerNumber: string;
    readonly login: string;
    readonly reminderCount: number;
    readonly nowMs: number;
  }): TicketRow {
    return this.#upsertTicket({
      rowKey: input.rowKey,
      wagerNumber: input.wagerNumber,
      login: input.login,
      // A reminder implies the card was alerted; never downgrades confirmed
      // (upsert guard) and never leaves a legacy card at misleading "seen".
      state: "alerted",
      reminderCount: input.reminderCount,
      lastReminderAt: input.nowMs,
      nowMs: input.nowMs,
    });
  }

  /** Touch last_seen_at for a row observed on the current tape. Creates a
   * bare "seen" ticket on first observation; preserves any later state. */
  noteTicketSeen(input: {
    readonly rowKey: string;
    readonly wagerNumber: string;
    readonly login: string;
    readonly nowMs: number;
  }): TicketRow {
    return this.#upsertTicket({ ...input, lastSeenAt: input.nowMs });
  }

  /**
   * Expire tickets whose row stopped appearing on the tape (settled bets
   * leave the tape; last_seen_at stops advancing). Returns expired rows so
   * the caller can drop their open cards (stopping reminders).
   */
  expireStaleTickets(
    olderThanMs: number,
    nowMs: number,
  ): Array<{ rowKey: string; wagerNumber: string }> {
    const rows = this.#db
      .query(
        `UPDATE tickets SET state = 'expired', updated_at = ?
         WHERE state IN ('seen', 'baselined', 'alerted', 'send_failed')
           AND last_seen_at IS NOT NULL AND last_seen_at < ?
         RETURNING row_key, wager_number`,
      )
      .all(nowMs, olderThanMs) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      rowKey: String(r.row_key),
      wagerNumber: String(r.wager_number),
    }));
  }

  noteTicketConfirmed(input: {
    readonly rowKey: string;
    readonly wagerNumber: string;
    readonly login: string;
    readonly decision: string;
    readonly source: string;
    readonly decidedByUserId: number | null;
    readonly destChatId?: string | undefined;
    readonly destThreadId?: number | null | undefined;
    readonly nowMs: number;
  }): TicketRow {
    return this.#upsertTicket({
      rowKey: input.rowKey,
      wagerNumber: input.wagerNumber,
      login: input.login,
      state: "confirmed",
      decision: input.decision,
      decisionSource: input.source,
      decidedByUserId: input.decidedByUserId,
      destChatId: input.destChatId,
      destThreadId: input.destThreadId,
      confirmedAt: input.nowMs,
      nowMs: input.nowMs,
    });
  }

  getTicketByKey(rowKey: string): TicketRow | null {
    const r = this.#db
      .query("SELECT * FROM tickets WHERE row_key = ?")
      .get(rowKey) as Raw | null;
    return r === null || r === undefined ? null : toTicket(r);
  }

  getTicketsByWager(wagerNumber: string, limit = 10): TicketRow[] {
    return (
      this.#db
        .query(
          "SELECT * FROM tickets WHERE wager_number = ? ORDER BY updated_at DESC LIMIT ?",
        )
        .all(wagerNumber, limit) as Raw[]
    ).map(toTicket);
  }

  listTickets(state?: string, limit = 50): TicketRow[] {
    if (state !== undefined) {
      return (
        this.#db
          .query(
            "SELECT * FROM tickets WHERE state = ? ORDER BY updated_at DESC LIMIT ?",
          )
          .all(state, limit) as Raw[]
      ).map(toTicket);
    }
    return (
      this.#db
        .query("SELECT * FROM tickets ORDER BY updated_at DESC LIMIT ?")
        .all(limit) as Raw[]
    ).map(toTicket);
  }

  /** Deletes non-confirmed tickets older than the cutoff; confirmed audit rows are kept. */
  pruneTickets(olderThanMs: number): number {
    // Currency is tape presence (last_seen_at), not last mutation: a futures
    // ticket torn down by reminders alone must not be pruned while on tape.
    const cond =
      "state != 'confirmed' AND COALESCE(last_seen_at, updated_at) < ?";
    const before = this.#db
      .query(`SELECT COUNT(*) AS n FROM tickets WHERE ${cond}`)
      .get(olderThanMs) as Raw;
    this.#db.query(`DELETE FROM tickets WHERE ${cond}`).run(olderThanMs);
    return Number(before.n ?? 0);
  }

  #upsertTicket(patch: TicketPatch): TicketRow {
    const db = this.#db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getTicketByKey(patch.rowKey);
      const merged: TicketRow = {
        rowKey: patch.rowKey,
        wagerNumber: patch.wagerNumber ?? existing?.wagerNumber ?? "",
        login: patch.login ?? existing?.login ?? "",
        // A confirmed ticket never regresses (e.g. a late reminder upsert).
        state:
          existing?.state === "confirmed" && patch.state !== "confirmed"
            ? "confirmed"
            : (patch.state ?? existing?.state ?? "seen"),
        routeKey: patch.routeKey ?? existing?.routeKey ?? null,
        destChatId: patch.destChatId ?? existing?.destChatId ?? null,
        destThreadId:
          patch.destThreadId !== undefined
            ? patch.destThreadId
            : (existing?.destThreadId ?? null),
        messageId: patch.messageId ?? existing?.messageId ?? null,
        family: patch.family ?? existing?.family ?? null,
        subtype: patch.subtype ?? existing?.subtype ?? null,
        sport: patch.sport ?? existing?.sport ?? null,
        leagues: patch.leagues ?? existing?.leagues ?? null,
        period: patch.period ?? existing?.period ?? null,
        structure: patch.structure ?? existing?.structure ?? null,
        market: patch.market ?? existing?.market ?? null,
        amountCents: patch.amountCents ?? existing?.amountCents ?? null,
        decision: patch.decision ?? existing?.decision ?? null,
        decisionSource:
          patch.decisionSource ?? existing?.decisionSource ?? null,
        decidedByUserId:
          patch.decidedByUserId !== undefined
            ? patch.decidedByUserId
            : (existing?.decidedByUserId ?? null),
        reminderCount: patch.reminderCount ?? existing?.reminderCount ?? 0,
        sendFailures:
          patch.sendFailures ??
          (patch.incrementSendFailures === true
            ? (existing?.sendFailures ?? 0) + 1
            : (existing?.sendFailures ?? 0)),
        firstSeenAt: existing?.firstSeenAt ?? patch.nowMs,
        alertedAt: patch.alertedAt ?? existing?.alertedAt ?? null,
        lastReminderAt:
          patch.lastReminderAt ?? existing?.lastReminderAt ?? null,
        confirmedAt: patch.confirmedAt ?? existing?.confirmedAt ?? null,
        lastSeenAt: patch.lastSeenAt ?? existing?.lastSeenAt ?? null,
        updatedAt: patch.nowMs,
      };
      db.query(
        `INSERT INTO tickets (row_key, wager_number, login, state, route_key, dest_chat_id, dest_thread_id,
           message_id, family, subtype, sport, leagues, period, structure, market, amount_cents, decision, decision_source,
           decided_by_user_id, reminder_count, send_failures, first_seen_at, alerted_at, last_reminder_at,
           confirmed_at, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(row_key) DO UPDATE SET
           wager_number = excluded.wager_number, login = excluded.login, state = excluded.state,
           route_key = excluded.route_key, dest_chat_id = excluded.dest_chat_id,
           dest_thread_id = excluded.dest_thread_id, message_id = excluded.message_id,
           family = excluded.family, subtype = excluded.subtype, sport = excluded.sport,
           leagues = excluded.leagues, period = excluded.period, structure = excluded.structure,
           market = excluded.market, amount_cents = excluded.amount_cents,
           decision = excluded.decision, decision_source = excluded.decision_source,
           decided_by_user_id = excluded.decided_by_user_id,
           reminder_count = excluded.reminder_count, send_failures = excluded.send_failures,
           alerted_at = excluded.alerted_at, last_reminder_at = excluded.last_reminder_at,
           confirmed_at = excluded.confirmed_at, last_seen_at = excluded.last_seen_at,
           updated_at = excluded.updated_at`,
      ).run(
        merged.rowKey,
        merged.wagerNumber,
        merged.login,
        merged.state,
        merged.routeKey,
        merged.destChatId,
        merged.destThreadId,
        merged.messageId,
        merged.family,
        merged.subtype,
        merged.sport,
        merged.leagues,
        merged.period,
        merged.structure,
        merged.market,
        merged.amountCents,
        merged.decision,
        merged.decisionSource,
        merged.decidedByUserId,
        merged.reminderCount,
        merged.sendFailures,
        merged.firstSeenAt,
        merged.alertedAt,
        merged.lastReminderAt,
        merged.confirmedAt,
        merged.lastSeenAt,
        merged.updatedAt,
      );
      db.exec("COMMIT");
      return merged;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }
  }

  // ---- dedupe + meta ---------------------------------------------------------
  hasSeen(rowKey: string): boolean {
    return (
      this.#db
        .query("SELECT 1 FROM dedupe_seen WHERE row_key = ?")
        .get(rowKey) !== null
    );
  }

  markSeen(rowKeys: readonly string[], nowMs: number): void {
    if (rowKeys.length === 0) return;
    const q = this.#db.query(
      "INSERT OR IGNORE INTO dedupe_seen (row_key, seen_at) VALUES (?, ?)",
    );
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const k of rowKeys) q.run(k, nowMs);
      this.#db.exec("COMMIT");
    } catch (e) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }
  }

  seenKeys(): string[] {
    return (
      this.#db.query("SELECT row_key FROM dedupe_seen").all() as Raw[]
    ).map((r) => String(r.row_key));
  }

  /**
   * Aligned dedupe prune: a seen key is only prunable when its ticket (if
   * any) is itself stale — confirmed long ago, or last seen on tape long
   * ago. Keys with live/recent tickets are kept regardless of seen_at, so
   * long-lived futures still on the tape can never re-alert after a prune.
   */
  pruneSeen(olderThanMs: number): number {
    const cond = `seen_at < ?1 AND NOT EXISTS (
      SELECT 1 FROM tickets t WHERE t.row_key = dedupe_seen.row_key AND (
        (t.state != 'confirmed' AND COALESCE(t.last_seen_at, t.first_seen_at) >= ?1) OR
        (t.state = 'confirmed' AND COALESCE(t.confirmed_at, t.updated_at) >= ?1)
      ))`;
    const before = this.#db
      .query(`SELECT COUNT(*) AS n FROM dedupe_seen WHERE ${cond}`)
      .get(olderThanMs) as Raw;
    this.#db.query(`DELETE FROM dedupe_seen WHERE ${cond}`).run(olderThanMs);
    return Number(before.n ?? 0);
  }

  getMeta(key: string): string | null {
    const r = this.#db
      .query("SELECT value FROM ledger_meta WHERE key = ?")
      .get(key) as Raw | null;
    return r === null || r === undefined ? null : String(r.value);
  }

  setMeta(key: string, value: string): void {
    this.#db
      .query(
        "INSERT INTO ledger_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }
}

/** Definitive rejection (safe to fail the op) vs unknowable outcome (uncertain). */
export function classifyCreateError(
  httpStatus: number | undefined,
  description: string | undefined,
): "failed" | "uncertain" {
  if (httpStatus === undefined) return "uncertain";
  if (httpStatus >= 500) return "uncertain";
  if (httpStatus === 429) return "failed"; // not processed; a later ensure may retry as a new op
  return "failed";
}

/**
 * Write-ahead ensure flow. `createFn` performs the actual API call and must
 * honour the AbortSignal. Timeout/network/5xx → uncertain (never retried
 * here); definitive 4xx/429 → failed.
 */
export async function ensureTopicFlow(
  ledger: TickerLedger,
  input: {
    readonly chatId: string;
    readonly slug: string;
    readonly name: string;
    readonly iconColor: number | null;
    readonly allowRecreate?: boolean;
    readonly timeoutMs?: number;
    readonly nowMs?: number;
    readonly createFn: (signal: AbortSignal) => Promise<CreateTopicOutcome>;
  },
): Promise<EnsureResult> {
  // Naming standard (lib/ticker_rules.ts): invalid slug/display name is a
  // caller bug — fail before any ledger write or API call.
  if (!isValidTopicSlug(input.slug)) {
    throw new Error(
      `invalid topic slug ${JSON.stringify(input.slug)}: expected lowercase kebab with optional single "/" family separator, ≤64 chars`,
    );
  }
  validateTopicDisplayName(input.name);
  const nowMs = input.nowMs ?? Date.now();
  const requestHash = `${input.name}|${input.iconColor ?? ""}`;
  const begin = ledger.beginEnsure(
    input.chatId,
    input.slug,
    requestHash,
    nowMs,
    input.allowRecreate ?? false,
  );
  if (begin.state === "exists") return { status: "exists", topic: begin.topic };
  if (begin.state === "tombstoned") return { status: "tombstoned" };
  if (begin.state === "pending" || begin.state === "uncertain")
    return { status: begin.state, opId: begin.opId };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 20_000);
  try {
    const outcome = await input.createFn(controller.signal);
    if (outcome.ok) {
      const topic = ledger.confirmEnsure(begin.opId, {
        threadId: outcome.threadId,
        name: input.name,
        iconColor: input.iconColor,
        nowMs: Date.now(),
      });
      return { status: "confirmed", topic };
    }
    if (
      classifyCreateError(outcome.httpStatus, outcome.description) ===
      "uncertain"
    ) {
      ledger.markUncertain(
        begin.opId,
        `http ${outcome.httpStatus ?? "?"}: ${outcome.description ?? "unknown"}`,
      );
      return { status: "uncertain", opId: begin.opId };
    }
    const errorClass =
      outcome.httpStatus === 429 ? "RATE_LIMITED" : "API_REJECTED";
    ledger.failEnsure(
      begin.opId,
      errorClass,
      outcome.description ?? "create rejected",
    );
    return {
      status: "failed",
      opId: begin.opId,
      errorClass,
      description: outcome.description ?? "create rejected",
    };
  } catch (error) {
    // Timeout/abort/network: outcome unknowable — never retry a create blindly.
    ledger.markUncertain(
      begin.opId,
      error instanceof Error ? error.message : String(error),
    );
    return { status: "uncertain", opId: begin.opId };
  } finally {
    clearTimeout(timer);
  }
}
