description: One form of write can overwrite rows of a party's own control database without the checks that govern removing them, so one owner can push out another with no removal on record. Add a rule to each table that refuses it.
architecture: docs/cadre/control-schema.md
files: schemas/control.qsql, packages/cadre-core/src/control-schema.ts (embedded copy and CONTROL_SCHEMA_VERSION), packages/cadre-core/test/fixtures/control-schema/ (new v8.qsql), packages/cadre-core/test/control-schema-versions.spec.ts, packages/cadre-core/test/control-schema-drift.spec.ts, packages/cadre-core/test/control-store-migration.spec.ts, packages/cadre-core/test/control-start-storage-op-budget.spec.ts, packages/cadre-core/test/control-constraint-helpers.ts, packages/cadre-core/src/control-database.ts, docs/cadre/control-schema.md
difficulty: hard
repro: verified
----
# The control schema refuses `insert or replace` over a stored row

The strand schema has the same defect and its own ticket, `bug-strand-schema-refuses-insert-or-replace`. Neither depends on the other.

## Cause

In Quereus, `insert or replace` removes the row it conflicts with and writes the new one, running only the `check on insert` constraints. The table's `check on update` and `check on delete` constraints are not evaluated. This applies to a conflict on **any** unique key, not only the primary key: a new row that reuses another row's `StampId` (declared `unique`) removes that other row.

The engine refuses `or replace` when the statement is planned if an insert check reads its own live table (not through `committed.`). In this schema only `Revocation` has such a check. Planning the statement against the other 19 tables was not refused.

## What was measured (2026-12-24)

A `ControlDatabase` on version 7 with two owners, A and B, using valid signatures from B:

| Statement by B | Result |
|---|---|
| `insert or replace` of a new owner key X carrying A's `StampId`, signed only as an `add` | accepted: A is no longer an owner, with no `remove` signature and no tombstone |
| `insert or replace` of X with a fresh stamp | accepted: X's old stamp is not retired |

The first skips `RevocationRecorded`, `MinOneOwner` and the delete branch of `Authorized`. Because no tombstone exists, A's earlier approval is not retired either.

By reading, not run: the usage tables may be open to someone who is not an owner. `CadreInviteUsage` needs only signatures by the invitation's key and the joining device's key, so a holder of a multi-use invitation could replace another device's usage row while joining a second device. That usage row is the proof the first device's membership rests on.

The same store was then restarted on a candidate version 8 with the rules below. It migrated with rows in place and no pending changes. Both replacements were refused by `NoReplace`, and `revouchOwnerKey`, `swapStrandPartyKeys` and `insertValidationKey` still worked.

## The rule

Add `constraint NoReplace check on insert (…)` as the first constraint of each of the 19 tables. There are two forms, and using the wrong one is a bug in either direction.

**Tables whose delete must file a tombstone:** `OwnerKey`, `ValidationKey`, `Strand`, `StrandPartyKey`, `PendingStrandPartyKey`, `JoinedStrand`, `JoinRequest`, `CadrePeer`, `DeviceToken`, `Extension`. `revouchOwnerKey`, `swapStrandPartyKeys` and `rewritePendingJoin` delete a row, file its tombstone and insert the same key again in one transaction. `committed.` still shows the deleted row, so a stored row may be superseded only if its own stamp is retired:

```sql
not exists (select 1 from committed.OwnerKey C
    where (C.Key = new.Key or C.StampId = new.StampId)
        and not exists (select 1 from Revocation R
            where R.TableName = 'OwnerKey' and R.StampId = C.StampId and R.RowKey = C.Key))
```

`Strand` also declares `MemberPrivateKey` as `unique`, so its rule names three columns. The column is nullable; a null matches nothing, which is correct.

**All other tables**, with no exemption:

| Table | Columns to match |
|---|---|
| `JoinSuccess`, `JoinFailure` | `RequestStampId` |
| `StrandPeer` | `StrandId` and `PeerId` together |
| `FormationInvite` | `Token` or `StampId` |
| `CadreInvite`, `OwnerGrant` | `Key` or `StampId` |
| `FormationUsage`, `CadreInviteUsage`, `OwnerGrantUsage` | `UsageStampId` |

`CadreInvite` and `OwnerGrant` have stamps but must not get the exemption: a tombstone there withdraws the row and the row stays, so the exemption would let a withdrawn invitation be replaced.

## Things to watch

- **This needs version 8.** Version 7 shipped in v3.0.0, so its fixture must not change. Adding a check is `catalog-only`, and an insert-only check is not tested against stored rows. No signed digest changes, and no table is added.
- **A comment on `Revocation.RowIsGone` asks for a cleanup** together with "the next `CONTROL_SCHEMA_VERSION` change that already needs a migration". Decide whether this is that change. If not, leave the comment; do not widen this ticket to do it.
- **Storage cost.** Each insert reads committed rows. The `or` form may scan the table instead of using a key lookup; this was not measured. If `control-start-storage-op-budget.spec.ts` or another budget moves, try one `not exists` per key before changing a budget, and record the reason for any change.
- **Error text.** Writers match `UNIQUE constraint failed` and some `CHECK constraint failed: <name>` messages (`control-database.ts`, `cadre-invite-protocol.ts`). With in-memory tables a plain duplicate insert still reports `UNIQUE`; the existing suites should confirm it here.
- **Mixed releases.** Each machine migrates its own catalog, so a machine still on version 7 accepts the statement until it updates. Whether other machines check a write again is the open question in `blocked/decide-whether-cluster-members-revalidate-writes`.

## TODO

- Add `NoReplace` to the 19 tables in `schemas/control.qsql` and mirror it in `CONTROL_SCHEMA_DECLARATION`. Explain both forms once in the schema header.
- Raise `CONTROL_SCHEMA_VERSION` and the literal tag to 8, and add `v8.qsql`, following `docs/cadre/control-schema.md` → "Changing the schema".
- Add one sweep test over every table the schema declares, reading the list from the schema so a table added later is covered. Each table must refuse a replacement by primary key and by each other `unique` column, by `NoReplace` or by the engine's `cannot insert with 'or replace'`, and the stored rows must be unchanged. Stored rows are needed in every table. Seeding 20 tables through signed writers is a lot of setup; a cheaper way to try is an in-memory Quereus database that holds unsigned rows before the real checks are applied. That was not tried, and it relies on `NoReplace` being the first failure reported.
- Add the owner eviction above as a regression test with valid signatures: B reuses A's stamp, the statement is refused and A is still an owner.
- Check that existing specs cover the three delete-and-reinsert writers; add a case only for one that has none.
- Settle the `CadreInviteUsage` case above, and correct the statement in the docs if it does not hold.
- Docs: state the rule in `docs/cadre/control-schema.md` → "Stamps and tombstones", and the mixed-release limit under "Limits and accepted tradeoffs".
- Run the `cadre-core` `control-*` specs in independent groups at the same time, then the rest of `cadre-core`, the `control-schema-migration-mixed-releases` integration scenario and `yarn lint`.
