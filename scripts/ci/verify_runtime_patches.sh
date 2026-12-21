#!/usr/bin/env bash
# Check the reviewed sources for the Bun revision reported by the platform runner.
set -euo pipefail
bun_revision=${1:?pass the full Bun.revision}
[[ $bun_revision =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid Bun revision" >&2; exit 1; }
bun_source="https://raw.githubusercontent.com/oven-sh/bun/$bun_revision"

read_source() {
  curl --fail --silent --show-error --location --retry 3 --max-time 30 "$1"
}

verify_blob() {
  local source_url=$1 expected_blob=$2 actual_blob
  actual_blob=$(read_source "$source_url" | git hash-object --stdin)
  if [[ $actual_blob != "$expected_blob" ]]; then
    echo "Review $source_url: expected $expected_blob, found $actual_blob" >&2
    return 1
  fi
  echo "$actual_blob  $source_url"
}

# Reviewed at Bun 1.5.0 (9749a871a): upstream refactored poll registration
# (the 1.4.5-era close_without_closing_fd paths are gone), so these blobs pin
# the exact shipped sources; behavior is gated by the in-image regression
# suites in bun-runtime-regressions.yml.
verify_blob "$bun_source/src/io/PipeWriter.rs" be2d98e2e7ea173f9cd358acdfc869fcc6ca91bf
verify_blob "$bun_source/src/io/pipes.rs" 76e3b8c8b10fba619c506b8d863c4f3af333a1af

# Follow the WebKit dependency actually declared by this Bun revision.
# 1.5.0 spells it "autobuild-<40hex>"; older revisions used the bare hash.
webkit_revision=$(read_source "$bun_source/scripts/build/deps/webkit.ts" |
  sed -nE 's/^export const WEBKIT_VERSION = "(autobuild-)?([0-9a-f]{40})";$/\2/p')
[[ $webkit_revision =~ ^[0-9a-f]{40}$ ]] || { echo "Missing or ambiguous WebKit pin" >&2; exit 1; }
jsc_source="https://raw.githubusercontent.com/oven-sh/WebKit/$webkit_revision/Source/JavaScriptCore/runtime"
# Reviewed at the same autobuild WebKit pin (98ba5155): GC-safe slot clearing
# and the publication fence in the shipped engine.
verify_blob "$jsc_source/JSArray.cpp" fa6d5cce899231ddc0e6519bf4bffd0c0af46c50
verify_blob "$jsc_source/JSObject.cpp" 1e90efa0ebb3d8fe811edfc9c54ec8171fa2066e
