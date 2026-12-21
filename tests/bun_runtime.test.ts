import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contentStamp,
  isMainModule,
  newRunId,
  padEndWidth,
  resolveCorpus,
  startTimer,
} from "../lib/ranking/bun_runtime.ts";

describe("bun_runtime helpers", () => {
  test("contentStamp is deterministic, content-sensitive, and reports missing files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-runtime-stamp-"));
    try {
      const path = join(dir, "corpus.jsonl");
      writeFileSync(path, "a".repeat(9000));
      const first = await contentStamp(Bun.file(path));
      expect(first).not.toBe("missing");
      expect(await contentStamp(Bun.file(path))).toBe(first);

      // Rewrite with different tail content (same size): stamp must change.
      writeFileSync(path, `${"a".repeat(8999)}b`);
      expect(await contentStamp(Bun.file(path))).not.toBe(first);

      expect(await contentStamp(Bun.file(join(dir, "absent.jsonl")))).toBe(
        "missing",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("contentStamp hashes small files whole (middle bytes count)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-runtime-small-"));
    try {
      const path = join(dir, "small.jsonl");
      writeFileSync(path, "a".repeat(5000));
      const first = await contentStamp(Bun.file(path));
      writeFileSync(path, `${"a".repeat(2500)}b${"a".repeat(2499)}`);
      expect(await contentStamp(Bun.file(path))).not.toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("contentStamp catches a middle mutation even when mtime is restored", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-runtime-middle-"));
    try {
      const path = join(dir, "corpus.jsonl");
      const row = (amt: number) =>
        JSON.stringify({
          Login: "PROBE1",
          CustomerID: "PROBE1_0",
          AgentID: "AG1",
          AgentLogin: "AG1",
          AmountWagered: amt,
          ToWinAmount: 4500,
          InsertDateTime: "2026-12-01 10:00:00",
          WagerType: "S",
          TicketWriter: "Internet",
          ShortDesc: "NFL Football Spread",
        });
      writeFileSync(
        path,
        `${Array.from({ length: 600 }, () => row(5000)).join("\n")}\n`,
      );
      const mtime = Bun.file(path).lastModified;
      const first = await contentStamp(Bun.file(path));

      const rows = (await Bun.file(path).text()).split("\n");
      rows[300] = row(9000);
      writeFileSync(path, rows.join("\n"));
      utimesSync(path, new Date(mtime), new Date(mtime));

      expect(await contentStamp(Bun.file(path))).not.toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("padEndWidth pads by terminal width, not code units", () => {
    expect(padEndWidth("AB", 4)).toBe("AB  ");
    expect(padEndWidth("AB", 2)).toBe("AB");
    // U+732B is double-width: "a" + cat = width 3, so exactly one space to reach 4.
    expect(Bun.stringWidth(padEndWidth("a\u732b", 4))).toBe(4);
  });

  test("run ids are unique strings and timers are monotonic", () => {
    const a = newRunId();
    const b = newRunId();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    const stop = startTimer();
    expect(stop()).toBeGreaterThanOrEqual(0);
  });

  test("isMainModule is false for non-entry paths under the test runner", () => {
    expect(isMainModule("/definitely/not/the/entrypoint.ts")).toBe(false);
  });

  test("resolveCorpus prefers explicit, then an existing fallback, then the newest jsonl", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-runtime-corpus-"));
    try {
      const older = join(dir, "older-bets.jsonl");
      const newer = join(dir, "newer-bets.jsonl");
      const betLine = `${JSON.stringify({ Login: "ALICE1", AmountWagered: 5000 })}\n`;
      writeFileSync(older, betLine);
      writeFileSync(newer, betLine);
      const past = new Date("2026-01-01T00:00:00Z");
      const recent = new Date("2026-06-01T00:00:00Z");
      utimesSync(older, past, past);
      utimesSync(newer, recent, recent);

      const throwing = () => {
        throw new Error("canonical corpus missing");
      };

      expect(await resolveCorpus("/x/explicit.jsonl", dir, throwing)).toBe(
        "/x/explicit.jsonl",
      );
      expect(await resolveCorpus(undefined, dir, () => newer)).toBe(newer);
      expect(await resolveCorpus(undefined, dir, throwing)).toBe(newer);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolveCorpus skips non-bet jsonl decoys when the fallback throws", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-runtime-decoy-"));
    try {
      const valid = join(dir, "f402-bets.jsonl");
      const decoy = join(dir, "f402-ticker.jsonl");
      writeFileSync(
        valid,
        `${JSON.stringify({ Login: "ALICE1", AmountWagered: 5000 })}\n`,
      );
      writeFileSync(decoy, `${JSON.stringify({ LIST: [] })}\n`);
      const past = new Date("2026-01-01T00:00:00Z");
      const recent = new Date("2026-06-01T00:00:00Z");
      utimesSync(valid, past, past);
      utimesSync(decoy, recent, recent);

      const throwing = () => {
        throw new Error("canonical corpus missing");
      };
      expect(await resolveCorpus(undefined, dir, throwing)).toBe(valid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
