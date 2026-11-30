description: Sereus wants to move up to the next version of the storage library it is built on, but that version has not been released yet by the team that owns it, so there is nothing to move up to.
architecture: docs/strands/writes.md
files: package.json (root `resolutions`, linking `@optimystic/*` to `../optimystic/packages/*`), packages/*/package.json (the 28 `@optimystic/*` declarations), scripts/check-dep-ranges.mjs (the gate that rejects a floor newer than the linked sibling), scripts/smoke-published-install.mjs (installs from the public registry), packages/quereus-plugin-sereus/src/compose-strand.ts, packages/cadre-core/src/strand-instance-manager.ts, .release-notes.pending.md
----

# Dependency outside this repo: Optimystic 1.31.0 has not been released

**Blocked category:** a dependency outside this repo. **Unblocks when:** whoever runs Optimystic's release pipeline cuts and publishes `1.31.0` to npm — at which point a human moves this file back to `tickets/plan/` unchanged and the adoption runs as planned below.

## What is actually missing

The plan ticket this replaces carried its own gate: if 1.31.0 is still unpublished when the ticket runs, route to `blocked/` naming the release as the dependency and do nothing else. It is still unpublished, and in fact not yet cut. Observed on 2026-11-29 at Sereus `cc44749b`:

- Every `@optimystic/*` package Sereus depends on has `1.30.0` as its newest published version (`npm view @optimystic/<pkg> version`, checked for `db-core`, `db-p2p`, `db-p2p-storage-fs`, `db-p2p-storage-rn`, `db-p2p-storage-web`, `db-p2p-storage-ns`, `quereus-plugin-optimystic`, `quereus-plugin-crypto`). Sereus declares `^1.30.0` everywhere today, so the declared floors and the registry agree.
- The sibling checkout `../optimystic` is on `main` at `c9d4c770`, equal to `origin/main` in both directions, with a clean tree. Its `package.json` and `packages/db-core/package.json` both say `1.30.0`, and its newest tag is `v1.30.0`. There is no `v1.31.0`.
- The v1.31.0 section lives in `../optimystic/.release-notes.pending.md`, which by that file's own header holds notes *not yet published*. The code is on `main` — `IPieceStoreFiles`, `offersFiles` and `pathAccess` are all present in that checkout's `src` — but no version has been assigned to it and no release has run.

So this is not a stale sibling checkout (the earlier case recorded in `optimystic-sibling-checkout-behind-declared-range`). The checkout is current; the release simply has not happened.

## Why an agent in this repo cannot resolve it

Cutting the release means running Optimystic's `yarn release` in `../optimystic`, which bumps versions, builds, and publishes. `tickets/rules/sibling-repos.md` makes the sibling repositories read-only here: no building, no editing, no scripts that write in them. Releasing someone else's repository is further outside that line than building it.

Adopting the new behaviour without the release does not work either, in both directions:

- **Raising the floors to `^1.31.0` now** fails `node scripts/check-dep-ranges.mjs` (part of `yarn test`). The gate compares every declared range against the version of the linked sibling actually built and tested against; `semver.ltr('1.30.0', '^1.31.0')` is true, so each of the 28 `@optimystic/*` declarations in `packages/*/package.json` that the gate scans is reported as "declared range is newer than the linked workspace — local development is behind what is promised". `yarn smoke:published` then fails for a second reason: it installs the packed Sereus tarballs with npm from the public registry, where `@optimystic/*@1.31.0` does not exist.
- **Leaving the floors at `^1.30.0` and writing code against the 1.31.0 surface** would typecheck here, because `resolutions` link to the current sibling checkout — and would break for every consumer who installs Sereus from npm and resolves `@optimystic/db-p2p@1.30.0`, which has no `blobs.paths` and no `IPieceStoreFiles`. That is exactly the drift `check-dep-ranges` exists to catch, inverted.

Neither is worth doing. The adoption is cheap once the version exists and expensive to fake before it does.

## Proposed action

**Recommended:** ask whoever runs Optimystic's pipeline to cut and publish `1.31.0` from `../optimystic` `main` (`c9d4c770`), where the ticket that filed this work reports the gate green. Then move this file back to `tickets/plan/adopt-optimystic-1-31-0.md` with no edits; the adoption scope is preserved below and the plan stage picks it up.

**Alternative considered — adopt only the blob-file-path work, as a prerelease.** Optimystic could publish `1.31.0-rc.N` and Sereus could float its floors onto it. Rejected: prerelease ranges do not interact well with `^` floors in eight manifests, `smoke-published-install` would be testing something no customer installs, and the only Sereus consumer of the blob path work (`feat-strand-blobs-persist`) is itself a plan ticket that has not run. Waiting costs nothing that the prerelease would recover.

**If nothing is done:** Sereus stays on 1.30.0, which works. Two things stay unavailable. `feat-strand-blobs-persist` names this ticket as its `prereq:`, so the runner defers it and apps keep pushing attachment bytes across the React Native bridge as base64 — Chat measured a 1 MB photo on a Galaxy S7 at 1.1–1.4 s that way against 0.18–0.57 s natively. And every SQL transaction over a strand table with indexes keeps paying two disk flushes per collection instead of two per record.

**Reversibility:** complete. Nothing in this repository has changed, and the adoption is a dependency-floor bump plus whatever the re-measurement moves.

## The adoption work, for when this unblocks

Carried forward verbatim from the plan ticket, with one correction found while verifying the above.

Release notes: `../optimystic/.release-notes.pending.md` → "v1.31.0".

- **Blobs by file path** (Optimystic GitHub #69): `IPieceStoreFiles` on `FilePieceStore`, `NodeOptions.blobs.paths` (`'off'` default, `'verify'`, `'trust'`), `node.blobs.paths`, `SqlBlobService.pathAccess()`, the plugin registration setting `blob_paths`. Adoption leaves all of it `'off'`; turning it on and exposing it is `plan/feat-strand-blobs-persist`.
- **One flush per multi-collection write:** a record over N collections costs each machine 2 flushes instead of 2N. No API change. A table's and its index's commits now land under one flush, so a watcher woken by the table always sees the index. Check whether any Sereus wait or comment assumes the old per-collection ordering (search for GitHub #47's change-event hold).

**Correction to the original TODO.** It asked for strand founding and the joiner's membership commits to be re-measured and their budgets updated. Expect no movement there: Optimystic's own notes say "Sereus's founding step commits each collection separately today, so it gains only once those commits can travel together", and that per-collection founding commit is what `blocked/report-control-genesis-commits-one-collection-at-a-time` is asking Optimystic for. Re-measure to confirm it is flat rather than to find a saving, and expect the gain in ordinary SQL writes over indexed strand tables instead.

## TODO

- Raise every `@optimystic/*` floor to `^1.31.0`; `yarn install`; typecheck.
- Re-measure strand founding and the joiner's membership commits (`message-cost-accounting`, the founding budget specs) and update any budget the one-flush change moves; state the new figures in the release notes, not in docs. See the correction above before chasing a founding improvement.
- `yarn lint`, `yarn typecheck`, every workspace's tests, the integration shards, `smoke-published-install`.
- Release notes: the Optimystic version, and that blob file paths exist upstream but are off in Sereus until `feat-strand-blobs-persist`.
