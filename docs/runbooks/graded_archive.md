# Recover the graded inputs for a BookLedger publish

The publisher archives both local files before any ledger POST in default, full, graded-only and wagers-only modes. The wager tick still uses today's outcomes only. Prune-only bypasses the archive. A dry run reads the inputs and reports hashes under `archivePreview` without writing to R2 or the ledger.

## Collector configuration

- Keep `Scratch/graded/graded-today.json` and `Scratch/graded/graded-scheduled.json` in the collector checkout. Each must be a UTF-8 JSON array of objects. An explicit empty array has zero rows. Missing, malformed or changing inputs stop the run. The collector should replace completed files atomically.
- Give the collector's existing private environment file `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` with read and write access to the private `f402-backups` bucket. Keep the existing reports access and `LEDGER_WRITE_TOKEN`. The archive uses the account's Cloudflare endpoint regardless of the reports bucket or custom S3 endpoint. Never put credentials into the plist, logs or source control.
- Verify the account has an enabled indefinite lock named `immutable-graded-v1` on `graded/v1/` in `f402-backups`. Keep the bucket private. The publisher cannot administer or inspect bucket locks with object credentials. Monitor configuration drift separately. Removing the rule would remove server-side protection against overwrite and deletion.

## Verify a batch

Run `bun scripts/publish_book_ledger.ts --graded-only --dry-run` first. Check the two row counts, byte lengths and SHA-256 digests. On the next normal publish, find `graded_archive_verified` on stderr. Its batch ID, manifest key and SHA-256 are available even if a later ledger operation fails. A manifest proves capture archival only. Check the final ledger result separately.

The collector uploads the original bytes under `graded/v1/sha256/<sha256>/<original-filename>` with create-only writes. Existing bytes must match the digest and size. After verifying both objects, the collector writes and verifies `graded/v1/batches/<batchId>.json`. A failed attempt may leave one reusable object. A retry with a fresh batch ID writes a new manifest. A missing or corrupt read-back stops all ledger writes. Check R2 permissions, connectivity and capture integrity before retrying. Never replace a conflicting object.

## Restore into an isolated directory

1. Use the logged key to download the manifest from the private bucket. Compare its SHA-256 with the logged digest and check the batch ID. The UTC `capturedAt` is the collector's file read time.
2. Download each `files[].key` into a new private directory under its `name`. Never overwrite the live collector inputs. Verify both `byteLength` and `sha256` before parsing. For example, run `wc -c graded-*.json` and `shasum -a 256 graded-*.json` in that directory.
3. Compare the two JSON array lengths with the manifest. For a separate reconciliation, pass the recovered paths to the graded audit CLI with `--today` and `--scheduled`. The December 11 count assertion applies only to the specific original snapshot.

These files contain private customer history. Keep recovered copies outside Git and restrict access to authorized operators.
