description: One form of write could overwrite rows of a party's own control database without the checks that govern removing them, so one owner could push out another with no removal on record. Every table now refuses it; part of the test run is still outstanding.
architecture: docs/cadre/control-schema.md
files: schemas/control.qsql, packages/cadre-core/src/control-schema.ts (embedded copy, CONTROL_SCHEMA_VERSION 8), packages/cadre-core/test/fixtures/control-schema/v8.qsql, packages/cadre-core/test/control-schema-no-replace.spec.ts (new), packages/cadre-core/test/control-ownerkey-self-authorization.spec.ts (two new cases), docs/cadre/control-schema.md ("Stored rows are not replaced", "Limits and accepted tradeoffs"), tickets/backlog/bug-owner-revouch-can-rename-a-machine-row.md (filed here)
difficulty: medium
----
# The control schema refuses `insert or replace` over a stored row

## Run first: two checks did not run

Neither has a result, pass or fail. Both stopped at the stale-build guard, because `../quereus` was edited at about 18:00 on 2026-12-24 and its `dist` was not rebuilt. That repository is read-only from here, so its owner has to build it. The schema and its embedded copy have not changed since the runs listed below.

- **The `cadre-core` specs outside `control-*`** (183 files). From `packages/cadre-core`: `yarn vitest run --exclude 'test/control-*.spec.ts' --shard=<i>/4`. The most relevant are `cadre-node-remove-machine` (replaces a pending party key), `strand-party-key-rotation`, `publish-strand` and the invitation and grant protocol specs, which match error text.
- **Integration scenarios** from `packages/integration-tests`: `control-schema-migration-mixed-releases`, which the ticket asked for, and `machine-removal-rotates-party-key`, because the real `swapStrandPartyKeys` runs only in integration scenarios. `packages/cadre-core/dist` was already rebuilt with version 8.

## What changed

- `NoReplace check on insert` is the first constraint of 19 tables. The schema header explains its two forms once. `Revocation` has none, because the engine refuses `or replace` on it.
- Control schema version 8, with its fixture. No table, index or signed digest changed.
- Docs: a "Stored rows are not replaced" section, and a limit for machines still below version 8.

## What was measured

| Case | Version 7 | Version 8 |
|---|---|---|
| Owner B adds a key carrying owner A's `StampId`, validly signed | accepted | refused by `NoReplace` |
| A non-owner holding a multi-use invitation replaces another device's `CadreInviteUsage` row while joining a second device | accepted, and the first device was no longer an authorized member | refused by `NoReplace`; still a member |

The second row settles the case the ticket had only read: it was open to someone who is not an owner. The docs' statement that a usage nonce cannot be used twice holds from version 8. This was a throwaway probe; the sweep below covers the table.

**Cost.** The start, genesis and warm-restart storage counts are exactly the recorded ones, so no budget changed. A query cannot seek on `StampId`, so on a table with a `unique` column the rule scans the committed rows. With 400 rows in `ValidationKey` (in-memory storage) a median insert took 70 ms, against 56 ms on version 7. One `not exists` per key took 131 ms, so the `or` form stays. The forms ran one after another in one process, so treat small differences as noise.

## Tests added

- `control-schema-no-replace.spec.ts`: for every table and every unique key read from the applied schema, replacing a stored row is refused and no row changes. It stores a tombstone for the `CadreInvite` and `OwnerGrant` rows, so giving either table the retired-stamp exemption fails it. It failed as intended on four broken schemas: the rule disabled on `StrandPeer`, `StampId` left out on `OwnerKey`, `MemberPrivateKey` left out on `Strand`, and the exemption added to `CadreInvite`.
- `control-ownerkey-self-authorization.spec.ts`, the eviction by a reused stamp, with valid signatures on a real control database. It fails on the version 7 fixture.
- Same file, `revouchOwnerKey` re-seating a key in one transaction. No existing spec ran that writer to success. `rewritePendingJoin` is covered by `control-pending-join`, and `swapStrandPartyKeys` only by integration scenarios, not yet run on version 8.

## What passed

All 48 `control-*` spec files (560 tests), `cadre-core` typecheck and build, and `yarn lint`.

## For the reviewer

- The sweep's rows and replacements are unsigned, so it relies on `NoReplace` being the first failure reported. That held for all 19 tables.
- `FormationInvite` allows an owner-signed delete without a tombstone, so it has the form with no exemption: deleting a token and inserting it again in one transaction is now refused. No writer does that.
- The `Revocation.RowIsGone` cleanup note is unchanged. Version 8 rewrites no row, so an older party may still hold the marker row, and readers must keep skipping it.
- Found and filed, not fixed: `bug-owner-revouch-can-rename-a-machine-row`. An owner's signed `update` can change a `CadrePeer` row's `PeerId`, on versions 7 and 8. Its fix is one conjunct and also needs a schema version, so adding it before version 8 ships would save a version. That is a scope decision.

## Review findings carried forward

- Tripwire: the scan per insert on tables with a `unique` column is a `NOTE:` in the schema header, with the remedy (an index on the column).
