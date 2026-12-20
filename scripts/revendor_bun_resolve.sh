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
# Upstream files NOT in the manifest are printed as UNMANIFESTED (discovery
# only — never silently dropped, never auto-copied; add them to the manifest
# deliberately when bumping the pin).
# Update PINNED_SHA in scripts/verify_vendor_sha.ts to the same SHA first —
# this script refuses to run when $SHA does not match the pinned SHA, so a
# mismatched run can never stamp the pinned SHA onto foreign bytes.
# Review the diff, update wrapper pins, then commit.
set -euo pipefail

SHA="${1:?usage: revendor_bun_resolve.sh <sha>}"
ROOT="$(git rev-parse --show-toplevel)"
PINNED_SHA="$(grep -oE 'PINNED_SHA = "[0-9a-f]{40}"' "$ROOT/scripts/verify_vendor_sha.ts" | grep -oE '[0-9a-f]{40}')"
case "$PINNED_SHA" in
  "$SHA"*)
    if [ "${#SHA}" -lt 7 ]; then
      echo "ERR_REVENDOR_SHA: SHA prefix too short (${#SHA} chars, need >= 7)" >&2
      exit 1
    fi
    # git fetch cannot resolve short SHAs; expand to the pinned full SHA.
    SHA="$PINNED_SHA"
    ;;
  *)
    echo "ERR_REVENDOR_SHA: requested $SHA does not match pinned $PINNED_SHA in scripts/verify_vendor_sha.ts; update PINNED_SHA first (and this script's manifest expectations), then re-run" >&2
    exit 1
    ;;
esac
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

git clone --depth 1 --filter=blob:none --sparse \
  https://github.com/oven-sh/bun.git "$TMP/bun"
git -C "$TMP/bun" fetch --depth 1 origin "$SHA"
# Narrow sparse checkout: full resolve tree (small) plus only the three
# vendored test/aot files. Upstream test/aot has ~76k files; discovery below
# uses `git ls-tree` instead of the filesystem, so nothing is lost.
git -C "$TMP/bun" sparse-checkout set --no-cone \
  "/test/js/bun/resolve/**" \
  "/test/aot/hardened.ts" \
  "/test/aot/harness/capabilities.ts" \
  "/test/aot/harness/builtin-table.ts"
git -C "$TMP/bun" checkout "$SHA"

UPSTREAM="$TMP/bun" ROOT="$ROOT" SHA="$SHA" python3 - <<'PY'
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
            print(f"PRUNED {rel}")
            path.unlink()

# Discovery: upstream files with no manifest entry, mapped through the local
# layout. Printed only — never copied implicitly.
manifest_paths = {e["path"] for e in manifest["files"]}
ROOT_FILES_AT_VENDOR_ROOT = {
    "esModule.test.ts",
    "import-meta-resolve.test.mjs",
    "an-empty-file-with-a-strange-extension.weird",
}
LOADER_DIRS = {"yaml", "xml", "json5", "png"}

def local_rel_for(up_rel: str) -> str:
    if up_rel.startswith("test/aot/"):
        return "tests/aot/" + up_rel[len("test/aot/"):]
    rest = up_rel[len("test/js/bun/resolve/"):]
    first = rest.split("/", 1)[0]
    if first in LOADER_DIRS or rest in ROOT_FILES_AT_VENDOR_ROOT:
        return vendor_prefix + rest
    return vendor_prefix + "resolve/" + rest

import subprocess

tree = subprocess.run(
    ["git", "-C", str(upstream), "ls-tree", "-r", "--name-only", "-z",
     os.environ["SHA"], "--", "test/js/bun/resolve", "test/aot"],
    capture_output=True, check=True,
).stdout.decode().split("\0")
unmanifested = []
for up_rel in tree:
    if not up_rel:
        continue
    local = local_rel_for(up_rel)
    if local not in manifest_paths:
        unmanifested.append(local)
aot_unmanifested = sorted(r for r in unmanifested if r.startswith("tests/aot/"))
vendor_unmanifested = sorted(r for r in unmanifested if not r.startswith("tests/aot/"))
for rel in vendor_unmanifested[:50]:
    print(f"UNMANIFESTED {rel}")
if len(vendor_unmanifested) > 50:
    print(f"UNMANIFESTED ... and {len(vendor_unmanifested) - 50} more under {vendor_prefix}")
for rel in aot_unmanifested[:10]:
    print(f"UNMANIFESTED {rel}")
if aot_unmanifested:
    print(f"UNMANIFESTED ... and {len(aot_unmanifested)} total under tests/aot/ (only the hardened chain is vendored)")
if unmanifested:
    print(f"revendor: {len(unmanifested)} upstream file(s) not in manifest (add deliberately when bumping the pin)")
PY

# Regenerate the manifest (verify_vendor_sha.ts must already pin $SHA).
bun "$ROOT/scripts/verify_vendor_sha.ts" --write

echo "Re-vendored from $SHA. Review the diff, update wrapper pins, then commit."
