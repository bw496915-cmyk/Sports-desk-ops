# Office-cluster identifiers: git history scrub plan

**Status: PLAN ONLY. Nothing here has been run against the remote.** Rewriting history and
force-pushing need B's separate, explicit confirmation after the pre-flight checklist passes.

## 1. What leaked and what is already done

`lib/bet_ticker_ip_tracker_bridge.ts` hard-coded `PER_OFFICE_IP_TRACKER_CLUSTERS`: 13 office
entries with these fields: `officeAgentId`, `masterAgentId`, `sharedIpOrSubnet`,
`matchedLoginsInOffice`, `crossOfficeLogins[].loginId` / `.officeAgentId` and
`bridgedPolymarketWallets`. Measured 2026-12-09 from the registry: 41 customer logins, 18 office
agent IDs, 1 master agent ID, 25 IPv4 tokens (shared IPs plus subnet bases, excluding reserved
range bases such as `10.0.0.0`) and 34 wallet tokens.

- The registry now loads at runtime from the gitignored `config/private/office_clusters.json`
  (`OFFICE_CLUSTERS_PATH` overrides it): `lib/office_cluster_registry.ts`. The tracked template
  `config/private/office_clusters.example.json` holds fake data only.
- `bun run check:private-identifiers` (`scripts/check_private_identifiers.ts`) stores only SHA-256
  digests of those values (`config/private-identifier-hashes.json`) and fails CI when a tracked
  file holds more of them than `config/private-identifier-baseline.json` allows.

**The repository is public. Treat every value as already public and permanently exposed.** A
history rewrite reduces future casual discovery; it does not un-leak anything. Clones, forks,
caches, search-engine and archive crawls, and anything a third party mirrored are out of reach.
The values must be handled as compromised: B decides whether affected customers, offices or the
desk need notification, and whether any account, IP allow-list or wallet linkage should be
rotated or re-keyed. The master agent ID is also the value of the configured `F402_USER` secret
(the pre-commit secret scan flags it), so it is a login name for the operator account: confirm the
password and session tokens for that account were never exposed and consider rotating them.

## 2. HEAD is not clean yet (Phase 2 must come first)

The same values also exist outside the constant. Measured 2026-12-09 on this branch
(`bun run check:private-identifiers`; counts only):

| Value class                         | Tracked files at HEAD |
| ----------------------------------- | --------------------- |
| any removed value (content or path) | 234                   |
| customer logins, IPv4s or wallets   | 106                   |
| office / master agent IDs only      | 128                   |
| bet-path files (office IDs only)    | 2                     |

These are frozen by the baseline (path → count; a path whose name holds a value is keyed by
its digest), so they cannot grow, but they are still there: production registries (wallet
attribution maps, tier definitions, demo seeds), generated docs (`docs/graph.html`,
`docs/graph-live-feed.json`, `docs/backtest-4wk-cfb-nba.json`, SVG/PNG pipeline images), test
fixtures, `AGENTS.md` and 2 bet-path files. Removing them changes runtime output of those modules
and, for bet-path files, needs the bet-path approval; that is a separate PR per subsystem.

Scrubbing history before HEAD is clean is wasted work: `--replace-text` also rewrites HEAD, so it
would silently replace identifiers inside production registries (a behaviour change shipped by
a force-push, not a reviewed PR). **Order: Phase 2 PRs land, the baseline's `removedValues`
section is empty, then the history scrub.**

## 3. What a rewrite touches

Measured 2026-12-09 on a full (non-shallow) clone with all 33 remote branches fetched; the
commands below reproduce the numbers without printing a value.

| Fact                                                             | Measured                     |
| ---------------------------------------------------------------- | ---------------------------- |
| Commits on all refs                                              | 2429                         |
| Root commit already carries customer-level values                | yes (`2122b93e`, 2026-10-28) |
| Commit that added the bridge constant                            | `3f42c39b` (2026-10-31)      |
| Commits whose diff adds/removes a customer login, IPv4 or wallet | 105                          |
| … including office and master agent IDs                          | 163                          |
| Historical paths whose blobs carried customer-level values       | 135                          |
| … including office and master agent IDs                          | 238                          |
| Historical path **names** containing a value                     | 2                            |
| Tags (rewritten; 2 are `market-pin-*`)                           | 45                           |
| `versions[].source.commit` pins in `market/index.json`           | 5                            |
| Open PRs / remote branches / forks (GitHub, read-only query)     | 14 / 33 / 1                  |

Because the root commit is affected, **every commit SHA in the repository changes.**

## 4. Pre-flight checklist (all must be true before step 5)

1. B has given explicit written confirmation for the rewrite **and** the force-push, naming the
   date and the refs in scope.
2. Phase 2 has landed: on `main`, `config/private-identifier-baseline.json` has an empty
   `removedValues` object and `bun run check:private-identifiers` passes.
3. Freeze window announced: no merges, pushes, deploys or market-pin tags during the rewrite.
   Cron/daemon jobs that commit (feed poller artifacts) are paused by the operator, not by edits.
4. Every open PR is merged, closed or exported (`gh pr diff <n> > ~/scrub/prs/<n>.patch`); every
   branch worth keeping is listed. PRs cannot be retargeted onto rewritten history.
5. The private registry exists on every machine that runs the code (see the PR note); it is the
   source for the replacement list and is never copied into the repo.
6. Working directory for scrub material is **outside** the repository, for example
   `~/scrub/` (`chmod 700`). Nothing in it is committed, pasted into chat, or logged.
7. `git filter-repo` installed (`git filter-repo --version`), and a fresh clone is used.
8. Backup mirror taken and verified (step 5.1).

## 5. Procedure (local only until the final, separately confirmed push)

```sh
# 5.1 Backup mirror (rollback source). Keep it offline and private until the scrub is confirmed.
mkdir -p ~/scrub && chmod 700 ~/scrub && cd ~/scrub
git clone --mirror https://github.com/bw496915-cmyk/Sports-desk-ops.git backup.git
git -C backup.git bundle create ~/scrub/backup-$(date +%F).bundle --all
git bundle verify ~/scrub/backup-$(date +%F).bundle
git -C backup.git for-each-ref --format='%(objectname) %(refname)' > ~/scrub/refs-before.txt

# 5.2 Work clone (never the shared checkout)
git clone --mirror ~/scrub/backup.git ~/scrub/work.git
```

5.3 Build the replacement inputs **outside the repo** from the private registry. Values go into
files under `~/scrub/`, never onto the terminal:

```sh
cd /path/to/checkout   # only to reuse the hash normalization; output goes to ~/scrub
bun -e '
const doc = JSON.parse(await Bun.file(process.env.OFFICE_CLUSTERS_PATH ?? "config/private/office_clusters.json").text());
const ids = new Set(), ips = new Set(), wallets = new Set();
for (const c of doc.clusters) {
  [c.officeAgentId, c.masterAgentId, ...c.matchedLoginsInOffice,
   ...c.crossOfficeLogins.flatMap((x) => [x.loginId, x.officeAgentId])].forEach((v) => ids.add(v.toUpperCase()));
  for (const m of c.sharedIpOrSubnet.matchAll(/\d{1,3}(?:\.\d{1,3}){3}/g)) ips.add(m[0]);
  c.bridgedPolymarketWallets.forEach((w) => wallets.add(w.toLowerCase()));
}
// Reserved range bases (10.0.0.0, 100.64.0.0, ...) are public constants, as in check:private-identifiers.
const reserved = new Set(["0.0.0.0","10.0.0.0","100.64.0.0","127.0.0.0","169.254.0.0","172.16.0.0","192.0.0.0","192.0.2.0","192.168.0.0","198.18.0.0","198.51.100.0","203.0.113.0","224.0.0.0","240.0.0.0"]);
for (const v of reserved) ips.delete(v);
const esc = (s) => s.replace(/[.]/g, "\\.");
const lines = []; let n = 0;
for (const v of ids) lines.push(`regex:(?i)\\b${esc(v)}\\b==>REDACTED_ID_${++n}`);
for (const v of ips) lines.push(`regex:(?<![\\d.])${esc(v)}(?![\\d])==>203.0.113.${(++n % 250) + 1}`);
for (const v of wallets) lines.push(`regex:(?i)${v}==>0x${String(++n).padStart(v.length - 2, "0")}`);
await Bun.write(`${process.env.HOME}/scrub/replacements.txt`, lines.join("\n") + "\n");
await Bun.write(`${process.env.HOME}/scrub/pickaxe.txt`, [...ids, ...ips, ...wallets].map(esc).join("|"));
console.log(`replacements: ids=${ids.size} ipv4=${ips.size} wallets=${wallets.size}`);
'
chmod 600 ~/scrub/replacements.txt ~/scrub/pickaxe.txt
```

`regex:(?i)\b…\b` replaces whole tokens case-insensitively, the same normalization the gate
hashes. Office IDs without digits can be ordinary words; review `replacements.txt` line counts
(not contents) against the registry counts in section 1 before running.

5.4 Measure what will change (counts and SHAs only; the pattern is read from the file):

```sh
cd ~/scrub/work.git
P="$(cat ~/scrub/pickaxe.txt)"
git log --all --pickaxe-regex -S"$P" --format=%H | sort -u > ~/scrub/affected-commits.txt
git log --all --pickaxe-regex -S"$P" --name-only --format= | sort -u > ~/scrub/affected-paths.txt
wc -l ~/scrub/affected-commits.txt ~/scrub/affected-paths.txt
unset P
```

The 2 historical path names that contain a value are renamed with `--path-rename OLD:NEW` (or a
`--filename-callback`); find them with the path-name scan in `scripts/check_private_identifiers.ts`
(`PrivateIdentifierScan.scanText(path, …)`) over `git log --all --name-only --format=`, writing
the rename pairs to `~/scrub/renames.txt`.

Binary blobs (PNG/WebP text chunks in `docs/assets/`, `docs/evidence/`) cannot be safely edited
by `--replace-text` (length changes break checksums). Regenerate them at HEAD in Phase 2, then
remove their old blob IDs with `--strip-blobs-with-ids ~/scrub/binary-blob-ids.txt`.

5.5 Rewrite the work mirror (local):

```sh
cd ~/scrub/work.git
git filter-repo --replace-text ~/scrub/replacements.txt \
  $(sed 's/^/--path-rename /' ~/scrub/renames.txt) \
  --strip-blobs-with-ids ~/scrub/binary-blob-ids.txt
```

5.6 Verify before anyone pushes:

```sh
P="$(cat ~/scrub/pickaxe.txt)"
test -z "$(git log --all --pickaxe-regex -S"$P" --format=%H)" && echo "history clean"
unset P
git clone ~/scrub/work.git ~/scrub/verify && cd ~/scrub/verify
# every removed-value total must be 0 at HEAD (prints counts, never values)
bun scripts/check_private_identifiers.ts --json | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).totals.removed)'
bun install && bun run verify:fast
git for-each-ref --format='%(objectname) %(refname)' > ~/scrub/refs-after.txt
```

**Local rehearsal, 2026-12-09** (throwaway `--mirror` of a local clone, `--replace-text` only, no
renames or blob stripping, nothing pushed): 2429 commits rewritten in about 4.5 minutes. At the
rewritten `main` HEAD the token scan found 0 customer logins, 0 IPv4s and 0 wallets; 6 files
still held office/master IDs: 5 PNG/WebP files (`filter-repo` skips binary blobs) and 1 path
name. `git log -S` still matched 23 commits / 37 paths because the pickaxe pattern also matches
values embedded inside longer tokens, which the whole-token replacement deliberately leaves;
judge residuals with the token scan, not with the pickaxe count. The rehearsal directories were
deleted afterwards.

Then update `market/index.json` `versions[].source.commit` pins and recreate the `market-pin-*`
tags on the rewritten SHAs (map old → new with filter-repo's `.git/filter-repo/commit-map`).

5.7 **Stop.** Present B with: the counts from 5.4 and 5.6, `refs-before`/`refs-after` diffs and
the rollback plan. Only after B's separate confirmation:

```sh
# filter-repo removes the origin remote; re-add it. Push branches and tags only: GitHub rejects
# writes to its hidden refs/pull/* namespace, so --mirror fails part-way.
git remote add origin https://github.com/bw496915-cmyk/Sports-desk-ops.git
git push --force --all origin && git push --force --tags origin
```

## 6. Force-push impact

- **Every clone** (operator machines, the VPS, CI caches, agent worktrees) keeps the old history.
  Each must be deleted and re-cloned, or hard-reset to the new refs and pruned
  (`git fetch --all --prune && git reset --hard origin/<branch> && git reflog expire --expire=now --all && git gc --prune=now`).
  Any push from an old clone reintroduces the values; `check:private-identifiers` catches HEAD
  content but not old commits merged back in, so every collaborator must re-clone first.
- **Open PRs and branches:** all 14 open PRs and 33 remote branches are rewritten or orphaned.
  PR head branches pushed from old clones re-add the old commits; contributors re-create
  branches from the new `main` and re-apply their patches. Closed and merged PRs keep their old
  commits on GitHub as `refs/pull/*` (read-only, not rewritable by us).
- **Forks:** 1 fork exists. Forks are not affected by our push and keep the full old history;
  only the fork owner (or GitHub Support, for policy violations) can remove it.
- **GitHub cached views:** old commit SHAs stay reachable by URL, and PR "Files changed" diffs,
  review comments and `refs/pull/*/head` keep the values until GitHub garbage-collects them.
  Purging cached views, PR diffs and unreachable objects needs a **GitHub Support request**
  ("remove sensitive data", listing the repo and the affected commit SHAs from
  `~/scrub/affected-commits.txt`). See GitHub's "Removing sensitive data from a repository".
- **Pinned SHAs:** `market/index.json` commit pins, `market-pin-*` tags, `docs/evidence/` and
  runbook citations that quote commit SHAs, CI run links and the Harness Discover install cache
  all point at old SHAs and must be remapped.
- **Signatures:** signed commits/tags lose their signatures when rewritten.

## 7. Rollback

If verification fails or B withdraws approval before the push: delete `~/scrub/work.git`; the
remote is untouched.

If the force-push happened and must be undone:

```sh
cd ~/scrub/backup.git
git push --force --all origin && git push --force --tags origin   # restores branches and tags
# or from the bundle:
git clone --mirror ~/scrub/backup-<date>.bundle restore.git && cd restore.git
git remote set-url origin https://github.com/bw496915-cmyk/Sports-desk-ops.git
git push --force --all origin && git push --force --tags origin
diff <(git for-each-ref --format='%(objectname) %(refname)') ~/scrub/refs-before.txt
```

Rollback restores the exposed values on GitHub, so it is a last resort. Keep the backup mirror
and bundle encrypted and offline until B confirms the scrub is final, then destroy them: they
contain the values.
