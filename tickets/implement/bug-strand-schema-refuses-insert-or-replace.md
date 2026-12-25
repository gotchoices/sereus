description: One form of write can overwrite rows of a shared space that our rules say must never change, for example turning a private space into an open one. Add a rule to each of the space's built-in tables that refuses it.
architecture: docs/strands/membership.md
files: schemas/strand.qsql, packages/quereus-plugin-sereus/src/strand-schema.ts (embedded copy, STRAND_SCHEMA), packages/quereus-plugin-sereus/src/compose-strand.ts (step 6 comment), packages/quereus-plugin-sereus/test/e2e/strand-schema.e2e.spec.ts, packages/quereus-plugin-sereus/test/strand-schema-drift.spec.ts, packages/quereus-plugin-sereus/test/e2e/chat-schema.e2e.spec.ts (the existing sweep for chat), packages/cadre-core/src/strand-membership-writer.ts, docs/strands/membership.md, docs/strands/app-schema.md, docs/schema-guide.md
difficulty: medium
repro: verified
----
# The strand schema refuses `insert or replace` over a stored row

The control schema has the same defect and its own ticket, `bug-control-schema-refuses-insert-or-replace`. Neither depends on the other.

## Cause

In Quereus, `insert or replace` removes the row it conflicts with and writes the new one, running only the `check on insert` constraints. The table's `check on update` and `check on delete` constraints are not evaluated. This applies to a conflict on **any** unique key, not only the primary key: a new row that reuses another row's `StampId` (declared `unique`) removes that other row.

The engine refuses `or replace` when the statement is planned if an insert check reads its own live table (not through `committed.`). `rejectConflictClauseForCommitOnlyChecks` in Quereus's `constraint-builder.ts` does this.

## What was measured (2026-12-24)

Planning `insert or replace` against each table of the current schema:

| Table | Result |
|---|---|
| `Header`, `AppSchemaVersion`, `Invite`, `ConsumedInvite`, `CancelledInvite`, `MemberPeer`, `Revocation` | not refused |
| `Member`, `Manager` | refused by the engine, because `Authorized` counts the table's own rows |

On a strand opened with `connectToStrand` (`transactor: 'local'`, file storage):

- The current schema accepts a replacement `Header` of type `'o'` over one of type `'c'`.
- On an app table with a `unique` column, a replacement that shares only that column's value removed the other row. So Optimystic storage behaves as Quereus's in-memory tables do.
- Applying the rules below to that strand, which already held rows, succeeded. An insert-only check is not tested against stored rows.
- After that, replacing `Header` and `AppSchemaVersion` was refused by `NoReplace`. A plain second `Header` insert was still refused with the `UNIQUE` error, as before.
- Reopening the strand with the current build, whose schema lacks the rule, removed the rule from the strand's catalog, and the replacement was accepted again.

## The rule

Add `constraint NoReplace check on insert (…)` as the first constraint of each of the seven open tables. For the six whose rows are never deleted:

```sql
-- Header and AppSchemaVersion: empty primary key, so any committed row is the one replaced
not exists (select 1 from committed.Header)
-- Invite; ConsumedInvite and CancelledInvite the same on InviteKey, Revocation on (TableName, StampId)
not exists (select 1 from committed.Invite C where C.Key = new.Key)
```

`MemberPeer` rows can be deleted, and a transaction may delete a row, file its tombstone and insert the same key again. `committed.` still shows the deleted row, so the plain form would refuse that. A stored row may be superseded only if its stamp is retired:

```sql
not exists (select 1 from committed.MemberPeer C
    where ((C.MemberKey = new.MemberKey and C.PeerId = new.PeerId) or C.StampId = new.StampId)
        and not exists (select 1 from Revocation R where R.TableName = 'MemberPeer' and R.StampId = C.StampId))
```

`Member` and `Manager` need no rule while `Authorized` reads their own rows. Say so in the schema header, as `schemas/chat.qsql` does; the sweep test fails if that stops being true.

## Limits to document

- **A member on an older release removes the rule again.** The strand's catalog is shared, and an older build applies its own declaration. This is true of every strand schema change. The protection holds once every member has updated.
- **The rule runs on the machine that takes the write.** Whether other machines check it again is the open question in `blocked/decide-whether-cluster-members-revalidate-writes`.
- **It does not repair a row already replaced.** Nothing in the store records that a replacement happened.

## Things to watch

- The first connect after the update commits a catalog change, and step 6 of `composeStrand` is not deferred. `debt-strand-schema-change-across-machines-unscenarioed` records that such a change was measured to apply, also on a machine alone. Do not build that scenario here.
- The offline queue does not refuse this change: Optimystic's `StorageShapeChange` lists tables, indexes and columns, not checks. The step 6 comment says the only change so far is a tag, which is no longer true.
- `isRecordConflict` in `app-schema-version.ts` treats any constraint error as another member's record landing first, so a `NoReplace` refusal there is handled as the `UNIQUE` one is.
- Each rule adds a read of committed rows to an insert. If a networked spec gets slower or a point lookup misses, see `debt-composite-pk-point-lookup-unreliable-untracked` before changing the rule.

## TODO

- Add `NoReplace` to the seven tables in `schemas/strand.qsql` and mirror it in `STRAND_SCHEMA`. Explain it once in the schema header, including why `MemberPeer` differs and why `Member` and `Manager` have none.
- Add one sweep test over every table the schema declares, reading the list from the schema so a table added later is covered. Each table must refuse a replacement of a stored row, by `NoReplace` or by the engine's `cannot insert with 'or replace'`. Include a replacement of a `MemberPeer` row by `StampId` alone, and assert the stored rows are unchanged. Follow the end of the sweep in `chat-schema.e2e.spec.ts`. Seed with the production writers if the test sits in `cadre-core`; stored rows are needed, since an empty table shows only the engine's refusal.
- Cover one accepted case: delete, tombstone and re-register the same `MemberPeer` key in one transaction.
- Correct the step 6 comment in `compose-strand.ts`.
- Docs: state the rule and the limits in `docs/strands/membership.md`. In `docs/schema-guide.md` → "Immutable ids and delete guards", add that the rule must name every `unique` column as well as the primary key, and that a table whose rows can be deleted and re-inserted in one transaction needs an exemption. `schemas/chat.qsql` declares no `unique` column, so it needs no change.
- Run the `quereus-plugin-sereus` suite, the `cadre-core` `strand-*` specs and `yarn lint`. Independent groups can run at the same time.
