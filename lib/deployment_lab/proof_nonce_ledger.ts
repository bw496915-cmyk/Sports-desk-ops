/**
 * @file lib/deployment_lab/proof_nonce_ledger.ts
 * @description Atomic nonce ledger contract for Phase 2. The Durable Object is the
 * single writer; clients turn unavailable ledger responses into UNKNOWN, never TRUE.
 */

import type { ProbeSurface } from "./probe_proof.ts";

export type NonceLedgerDecision = "OK" | "REPLAY" | "UNAVAILABLE";

export interface NonceLedgerInput {
  readonly nonce: string;
  readonly surface: ProbeSurface;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface NonceLedgerConsumer {
  consume(input: NonceLedgerInput): Promise<NonceLedgerDecision>;
}

export interface NonceLedgerSqlCursor {
  readonly rowsWritten: number;
  one<T extends Record<string, unknown>>(): T;
}

export interface NonceLedgerSql {
  exec(
    query: string,
    ...bindings: readonly (string | number | null)[]
  ): NonceLedgerSqlCursor;
}

export interface NonceLedgerAlarm {
  getAlarm(): Promise<number | null>;
  setAlarm(atMs: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export type NonceLedgerStateDecision = "OK" | "REPLAY";

/**
 * Pure SQLite-backed state machine. The Durable Object wrapper owns the
 * single-writer context; tests drive this class with a real SQLite adapter.
 */
export class ProofNonceLedgerState {
  constructor(
    private readonly sql: NonceLedgerSql,
    private readonly alarm: NonceLedgerAlarm,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  initialize(): void {
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS consumed_nonces (
         nonce TEXT PRIMARY KEY,
         surface TEXT NOT NULL,
         issued_at_ms INTEGER NOT NULL,
         expires_at_ms INTEGER NOT NULL
       )`,
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_consumed_nonces_exp ON consumed_nonces(expires_at_ms)",
    );
  }

  async consume(input: NonceLedgerInput): Promise<NonceLedgerStateDecision> {
    const cursor = this.sql.exec(
      `INSERT OR IGNORE INTO consumed_nonces
         (nonce, surface, issued_at_ms, expires_at_ms)
       VALUES (?, ?, ?, ?)`,
      input.nonce,
      input.surface,
      input.issuedAtMs,
      input.expiresAtMs,
    );
    const decision = cursor.rowsWritten === 1 ? "OK" : "REPLAY";
    await this.scheduleNextAlarm();
    return decision;
  }

  async pruneExpired(): Promise<number> {
    const cursor = this.sql.exec(
      "DELETE FROM consumed_nonces WHERE expires_at_ms <= ?",
      this.nowMs(),
    );
    await this.scheduleNextAlarm();
    return cursor.rowsWritten;
  }

  private async scheduleNextAlarm(): Promise<void> {
    const row = this.sql
      .exec("SELECT MIN(expires_at_ms) AS next FROM consumed_nonces")
      .one<{ next: number | null }>();
    const next = row.next;
    if (next === null || next === undefined) {
      await this.alarm.deleteAlarm();
      return;
    }
    const current = await this.alarm.getAlarm();
    if (current === null || current <= this.nowMs() || next < current) {
      await this.alarm.setAlarm(next);
    }
  }
}

export type NonceLedgerConfig =
  | { readonly kind: "LOCAL_ONLY" }
  | { readonly kind: "MISCONFIGURED" }
  | {
      readonly kind: "ATOMIC_DO";
      readonly url: string;
      readonly token: string;
    };

export function resolveNonceLedgerConfig(
  env: Readonly<Record<string, string | undefined>>,
): NonceLedgerConfig {
  const url = env.PROOF_NONCE_LEDGER_URL?.trim();
  const token = env.PROOF_NONCE_AUTH_TOKEN?.trim();
  if (
    (url === undefined || url === "") &&
    (token === undefined || token === "")
  ) {
    return { kind: "LOCAL_ONLY" };
  }
  if (url === undefined || url === "" || token === undefined || token === "") {
    return { kind: "MISCONFIGURED" };
  }
  return { kind: "ATOMIC_DO", url, token };
}

/** Fail-closed consumer used when a partial ledger configuration is detected. */
export const UNAVAILABLE_NONCE_LEDGER: NonceLedgerConsumer = {
  consume: async () => "UNAVAILABLE",
};

export interface HttpNonceLedgerClientOptions {
  readonly endpoint: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * Single POST /_nonce/consume client. REPLAY is FALSE; any transport, auth,
 * 5xx or malformed response is UNAVAILABLE (UNKNOWN), never silently accepted.
 */
export class HttpNonceLedgerClient implements NonceLedgerConsumer {
  constructor(private readonly options: HttpNonceLedgerClientOptions) {}

  async consume(input: NonceLedgerInput): Promise<NonceLedgerDecision> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs ?? 5_000,
    );
    try {
      const response = await (this.options.fetchImpl ?? fetch)(
        this.options.endpoint,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.options.token}`,
          },
          body: JSON.stringify({
            nonce: input.nonce,
            surface: input.surface,
            issuedAtMs: input.issuedAtMs,
            expiresAtMs: input.expiresAtMs,
          }),
          signal: controller.signal,
        },
      );
      if (response.status === 200) return "OK";
      if (response.status === 409) return "REPLAY";
      return "UNAVAILABLE";
    } catch {
      // ignore: network/timeout error maps to explicit UNAVAILABLE verdict
      return "UNAVAILABLE";
    } finally {
      clearTimeout(timer);
    }
  }
}
