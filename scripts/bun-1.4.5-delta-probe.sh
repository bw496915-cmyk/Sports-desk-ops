#!/usr/bin/env bash
# ============================================================================
# bun-1.4.5-delta-probe.sh — hermetic probes for the 1.4.5 build/peer deltas.
#
# These complement scripts/bun-1.4.4-probe.sh. Every probe runs in its own
# temp directory, uses local `file:` packages (no registry), and never touches
# the checkout. PASS means the repo-relevant behaviour holds; FAIL means it
# does not. The direct `--disallow-code-generation-from-strings` build flag is
# recorded either way: on 1.4.5 it is silently ignored, so the exec-argv form is
# the one the repo must use.
#
#   scripts/bun-1.4.5-delta-probe.sh
#   scripts/bun-1.4.5-delta-probe.sh --verbose
# ============================================================================
set -u
set +e

VERBOSE=0
for arg in "$@"; do
  case "$arg" in
    --verbose) VERBOSE=1 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/bun145probe.XXXXXX")"
cleanup() { rm -rf "$ROOT"; }
trap cleanup EXIT

PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); printf 'PASS  %-30s %s\n' "$1" "$2"; }
fail() { FAIL=$((FAIL+1)); printf 'FAIL  %-30s %s\n' "$1" "$2"; }
run() { if [ "$VERBOSE" = 1 ]; then "$@"; else "$@" >/dev/null 2>&1; fi; }

# Keep the probe independent of the machine config (frozenLockfile, linker,
# release age, registry) and of any ambient strict-mode option.
mkdir -p "$ROOT/home" "$ROOT/xdg" "$ROOT/bun" "$ROOT/cache"
: > "$ROOT/empty.npmrc"
export HOME="$ROOT/home"
export XDG_CONFIG_HOME="$ROOT/xdg"
export BUN_INSTALL="$ROOT/bun"
export BUN_INSTALL_CACHE_DIR="$ROOT/cache"
export NPM_CONFIG_USERCONFIG="$ROOT/empty.npmrc"
export BUN_INSTALL_GLOBAL_STORE=false
export BUN_OPTIONS=""
export NODE_OPTIONS=""
export NO_PROXY="*"
export no_proxy="*"

# ---- P1: the compiled-build strict flag needs the exec-argv form --------------
mkdir -p "$ROOT/p1"
cat > "$ROOT/p1/main.ts" <<'EOF'
console.log("start");
new Function("return 1 + 1")();
console.log("after");
EOF
run bun build "$ROOT/p1/main.ts" --compile --outfile "$ROOT/p1/control"
run bun build "$ROOT/p1/main.ts" --compile \
  --disallow-code-generation-from-strings=strict --outfile "$ROOT/p1/direct"
run bun build "$ROOT/p1/main.ts" --compile \
  --compile-exec-argv=--disallow-code-generation-from-strings=strict \
  --outfile "$ROOT/p1/execargv"
( cd "$ROOT/p1" && ./control >control.out 2>&1 ); control_code=$?
( cd "$ROOT/p1" && ./direct >direct.out 2>&1 ); direct_code=$?
( cd "$ROOT/p1" && ./execargv >execargv.out 2>&1 ); execargv_code=$?
direct_blocks=no
if [ "$direct_code" -ne 0 ] && grep -q "EvalError" "$ROOT/p1/direct.out"; then
  direct_blocks=yes
fi
execargv_blocks=no
if [ "$execargv_code" -ne 0 ] && grep -q "EvalError" "$ROOT/p1/execargv.out"; then
  execargv_blocks=yes
fi
if [ "$control_code" -eq 0 ] && [ "$execargv_blocks" = yes ]; then
  if [ "$direct_blocks" = yes ]; then
    pass compile-strict "exec-argv and direct flag both block eval"
  else
    pass compile-strict "exec-argv blocks; direct build flag ignored on this runtime"
  fi
else
  fail compile-strict "control=$control_code execargv=$execargv_blocks direct=$direct_blocks"
fi

# ---- P2: root express@4 does not replace a dependent's express@5 ------------
mkdir -p "$ROOT/p2"/{express4,express5,peer4,sdk,app4,app5}
printf '%s' '{"name":"express","version":"4.20.0","main":"index.js"}' > "$ROOT/p2/express4/package.json"
printf '%s' '{"name":"express","version":"5.3.0","main":"index.js"}' > "$ROOT/p2/express5/package.json"
printf '%s' '{"name":"peer4","version":"1.0.0","main":"index.js","peerDependencies":{"express":"^4.20.0"}}' > "$ROOT/p2/peer4/package.json"
printf '%s' '{"name":"sdk","version":"1.0.0","main":"index.js","dependencies":{"express":"file:../express5"}}' > "$ROOT/p2/sdk/package.json"
printf '%s' '{"name":"app4","version":"1.0.0","private":true,"dependencies":{"peer4":"file:../peer4","sdk":"file:../sdk","express":"file:../express4"}}' > "$ROOT/p2/app4/package.json"
printf '%s' '{"name":"app5","version":"1.0.0","private":true,"dependencies":{"peer4":"file:../peer4","sdk":"file:../sdk","express":"file:../express5"}}' > "$ROOT/p2/app5/package.json"
for pkg in express4 express5 peer4 sdk; do
  printf 'module.exports = {};\n' > "$ROOT/p2/$pkg/index.js"
done
run bash -c "cd '$ROOT/p2/app4' && bun install --linker=hoisted --ignore-scripts"
root4="$(cd "$ROOT/p2/app4" && bun -e 'console.log((await Bun.file("node_modules/express/package.json").json()).version)')"
nested5="$(cd "$ROOT/p2/app4" && bun -e 'try { console.log((await Bun.file("node_modules/sdk/node_modules/express/package.json").json()).version) } catch { console.log("missing") }')"
if [ "$root4" = "4.20.0" ] && [ "$nested5" = "5.3.0" ]; then
  pass peer-root-dep "root express 4.20.0; sdk keeps nested express 5.3.0"
else
  fail peer-root-dep "root=$root4 nested=$nested5"
fi

# The static peer walk catches the out-of-range root; a frozen install does not.
cat > "$ROOT/p2/check.ts" <<EOF
import { collectPeerProblems, formatPeerProblem } from "$REPO/lib/peer_satisfaction.ts";
const root = process.argv[2] ?? process.cwd();
console.log(collectPeerProblems(root).map(formatPeerProblem).join("\n"));
EOF
run bash -c "cd '$ROOT/p2/app5' && bun install --linker=hoisted --ignore-scripts"
root5="$(cd "$ROOT/p2/app5" && bun -e 'console.log((await Bun.file("node_modules/express/package.json").json()).version)')"
peer_problems="$(bun "$ROOT/p2/check.ts" "$ROOT/p2/app5")"
frozen_out="$(cd "$ROOT/p2/app5" && bun install --frozen-lockfile --linker=hoisted --ignore-scripts --verbose 2>&1)"
frozen_code=$?
peer_ok=no
if printf '%s' "$peer_problems" | grep -Fq 'peer4@1.0.0 -> express@5.3.0 outside "^4.20.0"'; then
  peer_ok=yes
fi
frozen_warned=no
if printf '%s' "$frozen_out" | grep -q "incorrect peer dependency"; then
  frozen_warned=yes
fi
if [ "$root5" = "5.3.0" ] && [ "$peer_ok" = yes ] && [ "$frozen_code" -eq 0 ] && [ "$frozen_warned" = no ]; then
  pass peer-frozen-gate "static walk names the out-of-range peer; frozen --verbose stays silent"
else
  fail peer-frozen-gate "root=$root5 static=$peer_ok frozen=$frozen_code warned=$frozen_warned"
fi

# ---- P3: bunx --env-file resolves after --cwd --------------------------------
mkdir -p "$ROOT/p3/hello" "$ROOT/p3/app"
printf '%s' '{"name":"hello","version":"1.0.0","bin":{"hello":"./hello.js"}}' > "$ROOT/p3/hello/package.json"
cat > "$ROOT/p3/hello/hello.js" <<'EOF'
#!/usr/bin/env bun
console.log("PROBE=" + (process.env.PROBE ?? "<unset>"));
EOF
chmod +x "$ROOT/p3/hello/hello.js"
printf '%s' 'PROBE=from-env' > "$ROOT/p3/app/env"
printf '%s' '{"name":"app3","version":"1.0.0","private":true,"dependencies":{"hello":"file:../hello"}}' > "$ROOT/p3/app/package.json"
run bash -c "cd '$ROOT/p3/app' && bun install --linker=hoisted --ignore-scripts"
env_ok="$(cd "$ROOT/p3" && bunx --no-install --cwd app --env-file env hello 2>&1)"
env_trap="$(cd "$ROOT/p3" && bunx --no-install --cwd app --env-file app/env hello 2>&1)"
if printf '%s' "$env_ok" | grep -q "PROBE=from-env" \
   && printf '%s' "$env_trap" | grep -q "PROBE=<unset>"; then
  pass bunx-env-cwd "env file resolves inside --cwd; app/env is silently unset"
else
  fail bunx-env-cwd "ok='$env_ok' trap='$env_trap'"
fi

# ---- P4: workspace extglob selects the intended packages --------------------
mkdir -p "$ROOT/p4"/packages/{a,b,internal}
printf '%s' '{"name":"extglob-root","version":"1.0.0","private":true,"workspaces":["packages/!(internal)"]}' > "$ROOT/p4/package.json"
for pkg in a b internal; do
  printf '{"name":"%s","version":"1.0.0"}' "$pkg" > "$ROOT/p4/packages/$pkg/package.json"
done
run bash -c "cd '$ROOT/p4' && bun install --linker=hoisted --ignore-scripts"
if [ -e "$ROOT/p4/node_modules/a" ] && [ -e "$ROOT/p4/node_modules/b" ] \
   && [ ! -e "$ROOT/p4/node_modules/internal" ]; then
  pass glob-extglob "packages/!(internal) links a/b and excludes internal"
else
  fail glob-extglob "workspace extglob did not select a/b or included internal"
fi

# ---- P5: bun pm ls --depth accepts only 0 -----------------------------------
mkdir -p "$ROOT/p5/local"
printf '%s' '{"name":"local","version":"1.0.0","main":"index.js"}' > "$ROOT/p5/local/package.json"
printf 'module.exports = {};\n' > "$ROOT/p5/local/index.js"
printf '%s' '{"name":"app5ls","version":"1.0.0","private":true,"dependencies":{"local":"file:./local"}}' > "$ROOT/p5/package.json"
run bash -c "cd '$ROOT/p5' && bun install --linker=hoisted --ignore-scripts"
depth2_out="$(cd "$ROOT/p5" && bun pm ls --depth=2 2>&1)"; depth2_code=$?
depth0_out="$(cd "$ROOT/p5" && bun pm ls --depth=0 2>&1)"; depth0_code=$?
if [ "$depth2_code" -ne 0 ] && printf '%s' "$depth2_out" | grep -q "only accepts 0" \
   && [ "$depth0_code" -eq 0 ]; then
  pass pm-ls-depth "--depth=2 exits $depth2_code naming the only accepted value; --depth=0 exits 0"
else
  fail pm-ls-depth "depth2=$depth2_code depth0=$depth0_code out='$depth2_out'"
fi

# ---- P6: link: path is a symlink; linked deps are not installed -------------
mkdir -p "$ROOT/p6/root/vendor/x" "$ROOT/p6/root/vendor/y" "$ROOT/p6/bare"
printf '%s' '{"name":"x","version":"1.0.0","main":"index.js","dependencies":{"y":"file:../y"},"scripts":{"postinstall":"touch linked-ran"}}' > "$ROOT/p6/root/vendor/x/package.json"
printf '%s' '{"name":"y","version":"1.0.0","main":"index.js"}' > "$ROOT/p6/root/vendor/y/package.json"
printf 'module.exports = {};\n' > "$ROOT/p6/root/vendor/x/index.js"
printf 'module.exports = {};\n' > "$ROOT/p6/root/vendor/y/index.js"
printf '%s' '{"name":"link-root","version":"1.0.0","private":true,"dependencies":{"x":"link:./vendor/x"}}' > "$ROOT/p6/root/package.json"
run bash -c "cd '$ROOT/p6/root' && bun install --linker=hoisted"
if [ -L "$ROOT/p6/root/node_modules/x" ] \
   && [ ! -d "$ROOT/p6/root/vendor/x/node_modules" ] \
   && [ ! -f "$ROOT/p6/root/vendor/x/linked-ran" ] \
   && [ ! -f "$ROOT/p6/root/linked-ran" ]; then
  pass link-path "link:./vendor/x is a symlink; linked deps and scripts stay unrun"
else
  fail link-path "symlink missing, linked deps installed, or linked postinstall ran"
fi

printf '%s' '{"name":"link-bare","version":"1.0.0","private":true,"dependencies":{"barepkg":"link:barepkg"}}' > "$ROOT/p6/bare/package.json"
bare_out="$(cd "$ROOT/p6/bare" && bun install --linker=hoisted --ignore-scripts 2>&1)"
bare_code=$?
if [ "$bare_code" -ne 0 ] && printf '%s' "$bare_out" | grep -q "is not linked"; then
  pass link-bare "bare link:barepkg fails as an unregistered bun link"
else
  fail link-bare "exit=$bare_code out='$bare_out'"
fi

# ---- P7: bun pm diff local folders (--json supply-chain notes + path filter) -
mkdir -p "$ROOT/p7/a" "$ROOT/p7/b"
printf '%s\n' '{"name":"demo","version":"1.0.0"}' > "$ROOT/p7/a/package.json"
printf 'export const x = 1;\n' > "$ROOT/p7/a/index.js"
printf '%s\n' '{"name":"demo","version":"1.1.0","scripts":{"postinstall":"echo hi"}}' > "$ROOT/p7/b/package.json"
printf 'import { exec } from "node:child_process";\nexport const x = eval("1+1");\n' > "$ROOT/p7/b/index.js"
printf '#!/bin/sh\necho ok\n' > "$ROOT/p7/b/run.sh"
chmod 755 "$ROOT/p7/b/run.sh"

diff_json="$(NO_COLOR=1 bun pm diff "$ROOT/p7/a" "$ROOT/p7/b" --json 2>&1)"
diff_code=$?
if [ "$diff_code" -eq 0 ] \
   && printf '%s' "$diff_json" | grep -q 'postinstall script added' \
   && printf '%s' "$diff_json" | grep -q 'node:child_process' \
   && printf '%s' "$diff_json" | grep -q 'eval()' \
   && printf '%s' "$diff_json" | grep -q 'new executable file run.sh'; then
  pass pm-diff-json "bun pm diff --json flags postinstall, node:child_process, eval(), and +x file"
else
  fail pm-diff-json "exit=$diff_code out='$diff_json'"
fi

diff_filtered="$(NO_COLOR=1 bun pm diff "$ROOT/p7/a" "$ROOT/p7/b" index.js --json 2>&1)"
diff_filter_code=$?
if [ "$diff_filter_code" -eq 0 ] \
   && printf '%s' "$diff_filtered" | grep -q 'node:child_process' \
   && ! printf '%s' "$diff_filtered" | grep -q 'postinstall script added'; then
  pass pm-diff-path-filter "path filter excluding package.json omits manifest notes while keeping code notes"
else
  fail pm-diff-path-filter "exit=$diff_filter_code out='$diff_filtered'"
fi

# ---- P8: bun pm cache rm/prune --dry-run + bun pm --help CLI surface --------
mkdir -p "$ROOT/cache-dry"
printf 'marker\n' > "$ROOT/cache-dry/keep.bin"
rm_dry_out="$(BUN_INSTALL_CACHE_DIR="$ROOT/cache-dry" bun pm cache rm --dry-run 2>&1)"
rm_dry_code=$?
prune_dry_out="$(BUN_INSTALL_CACHE_DIR="$ROOT/cache-dry" bun pm cache prune --max-age 30 --dry-run 2>&1)"
prune_dry_code=$?
if [ "$rm_dry_code" -eq 0 ] && [ "$prune_dry_code" -eq 0 ] \
   && [ -f "$ROOT/cache-dry/keep.bin" ] \
   && printf '%s' "$rm_dry_out" | grep -qi 'dry run'; then
  pass pm-cache-dry-run "cache rm --dry-run and cache prune --max-age 30 --dry-run leave cache intact"
else
  fail pm-cache-dry-run "rm=$rm_dry_code prune=$prune_dry_code out='$rm_dry_out' / '$prune_dry_out'"
fi

pm_help="$(bun pm --help 2>&1)"
if printf '%s' "$pm_help" | grep -q 'bun pm diff' \
   && printf '%s' "$pm_help" | grep -q 'bun pm scan' \
   && printf '%s' "$pm_help" | grep -q 'bun pm why' \
   && printf '%s' "$pm_help" | grep -q 'bun pm view'; then
  pass pm-cli-help-surface "bun pm --help exposes diff, scan, why, and view on 1.4.5"
else
  fail pm-cli-help-surface "missing expected bun pm subcommands in help"
fi

# ---- P9: bun pm diff flags terminal escapes and Trojan Source bidi controls --
mkdir -p "$ROOT/p9/a" "$ROOT/p9/b"
printf '%s\n' '{"name":"bidi","version":"1.0.0"}' > "$ROOT/p9/a/package.json"
printf 'export const s = "ok";\n' > "$ROOT/p9/a/a.js"
printf '%s\n' '{"name":"bidi","version":"1.0.1"}' > "$ROOT/p9/b/package.json"
bun -e 'await Bun.write(process.argv[1], "export const s = \"ok\u202e\x1b[31m\";\n");' "$ROOT/p9/b/a.js"
bidi_json="$(NO_COLOR=1 bun pm diff "$ROOT/p9/a" "$ROOT/p9/b" --json 2>&1)"
bidi_code=$?
if [ "$bidi_code" -eq 0 ] \
   && printf '%s' "$bidi_json" | grep -q 'terminal escape sequences' \
   && printf '%s' "$bidi_json" | grep -q 'bidirectional text controls'; then
  pass pm-diff-trojan-source "bun pm diff --json flags ANSI escapes and U+202E Trojan Source controls"
else
  fail pm-diff-trojan-source "exit=$bidi_code out='$bidi_json'"
fi

# ---- P10: bun pm hash vs hash-print on text bun.lock + why + licenses --prod -
mkdir -p "$ROOT/p10/deps/leaf" "$ROOT/p10/deps/mid" "$ROOT/p10/deps/devp"
printf '%s\n' '{"name":"leaf","version":"1.0.0","license":"MIT","scripts":{"postinstall":"touch leaf-ran"}}' > "$ROOT/p10/deps/leaf/package.json"
printf 'export const v = 1;\n' > "$ROOT/p10/deps/leaf/index.js"
printf '%s\n' '{"name":"mid","version":"1.0.0","license":"Apache-2.0","dependencies":{"leaf":"file:../leaf"}}' > "$ROOT/p10/deps/mid/package.json"
printf 'export const m = 1;\n' > "$ROOT/p10/deps/mid/index.js"
printf '%s\n' '{"name":"devp","version":"1.0.0","license":"ISC"}' > "$ROOT/p10/deps/devp/package.json"
printf 'export const d = 1;\n' > "$ROOT/p10/deps/devp/index.js"
printf '%s\n' '{"name":"app10","version":"1.0.0","private":true,"dependencies":{"mid":"file:./deps/mid"},"devDependencies":{"devp":"file:./deps/devp"}}' > "$ROOT/p10/package.json"
run bash -c "cd '$ROOT/p10' && bun install --linker=hoisted"

hash_val="$(cd "$ROOT/p10" && bun pm hash 2>/dev/null)"
hash_print="$(cd "$ROOT/p10" && bun pm hash-print 2>/dev/null)"
if [ -n "$hash_val" ] && [ "$hash_val" != "0000000000000000-0000000000000000-0000000000000000-0000000000000000" ] \
   && [ "$hash_print" = "0000000000000000-0000000000000000-0000000000000000-0000000000000000" ]; then
  pass pm-hash-print-text-lock "bun pm hash returns non-zero digest; hash-print prints all-zeros on text bun.lock"
else
  fail pm-hash-print-text-lock "hash='$hash_val' hash-print='$hash_print'"
fi

why_out="$(cd "$ROOT/p10" && NO_COLOR=1 bun pm why leaf 2>&1)"
why_code=$?
lic_out="$(cd "$ROOT/p10" && NO_COLOR=1 bun pm licenses --prod --json 2>&1)"
lic_code=$?
if [ "$why_code" -eq 0 ] && [ "$lic_code" -eq 0 ] \
   && printf '%s' "$why_out" | grep -q 'mid@deps/mid' \
   && printf '%s' "$lic_out" | grep -q 'Apache-2.0' \
   && ! printf '%s' "$lic_out" | grep -q '"ISC"'; then
  pass pm-why-and-licenses "bun pm why traces file: chains; licenses --prod --json omits devDependencies"
else
  fail pm-why-and-licenses "why=$why_code lic=$lic_code"
fi

# ---- P11: bun pm trust --all --dry-run (direct vs transitive file: dep) ------
trans_trust_out="$(cd "$ROOT/p10" && NO_COLOR=1 bun pm trust --all --dry-run 2>&1)"
trans_trust_code=$?

mkdir -p "$ROOT/p11/dep"
printf '%s\n' '{"name":"dep","version":"1.0.0","scripts":{"postinstall":"touch ran.flag"}}' > "$ROOT/p11/dep/package.json"
printf '%s\n' '{"name":"app11","version":"1.0.0","private":true,"dependencies":{"dep":"file:./dep"}}' > "$ROOT/p11/package.json"
run bash -c "cd '$ROOT/p11' && bun install --linker=hoisted"
direct_trust_out="$(cd "$ROOT/p11" && NO_COLOR=1 bun pm trust --all --dry-run 2>&1)"
direct_trust_code=$?
if [ "$direct_trust_code" -eq 0 ] \
   && printf '%s' "$direct_trust_out" | grep -q 'would run 1 script' \
   && [ ! -e "$ROOT/p11/node_modules/dep/ran.flag" ] \
   && ! grep -q 'trustedDependencies' "$ROOT/p11/package.json" \
   && [ "$trans_trust_code" -ne 0 ] \
   && printf '%s' "$trans_trust_out" | grep -q 'cannot trust by name'; then
  pass pm-trust-dry-run "direct file: trust --dry-run previews without running/mutating; transitive exits 1"
else
  fail pm-trust-dry-run "direct=$direct_trust_code trans=$trans_trust_code"
fi

# ---- P12: bun pm pkg get/set/delete/fix round-trip ---------------------------
mkdir -p "$ROOT/p12"
printf '%s\n' '{"name":"pkg12","version":"1.0.0"}' > "$ROOT/p12/package.json"
(cd "$ROOT/p12" && bun pm pkg set description=hello >/dev/null 2>&1)
pkg_get="$(cd "$ROOT/p12" && bun pm pkg get name description 2>/dev/null)"
(cd "$ROOT/p12" && bun pm pkg delete description >/dev/null 2>&1 && bun pm pkg fix >/dev/null 2>&1)
pkg_after="$(cat "$ROOT/p12/package.json")"
if printf '%s' "$pkg_get" | grep -q '"hello"' && ! printf '%s' "$pkg_after" | grep -q 'description'; then
  pass pm-pkg-crud "bun pm pkg get/set/delete/fix round-trips package.json cleanly"
else
  fail pm-pkg-crud "get='$pkg_get' after='$pkg_after'"
fi

echo
printf 'summary: %d pass, %d fail\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then exit 1; fi
exit 0
