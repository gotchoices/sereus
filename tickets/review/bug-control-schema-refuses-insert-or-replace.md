description: One form of write could overwrite rows of a party's own control database without the checks that govern removing them. The fix is written and has been read through, but most of the test run it needs cannot start until a neighbouring project is rebuilt.
architecture: docs/cadre/control-schema.md
files: schemas/control.qsql, packages/cadre-core/src/control-schema.ts (embedded copy, CONTROL_SCHEMA_VERSION 8), packages/cadre-core/test/fixtures/control-schema/v8.qsql, packages/cadre-core/test/control-schema-no-replace.spec.ts, packages/cadre-core/test/control-ownerkey-self-authorization.spec.ts, docs/cadre/control-schema.md ("Stored rows are not replaced", "Limits and accepted tradeoffs"), test-harness/build-freshness.ts, scripts/lib/published-smoke-support.mjs, tickets/backlog/bug-owner-revouch-can-rename-a-machine-row.md
difficulty: medium
----
# The control schema refuses `insert or replace` over a stored row

**Blocked on a dependency outside this repository:** `../quereus` has source edits newer than its build, and only its owner may build it. **To unblock:** build it, then move this file back to `tickets/review/`. The code is in the tree and the review below is done, except for the runs listed next.

A person can do this once `../quereus/tickets/.in-progress` is absent and `git -C ../quereus status --short` is empty: run `yarn workspace @quereus/quereus build` and `yarn workspace @quereus/store build` in `../quereus`.

## What still has to run

Neither has a result, pass or fail.

- **The `cadre-core` specs outside `control-*`** (183 files). From `packages/cadre-core`: `yarn vitest run --exclude 'test/control-*.spec.ts' --shard=<i>/4`. The most relevant are `cadre-node-remove-machine`, `strand-party-key-rotation`, `publish-strand`, and the invitation and grant protocol specs, which match error text.
- **Two integration scenarios**, from `packages/integration-tests`: `control-schema-migration-mixed-releases` and `machine-removal-rotates-party-key`. The second is the only place the real `swapStrandPartyKeys` runs.

If they pass, move the ticket to `complete/`. Do not release control schema version 8 before then.

## Recommended in the same pass

Fold `bug-owner-revouch-can-rename-a-machine-row` into version 8: add `new.PeerId = old.PeerId` to the owner branch of `CadrePeer.AuthorizedUpdate` in `schemas/control.qsql`, the embedded copy and `v8.qsql`, with a test for the refused rename, then delete that backlog ticket. The last release, v3.0.2, carries version 7, so version 8 can still change; after it ships, the same conjunct costs a version 9. It was not done here because no test of a schema edit could run. It means rebuilding `cadre-core` and running the `control-*` specs again.

## What changed

- `NoReplace check on insert` is the first constraint of 19 tables, and refuses a new row that matches a committed row on any unique key. The schema header explains its two forms. `Revocation` has none, because the engine refuses `or replace` on it.
- Control schema version 8, with its fixture. No table, index or signed digest changed.
- `control-schema-no-replace.spec.ts` sweeps every table and unique key of the applied schema. `control-ownerkey-self-authorization.spec.ts` gained the validly signed eviction and a successful `revouchOwnerKey`.

The implement commit, `ticket(implement): bug-control-schema-refuses-insert-or-replace`, holds the version 7 against version 8 measurements and the insert cost.

## Review findings

**Checked by reading, no defect found**

- Each table's `NoReplace` names its primary key and every `unique` column. The fixture is identical to `schemas/control.qsql`.
- The exemption for a retired stamp does not get past the delete rules. Using it on a live row needs a tombstone signed by a current owner, which is the authority a removal needs, and an owner cannot retire its own key that way. For a row whose tombstone arrived earlier, the row was already revoked.
- `revouchOwnerKey`, `swapStrandPartyKeys` and `rewritePendingJoin` each delete the row and insert its key again with a tombstone naming that key, filed in the same transaction or already committed. So the exemption admits them. For `swapStrandPartyKeys` this is from reading only.
- No cadre-core code uses `insert or replace` on a control table. `on conflict … do update` runs the update checks.
- The tests are worth keeping; none was cut or added for the schema. The docs match the schema.

**Fixed here: the stale-build guard could pass an old build**

`tsc --noEmit` writes a `.tsbuildinfo` file into `dist`, and `test-harness/build-freshness.ts` counted it as build output. At 18:13 the guard let two specs run although Quereus sources were from 18:01 and its newest compiled file from 16:16, because a type-check had written that file at 18:05. The guard now ignores `.tsbuildinfo`, as does its copy in `scripts/lib/published-smoke-support.mjs`. One test was added, and a line in `docs/contributing/gates.md`. Comparing file times by the new rule across this repository, Optimystic and Quereus reports only `quereus` and `quereus-store`, both edited since their build.

**Tripwire:** the scan per insert on tables with a `unique` column is a `NOTE:` in the schema header, with its remedy.

**Tickets filed:** none in this pass. The implement pass filed `bug-owner-revouch-can-rename-a-machine-row`.

## What passed

- In the implement pass: all 48 `control-*` spec files (560 tests), `cadre-core` typecheck and build.
- In this pass: the two specs above (21 tests), against Quereus's 16:16 build, which lacks its later source edits.
- In this pass, for the guard change: the `test-harness` specs (46 tests; two timed out at Vitest's 5 s default when run outside the package config, and passed with a longer limit), `yarn test:published-smoke-support` (27), `yarn test:stale-build-guard-wiring` (4) and `yarn lint`.

## Unblocked 2026-12-24 19:13

`../quereus` was rebuilt at 19:11 by its own runner, so the suites start again. That build holds uncommitted edits to materialized views (`packages/quereus/src/core`, `src/runtime/emit`). Record which build each result ran on. If a failure looks like it comes from those edits, say so and do not work around it here. If the guard refuses again, finish what can be done and park the ticket as before.
