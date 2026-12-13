/**
 * @file tests/f402_ticker_state.test.ts
 * @description Durability contract for the ticker's state files: per-user paths
 * (a reinstall must not orphan waiting cards), one-time adoption of the old
 * `scratch/` files, temp-then-rename writes, and quarantine of a corrupt map.
 */

import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_CONFIRMED_RETENTION,
  adoptLegacyStateFile,
  compactConfirmedCards,
  defaultTickerStateDir,
  readTickerStateFile,
  resolveTickerStatePath,
  summarizeTickerState,
  writeTickerStateFile,
} from "../lib/f402_ticker_state.ts";

const withTempDir = async (
  run: (dir: string) => Promise<void>,
): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "ticker-state-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const parseJson = (text: string): unknown => JSON.parse(text) as unknown;

describe("ticker state paths", () => {
  test("default under the per-user state dir, not the checkout", () => {
    expect(defaultTickerStateDir()).toBe(
      join(homedir(), ".local", "state", "sportsdesk"),
    );
    expect(resolveTickerStatePath("cards.json", {})).toBe(
      join(homedir(), ".local", "state", "sportsdesk", "cards.json"),
    );
  });

  test("a blank override means unset; an explicit one wins and is trimmed", () => {
    const dir = join(tmpdir(), "ticker-state");
    expect(
      resolveTickerStatePath("cards.json", { F402_TICKER_STATE_DIR: "   " }),
    ).toBe(resolveTickerStatePath("cards.json", {}));
    expect(
      resolveTickerStatePath("cards.json", {
        F402_TICKER_STATE_DIR: ` ${dir} `,
      }),
    ).toBe(join(dir, "cards.json"));
  });
});

describe("adoptLegacyStateFile", () => {
  test("copies a pre-migration file when the new path is empty", async () => {
    await withTempDir(async (dir) => {
      const legacy = join(dir, "scratch", "cards.json");
      const next = join(dir, "state", "cards.json");
      mkdirSync(join(dir, "scratch"), { recursive: true });
      writeFileSync(legacy, JSON.stringify({ a: 1 }));
      expect(adoptLegacyStateFile(next, legacy)).toBe(true);
      expect(readFileSync(next, "utf8")).toBe(JSON.stringify({ a: 1 }));
      // The legacy file stays put: a rollback to the old tree still works.
      expect(existsSync(legacy)).toBe(true);
    });
  });

  test("never overwrites a live file and ignores a missing legacy file", async () => {
    await withTempDir(async (dir) => {
      const legacy = join(dir, "scratch", "cards.json");
      const next = join(dir, "state", "cards.json");
      mkdirSync(join(dir, "scratch"), { recursive: true });
      writeFileSync(legacy, JSON.stringify({ old: true }));
      mkdirSync(join(dir, "state"), { recursive: true });
      writeFileSync(next, "{}");
      expect(adoptLegacyStateFile(next, legacy)).toBe(false);
      expect(
        adoptLegacyStateFile(join(dir, "state", "other.json"), legacy),
      ).toBe(true);
      expect(
        adoptLegacyStateFile(
          join(dir, "state", "absent.json"),
          join(dir, "nope.json"),
        ),
      ).toBe(false);
    });
  });
});

describe("writeTickerStateFile", () => {
  test("creates the directory and leaves no temp file behind", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "nested", "state", "cards.json");
      await writeTickerStateFile(path, JSON.stringify({ b: 2 }));
      expect(readFileSync(path, "utf8")).toBe(JSON.stringify({ b: 2 }));
      expect(readdirSync(join(dir, "nested", "state"))).toEqual(["cards.json"]);
    });
  });
});

describe("readTickerStateFile", () => {
  test("a missing file is null, not an error", async () => {
    await withTempDir(async (dir) => {
      const read = await readTickerStateFile(
        join(dir, "missing.json"),
        parseJson,
      );
      expect(read.value).toBeNull();
      expect(read.quarantinedPath).toBeNull();
    });
  });

  test("a corrupt file is quarantined, never silently discarded", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "cards.json");
      writeFileSync(path, "{not json");
      const read = await readTickerStateFile(path, parseJson);
      expect(read.value).toBeNull();
      expect(read.quarantinedPath).not.toBeNull();
      expect(existsSync(path)).toBe(false);
      expect(readFileSync(read.quarantinedPath ?? "", "utf8")).toBe(
        "{not json",
      );
    });
  });
});

describe("compactConfirmedCards", () => {
  const card = (confirmedAt: string): { confirmedAt: string } => ({
    confirmedAt,
  });
  const nowMs = Date.parse("2026-12-13T12:00:00Z");

  test("drops entries past the age window and stamps it cannot parse", () => {
    const cards = new Map([
      ["old", card("2026-11-01T00:00:00Z")],
      ["fresh", card("2026-12-13T11:00:00Z")],
      ["junk", card("not-a-date")],
    ]);
    const result = compactConfirmedCards(cards, {
      nowMs,
      retention: { maxAgeMs: 7 * 24 * 60 * 60_000, maxEntries: 10 },
    });
    expect([...result.kept.keys()]).toEqual(["fresh"]);
    expect(result.droppedForAge).toBe(1);
    expect(result.droppedUnparseable).toBe(1);
    expect(result.droppedForCount).toBe(0);
  });

  test("keeps the newest entries when the ledger exceeds maxEntries", () => {
    const cards = new Map([
      ["a", card("2026-12-13T09:00:00Z")],
      ["b", card("2026-12-13T10:00:00Z")],
      ["c", card("2026-12-13T11:00:00Z")],
    ]);
    const result = compactConfirmedCards(cards, {
      nowMs,
      retention: { maxAgeMs: 24 * 60 * 60_000, maxEntries: 2 },
    });
    expect([...result.kept.keys()]).toEqual(["c", "b"]);
    expect(result.droppedForCount).toBe(1);
    expect(result.droppedForAge).toBe(0);
  });

  test("default retention is a 14-day, 500-entry window", () => {
    expect(DEFAULT_CONFIRMED_RETENTION.maxAgeMs).toBe(14 * 24 * 60 * 60_000);
    expect(DEFAULT_CONFIRMED_RETENTION.maxEntries).toBe(500);
  });
});

describe("summarizeTickerState", () => {
  test("counts the maps and reports the confirmed range", () => {
    const stateDir = join(tmpdir(), "state");
    const summary = summarizeTickerState({
      stateDir,
      openCards: new Map([
        ["1", {}],
        ["2", {}],
      ]),
      confirmedCards: new Map([
        ["1", { confirmedAt: "2026-12-13T10:00:00Z" }],
        ["2", { confirmedAt: "2026-12-12T10:00:00Z" }],
      ]),
      confirmIntents: new Map(),
    });
    expect(summary).toEqual({
      stateDir,
      openCards: 2,
      confirmedCards: 2,
      confirmIntents: 0,
      oldestConfirmedAt: "2026-12-12T10:00:00Z",
      newestConfirmedAt: "2026-12-13T10:00:00Z",
    });
  });

  test("an empty state has no confirmed range instead of a fake one", () => {
    const summary = summarizeTickerState({
      stateDir: join(tmpdir(), "state"),
      openCards: new Map(),
      confirmedCards: new Map(),
      confirmIntents: new Map(),
    });
    expect(summary.oldestConfirmedAt).toBeNull();
    expect(summary.newestConfirmedAt).toBeNull();
    expect(summary.confirmedCards).toBe(0);
  });
});
