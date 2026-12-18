#!/usr/bin/env bash
# Re-vendor tests/fixtures/bun-resolve-upstream/ (and tests/aot/) from upstream.
# Usage: scripts/revendor_bun_resolve.sh <upstream-sha>
#
# Preserves repo-authored files: node_modules/harness/ (shim), UPSTREAM.md,
# HARNESS.md, and .vendor-manifest.json (regenerated at the end).
# Review the diff, re-run PINNED_SHA bump in scripts/verify_vendor_sha.ts to the
# same SHA first, update the wrapper pins in tests/bun_resolve_loaders.test.ts,
# then commit.
set -euo pipefail

SHA="${1:?usage: revendor_bun_resolve.sh <sha>}"
ROOT="$(git rev-parse --show-toplevel)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

git clone --depth 1 --filter=blob:none --sparse \
  https://github.com/oven-sh/bun.git "$TMP/bun"
git -C "$TMP/bun" fetch --depth 1 origin "$SHA"
git -C "$TMP/bun" sparse-checkout set test/js/bun/resolve test/aot
git -C "$TMP/bun" checkout "$SHA"

DEST="$ROOT/tests/fixtures/bun-resolve-upstream"
AOT_DEST="$ROOT/tests/aot"

# Delete vendored copies (keep shim + markers + manifest).
find "$DEST" -type f \
  -not -path "$DEST/node_modules/harness/*" \
  -not -name ".vendor-manifest.json" \
  -not -name "UPSTREAM.md" \
  -delete
rm -rf "$AOT_DEST"

mkdir -p "$DEST" "$DEST/resolve"
cp -R "$TMP/bun/test/js/bun/resolve/." "$DEST/resolve/"
cp -R "$TMP/bun/test/aot" "$AOT_DEST"

# Regenerate the manifest (verify_vendor_sha.ts must already pin $SHA).
bun "$ROOT/scripts/verify_vendor_sha.ts" --write

echo "Re-vendored from $SHA. Review the diff, update wrapper pins, then commit."
