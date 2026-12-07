/**
 * @file workers/proof-nonce-ledger/src/index.ts
 * @description Single-writer SQLite Durable Object nonce ledger and its bearer endpoint.
 */

import { DurableObject } from "cloudflare:workers";

import { handleNonceLedgerRequest } from "./nonce_http.ts";
import {
  ProofNonceLedgerState,
  type NonceLedgerAlarm,
  type NonceLedgerSql,
  type NonceLedgerSqlCursor,
} from "../../../lib/deployment_lab/proof_nonce_ledger.ts";

interface SqlContext {
  readonly storage: {
    readonly sql: {
      exec(
        query: string,
        ...bindings: readonly (string | number | null)[]
      ): NonceLedgerSqlCursor;
    };
    getAlarm(): Promise<number | null>;
    setAlarm(atMs: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
}

export class ProofNonceLedger extends DurableObject<Env> {
  private readonly state: ProofNonceLedgerState;

  constructor(ctx: unknown, env: Env) {
    super(ctx, env);
    const context = ctx as SqlContext;
    const alarm: NonceLedgerAlarm = {
      getAlarm: () => context.storage.getAlarm(),
      setAlarm: (atMs) => context.storage.setAlarm(atMs),
      deleteAlarm: () => context.storage.deleteAlarm(),
    };
    const sql: NonceLedgerSql = {
      exec: (query, ...bindings) =>
        context.storage.sql.exec(query, ...bindings),
    };
    this.state = new ProofNonceLedgerState(sql, alarm);
    this.state.initialize();
  }

  async consume(input: {
    readonly nonce: string;
    readonly surface: string;
    readonly issuedAtMs: number;
    readonly expiresAtMs: number;
  }): Promise<"OK" | "REPLAY"> {
    return this.state.consume({
      nonce: input.nonce,
      surface: input.surface as
        "worker" | "durable-object" | "daemon" | "pages",
      issuedAtMs: input.issuedAtMs,
      expiresAtMs: input.expiresAtMs,
    });
  }

  async alarm(): Promise<void> {
    await this.state.pruneExpired();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/_nonce/consume") {
      return new Response(JSON.stringify({ ok: false, error: "not_found" }), {
        status: 404,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
    const stub = env.PROOF_NONCE_LEDGER.getByName("global");
    return handleNonceLedgerRequest(request, {
      ...(env.PROOF_NONCE_AUTH_TOKEN === undefined
        ? {}
        : { authToken: env.PROOF_NONCE_AUTH_TOKEN }),
      consume: (input) => stub.consume(input),
    });
  },
};
