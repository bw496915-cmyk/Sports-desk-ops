import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  findJsoncTrailingToken,
  parseJsoncBytesStrict,
  parseJsoncStrict,
  readJsoncStrict,
  readJsoncStrictSync,
} from "../lib/jsonc_strict.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

describe("lib/jsonc_strict pure JSONC parser guards", () => {
  test("parses comments, trailing commas, and rejects trailing tokens and non-strings", () => {
    const parsed = parseJsoncStrict(
      '{\n // comment\n "a": 1, /* block */ "b": [2, 3,],\n}',
    );
    expect(parsed).toEqual({ a: 1, b: [2, 3] });

    expect(() => parseJsoncStrict(new TextEncoder().encode('{"a":1}'))).toThrow(
      "ERR_JSONC_INPUT_TYPE:",
    );
    expect(() => parseJsoncStrict('{"a":1} {"b":2}')).toThrow(
      "ERR_JSONC_TRAILING_TOKENS:",
    );
    expect(() => parseJsoncStrict('"hello" "world"')).toThrow(
      "ERR_JSONC_TRAILING_TOKENS:",
    );
    expect(findJsoncTrailingToken('{"a":1} // eof comment\n')).toBeNull();
    expect(findJsoncTrailingToken('{"a":1} trailing')).not.toBeNull();
  });

  test("accepts single-quoted strings that contain } or ]", () => {
    expect(parseJsoncStrict("{'a': '}'}")).toEqual({ a: "}" });
    expect(parseJsoncStrict("'}'")).toBe("}");
    expect(parseJsoncStrict("[']']")).toEqual(["]"]);
    expect(parseJsoncStrict("'say \"hi\"'")).toBe('say "hi"');
    expect(() => parseJsoncStrict("'}' true")).toThrow(
      "ERR_JSONC_TRAILING_TOKENS:",
    );
  });

  test("strips UTF-8 BOM, rejects invalid UTF-8, enforces maxBytes, and reads workspace tsconfig/bun.lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sportsdesk-ops-jsonc-"));
    try {
      const bomPath = join(dir, "bom.jsonc");
      const payload = new TextEncoder().encode('// bom test\n{"ok": true,}\n');
      const bomBytes = new Uint8Array(3 + payload.byteLength);
      bomBytes.set([0xef, 0xbb, 0xbf], 0);
      bomBytes.set(payload, 3);
      writeFileSync(bomPath, bomBytes);

      expect(parseJsoncBytesStrict(bomBytes)).toEqual({ ok: true });
      expect(readJsoncStrictSync(bomPath)).toEqual({ ok: true });
      expect(await readJsoncStrict(bomPath)).toEqual({ ok: true });

      const badUtf8Path = join(dir, "bad.jsonc");
      writeFileSync(
        badUtf8Path,
        new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x3a, 0x31, 0x7d]),
      );
      expect(() => readJsoncStrictSync(badUtf8Path)).toThrow(
        "ERR_JSONC_INVALID_UTF8:",
      );
      await expect(readJsoncStrict(badUtf8Path)).rejects.toThrow(
        "ERR_JSONC_INVALID_UTF8:",
      );

      expect(() => readJsoncStrictSync(bomPath, 4)).toThrow(
        "ERR_JSONC_TOO_LARGE:",
      );
      await expect(readJsoncStrict(bomPath, 4)).rejects.toThrow(
        "ERR_JSONC_TOO_LARGE:",
      );
      expect(() => readJsoncStrictSync(bomPath, 0)).toThrow(
        "ERR_JSONC_BAD_LIMIT:",
      );
      await expect(readJsoncStrict(bomPath, 0)).rejects.toThrow(
        "ERR_JSONC_BAD_LIMIT:",
      );

      const missingPath = join(dir, "missing.jsonc");
      expect(() => readJsoncStrictSync(missingPath)).toThrow(
        "ERR_JSONC_MISSING:",
      );
      await expect(readJsoncStrict(missingPath)).rejects.toThrow(
        "ERR_JSONC_MISSING:",
      );

      const folderPath = join(dir, "folder.jsonc");
      mkdirSync(folderPath);
      expect(() => readJsoncStrictSync(folderPath)).toThrow(
        "ERR_JSONC_NOT_A_FILE:",
      );
      await expect(readJsoncStrict(folderPath)).rejects.toThrow(
        "ERR_JSONC_NOT_A_FILE:",
      );

      const tsconfig = readJsoncStrictSync(
        join(REPO_ROOT, "tsconfig.json"),
      ) as {
        compilerOptions?: Record<string, unknown>;
      };
      expect(tsconfig.compilerOptions?.strict).toBe(true);

      const lock = (await readJsoncStrict(join(REPO_ROOT, "bun.lock"))) as {
        lockfileVersion?: number;
      };
      expect(lock.lockfileVersion).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
