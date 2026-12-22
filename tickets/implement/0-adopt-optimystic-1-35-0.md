description: Move to the newly released Optimystic 1.35.0 and Quereus 6.4.0. On phones this swaps the native storage library for its renamed successor, which lets saved data survive a power cut.
architecture: docs/contributing/gates.md#declared-dependency-ranges
files: packages/cadre-cli/package.json, packages/cadre-core/package.json, packages/cadre-rn/package.json, packages/integration-tests/package.json, packages/quereus-plugin-sereus/package.json, packages/reference-app-ns/package.json, packages/reference-app-rn/package.json, packages/reference-app-web/package.json, yarn.lock, packages/reference-app-rn/src/cadre-phone.ts, packages/cadre-rn/src/phone-node/leveldb-storage.ts, packages/cadre-rn/src/phone-node/node.ts, packages/cadre-rn/README.md, packages/cadre-core/src/types.ts, test-harness/fake-rn-leveldb.ts, docs/cadre/node-storage.md, docs/cadre/node.md, docs/strands/writes.md, docs/platforms/react-native.md, .release-notes.pending.md, ../optimystic/packages/db-p2p-storage-rn/README.md (read only)
difficulty: low
----

# Adopt Optimystic 1.35.0 and Quereus 6.4.0

Both are on npm, confirmed before this ticket was filed. Requested by the maintainer for the coming Sereus release. Read the 1.35.0 release notes first (`gh release view v1.35.0 --repo gotchoices/optimystic`, or the `v1.35.0` tag in `../optimystic`).

- **Quereus floor.** Both Optimystic Quereus plugins now declare `@quereus/quereus` `^6.4.0`. The floors must move together, so that an install never holds two copies of Quereus.
- **The phone's native LevelDB binding is renamed.** `@optimystic/db-p2p-storage-rn` has a peer dependency on `@optimystic/rn-leveldb` `^3.12.0` in place of `rn-leveldb` `^3.11.0`. The new binding can wait for a write to reach the disk, so phone storage now reports `'power-loss'` durability instead of `'process-crash'`.

## Do

1. Raise every `@optimystic/*` range from `^1.34.0` to `^1.35.0` and every `@quereus/quereus` range from `^6.3.0` to `^6.4.0`. Leave the root `resolutions` links alone.
2. In `reference-app-rn`, replace `rn-leveldb` `^3.11.0` with `@optimystic/rn-leveldb` `^3.12.0`, and change the import in `src/cadre-phone.ts`.
3. Replace the old package name everywhere it means the binding: cadre-rn's sources and README (including the `import` example and the peer table), `cadre-core/src/types.ts`, and the docs listed above. `git grep rn-leveldb` finds them. File names such as `fake-rn-leveldb` can stay.
4. `yarn install`, then `yarn check:dep-ranges`.
5. Check whether `test-harness/fake-rn-leveldb` still matches the binding's interface, now that a batch write takes a sync option.
6. Check the budget specs that record an Optimystic version in their comments (`control-start-storage-op-budget.spec.ts`, `strand-solo-write-budget.spec.ts`, `control-founding-consult-budget.spec.ts`). Re-measure if a figure moved. Do not widen a budget to make a test pass.
7. Add a section to `.release-notes.pending.md` for app builders: the two floors, and for React Native the steps to take (remove `rn-leveldb`, add `@optimystic/rn-leveldb`, change the import, reinstall pods, rebuild the native app).

## Edge cases & interactions

- **The old binding passed to the new storage fails silently.** `rn-leveldb` 3.11 ignores the sync request, so the storage would claim to survive a power cut when it does not. Say this in the cadre-rn README beside the import example and in the release notes.
- **`rn-leveldb` in cadre-rn's `package.json`.** The kit imports nothing native and declares no peer for the binding today. Keep it that way unless something requires a declaration; the peer dependency comes from `db-p2p-storage-rn`.
- **An existing phone's data.** Confirm from the binding's package that the new one opens databases the old one wrote, under the same names and paths. If that cannot be established by reading, say so in the handoff and the release notes.
- **Not run on a phone.** Neither project has tested the renamed binding on a device. Say so in the release notes.

## Tests

None new. The existing suites must pass.

## Not here

The full release checks (`check:published`, `smoke:published`): the tending agent runs those once the queue is empty.
