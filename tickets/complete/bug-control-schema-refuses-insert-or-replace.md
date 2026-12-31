description: One form of write could overwrite rows of a party's own control database without the checks that govern removing them, and an owner's update could rename a machine's entry. Both are now refused, and the full test run is done.
architecture: docs/cadre/control-schema.md
files: schemas/control.qsql, packages/cadre-core/src/control-schema.ts (embedded copy, CONTROL_SCHEMA_VERSION 8), packages/cadre-core/test/fixtures/control-schema/v8.qsql, packages/cadre-core/test/control-schema-no-replace.spec.ts, packages/cadre-core/test/control-ownerkey-self-authorization.spec.ts, packages/cadre-core/test/control-revocation-replay.spec.ts, docs/cadre/control-schema.md ("Stored rows are not replaced", "Limits and accepted tradeoffs"), test-harness/build-freshness.ts, scripts/lib/published-smoke-support.mjs
difficulty: medium
----
# The control schema refuses `insert or replace` over a stored row

## What changed

- `NoReplace check on insert` is the first constraint of 19 tables, and refuses a new row that matches a committed row on any unique key. The schema header explains its two forms. `Revocation` has none, because the engine refuses `or replace` on it.
- The owner branch of `CadrePeer.AuthorizedUpdate` now requires `new.PeerId = old.PeerId`. Without it, an owner's signed update could rename a machine's row, so the machine left the list with no removal signature and no tombstone. This was `bug-owner-revouch-can-rename-a-machine-row`, folded in here while version 8 is unreleased (v3.0.2 carries version 7). That ticket is deleted.
- Control schema version 8, with its fixture. No table, index or signed digest changed.
- `control-schema-no-replace.spec.ts` sweeps every table and unique key of the applied schema. `control-ownerkey-self-authorization.spec.ts` has the validly signed eviction and a successful `revouchOwnerKey`. `control-revocation-replay.spec.ts` has the refused rename.

`ticket(implement): bug-control-schema-refuses-insert-or-replace` holds the version 7 against version 8 measurements and the insert cost.

## Review findings

**Checked by reading, no defect found**

- Each table's `NoReplace` names its primary key and every `unique` column. The fixture is identical to `schemas/control.qsql`.
- The exemption for a retired stamp does not get past the delete rules. Using it on a live row needs a tombstone signed by a current owner, which is the authority a removal needs, and an owner cannot retire its own key that way. For a row whose tombstone arrived earlier, the row was already revoked.
- `revouchOwnerKey`, `swapStrandPartyKeys` and `rewritePendingJoin` each delete the row and insert its key again with a tombstone naming that key, so the exemption admits them. `machine-removal-rotates-party-key` has now run the real `swapStrandPartyKeys`.
- No cadre-core code uses `insert or replace` on a control table, and none changes a `CadrePeer.PeerId`. `on conflict … do update` runs the update checks.
- The docs match the schema. The rename rule is documented in the schema comment, which owns per-constraint rules.

**Fixed in review**

- The `PeerId` rename described above, with one test. The deleted ticket records that the same update was accepted on version 8 before this change; the new test was not itself run against the old rule.
- The stale-build guard could pass an old build, because `tsc --noEmit` writes a `.tsbuildinfo` file into `dist` and `test-harness/build-freshness.ts` counted it as build output. The guard now ignores that file, as does its copy in `scripts/lib/published-smoke-support.mjs`. One test and a line in `docs/contributing/gates.md` were added.

**Tripwire:** the scan per insert on tables with a `unique` column is a `NOTE:` in the schema header, with its remedy.

**Tickets filed:** none. The one finding outside this ticket is a test failure that was already there, reported below.

## Test results, 2026-12-24

Unless a line says otherwise, these ran on the Quereus build of 19:22, made by that repository's own runner at commit `00d22c96d` during a ticket. Its working tree had uncommitted edits to materialized views and declarative schema shortly before, so the build may hold them. **Before a release, repeat the suites on a committed Quereus build.**

- Whole `cadre-core` suite, with the `PeerId` change: 234 of 235 files, 2,964 tests passed, 1 skipped, 3 failed. The three are in `peer-addr-book.spec.ts` and are not from this ticket (next section).
- Integration scenarios `control-schema-migration-mixed-releases` and `machine-removal-rotates-party-key`: 3 of 3 tests passed.
- After a last reflow of one schema comment: the `control-schema*` specs and `control-revocation-replay` (48 tests), `cadre-core` build and typecheck, and `yarn lint` passed.
- For the guard change, in the earlier review pass: the `test-harness` specs, `yarn test:published-smoke-support` and `yarn test:stale-build-guard-wiring` passed.

## Failure that was already there

Three `peer-addr-book.spec.ts` cases expect a workaround to run that `libp2p` 3.6.0 makes unnecessary. `debt-adopt-libp2p-3-6-peer-store-fix` describes them, but says this repository pins 3.5.4 and `yarn test` passes. The commit `Fixed libp2p bumps` moved the pin to 3.6.0, so they now fail in the ordinary suite. Reported in `tickets/.pre-existing-error.md`.
