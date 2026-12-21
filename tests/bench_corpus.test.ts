import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BENCH_CORPUS_SCHEMA,
  BenchCorpusError,
  SHA256_HEX_LENGTH,
  computeCorpusDigest,
  loadBenchCorpus,
  parseCorpusLines,
  parseCorpusManifest,
} from "../bench/dod6/corpus.ts";
import { diffBenchSnapshots } from "../bench/diff.ts";

function manifestFor(corpusPath: string, logins: readonly string[]) {
  return {
    schema: BENCH_CORPUS_SCHEMA,
    frozenAt: "2026-11-29T03:00:00.000Z",
    corpusPath,
    count: logins.length,
    digest: computeCorpusDigest(logins),
    sources: [
      {
        path: "fixture.csv",
        logins: logins.length,
        capturedAt: "2026-11-29T03:00:00.000Z",
      },
    ],
  };
}

async function withTempDir<T>(
  run: (dir: string) => Promise<T> | T,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "bench-corpus-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("bench corpus pinning", () => {
  test("digest is canonical over sorted logins", () => {
    expect(computeCorpusDigest(["AAA", "BBB"])).toBe(
      computeCorpusDigest(["AAA", "BBB"]),
    );
    expect(computeCorpusDigest(["AAA", "BBB"])).not.toBe(
      computeCorpusDigest(["BBB", "AAA"]),
    );
    expect(computeCorpusDigest(["AAA"])).toMatch(
      new RegExp(`^sha256:[0-9a-f]{${SHA256_HEX_LENGTH}}$`),
    );
  });

  test("rejects empty, unsorted, duplicate and untrimmed logins", () => {
    expect(() => parseCorpusLines("")).toThrow(BenchCorpusError);
    expect(() => parseCorpusLines("BBB\nAAA\n")).toThrow(/strictly increasing/);
    expect(() => parseCorpusLines("AAA\nAAA\n")).toThrow(/strictly increasing/);
    expect(() => parseCorpusLines(" AAA\n")).toThrow(/trimmed/);
  });

  test("loads a corpus only when count and digest match", async () => {
    await withTempDir(async (dir) => {
      const corpusPath = join(dir, "corpus.jsonl");
      const manifestPath = join(dir, "manifest.json");
      const logins = ["AAA", "BBB"];
      writeFileSync(corpusPath, `${logins.join("\n")}\n`);
      writeFileSync(
        manifestPath,
        JSON.stringify(manifestFor(corpusPath, logins)),
      );

      const loaded = await loadBenchCorpus(manifestPath);
      expect(loaded.logins).toEqual(logins);
      expect(loaded.digest).toBe(computeCorpusDigest(logins));

      const tampered = manifestFor(corpusPath, logins);
      writeFileSync(
        manifestPath,
        JSON.stringify({
          ...tampered,
          digest: `sha256:${"0".repeat(SHA256_HEX_LENGTH)}`,
        }),
      );
      await expect(loadBenchCorpus(manifestPath)).rejects.toThrow(/digest/);
    });
  });

  test("rejects a manifest that claims the wrong count", async () => {
    await withTempDir(async (dir) => {
      const corpusPath = join(dir, "corpus.jsonl");
      const manifestPath = join(dir, "manifest.json");
      const logins = ["AAA", "BBB"];
      writeFileSync(corpusPath, `${logins.join("\n")}\n`);
      writeFileSync(
        manifestPath,
        JSON.stringify({
          ...manifestFor(corpusPath, logins),
          count: logins.length + 1,
        }),
      );

      await expect(loadBenchCorpus(manifestPath)).rejects.toThrow(/manifest/);
    });
  });

  test("manifest validation rejects an unsafe digest shape", () => {
    const manifest = manifestFor("corpus.jsonl", ["AAA"]);
    expect(() =>
      parseCorpusManifest({ ...manifest, digest: "sha256:not-hex" }),
    ).toThrow(BenchCorpusError);
  });

  test("diff flags digest drift even when count and hit rate match", async () => {
    await withTempDir(async (dir) => {
      const basePath = join(dir, "base.jsonl");
      const targetPath = join(dir, "target.jsonl");
      const baseDigest = computeCorpusDigest(["AAA", "BBB"]);
      const targetDigest = computeCorpusDigest(["AAA", "CCC"]);
      const row = (digest: string) =>
        `${JSON.stringify({
          corpus: { total: 2, hits: 2, hitRate: 1, misses: 4, digest },
        })}\n`;
      writeFileSync(basePath, row(baseDigest));
      writeFileSync(targetPath, row(targetDigest));

      const drifted = await diffBenchSnapshots(basePath, targetPath);
      expect(drifted.baseCorpus.total).toBe(2);
      expect(drifted.targetCorpus.total).toBe(2);
      expect(drifted.corpusDrift).toBe(true);

      writeFileSync(targetPath, row(baseDigest));
      const stable = await diffBenchSnapshots(basePath, targetPath);
      expect(stable.corpusDrift).toBe(false);
    });
  });
});
