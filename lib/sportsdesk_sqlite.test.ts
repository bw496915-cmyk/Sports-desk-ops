import { afterAll, describe, expect, test } from "bun:test";
import { constants } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openSportsdeskSqlite,
  prepareNoVtab,
  preparePersistent,
  SQLITE_PREPARE_FLAGS,
  sqlInt,
  sqlIntOrNull,
  truncateWalAndDisablePersist,
} from "./sportsdesk_sqlite.ts";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("sportsdesk_sqlite constants & prepared statements", () => {
  test("SQLITE_PREPARE_FLAGS mirrors bun:sqlite constants", () => {
    expect(SQLITE_PREPARE_FLAGS.persistent).toBe(
      constants.SQLITE_PREPARE_PERSISTENT,
    );
    expect(SQLITE_PREPARE_FLAGS.normalize).toBe(
      constants.SQLITE_PREPARE_NORMALIZE,
    );
    expect(SQLITE_PREPARE_FLAGS.noVtab).toBe(constants.SQLITE_PREPARE_NO_VTAB);
  });

  test("preparePersistent passes flags in slot 3 and supports batch execution + finalize", () => {
    const db = openSportsdeskSqlite(":memory:");
    try {
      db.run("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
      const insert = preparePersistent(db, "INSERT INTO items(label) VALUES(?)");
      const insertAll = db.transaction((labels: readonly string[]) => {
        for (const label of labels) insert.run(label);
      });
      insertAll(["alpha", "beta", "gamma"]);
      insert.finalize();
      expect(insert.isFinalized).toBe(true);

      const row = db.query("SELECT count(*) AS c FROM items").get() as {
        c: bigint;
      };
      expect(sqlInt(row.c)).toBe(3);
    } finally {
      db.close();
    }
  });

  test("prepareNoVtab allows regular tables and rejects virtual tables (FTS5)", () => {
    const db = openSportsdeskSqlite(":memory:");
    try {
      db.run("CREATE TABLE plain (v TEXT)");
      db.run("INSERT INTO plain(v) VALUES(?)", ["ok"]);
      db.run("CREATE VIRTUAL TABLE docs USING fts5(body)");
      db.run("INSERT INTO docs(body) VALUES(?)", ["secret"]);

      const okStmt = prepareNoVtab(db, "SELECT v FROM plain");
      try {
        expect(okStmt.get()).toEqual({ v: "ok" });
      } finally {
        okStmt.finalize();
      }

      expect(() =>
        prepareNoVtab(db, "SELECT body FROM docs WHERE docs MATCH 'secret'"),
      ).toThrow(/no such table: docs/i);
    } finally {
      db.close();
    }
  });

  test("truncateWalAndDisablePersist disables persistent WAL via SQLITE_FCNTL_PERSIST_WAL", () => {
    const dir = mkdtempSync(join(tmpdir(), "sd-sqlite-wal-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "wal.sqlite");
    const db = openSportsdeskSqlite(dbPath);
    db.run("PRAGMA journal_mode = WAL;");
    db.run("CREATE TABLE t (x INTEGER)");
    db.run("INSERT INTO t(x) VALUES(42)");
    truncateWalAndDisablePersist(db);
    db.close();
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
  });

  test("sqlInt and sqlIntOrNull coerce bigint and nullish values", () => {
    expect(sqlInt(42n)).toBe(42);
    expect(sqlInt(7)).toBe(7);
    expect(sqlInt(null)).toBe(0);
    expect(sqlInt(undefined)).toBe(0);
    expect(sqlIntOrNull(99n)).toBe(99);
    expect(sqlIntOrNull(null)).toBeNull();
    expect(sqlIntOrNull(undefined)).toBeNull();
  });
});
