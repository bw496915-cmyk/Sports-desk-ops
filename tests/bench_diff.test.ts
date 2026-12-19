import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SHA256_HEX_LENGTH } from "../bench/dod6/corpus.ts";
import {
  computeLineUnifiedDiff,
  diffBenchSnapshots,
  formatSnapshotDiffMarkdown,
  formatSnapshotUnifiedDiff,
  summarizeFreshRows,
} from "../bench/diff.ts";

const CORPUS = {
  total: 218,
  hits: 208,
  hitRate: 0.9541,
  misses: 4,
  digest: `sha256:${"a".repeat(SHA256_HEX_LENGTH)}`,
};

function row(
  lookupNs: number,
  loadAvg1: number | null,
  corpus: typeof CORPUS = CORPUS,
): string {
  return `${JSON.stringify({
    measured: { lookupNs },
    corpus,
    ...(loadAvg1 === null ? {} : { system: { loadAvg1, cpuCount: 8 } }),
  })}\n`;
}

async function withTempRows(
  base: string,
  target: string,
  run: (basePath: string, targetPath: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "bench-load-"));
  try {
    const basePath = join(dir, "base.jsonl");
    const targetPath = join(dir, "target.jsonl");
    writeFileSync(basePath, base);
    writeFileSync(targetPath, target);
    await run(basePath, targetPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("bench/diff.ts snapshot diff engine", () => {
  test("diffs rows with corpus drift without pinning a snapshot", async () => {
    const baseCorpus = {
      ...CORPUS,
      total: 471,
      hits: 452,
      hitRate: 0.9597,
      digest: `sha256:${"b".repeat(SHA256_HEX_LENGTH)}`,
    };
    await withTempRows(
      row(300, 2.0, baseCorpus),
      row(100, 2.0),
      async (basePath, targetPath) => {
        const report = await diffBenchSnapshots(basePath, targetPath);
        expect(report.baseRuns).toBe(1);
        expect(report.targetRuns).toBe(1);
        expect(report.corpusDrift).toBe(true);
        expect(report.computeVerdict).toBe("OK");

        const md = formatSnapshotDiffMarkdown(report);
        expect(md).toContain("CORPUS_DRIFT");
        expect(md).toContain("Compute & Production Reader");
        expect(md).toContain("I/O Replicas & Memory");

        const patch = formatSnapshotUnifiedDiff(report);
        expect(patch).toContain("--- a/base.jsonl");
        expect(patch).toContain("+++ b/target.jsonl");
        expect(patch).toContain("@@ -");
      },
    );
  });

  test("computeLineUnifiedDiff handles identical and changed texts cleanly", () => {
    expect(
      computeLineUnifiedDiff("a", "b", "same\nline", "same\nline"),
    ).toContain("# No differences");
    const diff = computeLineUnifiedDiff(
      "a",
      "b",
      "one\ntwo\nthree",
      "one\nTWO\nthree",
    );
    expect(diff).toContain("-two");
    expect(diff).toContain("+TWO");
  });

  test("a regression under comparable load stays FAIL", async () => {
    await withTempRows(row(100, 2.0), row(140, 2.1), async (base, target) => {
      const report = await diffBenchSnapshots(base, target);
      expect(report.loadConfidence).toBe("COMPARABLE");
      expect(report.computeStatus).toBe("FAIL");
      expect(report.computeVerdict).toBe("FAIL");
    });
  });

  test("the same delta under materially different load is INCONCLUSIVE", async () => {
    await withTempRows(row(100, 1.0), row(140, 4.0), async (base, target) => {
      const report = await diffBenchSnapshots(base, target);
      expect(report.loadDrift).toBe(true);
      expect(report.loadConfidence).toBe("LOAD_CONFOUNDED");
      expect(report.computeStatus).toBe("FAIL");
      expect(report.computeVerdict).toBe("INCONCLUSIVE");

      const md = formatSnapshotDiffMarkdown(report);
      expect(md).toContain("LOAD_DRIFT");
      expect(md).toContain("INCONCLUSIVE");
    });
  });

  test("missing load metadata is UNKNOWN and does not hide the raw gate", async () => {
    await withTempRows(row(100, null), row(140, null), async (base, target) => {
      const report = await diffBenchSnapshots(base, target);
      expect(report.loadConfidence).toBe("UNKNOWN");
      expect(report.computeStatus).toBe("FAIL");
      expect(report.computeVerdict).toBe("FAIL");
    });
  });
});

describe("load drift policy", () => {
  test("thresholds are configurable, not baked into the comparison", async () => {
    await withTempRows(row(100, 1.0), row(140, 4.0), async (base, target) => {
      const strict = await diffBenchSnapshots(base, target);
      expect(strict.loadConfidence).toBe("LOAD_CONFOUNDED");

      const relaxed = await diffBenchSnapshots(base, target, {
        loadDriftAbs: 10,
        loadDriftRatio: 10,
      });
      expect(relaxed.loadConfidence).toBe("COMPARABLE");
    });
  });
});

describe("fresh capture assembly", () => {
  test("accepts rows that share one corpus digest", () => {
    const summary = summarizeFreshRows([row(100, 2.0), row(90, 2.1)]);
    expect(summary.rows).toHaveLength(2);
    expect(summary.corpusTotal).toBe(CORPUS.total);
    expect(summary.digest).toBe(CORPUS.digest);
  });

  test("refuses a capture that spans a corpus change", () => {
    const other = {
      ...CORPUS,
      digest: `sha256:${"b".repeat(SHA256_HEX_LENGTH)}`,
    };
    expect(() =>
      summarizeFreshRows([row(100, 2.0), row(90, 2.1, other)]),
    ).toThrow(/corpus changed during capture/);
  });

  test("refuses non-JSON child output", () => {
    expect(() => summarizeFreshRows(["not json"])).toThrow(/did not emit JSON/);
  });
});
