#!/usr/bin/env bash
# Run the tests a CI diff can reach, closing the two gaps `bun test --changed` leaves:
#
#   1. A clean checkout has no working-tree diff, so a bare `--changed` selects zero tests.
#      The gate must name a base (`--changed=<base>`) or it passes without running anything.
#   2. A deleted module has no import edge left in the graph, so `--changed` selects nothing
#      for it and its importers never run. Deletions are located from the diff and the
#      tracked test files (including colocated suites) are run explicitly; with no importer
#      found the full suite is the fallback.
#
# The base comes from CI_BASE_SHA (push events: the previous head) or CI_BASE_REF
# (pull_request: origin/<base branch>), so the run compares against the real diff.
set -euo pipefail

ROOT=$(git -C "${BASH_SOURCE%/*}/../.." rev-parse --show-toplevel)
cd "$ROOT"

base=""
if [[ -n "${CI_BASE_SHA:-}" && "${CI_BASE_SHA}" != "0000000000000000000000000000000000000000" ]] \
  && git cat-file -e "${CI_BASE_SHA}^{commit}" 2>/dev/null; then
  base="${CI_BASE_SHA}"
elif [[ -n "${CI_BASE_REF:-}" ]] && git rev-parse --verify --quiet "${CI_BASE_REF}" >/dev/null; then
  base="${CI_BASE_REF}"
elif [[ -n "${GITHUB_BASE_REF:-}" ]] && git rev-parse --verify --quiet "origin/${GITHUB_BASE_REF}" >/dev/null; then
  base="origin/${GITHUB_BASE_REF}"
elif git rev-parse --verify --quiet origin/main >/dev/null; then
  base="origin/main"
else
  echo "test-changed: no base ref available; running the full suite" >&2
  exec env PRETEST_SKIP=1 bun test --parallel
fi

echo "test-changed: base ${base}"

# Deleted modules cannot be selected by --changed. Exclude deleted test files themselves;
# their importers are not the tests that vanished.
deleted=$(
  git diff --name-only --diff-filter=D "${base}...HEAD" -- \
    '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs' 2>/dev/null \
    | grep -vE '^tests/' || true
)

if [[ -n "${deleted}" ]]; then
  echo "test-changed: deleted module(s) not reachable through --changed:"
  printf '%s\n' "${deleted}" | sed 's/^/  /'

  importers=()
  while IFS= read -r file; do
    [[ -z "${file}" ]] && continue
    stem=$(basename "${file}")
    stem="${stem%.*}"
    escaped=$(printf '%s' "${stem}" | sed 's/[][\\.^$*+?(){}|]/\\&/g')
    hits=$(
      # All tracked tests, including the colocated suites under lib/, scripts/, services/ and cli/.
      git grep -l -E "[\"'][^\"']*/${escaped}(\\.[a-z]+)?[\"']" -- \
        '*.test.ts' '*.test.tsx' 2>/dev/null || true
    )
    while IFS= read -r hit; do
      [[ -n "${hit}" ]] && importers+=("${hit}")
    done <<< "${hits}"
  done <<< "${deleted}"

  deduped=()
  while IFS= read -r hit; do
    [[ -n "${hit}" ]] && deduped+=("${hit}")
  done < <(printf '%s\n' "${importers[@]}" | sort -u)

  if [[ ${#deduped[@]} -gt 0 ]]; then
    echo "test-changed: running importer tests for the deletions:"
    printf '%s\n' "${deduped[@]}" | sed 's/^/  /'
    exec env PRETEST_SKIP=1 bun test --parallel "${deduped[@]}"
  fi

  echo "test-changed: no importer tests found for the deletions; running the full suite" >&2
  exec env PRETEST_SKIP=1 bun test --parallel
fi

exec env PRETEST_SKIP=1 bun test --parallel --changed="${base}"
