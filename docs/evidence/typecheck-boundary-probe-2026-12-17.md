# Typecheck boundary probe — 2026-12-17

Follow-up to the typecheck coverage expansion. This checks that the gate is
falsifiable, not merely that config globs claim files.

## Method

- Worktree: detached `git worktree` with the current working tree mirrored; dependency dirs symlinked. Baseline `bun run --filter sportsdesk-ops typecheck` exited 0.
- Source truth: `git ls-files` (2,086 tracked `.ts`/`.tsx`/`.mts`/`.cts` paths, 22 tracked symlinks) vs the union of `bun check --no-script --listFilesOnly -p <config>` for every config named by the `typecheck*` package scripts plus `tsconfig.workspaces.json` references (12 configs). This is the gate's own checker engine. (Bun 1.4.5 reports `process.versions.typescript` = **7.0.2**; the online `bun check` docs describe TS 7.1 and are ahead of the pinned build.) The editor/`tsc` pin is now aligned to 7.0.2; compiler-API consumers import the `typescript-legacy` (5.9.3) alias because the TS7 package no longer exposes the old API surface.
- `realpath` normalized both sides. The compiler-loaded union contains all 2,086 tracked TS-family paths and resolves every tracked symlink to its loaded target. `missing = []`.
- For five boundary classes, append a known bad declaration to the real file, run the exact `bun run --filter sportsdesk-ops typecheck`, and run every command returned by verify:fast `planTypecheckTasks()`. Then restore the bytes and re-run the main gate (exit 0 for all five restores).
- All five boundary paths select the same full 14-task verify:fast plan (root typecheck, ui, four scoped packages, ui-importers, ui-tests, nsh-desk, two worker projects, workers-root, coverage, ensure:tsconfig).

## Mutation matrix

| Boundary           | Injected file                                  | Main gate | Compiler diagnostic                                                             | Failing verify:fast specs                                       | Restore |
| ------------------ | ---------------------------------------------- | --------: | ------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------: |
| Root UI importer   | `lib/customer_rankings_daily.ts`               |         1 | `lib/customer_rankings_daily.ts(254,14) TS2322 string not assignable to number` | `typecheck`, `typecheck:ui-importers`, `typecheck:workers-root` |       0 |
| Dashboard TSX test | `tests/dashboard_ui_panels.test.tsx`           |         1 | `tests/dashboard_ui_panels.test.tsx(2747,14) TS2322`                            | `typecheck:ui-tests`                                            |       0 |
| `.nsh` declaration | `packages/nsh-desk/.nsh/types/nsh/mobile.d.ts` |         0 | **not reported** (see blind spot)                                               | none                                                            |       0 |
| Worker entrypoint  | `workers/customer_rankings_daily.ts`           |         1 | `workers/customer_rankings_daily.ts(134,14) TS2322`                             | `typecheck:workers-root`                                        |       0 |
| Bin symlink        | `packages/sportsdesk-ops/bin/blob-formdata.ts` |         1 | `bin/blob-formdata.ts(69,14) TS2322` (real target, not symlink path)            | `typecheck`                                                     |       0 |

All injected `.ts`/`.tsx` errors were `export const __typecheckFaultProbe: number = "not-a-number";`; the `.d.ts` probe was `export declare const __typecheckFaultProbe: MissingProbeType;`.

## Remaining blind spot: skipLibCheck

`skipLibCheck` is `true` in the effective configs (root config; nsh base `.nsh/tsconfig.json`; all inherited). The compiler loads 37 repo-owned `.d.ts` files across the union (generated `.nsh` types, `types/*.d.ts`, `dist`/`docs` declarations, etc.) but does not type-check them. Injecting `TS2304: Cannot find name MissingProbeType` into `.nsh/types/nsh/mobile.d.ts` left the gate at exit 0.

Re-running the same probe with `./node_modules/.bin/tsc --noEmit --skipLibCheck false -p packages/nsh-desk/tsconfig.json` exits 2 and reports `packages/nsh-desk/.nsh/types/nsh/mobile.d.ts(90,45): error TS2304: Cannot find name 'MissingProbeType'`. So the escape is the flag, not missing file coverage. Turning skipLibCheck off globally is a separate policy decision outside this probe.

## Regression test

`tests/typecheck_coverage.test.ts` now has a compiler-backed test. It derives the project config set from the `typecheck*` scripts/references, runs real `bun check --no-script --listFilesOnly` for each config, and asserts that every `git ls-files` TS-family path is in the loaded-program union after `realpath` resolution. It does not use `collectTypecheckCoverage` or include glob arithmetic.

## After aligning editor TypeScript to 7.0.2

`package.json` pins `typescript` 7.0.2 (matching `bun -p process.versions.typescript` for Bun 1.4.5); compiler-API consumers import `typescript-legacy` (5.9.3) because TS7 no longer exposes the old API. In that aligned state, for all 12 gate configs, `bun check --no-script --listFilesOnly` and `./node_modules/.bin/tsc --noEmit --listFilesOnly` produce the same normalized per-project loaded-file sets: **only_bun = 0, only_tsc = 0 for every config** (counts 19–2,044 per project). This means the editor uses the same engine semantics as the gate.
