#!/usr/bin/env bash
# Re-vendor tests/fixtures/bun-resolve-upstream/ (and tests/aot/) from upstream.
# Usage: scripts/revendor_bun_resolve.sh <upstream-sha>
#
# Manifest-driven: copies exactly the files listed in
# tests/fixtures/bun-resolve-upstream/.vendor-manifest.json from the upstream
# checkout, applying the local layout mapping:
#   tests/fixtures/bun-resolve-upstream/resolve/**  <- test/js/bun/resolve/**
#   tests/fixtures/bun-resolve-upstream/<rest>      <- test/js/bun/resolve/<rest>
#   tests/aot/**                                    <- test/aot/**
# Repo-authored files (harness shim, UPSTREAM.md, HARNESS.md, manifest) are
# preserved. Files in the manifest whose upstream source is gone are deleted.
# Update PINNED_SHA in scripts/verify_vendor_sha.ts to the same SHA first,
# review the diff, update wrapper pins, then commit.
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

UPSTREAM="$TMP/bun" ROOT="$ROOT" python3 - <<'PY'
import json, os, shutil
from pathlib import Path

root = Path(os.environ["ROOT"])
upstream = Path(os.environ["UPSTREAM"])
manifest_path = root / "tests/fixtures/bun-resolve-upstream/.vendor-manifest.json"
manifest = json.loads(manifest_path.read_text())
vendor_prefix = "tests/fixtures/bun-resolve-upstream/"

def source_for(rel: str) -> Path:
    if rel.startswith("tests/aot/"):
        return upstream / "test/aot" / rel[len("tests/aot/"):]
    rest = rel[len(vendor_prefix):]
    if rest.startswith("resolve/"):
        return upstream / "test/js/bun/resolve" / rest[len("resolve/"):]
    return upstream / "test/js/bun/resolve" / rest

kept = set()
for entry in manifest["files"]:
    rel = entry["path"]
    dest = root / rel
    src = source_for(rel)
    if src.exists():
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dest)
        kept.add(rel)
    elif dest.exists():
        dest.unlink()

# Remove stray files under vendored roots that are neither in the manifest
# nor repo-authored markers/shim.
def is_authored(rel: str) -> bool:
    return (
        "node_modules/harness/" in rel
        or rel.endswith(".vendor-manifest.json")
        or rel == "tests/fixtures/bun-resolve-upstream/UPSTREAM.md"
    )

for base in ["tests/fixtures/bun-resolve-upstream", "tests/aot"]:
    for path in (root / base).rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if rel not in kept and not is_authored(rel):
            path.unlink()
PY

# Regenerate the manifest (verify_vendor_sha.ts must already pin $SHA).
bun "$ROOT/scripts/verify_vendor_sha.ts" --write

echo "Re-vendored from $SHA. Review the diff, update wrapper pins, then commit."
