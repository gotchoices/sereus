description: Sereus can now move up to the latest version of the storage library it is built on, which has just been released. Nothing in Sereus needs rewriting — the promised minimum version has to be raised so that people installing Sereus get the tested version, and one performance measurement needs re-recording.
architecture: docs/contributing/gates.md#declared-dependency-ranges
files: packages/cadre-cli/package.json, packages/cadre-core/package.json, packages/cadre-rn/package.json, packages/integration-tests/package.json, packages/quereus-plugin-sereus/package.json, packages/reference-app-ns/package.json, packages/reference-app-rn/package.json, packages/reference-app-web/package.json, packages/cadre-core/test/control-start-storage-op-budget.spec.ts, packages/cadre-core/test/strand-solo-write-budget.spec.ts, .release-notes.pending.md, scripts/check-dep-ranges.mjs
difficulty: easy
----

# Adopt Optimystic 1.31.0

Optimystic 1.31.0 is published and linked. Every `@optimystic/*` package Sereus depends on serves `1.31.0` from npm, and the sibling checkout `../optimystic` is clean on `main` at `54724474`, which is the `v1.31.0` tag plus two commits that only move release notes and a test fixture. The blocking condition the previous version of this ticket recorded is gone.

This is a dependency-floor bump and one re-recorded measurement. **No Sereus source file changes.** The research below was done at Sereus `113fc857` on 2026-11-30 and is complete — nothing here is left for the implementer to decide.

## What 1.31.0 contains, and what Sereus does with it

Two changes, from Optimystic's `v1.31.0` release notes (now a GitHub release page; the text is in `../optimystic` at `git show ab298f3e~1:.release-notes.pending.md`).

**Putting and reading blobs by file path** (Optimystic GitHub #69). A blob can be stored straight from a file and written back out to one, with the piece store doing the cutting, hashing and joining natively instead of passing every byte through JavaScript as base64. The surface is `IPieceStoreFiles` and `offersFiles()` in `@optimystic/db-p2p`, `NodeOptions.blobs.paths` (`'off'` by default, or `'verify'` or `'trust'`), `node.blobs.paths`, `SqlBlobService.pathAccess()`, and a new `blob_paths` plugin registration setting.

**Sereus adopts none of it in this ticket.** Every mode defaults to `'off'`, Sereus sets nothing, and no Sereus file mentions `blob_paths` or `pathAccess` today (verified by grep over `packages/*/src`, `packages/*/test`, `packages/*/package.json` and `schemas/`). Turning it on and giving apps a way to reach it is `plan/feat-strand-blobs-persist`, which names this ticket as its `prereq:`. Raising the floor is exactly what that ticket needs from this one: it will call the new surface, and a consumer resolving `@optimystic/db-p2p@1.30.0` has no `pathAccess` to call.

**A write over several collections flushes twice, not twice per collection.** A record spanning N collections costs each machine 2 durability flushes instead of 2N. No API change, and a strictly stronger ordering guarantee: a table's and its index's commits in one record now land under one flush, so a watcher woken by the table always sees the index.

This change is why the ticket touches a test at all. See the next section.

## What the one-flush change actually moves in Sereus: almost nothing

The previous version of this ticket predicted no gain in strand founding, because Sereus commits each collection separately and so never has a multi-collection record to save on. **That prediction is now measured and correct.**

`packages/cadre-core/test/control-start-storage-op-budget.spec.ts` and `packages/cadre-core/test/strand-solo-write-budget.spec.ts` count calls into the raw block storage, and the first of the two also counts durability barriers (`flush`, `whenDurable`) on its genesis phase, deliberately kept out of the operation total. Run against the linked 1.31.0 checkout on 2026-11-30, three consecutive runs byte-identical:

| phase | ops / blocks | spec records | flushes | spec records |
|---|---|---|---|---|
| cold start | 66 / 38 | 66 / 38 | 5 | not asserted |
| warm restart | 14 / 3 | 14 / 3 | 0 | not asserted |
| genesis | 1010 / 105 | 1010 / 105 | **181** | **183** |
| strand launch | 424 / 42 | 424 / 42 | 74 | not asserted |
| strand insert | 88 / 2 | 88 / 2 | 20 | not asserted |
| strand select | 0 / 0 | 0 / 0 | 0 | not asserted |

Every operation and block count is unchanged, which is what a change with no API and no extra writes should do. The single figure that moved is genesis's flush count, down 2 from 183 to 181. Genesis issues 36 durable commits, 35 of them covering one collection each, so a change that collapses the flushes of a multi-collection record can only save on the few records that span more than one collection — and it saved 2. That is the whole measured effect of 1.31.0 on this repository's numbers.

Both specs pass as they stand (183 is a ceiling with a floor of `> 91`, and 181 clears both), so nothing is red. The work is to re-record the measurement and its provenance, which each spec's own head comment requires when a change moves a number.

The gain upstream describes for "every SQL transaction over a table with indexes" is real but invisible here: the strand insert phase writes a one-table sApp schema with no index, so there is no index commit to collapse. No Sereus suite measures a write over an indexed app table. That is a gap, not a defect, and it is recorded as a tripwire below rather than chased in this ticket.

## What does not need touching

Checked, so the implementer does not have to re-check:

- **No new or changed dependencies.** `git diff v1.30.0 v1.31.0 -- "packages/*/package.json"` in `../optimystic` is version-bump lines only, except `quereus-plugin-optimystic`, which gained the `blob_paths` entry in its `quereus.settings` manifest block. No runtime dependency moved. In particular **no libp2p pin moved**, so the coupling `docs/contributing/gates.md` warns about — keeping `libp2p`, `@libp2p/*`, `@multiformats/multiaddr`, `datastore-core` and `uint8arrays` on the versions `../optimystic/packages/db-p2p/package.json` declares, or two copies of `@libp2p/interface` appear and `yarn typecheck` fails with TS2322 or TS2345 — has nothing to mirror this time.
- **No docs.** No document in `docs/` states an Optimystic version, and none makes a claim about per-collection flushing that 1.31.0 falsifies (grepped for `flush`, `fsync`, `durability barrier`, `per collection`, `each collection` across `docs/`; every hit is about the offline journal's key-value store). Blob file paths get their Sereus-facing documentation when `feat-strand-blobs-persist` turns them on, not here.
- **No Sereus workaround for commit ordering.** The one-flush change only strengthens the ordering a watcher sees, and nothing in Sereus waits for an index to catch up with its table. Note that the "GitHub #47" in Optimystic's release notes is *their* issue number; Sereus's own #47 is the unrelated relay read-cost work, so do not follow that number into this repository.
- **Sereus's own plugin settings.** `packages/quereus-plugin-sereus/test/plugin.spec.ts` asserts that Sereus's package manifest lists exactly the keys in `PLUGIN_SETTING_KEYS`. `blob_paths` belongs to Optimystic's plugin, not Sereus's, so that list must **not** gain it here.

## Edge cases & interactions

Each case with how it is verified. No new test is warranted: the budget specs are the assertion that the storage cost did not move, and `check-dep-ranges` is the assertion that the floors are honest. Both already exist.

- **The range gate fails in both directions.** `scripts/check-dep-ranges.mjs` fails a range that is newer than the linked checkout as well as one that is older. The bump is safe only because the linked checkout is already 1.31.0 — confirmed by the gate, which today reports all ranges admitting their linked version across 10 linked packages. *Verified by: `yarn check:dep-ranges`, which the upgrade script chains automatically.*
- **The upgrade must not widen beyond `@optimystic/*`.** `yarn upgrade:optimystic` runs ncu filtered to `@optimystic`, which should move exactly the 28 declarations listed below and nothing else. It must not touch the root `resolutions` block (those are `link:` targets, not semver, so ncu leaves them) and must not move a libp2p pin. *Verified by: reading `git diff` before going further, as a named TODO step.*
- **The barrier floor arm is an anti-vacuity guard, not padding.** After the edit the floor becomes half of 181, i.e. greater than 90. Do not widen either side of the barrier arm; the drop from 183 to 181 is the thing being recorded, and the floors are what make a future large drop announce itself instead of leaving stale headroom. *Verified by: the spec's own two-sided assertion.*
- **A count that disagrees with 181 is the finding.** The spec's head comment is explicit that non-determinism must not be papered over by widening a budget. Three runs here were byte-identical. If the implementer's run gives a different barrier count, record the number actually observed with its date and say so in the handoff rather than copying 181 from this ticket. *Verified by: re-running the spec and comparing to the table above.*
- **A sibling mid-edit blocks the ticket.** `../optimystic` is read-only here: do not build it, install into it, or run anything that writes in it. The stale-build guard runs as the test suites' global setup and was quiet on 2026-11-30. If it reports a sibling `dist` is stale, someone is editing that source right now; stop and record in the handoff that the work is blocked on the sibling's build. *Verified by: the stale-build guard, automatically.*
- **`yarn smoke:published` is the real registry check and it will resolve 1.31.0.** It packs Sereus's own tarballs and takes everything else from npm, where all eight `@optimystic/*` packages now serve 1.31.0 (checked with `npm view`). It is the last step of `yarn check`. *Verified by: `yarn check`.*
- **`yarn check:published` cannot validate this change before it is committed.** It builds a detached worktree from `HEAD`, so with the floor bump uncommitted it either refuses the dirty tree or, under `--allow-dirty`, checks `HEAD`'s old ranges. Skip it in this ticket and say so in the handoff; it belongs to the release gate run. It is also the only sanctioned way to make a scratch copy of this repo — never recursively delete a tree whose `node_modules` may hold `link:` junctions into the siblings. *Verified by: inspection of `docs/contributing/releasing.md` → "Published-package checks".*
- **The floor bump is visible to anyone embedding Sereus.** A consumer pinned to `@optimystic/*@1.30.0` must move. The release note has to say the new floor plainly so an embedding app knows. *Verified by: the release-note TODO below.*

## Tripwire to record, not to fix

No Sereus suite measures the storage cost of a SQL write over an app table **with an index**, which is the one shape 1.31.0's one-flush change actually speeds up. The strand insert budget writes a single unindexed sApp table, so it sees no gain, and a future upstream regression in this area would move no number here. Record this as a `NOTE:` at the `INSERT` budget in `packages/cadre-core/test/strand-solo-write-budget.spec.ts`, saying that the phase writes an unindexed table so the multi-collection flush path is unmeasured, and that if a write over an indexed app table ever needs a cost guarantee this is where the arm belongs. Do not file a ticket for it.

## The 28 declarations to raise

All currently `^1.30.0`, all to become `^1.31.0`:

- `packages/cadre-cli` — `db-p2p`, `db-p2p-storage-fs`
- `packages/cadre-core` — `db-p2p-storage-fs` (dev), `db-core`, `db-p2p`, `quereus-plugin-crypto`, `quereus-plugin-optimystic`
- `packages/cadre-rn` — `db-p2p`, `db-p2p-storage-rn`
- `packages/integration-tests` — `db-core`, `db-p2p`, `db-p2p-storage-fs`, `quereus-plugin-crypto`, `quereus-plugin-optimystic`
- `packages/quereus-plugin-sereus` — `db-core`, `db-p2p`, `db-p2p-storage-fs`, `db-p2p-storage-web`, `quereus-plugin-crypto`, `quereus-plugin-optimystic`
- `packages/reference-app-ns` — `db-core`, `db-p2p`, `db-p2p-storage-ns`
- `packages/reference-app-rn` — `db-p2p`, `db-p2p-storage-rn`
- `packages/reference-app-web` — `db-core`, `db-p2p`, `db-p2p-storage-web`

`ncu` is installed globally and on `PATH`, so `yarn upgrade:optimystic` runs. If it is ever missing, the edit is 28 single-line replacements and `yarn install`.

## TODO

- Run `yarn upgrade:optimystic` (it runs ncu filtered to `@optimystic` across the workspaces, then `yarn install`, then `yarn check:dep-ranges`). Read `git diff` and confirm it moved exactly the 28 declarations above, left the root `resolutions` block alone, and moved no libp2p or `@multiformats/*` pin. Revert by hand anything else it touched.
- Re-measure the two budget specs and confirm the table above: `yarn workspace @serfab/cadre-core vitest run test/control-start-storage-op-budget.spec.ts test/strand-solo-write-budget.spec.ts --reporter=verbose`. The `[storage-op-budget]` and `[strand-write-budget]` lines only print under `--reporter=verbose`.
- In `control-start-storage-op-budget.spec.ts`: set `GENESIS.barriers.measured` to the barrier count observed (181 here), `GENESIS.measuredOn` to the date of the run, and `GENESIS_UPSTREAM` to Optimystic 1.31.0 at the linked checkout `54724474`. Extend the `GENESIS` doc comment with one sentence recording the drop from 183 and attributing it to 1.31.0 collapsing a multi-collection record's flushes, and say that the operation and block counts did not move. Rewrite the part of `GENESIS_UPSTREAM`'s comment that explains why genesis was measured against an npm release rather than the linked checkout: it was, and the substrates have now converged, so keep the constant for per-phase provenance but say that plainly instead of describing a sibling that would not start.
- In `strand-solo-write-budget.spec.ts`: set `BASELINE_UPSTREAM` to Optimystic 1.31.0 at `54724474` and `MEASURED_ON` to the date of the run, and add one sentence to the provenance comment saying the whole spec was re-measured at 1.31.0 and every figure (launch 424 over 42, insert 88 over 2, select 0) was unchanged.
- Add the `NOTE:` tripwire at `INSERT` in `strand-solo-write-budget.spec.ts` described above.
- Add a `.release-notes.pending.md` section: Sereus now requires `@optimystic/*` 1.31.0, what that release contains (blobs by file path, and the one-flush-per-record change), that blob file paths exist upstream but Sereus leaves them off until `feat-strand-blobs-persist`, and that an embedding app pinned to 1.30.0 has to move. State the measured effect honestly — genesis flushes 183 to 181, every operation count unchanged — rather than quoting upstream's speedup, which this repository has not timed.
- Run `yarn check` (lint, build, typecheck, every workspace's tests including the integration suite, then `smoke:published`) in the foreground with no redirection. Skip `yarn check:published` and say why in the handoff.
