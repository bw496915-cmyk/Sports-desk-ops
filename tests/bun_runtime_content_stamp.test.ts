import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentStamp } from "../lib/ranking/bun_runtime.ts";

describe("ranking contentStamp exactness", () => {
  test("gap mutations count, touches do not, missing reports missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-runtime-exact-"));
    try {
      const path = join(dir, "corpus.jsonl");
      const buf = new Uint8Array(1024 * 1024).fill(0x61);
      writeFileSync(path, buf);
      const mtime = Bun.file(path).lastModified;
      const first = await contentStamp(Bun.file(path));
      expect(first).not.toBe("missing");
      expect(first).toHaveLength(64);
      expect(await contentStamp(Bun.file(path))).toBe(first);

      // Touch only (mtime bump, same bytes): stamp must not change.
      const later = new Date(mtime + 60_000);
      utimesSync(path, later, later);
      expect(await contentStamp(Bun.file(path))).toBe(first);

      // One byte at offset 100_000 — inside the former sampling gap — with
      // size and mtime restored: the stamp must still change.
      buf[100_000] = 0x62;
      writeFileSync(path, buf);
      utimesSync(path, later, later);
      expect(await contentStamp(Bun.file(path))).not.toBe(first);

      expect(await contentStamp(Bun.file(join(dir, "absent.jsonl")))).toBe(
        "missing",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
