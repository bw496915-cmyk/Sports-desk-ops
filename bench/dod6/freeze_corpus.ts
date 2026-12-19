#!/usr/bin/env bun
/**
 * Freeze a DOD6 login corpus for controlled comparisons.
 *
 *   bun run bench:corpus          read fixtures + live captures, write corpus + manifest
 *   bun run bench:corpus:check    verify the existing pair (count + digest), write nothing
 *
 * The login list is written to gitignored `Scratch/perf/dod6-corpus.jsonl`; only the PII-free
 * manifest (`bench/dod6/corpus.manifest.json`) is meant to be committed. This is an opt-in
 * workload: the benchmark uses the live corpus unless `--corpus-manifest=` selects this one.
 */

import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  BENCH_CORPUS_MANIFEST_PATH,
  BENCH_CORPUS_PATH,
  BENCH_CORPUS_SCHEMA,
  computeCorpusDigest,
  loadBenchCorpus,
} from "./corpus.ts";
import { readLiveBenchCorpus } from "./live_corpus.ts";

const check = process.argv.includes("--check");

if (check) {
  const loaded = await loadBenchCorpus();
  console.log(
    JSON.stringify(
      {
        manifest: BENCH_CORPUS_MANIFEST_PATH,
        corpus: loaded.path,
        count: loaded.logins.length,
        digest: loaded.digest,
        frozenAt: loaded.manifest.frozenAt,
        sources: loaded.manifest.sources,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const live = await readLiveBenchCorpus();
const logins = [...live.logins];

const manifest = {
  schema: BENCH_CORPUS_SCHEMA,
  frozenAt: new Date().toISOString(),
  corpusPath: BENCH_CORPUS_PATH,
  count: logins.length,
  digest: computeCorpusDigest(logins),
  sources: live.sources,
};

await mkdir(dirname(resolve(BENCH_CORPUS_PATH)), { recursive: true });
await Bun.write(BENCH_CORPUS_PATH, `${logins.join("\n")}\n`);
await Bun.write(
  BENCH_CORPUS_MANIFEST_PATH,
  `${JSON.stringify(manifest, null, 2)}\n`,
);

console.log(
  `froze ${logins.length} logins -> ${BENCH_CORPUS_PATH} (${manifest.digest})`,
);
console.log(`manifest -> ${BENCH_CORPUS_MANIFEST_PATH}`);
