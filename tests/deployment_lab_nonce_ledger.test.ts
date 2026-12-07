/**
 * @file tests/deployment_lab_nonce_ledger.test.ts
 * @description Atomic nonce ledger state machine and HTTP client tests.
 */

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";

import { DEPLOYMENT_LAB_THRESHOLDS } from "../lib/deployment_lab/thresholds.ts";

import {
  HttpNonceLedgerClient,
  ProofNonceLedgerState,
  resolveNonceLedgerConfig,
  UNAVAILABLE_NONCE_LEDGER,
  type NonceLedgerAlarm,
  type NonceLedgerSql,
  type NonceLedgerSqlCursor,
} from "../lib/deployment_lab/proof_nonce_ledger.ts";
import { handleNonceLedgerRequest } from "../workers/proof-nonce-ledger/src/nonce_http.ts";

class SqliteAdapter implements NonceLedgerSql {
  constructor(private readonly db: Database) {}

  exec(
    query: string,
    ...bindings: readonly (string | number | null)[]
  ): NonceLedgerSqlCursor {
    const statement = this.db.query(query);
    const trimmed = query.trim().toUpperCase();
    if (
      trimmed.startsWith("INSERT") ||
      trimmed.startsWith("DELETE") ||
      trimmed.startsWith("CREATE")
    ) {
      const result = statement.run(...(bindings as (string | number | null)[]));
      return {
        rowsWritten: Number(result.changes),
        one: <T extends Record<string, unknown>>() => ({}) as T,
      };
    }
    const row = statement.get(...(bindings as (string | number | null)[]));
    return {
      rowsWritten: 0,
      one: <T extends Record<string, unknown>>() => (row ?? {}) as T,
    };
  }
}

class FakeAlarm implements NonceLedgerAlarm {
  current: number | null = null;
  setCalls: number[] = [];

  async getAlarm(): Promise<number | null> {
    return this.current;
  }

  async setAlarm(atMs: number): Promise<void> {
    this.current = atMs;
    this.setCalls.push(atMs);
  }

  async deleteAlarm(): Promise<void> {
    this.current = null;
  }
}

function state(): {
  readonly state: ProofNonceLedgerState;
  readonly alarm: FakeAlarm;
  readonly db: Database;
} {
  const db = new Database(":memory:");
  const alarm = new FakeAlarm();
  let now = 1_000;
  const state = new ProofNonceLedgerState(
    new SqliteAdapter(db),
    alarm,
    () => now,
  );
  state.initialize();
  return { state, alarm, db };
}

describe("atomic nonce ledger state", () => {
  test("first consume is OK and a duplicate is REPLAY", async () => {
    const f = state();
    const input = {
      nonce: "a".repeat(32),
      surface: "daemon" as const,
      issuedAtMs: 1_000,
      expiresAtMs: 11_000,
    };
    expect(await f.state.consume(input)).toBe("OK");
    expect(await f.state.consume(input)).toBe("REPLAY");
    expect(f.alarm.current).toBe(11_000);
  });

  test("alarm schedules the earliest expiry and prunes expired rows", async () => {
    const f = state();
    expect(
      await f.state.consume({
        nonce: "a".repeat(32),
        surface: "worker" as const,
        issuedAtMs: 1_000,
        expiresAtMs: 9_000,
      }),
    ).toBe("OK");
    expect(
      await f.state.consume({
        nonce: "b".repeat(32),
        surface: "pages" as const,
        issuedAtMs: 1_000,
        expiresAtMs: 5_000,
      }),
    ).toBe("OK");
    expect(f.alarm.current).toBe(5_000);
    // No time travel in the fake clock; prune with an explicit future is
    // covered by the ledger's SQL predicate using nowMs in a fresh state.
    expect(await f.state.pruneExpired()).toBe(0);
    expect(f.alarm.current).toBe(5_000);
  });

  test("pruning deletes only expired entries and reschedules", async () => {
    const db = new Database(":memory:");
    const alarm = new FakeAlarm();
    let now = 1_000;
    const ledger = new ProofNonceLedgerState(
      new SqliteAdapter(db),
      alarm,
      () => now,
    );
    ledger.initialize();
    expect(
      await ledger.consume({
        nonce: "a".repeat(32),
        surface: "daemon" as const,
        issuedAtMs: 1_000,
        expiresAtMs: 2_000,
      }),
    ).toBe("OK");
    expect(
      await ledger.consume({
        nonce: "b".repeat(32),
        surface: "daemon" as const,
        issuedAtMs: 1_000,
        expiresAtMs: 20_000,
      }),
    ).toBe("OK");
    now = 3_000;
    expect(await ledger.pruneExpired()).toBe(1);
    expect(alarm.current).toBe(20_000);
  });
});

describe("nonce ledger HTTP endpoint", () => {
  const now = Date.now();
  const validBody = JSON.stringify({
    nonce: "a".repeat(32),
    surface: "daemon",
    issuedAtMs: now,
    expiresAtMs: now + 10_000,
  });
  const request = (body = validBody, token = "token"): Request =>
    new Request("https://nonce.example/_nonce/consume", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body,
    });

  test("POST returns 200/409/503 from the consume result", async () => {
    for (const [decision, status] of [
      ["OK", 200],
      ["REPLAY", 409],
    ] as const) {
      const response = await handleNonceLedgerRequest(request(), {
        authToken: "token",
        consume: async () => decision,
      });
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
    const unavailable = await handleNonceLedgerRequest(request(), {
      authToken: "token",
      consume: async () => {
        throw new Error("DO unavailable");
      },
    });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({
      code: "ERR_PROOF_NONCE_LEDGER_UNAVAILABLE",
    });
  });

  test("expiry beyond the token ceiling is rejected", async () => {
    const tooLong = JSON.stringify({
      nonce: "b".repeat(32),
      surface: "daemon",
      issuedAtMs: Date.now(),
      expiresAtMs:
        Date.now() +
        DEPLOYMENT_LAB_THRESHOLDS.probeNonceTtlMs +
        DEPLOYMENT_LAB_THRESHOLDS.probeMaxClockSkewMs +
        1_000,
    });
    const response = await handleNonceLedgerRequest(request(tooLong), {
      authToken: "token",
      consume: async () => "OK",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "ERR_PROOF_BAD_CHALLENGE",
    });
  });

  test("method/auth/challenge faults fail closed", async () => {
    const get = await handleNonceLedgerRequest(
      new Request("https://nonce.example/_nonce/consume"),
      { authToken: "token", consume: async () => "OK" },
    );
    expect(get.status).toBe(405);
    const unauthorized = await handleNonceLedgerRequest(
      request(validBody, "bad"),
      {
        authToken: "token",
        consume: async () => "OK",
      },
    );
    expect(unauthorized.status).toBe(401);
    const malformed = await handleNonceLedgerRequest(
      request('{"nonce":"short"}'),
      { authToken: "token", consume: async () => "OK" },
    );
    expect(malformed.status).toBe(400);
    const missingConfig = await handleNonceLedgerRequest(request(), {
      consume: async () => "OK",
    });
    expect(missingConfig.status).toBe(503);
  });
});

describe("partial ledger configuration", () => {
  test("is fail-closed rather than silently local", () => {
    expect(resolveNonceLedgerConfig({})).toEqual({ kind: "LOCAL_ONLY" });
    expect(
      resolveNonceLedgerConfig({
        PROOF_NONCE_LEDGER_URL: "https://nonce.example/_nonce/consume",
      }),
    ).toEqual({ kind: "MISCONFIGURED" });
    expect(
      resolveNonceLedgerConfig({ PROOF_NONCE_AUTH_TOKEN: "token" }),
    ).toEqual({ kind: "MISCONFIGURED" });
    expect(
      resolveNonceLedgerConfig({
        PROOF_NONCE_LEDGER_URL: "https://nonce.example/_nonce/consume",
        PROOF_NONCE_AUTH_TOKEN: "token",
      }),
    ).toMatchObject({ kind: "ATOMIC_DO" });
  });

  test("misconfigured consumer returns UNAVAILABLE", async () => {
    expect(
      await UNAVAILABLE_NONCE_LEDGER.consume({
        nonce: "a".repeat(32),
        surface: "daemon",
        issuedAtMs: 1,
        expiresAtMs: 2,
      }),
    ).toBe("UNAVAILABLE");
  });
});

test("wrangler.toml declares a SQLite DO migration", () => {
  const toml = readFileSync(
    new URL("../workers/proof-nonce-ledger/wrangler.toml", import.meta.url)
      .pathname,
    "utf8",
  );
  expect(toml).toContain("new_sqlite_classes");
  expect(toml).toContain("ProofNonceLedger");
  expect(toml).toContain("PROOF_NONCE_LEDGER");
});

describe("nonce ledger client", () => {
  test("maps 200/409 and faults to OK/REPLAY/UNAVAILABLE", async () => {
    const input = {
      nonce: "a".repeat(32),
      surface: "daemon" as const,
      issuedAtMs: 1_000,
      expiresAtMs: 11_000,
    };
    for (const [status, decision] of [
      [200, "OK"],
      [409, "REPLAY"],
      [503, "UNAVAILABLE"],
    ] as const) {
      const client = new HttpNonceLedgerClient({
        endpoint: "https://nonce.example/_nonce/consume",
        token: "token",
        fetchImpl: Object.assign(async () => new Response("{}", { status }), {
          preconnect: fetch.preconnect,
        }),
      });
      expect(await client.consume(input)).toBe(decision);
    }
    const throwing = new HttpNonceLedgerClient({
      endpoint: "https://nonce.example/_nonce/consume",
      token: "token",
      fetchImpl: Object.assign(
        async () => {
          throw new Error("network");
        },
        { preconnect: fetch.preconnect },
      ),
    });
    expect(await throwing.consume(input)).toBe("UNAVAILABLE");
  });
});
