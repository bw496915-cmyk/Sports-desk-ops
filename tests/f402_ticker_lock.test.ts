/**
 * @file tests/f402_ticker_lock.test.ts
 * @description One daemon per state directory: acquisition, stale takeover, and a
 * release that cannot delete a successor's lock. Each test gets a fresh directory
 * from `beforeEach` and loses it in `afterEach`, so a failing assertion cannot
 * leave a lock behind for the next run.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireTickerLock,
  isProcessAlive,
  readTickerLock,
} from "../lib/f402_ticker_lock.ts";

describe("acquireTickerLock", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ticker-lock-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("writes pid and argv, and release removes exactly that file", () => {
    const path = join(dir, "daemon.lock");
    const lock = acquireTickerLock({ path, pid: 4242, argv: ["--once"] });
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;
    const info = readTickerLock(path);
    expect(info?.pid).toBe(4242);
    expect(info?.argv).toEqual(["--once"]);
    expect(Number.isFinite(Date.parse(info?.acquiredAt ?? ""))).toBe(true);
    lock.release();
    expect(existsSync(path)).toBe(false);
  });

  test("creates the state directory on a first run", () => {
    const path = join(dir, "nested", "state", "daemon.lock");
    const lock = acquireTickerLock({ path, pid: 7777 });
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;
    expect(existsSync(path)).toBe(true);
    lock.release();
  });

  test("refuses while the holder is alive and names it", () => {
    const path = join(dir, "daemon.lock");
    const first = acquireTickerLock({ path, pid: 1111, argv: [] });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = acquireTickerLock({ path, pid: 2222, isAlive: () => true });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.holder?.pid).toBe(1111);
    expect(second.reason).toContain("1111");
    first.release();
  });

  test("clears a stale lock and reports what it recovered", () => {
    const path = join(dir, "daemon.lock");
    writeFileSync(
      path,
      JSON.stringify({
        pid: 999,
        acquiredAt: "2026-12-13T00:00:00Z",
        argv: [],
      }),
    );
    const lock = acquireTickerLock({ path, pid: 3333, isAlive: () => false });
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;
    expect(lock.recovered?.pid).toBe(999);
    expect(readTickerLock(path)?.pid).toBe(3333);
    lock.release();
  });

  test("an unreadable lock is stale, not fatal", () => {
    const path = join(dir, "daemon.lock");
    writeFileSync(path, "{not json");
    const lock = acquireTickerLock({ path, pid: 4444, isAlive: () => true });
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;
    expect(lock.recovered).toBeNull();
    expect(readTickerLock(path)?.pid).toBe(4444);
    lock.release();
  });

  test("release leaves a successor's lock in place", () => {
    const path = join(dir, "daemon.lock");
    const lock = acquireTickerLock({ path, pid: 5555 });
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;
    writeFileSync(
      path,
      JSON.stringify({
        pid: 6666,
        acquiredAt: "2026-12-13T00:00:01Z",
        argv: [],
      }),
    );
    lock.release();
    expect(readTickerLock(path)?.pid).toBe(6666);
  });
});

describe("isProcessAlive", () => {
  test("sees this process and rejects an impossible pid", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(2_147_483_000)).toBe(false);
  });
});
