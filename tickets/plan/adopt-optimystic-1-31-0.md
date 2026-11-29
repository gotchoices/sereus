description: Move Sereus onto Optimystic 1.31.0, which lets apps store and read large files straight from disk on phones much faster, and makes writes that touch several tables cheaper.
architecture: docs/strands/writes.md
files: package.json (resolutions), packages/*/package.json (@optimystic/* floors), packages/quereus-plugin-sereus/src/compose-strand.ts, packages/cadre-core/src/strand-instance-manager.ts, .release-notes.pending.md
----

# Adopt Optimystic 1.31.0

Release notes: `../optimystic/.release-notes.pending.md` → "v1.31.0". **1.31.0 is not on npm as of 2026-11-29** (latest `@optimystic/db-p2p` is 1.30.0); its gate is green on `../optimystic` master. If it is still unpublished when this runs, move this ticket to `blocked/` naming the release as the dependency, and do nothing else.

What it brings that Sereus uses:

- **Blobs by file path** (Optimystic GitHub #69): `IPieceStoreFiles` on `FilePieceStore`, `NodeOptions.blobs.paths` (`'off'` default, `'verify'`, `'trust'`), `node.blobs.paths`, `SqlBlobService.pathAccess()`, the plugin registration setting `blob_paths`. Adoption leaves all of it `'off'`; turning it on and exposing it is `plan/feat-strand-blobs-persist`.
- **One flush per multi-collection write:** a record over N collections costs each machine 2 flushes instead of 2N. No API change. A table's and its index's commits now land under one flush, so a watcher woken by the table always sees the index. Check whether any Sereus wait or comment assumes the old per-collection ordering (search for GitHub #47's change-event hold).

## TODO

- Raise every `@optimystic/*` floor to `^1.31.0`; `yarn install`; typecheck.
- Re-measure strand founding and the joiner's membership commits (`message-cost-accounting`, the founding budget specs) and update any budget the one-flush change moves; state the new figures in the release notes, not in docs.
- `yarn lint`, `yarn typecheck`, every workspace's tests, the integration shards, `smoke-published-install`.
- Release notes: the Optimystic version, and that blob file paths exist upstream but are off in Sereus until `feat-strand-blobs-persist`.
