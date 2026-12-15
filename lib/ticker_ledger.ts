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
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { Database } from "bun:sqlite";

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
  }

  close(): void {
    this.#db.close();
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

  pruneSeen(olderThanMs: number): number {
    const before = this.#db
      .query("SELECT COUNT(*) AS n FROM dedupe_seen WHERE seen_at < ?")
      .get(olderThanMs) as Raw;
    this.#db
      .query("DELETE FROM dedupe_seen WHERE seen_at < ?")
      .run(olderThanMs);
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
