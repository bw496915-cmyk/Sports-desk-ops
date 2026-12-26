#!/usr/bin/env bash
# Enforce standalone DSH plugin bundle boundaries:
#   1. No cross-bundle imports (`../dsh-plugin*`) in any .js/.mjs file.
#   2. No parent-directory imports (`../`) in runtime .js files (market git installs
#      extract only the bundle subdirectory, so parent paths do not exist at runtime).
#   3. Only the allowlisted CLI-shelling bundles may ship a standalone copy of
#      `repo_path_resolve.js`, and every copy must stay byte-identical to
#      `dsh-plugin/repo_path_resolve.js` (no silent drift or unchecked re-copying).
set -euo pipefail

if [[ "${1:-}" == "--root" ]]; then
  if [[ -z "${2:-}" ]]; then
    echo "check-plugin-boundaries: --root requires a directory argument" >&2
    exit 2
  fi
  ROOT="$2"
else
  ROOT=$(git -C "${BASH_SOURCE%/*}/.." rev-parse --show-toplevel)
fi

CANONICAL_RESOLVER="${ROOT}/dsh-plugin/repo_path_resolve.js"
ALLOWED_RESOLVER_BUNDLES=" dsh-plugin dsh-plugin-security dsh-plugin-watchlist-autobet "
failed=0

for bundle in "$ROOT"/dsh-plugin "$ROOT"/dsh-plugin-*; do
  [[ -d "$bundle" ]] || continue
  name=$(basename "$bundle")

  while IFS= read -r hit; do
    [[ -z "$hit" ]] && continue
    echo "cross-bundle import in $name: $hit"
    failed=1
  done < <(
    rg -n "(from\\s+|import\\s+|(import|require)\\s*\\(\\s*)['\"]\\.\\./dsh-plugin" "$bundle" --glob '*.js' --glob '*.mjs' 2>/dev/null || true
  )

  while IFS= read -r hit; do
    [[ -z "$hit" ]] && continue
    echo "parent-escape import in runtime bundle $name: $hit"
    failed=1
  done < <(
    rg -n "(from\\s+|import\\s+|(import|require)\\s*\\(\\s*)['\"]\\.\\./" "$bundle" --glob '*.js' 2>/dev/null || true
  )

  resolver="${bundle}/repo_path_resolve.js"
  if [[ -f "$resolver" ]]; then
    if [[ "$ALLOWED_RESOLVER_BUNDLES" != *" ${name} "* ]]; then
      echo "unlisted repo_path_resolve.js copy in ${name}: do not copy-paste repo_path_resolve.js into new bundles without explicit review"
      failed=1
    elif [[ ! -f "$CANONICAL_RESOLVER" ]]; then
      echo "missing canonical resolver: dsh-plugin/repo_path_resolve.js"
      failed=1
    elif [[ "$name" != "dsh-plugin" ]] && ! cmp -s "$CANONICAL_RESOLVER" "$resolver"; then
      echo "drifted repo_path_resolve.js in ${name}: must stay byte-identical to dsh-plugin/repo_path_resolve.js"
      failed=1
    fi
  fi
done

if [[ "$failed" -ne 0 ]]; then
  echo "check-plugin-boundaries: FAILED"
  exit 1
fi

echo "check-plugin-boundaries: OK"
