description: Sereus now requires the latest version of the storage library it is built on. No Sereus code changed — the promised minimum version was raised and one performance measurement was re-recorded.
architecture: docs/contributing/gates.md#declared-dependency-ranges
files: packages/cadre-cli/package.json, packages/cadre-core/package.json, packages/cadre-rn/package.json, packages/integration-tests/package.json, packages/quereus-plugin-sereus/package.json, packages/reference-app-ns/package.json, packages/reference-app-rn/package.json, packages/reference-app-web/package.json, packages/cadre-core/test/control-start-storage-op-budget.spec.ts, packages/cadre-core/test/strand-solo-write-budget.spec.ts, .release-notes.pending.md
difficulty: easy
----

# Review: adopt Optimystic 1.31.0

Dependency-floor bump plus one re-recorded measurement. **No Sereus source file changed** — the diff is 8 `package.json` files, `yarn.lock`, two test specs' provenance comments and constants, and a release-note section. Nothing in `src/` anywhere.

## What landed

**The 28 floors.** Every `@optimystic/*` declaration across the 8 workspaces went `^1.30.0` → `^1.31.0`. Exactly 28 lines in exactly the 8 files the ticket named; the root `resolutions` block (`link:` targets, not semver) is untouched, and no libp2p, `@multiformats/*`, `datastore-core` or `uint8arrays` pin moved — confirmed by `git diff yarn.lock | grep -E '(libp2p|multiformats|datastore-core|uint8arrays)'` returning nothing.

**Genesis's barrier count, 183 → 181.** In `control-start-storage-op-budget.spec.ts`, `GENESIS.barriers.measured` is now 181, `measuredOn` 2026-11-30, and `GENESIS_UPSTREAM` is `optimystic 54724474 (1.31.0)`. Operation and block counts did not move anywhere — cold 66/38, warm 14/3, genesis 1010/105, strand launch 424/42, insert 88/2, select 0/0, all identical to the ticket's table.

**Provenance rewrites.** `GENESIS_UPSTREAM`'s comment no longer describes a sibling that would not start: the two substrates have converged, and the constant now says it is kept for per-phase provenance (GENESIS and the start phases are measured on different days), with the old npm substrate recorded as the history it is. `BASELINE_UPSTREAM`'s comment gained one sentence saying COLD and WARM were re-run at 1.31.0 and measured exactly their existing figures, which is why that constant and `MEASURED_ON` deliberately stayed at 2026-11-25. In `strand-solo-write-budget.spec.ts`, `MEASURED_ON` is 2026-11-30, `BASELINE_UPSTREAM` is `optimystic 54724474 (1.31.0)`, and a new provenance paragraph records the whole spec re-measured with every figure unchanged and says why 1.31.0's one-flush change cannot help there.

**One tripwire, no ticket.** A `NOTE:` above `INSERT` in `strand-solo-write-budget.spec.ts`: that phase writes a single sApp table with no index, so the one shape 1.31.0 actually speeds up — a record spanning a table and its index — is unmeasured anywhere in this repository, and an upstream regression there would move no figure here. It names where the arm belongs if a write over an indexed app table ever needs a cost guarantee.

**No new test.** The budget specs already are the assertion that storage cost did not move, and `check-dep-ranges` already is the assertion that the floors are honest. Nothing here has branching logic to pin.

## How it was validated

- `yarn check:dep-ranges` — all declared ranges admit their linked version across 10 linked packages. The gate fails in both directions, so this is also the check that the new floor is not ahead of what is linked.
- The two budget specs, run three times total: `yarn workspace @serfab/cadre-core vitest run test/control-start-storage-op-budget.spec.ts test/strand-solo-write-budget.spec.ts --reporter=verbose`. Every figure byte-identical, genesis barriers 181 on each run.
- `yarn check` — lint, build, typecheck and every workspace's tests. Lint, build and typecheck green; 355 integration tests passed with one red file, discussed below. The gate aborted on that file before reaching `smoke:published`, so `yarn smoke:published` was run separately and **passed 5/5**, with all eight `@optimystic/*` packages resolving 1.31.0 from the real registry.
- `yarn check:published` was deliberately skipped: it builds a detached worktree from `HEAD`, so with the floor bump uncommitted it would check `HEAD`'s old ranges. It belongs to the release-gate run.
- `../optimystic` was not built, installed into, or written to. It is clean on `main` at `54724474` (the `v1.31.0` tag plus two commits moving release notes and a test fixture), and the stale-build guard was quiet throughout.

## Known gaps and things to look at

**The one red test is a known one-off, confirmed.** `src/scenarios/cadre-host-join-by-qr.integration.ts` failed with `Hook timed out in 30000ms` in its `afterAll`. That exact failure is recorded in `tickets/.pre-existing-known.md` as a `one-off` dated today, with a confirm protocol of running the file alone. Followed it: 6 of 6 steps pass alone in 90 s. Not a regression, no ticket, nothing skipped or loosened. No `.pre-existing-error.md` was written, since the record already covers it.

**`yarn upgrade:optimystic` could not be used on this machine.** `ncu` on PATH here is NVIDIA's Nsight Compute profiler, which shadows `npm-check-updates`, so the script fails with `unrecognised option '-u'`. The ticket's documented fallback was used instead — 28 single-line replacements with `sed` restricted to `@optimystic/` lines, then `yarn install`, then `yarn check:dep-ranges`. The diff is byte-for-byte what ncu would have produced, but a reviewer should know the scripted path was not exercised. This is a machine-local PATH collision, not a repo defect, so nothing was filed for it.

**`yarn check` takes 96 minutes here**, nearly all of it the integration suite. A reviewer re-running the whole gate should budget for that; the two budget specs alone take about 15 seconds and are what this change actually touches.

**Nothing of 1.31.0's new surface is adopted.** Blob-by-file-path (`IPieceStoreFiles`, `offersFiles()`, `NodeOptions.blobs.paths`, `SqlBlobService.pathAccess()`, the `blob_paths` plugin setting) is off by default and Sereus sets none of it. Turning it on is `plan/feat-strand-blobs-persist`, which has this ticket as its prereq. In particular Sereus's own `PLUGIN_SETTING_KEYS` did **not** gain `blob_paths` — that setting belongs to Optimystic's plugin, and `packages/quereus-plugin-sereus/test/plugin.spec.ts` would have caught it either way.

## What a reviewer should check

- The 28 changed lines are exactly the declarations, and nothing widened beyond `@optimystic/*`.
- The barrier arm in `GENESIS` kept both sides: ceiling 200, floor computed as half of 181. Neither was widened; the drop being recorded is the point of the change, and the floor is what makes a future large drop announce itself.
- The two specs' rewritten provenance comments are accurate and do not claim a measurement that was not taken — in particular that COLD/WARM were *re-run and unchanged* rather than *re-baselined*, and that the 1.4–1.5 s on-disk flush timing is still attributed to the 183-barrier run of 2026-11-23 that produced it.
- The release note states the measured effect (183 → 181 flushes, every operation count unchanged) rather than quoting upstream's speedup, which this repository has not timed.
