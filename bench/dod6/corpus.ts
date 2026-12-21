/**
 * Frozen benchmark corpus: a digest-pinned login list plus a PII-free manifest.
 *
 * `corpus.manifest.json` is safe to commit (counts, source paths, timestamps, digest only).
 * The login list itself lives in gitignored `Scratch/perf/dod6-corpus.jsonl`, because it is derived
 * from live customer captures. The bench fails closed unless the list matches the manifest count
 * and digest, so a stale or substituted corpus cannot masquerade as the pinned baseline.
 */

import { z } from "zod";

export const BENCH_CORPUS_SCHEMA = "sportsdesk.bench.corpus/v1";

/** SHA-256 hex length; a format constant, not a tunable. */
export const SHA256_HEX_LENGTH = 64;
const CORPUS_DIGEST_PATTERN = new RegExp(
  `^sha256:[0-9a-f]{${SHA256_HEX_LENGTH}}$`,
);
export const BENCH_CORPUS_MANIFEST_PATH = "bench/dod6/corpus.manifest.json";
export const BENCH_CORPUS_PATH = "Scratch/perf/dod6-corpus.jsonl";

const isoDateSchema = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: "must be an ISO date-time",
  });

const sourceSchema = z.strictObject({
  path: z.string().min(1),
  logins: z.number().int().nonnegative(),
  capturedAt: isoDateSchema,
});

export const benchCorpusManifestSchema = z.strictObject({
  schema: z.literal(BENCH_CORPUS_SCHEMA),
  frozenAt: isoDateSchema,
  corpusPath: z.string().min(1),
  count: z.number().int().positive(),
  digest: z.string().regex(CORPUS_DIGEST_PATTERN),
  sources: z.array(sourceSchema).min(1),
});

export type BenchCorpusSource = z.infer<typeof sourceSchema>;
export type BenchCorpusManifest = z.infer<typeof benchCorpusManifestSchema>;

export interface LoadedBenchCorpus {
  readonly path: string;
  readonly manifest: BenchCorpusManifest;
  readonly logins: readonly string[];
  readonly digest: string;
}

export class BenchCorpusError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BenchCorpusError";
  }
}

/** Canonical form: sorted logins, newline-separated, trailing newline. */
export function computeCorpusDigest(logins: readonly string[]): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${logins.join("\n")}\n`);
  return `sha256:${hasher.digest("hex")}`;
}

export function parseCorpusManifest(
  raw: unknown,
  source: string = "<inline>",
): BenchCorpusManifest {
  const result = benchCorpusManifestSchema.safeParse(raw);
  if (!result.success) {
    throw new BenchCorpusError(
      `${source}: ${result.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`,
      { cause: result.error },
    );
  }
  return result.data;
}

/**
 * Login list rules: non-empty, trimmed, strictly increasing. Enforcing sorted uniqueness makes the
 * digest canonical and makes duplicate/silent-loss bugs visible instead of changing the workload.
 */
export function parseCorpusLines(
  text: string,
  source: string = "<inline>",
): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) {
    throw new BenchCorpusError(`${source}: corpus is empty`);
  }
  for (const [index, login] of lines.entries()) {
    if (login.length === 0 || login.trim() !== login) {
      throw new BenchCorpusError(
        `${source}:${index + 1}: login must be non-empty and trimmed`,
      );
    }
    const previous = lines[index - 1];
    if (previous !== undefined && previous >= login) {
      throw new BenchCorpusError(
        `${source}:${index + 1}: logins must be strictly increasing ("${previous}" >= "${login}")`,
      );
    }
  }
  return lines;
}

async function readText(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new BenchCorpusError(
      `${path}: missing; run \`bun run bench:corpus\` to freeze the current corpus`,
    );
  }
  return file.text();
}

/** Load the manifest + login list and verify count and digest before returning either. */
export async function loadBenchCorpus(
  manifestPath: string = BENCH_CORPUS_MANIFEST_PATH,
): Promise<LoadedBenchCorpus> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readText(manifestPath));
  } catch (cause) {
    if (cause instanceof BenchCorpusError) throw cause;
    throw new BenchCorpusError(`${manifestPath}: invalid JSON`, { cause });
  }
  const manifest = parseCorpusManifest(raw, manifestPath);

  const corpusPath = manifest.corpusPath;
  const logins = parseCorpusLines(await readText(corpusPath), corpusPath);
  const digest = computeCorpusDigest(logins);

  if (logins.length !== manifest.count) {
    throw new BenchCorpusError(
      `${corpusPath}: ${logins.length} logins, manifest declares ${manifest.count}`,
    );
  }
  if (digest !== manifest.digest) {
    throw new BenchCorpusError(
      `${corpusPath}: digest ${digest} does not match manifest ${manifest.digest}`,
    );
  }

  return Object.freeze({
    path: corpusPath,
    manifest,
    logins: Object.freeze(logins),
    digest,
  });
}
