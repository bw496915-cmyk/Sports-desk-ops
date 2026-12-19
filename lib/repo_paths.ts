/**
 * Repo-anchored paths.
 *
 * Every CLI here is run by an agent from an arbitrary cwd, so a bare `scratch/…` or
 * `docs/evidence/…` silently resolves against wherever the shell happened to be — writing a journal
 * to `/tmp/scratch/` and reading a ledger that isn't there. Derive the root from this module's own
 * location instead of guessing from the caller's cwd.
 */

import { dirname, join } from "node:path";

/** Absolute path to the checkout root (this module lives in `<root>/lib`). */
export const REPO_ROOT = dirname(import.meta.dir);

/** Append-only scratch journals; gitignored. */
export const SCRATCH_DIR = join(REPO_ROOT, "scratch");

/** Default request journal written by the limiter and read by the reporter. */
export const DEFAULT_REQUEST_JOURNAL_PATH = join(
  SCRATCH_DIR,
  "f402-requests.jsonl",
);

/** The evidence ledger the classification report reads tiers from. */
export const EVIDENCE_LEDGER_PATH = join(
  REPO_ROOT,
  "docs/evidence/ledger.json",
);
