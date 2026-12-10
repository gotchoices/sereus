description: Record in a party's own shared records which private table sets it has installed, signed by an owner, so every machine of the party knows what is installed and the owner can remove one.
prereq: extension-database-composition
architecture: docs/cadre/control-schema.md
files: schemas/control.qsql (new `Extension` table, `Revocation.RowIsGone`, the version tag literal), packages/cadre-core/src/control-schema.ts (`CONTROL_SCHEMA_VERSION`, the embedded copy), packages/cadre-core/src/control-authorization.ts (`CONTROL_TABLES`, `RevocableTable`), packages/cadre-core/src/control-database.ts (`REAPABLE_TABLES`, the writers), packages/cadre-core/test/fixtures/control-schema/ (new `v6.qsql`), packages/cadre-core/test/control-schema-versions.spec.ts, packages/cadre-core/test/control-start-storage-op-budget.spec.ts, packages/cadre-core/test/control-founding-consult-budget.spec.ts, docs/cadre/control-schema.md
difficulty: medium
----

# The `CadreControl.Extension` row

Second of five tickets for control database extensions. `extension-database-composition` built the extension database; this ticket adds the control row that says a party has installed one. The row is the party's consent: an owner signs it, every machine of the party reads it, a UI can list what is installed, and an owner-signed tombstone removes one.

No `CadreNode` method and no app surface here — `cadre-node-extensions` builds those on top of these writers.

## The table

Follow `ValidationKey` end to end: it is the minimal owner-signed, stamped, reapable table, and every convention this table needs is already in it (the `NotRevoked` / `RevocationRecorded` / `NoUpdate` / `AuthorizedInsert` / `AuthorizedDelete` quintet, the `with context (OwnerKey text, Signature text)` clause, the reap branch reading `committed.Revocation`).

```sql
    table Extension (
        Id text primary key,          -- the extension id (cadre-core assertExtensionId)
        InstalledVersion integer,     -- the extension's own schema version at install
        StampId text unique,
        …
    ) with context (OwnerKey text, Signature text);
```

Declare it after `OwnerGrantUsage` and before `Revocation`, and add `'Extension'` to `CONTROL_TABLES` in the same position, to `RevocableTable` and to `REAPABLE_TABLES`. Add its branch to `Revocation.RowIsGone`. The domain tag is `CadreControl.Extension` with the actions `add` and `remove`; the `add` digest binds `new.Id`, `cast(new.InstalledVersion as text)` and `new.StampId`, the `remove` digest `old.Id` and `old.StampId`, as `ValidationKey`'s do.

**`InstalledVersion` is never updated, and the table has no update branch.** It records what the party consented to when the extension was installed, which is provenance a UI can show. It is deliberately not the version anything runs: each machine's own catalog records that, which is what lets a machine on an older release keep working while a sibling updates (docs/cadre/control-schema.md → "Mixed versions in one party", and the version-tag rule in `extension-database-composition`). Say both of those things in the column comment, so nobody later reads the column as authoritative and adds a monotonic update branch to keep it current.

**No SQL check on the id's charset.** The id becomes a Quereus schema name, a collection-id segment and a journal label, and `assertExtensionId` is what guards every seam that turns it into one — the same arrangement, for the same reason, as a strand id replicated in from another machine (`storage-scope.ts` → `assertStrandScopeKey`). A check here would catch a bug on the writing machine only (`blocked/decide-whether-cluster-members-revalidate-writes`), which is not where the id becomes dangerous. Note it on the column.

**Declined, deliberately:** the `NOTE:` on `Revocation.RowIsGone` invites dropping its `'Revocation'` marker branch, `REVOCATION_LEDGER_MARKER` and the readers' skip "together with the next `CONTROL_SCHEMA_VERSION` change that already needs a migration" — which this is. Leave all three alone. Version 6's diff should be one new table, so the fixture comparison and the review are about one change; that cleanup touches a security-relevant CHECK and the handling of parties that still hold the marker row. The NOTE stays for a later version.

## Writers on `ControlDatabase`

- `insertExtension(id: string, installedVersion: number, ownerKey: string, sign: OwnerSign): Promise<void>` — mints the stamp, builds the `add` message through `buildAuthorizationMessage`, and runs the insert through `lockedWithRetry`, with the signature minted **outside** the locked body so a retry re-presents the same bytes (the contract at `lockedWithRetry`).
- `removeExtension(id: string, ownerKey: string, sign: OwnerSign): Promise<boolean>` — the guarded removal through `execGuardedRemoval`, so the tombstone cannot be omitted.
- `queryExtensions(retry?: boolean): Promise<readonly InstalledExtension[]>` — `{ id, installedVersion }`, filtering rows whose stamp is retired, the way `queryCadrePeers` does.

`queryExtensions` on a party that has never installed anything has to tolerate a read the cluster could not answer: see the edge case below, which is why it returns an outcome the caller can tell apart from "none installed" rather than only an array. Decide the exact shape when you write it — either a `{ extensions, read: 'answered' | 'failed' }` result or a separate `lastReadFailed()`, following whichever of `queryCadrePeers` and `StrandPartyMachines` reads more naturally at the call site in `cadre-node-extensions`.

## The schema version step

Follow docs/cadre/control-schema.md → "Changing the schema" exactly: edit `schemas/control.qsql` and the embedded `CONTROL_SCHEMA_DECLARATION`, raise `CONTROL_SCHEMA_VERSION` to 6 and the `with tags` literal with it, copy the file to `packages/cadre-core/test/fixtures/control-schema/v6.qsql`, and run `control-schema-versions.spec.ts`. A new table is `additive`, so the step must pass; if it does not, the table declaration is wrong, not the classifier. `control-schema-drift.spec.ts` is what fails if the two copies drift.

## Edge cases & interactions

- **A party founded before version 6 has no collection behind `Extension`.** `commitEmptyControlCollections` runs only at genesis, so on an existing party the table's first read asks the cluster to prove the block absent — a round trip, and a failure while no sibling is reachable. This is the Nth instance of a known class, not a new problem: `backlog/feat-strand-tables-added-by-a-later-schema-get-their-collection` already carries a "The control database has the same gap" section, and this ticket appends version 6's `Extension` table to it as the next instance. Do **not** have a machine commit the missing collection here: a machine that cannot rule out another having created it would fork the collection, which is the reason that ticket is still open. What this ticket must do instead is make `queryExtensions` degrade honestly — a failed read is reported as a failed read, never as "no extensions installed" — and record the limit in the doc.
- **A newly founded party gets the collection for free,** because `createEmptyCollections` enumerates the declared schema. Verified by the genesis budget counts moving (below), not by a test of its own.
- **The genesis storage and consult budgets move.** `Extension` adds its main tree and one unique-enforcement tree for `StampId`. Re-run `control-start-storage-op-budget.spec.ts` and `control-founding-consult-budget.spec.ts`, read the new numbers off the run and set them; do not guess them, and do not widen a budget to absorb a figure that came out non-deterministic — that spec's header says why non-determinism is itself the finding.
- **A tombstoned extension re-installed** takes a new stamp and a new signature, and `NotRevoked` refuses the old one. Covered by the `ValidationKey` pattern; verify by inspection, not a test.
- **A reap of a stale `Extension` row** works through the existing sweep once the table is in `REAPABLE_TABLES`. By inspection: the sweep is table-driven.
- **A machine removed from the party keeps its `Extension` rows,** as it keeps the rest of the control database. Nothing to build; stated in the doc.
- **An owner that installs while alone** is refused in `cadre-node-extensions`, not here. These writers are the plain signed writers; do not add a reachability check to them, for the same reason `ControlDatabase` has none.

## Docs

- docs/cadre/control-schema.md: an `Extension` row in the tables table; the table's entry in "How rows leave each table" (owner-signed delete with a tombstone, reaped, because the row is public data that can be written again); one line under "Recreating a control store" → "What is lost" saying extension rows and the extension's stored tables go with everything else; and the limit from the first edge case above, citing `feat-strand-tables-added-by-a-later-schema-get-their-collection`.
- Append version 6's `Extension` table to `backlog/feat-strand-tables-added-by-a-later-schema-get-their-collection` as another instance, in its existing "The control database has the same gap" section.

## TODO

- Declare `Extension` in both copies of the control schema, with the column comments the sections above call for.
- Add its branch to `Revocation.RowIsGone`; leave the marker branch alone.
- Extend `CONTROL_TABLES`, `RevocableTable` and `REAPABLE_TABLES`.
- Raise `CONTROL_SCHEMA_VERSION` to 6 and the schema's tag literal; add the `v6.qsql` fixture.
- Add `insertExtension`, `removeExtension` and `queryExtensions` to `ControlDatabase`.
- Write one spec for the writers: insert, read back, owner-signed removal with its tombstone, a refused replay of a retired stamp. One test per behaviour.
- Re-run and update the two founding budget specs with measured numbers.
- Update docs/cadre/control-schema.md and append the arm to the backlog ticket.
- `yarn workspace @serfab/cadre-core test` and `yarn lint`.

## Note from the tending agent (2026-12-09): an untriaged consult-budget report

Before this ticket's change, `adopt-quereus-6`'s review saw `control-founding-consult-budget` fail once in the full cadre-core run: 5 cohort consults against a budget of 4, five distinct blocks consulted once each, in a 1,619 ms phase. The file passed alone on the same tree. The report (recover it with `git show 2be79863:tickets/.pre-existing-error.md`) was deleted by the salvage commit `4575fd18` and never triaged. It names two suspects: `bb7a1334`, which pinned libp2p and changed `peer-addr-book.ts` and `cadre-node.ts`, and load from the concurrent sibling rebuilds.

Because this ticket re-measures that budget, take a baseline first: run the spec alone several times on the tree before your change and record the count. If the fifth block shows up every time, it predates `Extension` and belongs to `bb7a1334`, not to this ticket's new trees. Do not fold it into the new number unexplained.

## Note from the review of `adopt-optimystic-1-32-0` (2026-12-09): your figures are also the first at Optimystic 1.32.0

The two budget specs this ticket re-measures carry provenance from a run at Optimystic 1.31.0 on 2026-11-30, and that is the last time either was measured. The repository's Optimystic floor and the linked sibling checkout have since moved to 1.32.0, and the review of that adoption could not re-measure: the stale-build guard aborts every cadre-core run while `../quereus` has unbuilt edits, and a sibling must not be built from here (`tickets/rules/sibling-repos.md`).

So the figures you read off your run carry two changes at once — the new `Extension` trees and the Optimystic bump — and the provenance you write should say so rather than attributing the whole movement to this ticket. The baseline the note above already asks you to take settles the split: run both specs alone on the tree **before** your change, and the difference from the recorded 1.31.0 figures is Optimystic's share.
