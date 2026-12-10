description: Review the new control-database row that records which private table sets a party has installed, signed by an owner and removable by one.
architecture: docs/cadre/control-schema.md
files: schemas/control.qsql (`Extension`, `Revocation.RowIsGone`, the version tag), packages/cadre-core/src/control-schema.ts (`CONTROL_SCHEMA_VERSION`, embedded copy), packages/cadre-core/src/control-authorization.ts (`CONTROL_TABLES`, `RevocableTable`), packages/cadre-core/src/control-database.ts (`GUARDED_KEY_COLUMN`, `REAPABLE_TABLES`, `insertExtension`, `removeExtension`, `queryExtensions`, `readExtensionRowsOrNone`, `byExtensionId`, the `commitEmptyControlCollections` NOTE), packages/cadre-core/src/types.ts (`InstalledExtension`, `InstalledExtensions`), packages/cadre-core/test/fixtures/control-schema/v6.qsql, packages/cadre-core/test/control-extension.spec.ts, packages/cadre-core/test/control-read-retry.spec.ts, packages/cadre-core/test/control-founding-consult-budget.spec.ts, packages/cadre-core/test/control-start-storage-op-budget.spec.ts, packages/cadre-core/test/control-schema-apply-unwind.spec.ts, packages/cadre-core/test/control-database-solo-warm-start.spec.ts, docs/cadre/control-schema.md, tickets/backlog/feat-strand-tables-added-by-a-later-schema-get-their-collection.md
difficulty: medium
----

# What landed

Control schema version 6 adds one table, `CadreControl.Extension`, and `ControlDatabase` gains the three writers that use it. The row is a party's record that it has installed one extension — a private set of tables stored in collections of that party's control network. An owner signs the row in, an owner signs it out with a tombstone, and every machine of the party reads it.

No `CadreNode` method and no app surface: `cadre-node-extensions` builds those on top.

## The table

`Extension (Id text primary key, InstalledVersion integer, StampId text unique)`, declared between `OwnerGrantUsage` and `Revocation`, with `ValidationKey`'s exact constraint quintet: `NotRevoked`, `RevocationRecorded`, `NoUpdate`, `AuthorizedInsert`, `AuthorizedDelete` (owner-signed or a committed-tombstone reap). The `add` digest binds `new.Id`, `cast(new.InstalledVersion as text)`, `new.StampId`; `remove` binds `old.Id`, `old.StampId`.

Two column comments carry decisions a later reader could otherwise undo, and both are worth reading as part of the review: `InstalledVersion` is provenance only and must never gain an update branch, and `Id` carries no SQL charset check because `assertExtensionId` guards the seams where an id becomes a schema name, a collection-id segment and a journal label.

`Revocation.RowIsGone` gains the `Extension` branch. The `NOTE:` that invites dropping the `'Revocation'` marker branch was deliberately left alone, so version 6's diff is one new table.

## The writers

- `insertExtension(id, installedVersion, ownerKey, sign)` — mints the stamp, signs outside the locked body, inserts through `execWrite`.
- `removeExtension(id, ownerKey, sign)` — `deleteGuardedRow`, so the tombstone cannot be omitted; `false` when there was no row.
- `queryExtensions(retry?)` → `{ extensions, read: 'answered' | 'failed' }` — live rows in id order, retired stamps filtered.

`read` is the one piece of shape this ticket chose rather than copied. On a party founded before version 6 nothing holds the `Extension` block until an owner installs something, so the first read asks the cohort to prove it absent and fails while no sibling is reachable. An empty array cannot say which of "nothing installed" and "could not tell" happened, and `cadre-node-extensions` will act on that answer, so `readExtensionRowsOrNone` catches exactly `isCohortUnreachableRead` and reports `read: 'failed'`; every other error throws. This is deliberately NOT the `Revocation` reader's treatment, which answers "none known" — the comment on `readExtensionRowsOrNone` says so, and the paired tests pin both.

## Use cases to validate

- **Install, list, remove, re-install.** An owner records an install; every machine of the party lists it; the owner removes it and the row is gone with its stamp retired; recording the same id again takes a fresh stamp and succeeds. The re-install leg was verified by inspection of the `ValidationKey` pattern, not by a test.
- **A captured install approval cannot resurrect a removed row.** `NotRevoked` refuses it — tested.
- **A machine that holds the tombstone but not the delete.** It must read the row as not installed (the retired-stamp filter in `queryExtensions`), and the reap sweep must drop the row once a sibling is reachable. Both by inspection: the filter is the same `Set.has` as `queryCadrePeers`', and the sweep is table-driven off `REAPABLE_TABLES`, which now lists `Extension`. **If one thing here deserves a reviewer's own test, it is the retired-stamp filter** — reaching it needs the live-row-plus-tombstone merge state the other suites model by interposing on `queryRevokedStamps`.
- **A party founded before version 6, offline.** `queryExtensions` must come back `read: 'failed'`, never `{ extensions: [], read: 'answered' }`. Tested through the rigged-`eval` seam in `control-read-retry.spec.ts`; not tested against a real migrated store, which no suite here can build.
- **A newly founded party.** Gets the collection for free from `createEmptyCollections`; verified only through the genesis budget counts moving by exactly the two new collections.
- **The migration itself.** `control-schema-versions.spec.ts` classifies v5 → v6 as `additive` and passes; `control-schema-drift.spec.ts` holds the two copies of the schema identical.

## Tests added

- `control-extension.spec.ts` → `insertExtension` records an install `queryExtensions` reads back, sorted by id (the writers' round trip and the read's order).
- `control-extension.spec.ts` → `removeExtension` deletes the row and retires its stamp into `Revocation` (that the tombstone really commits with the delete, and that a second removal returns `false`).
- `control-extension.spec.ts` → the install approval cannot re-seat a removed row (`NotRevoked`, against the live engine).
- `control-read-retry.spec.ts` → an unreachable-cohort `Extension` block is reported as `read: 'failed'`, not as no extensions (and the retry runs to exhaustion first).
- `control-read-retry.spec.ts` → every other `Extension` read failure throws (the narrow catch).

Nothing was added for the constraint shape itself: `control-revocation-replay.spec.ts`, `control-revocation-reap.spec.ts` and `control-authorization-domain-separation.spec.ts` already cover the quintet and the digest tags across the guarded tables, and a fourth copy for `Extension` would be a test of the pattern rather than of this table.

## Measured figures, and how the two causes were split

Both budget specs were re-measured, and because the ticket's own notes flagged that their recorded figures predated Optimystic 1.32.0, each was first measured on the tree with version 6 removed, so the movement could be attributed:

| Phase | Recorded (1.31.0) | Baseline at 1.32.0, no `Extension` | After |
|---|---|---|---|
| storage cold | 66 ops / 38 blocks | 66 / 38 | 68 / 40 |
| storage genesis | 1010 / 105, 181 barriers | 1010 / 105, 181 | 1066 / 111, 191 |
| storage warm | 14 / 3 | 14 / 3 | 14 / 3 |
| consult cold | 44 / 36, 1 commit | 44 / 36, 1 | 46 / 38, 1 |
| consult genesis | 26 / 25, 36 commits | 28 / 27, 36 | 29 / 28, 38 |

So Optimystic 1.32.0's whole share is +2 consults over +2 blocks at genesis, and nothing anywhere else; every other movement is the new table and its `StampId` unique tree. The commit count moving by exactly 2 is the structural check: genesis commits one collection per tree, 35 → 37. Both specs' figures were byte-identical across three post-change runs. The genesis baseline was taken by temporarily restoring `control-schema.ts` from HEAD for one run and putting it straight back.

The `commitEmptyControlCollections` NOTE and the `control-database-solo-warm-start.spec.ts` comment were updated to 37 collections / 38 commits / 191 barriers. **Their disk timings (2.0–2.9 s on `FileRawStorage`) were not re-measured** — they date from 2026-11-23 at 35 collections, and the NOTE now says so rather than implying today's run produced them.

The untriaged consult-budget report the ticket carried (5 cohort consults against a budget of 4 on `foundStrand`'s control side, seen once during `adopt-quereus-6`'s review) did **not** reproduce: that phase measured 3 on the baseline run and on all three post-change runs. Nothing was folded into the new figures for it, and no `.pre-existing-error.md` was written, since there is nothing failing to report. It stays unattributed; load during a full-suite run remains the likeliest cause.

## Known gaps and things to look at

- **One spec needed extending, and one unrelated test is flaky under load.** `control-schema-apply-unwind.spec.ts` asserts the whole applied catalog against a hand-written list of table names and failed for the one missing `Extension`; the list was extended and the file passes. The final full `@serfab/cadre-core` run is 2,863 passed / 1 skipped / 1 failed, and the one failure is `peer-dial.spec.ts`'s total-limit case, which touches nothing in this diff, was green on the same tree ten minutes earlier, and passes 3 of 3 alone — reported in `tickets/.pre-existing-error.md` for the triage pass. `tsc` and `yarn lint` are clean. Runs against the linked `../quereus` were refused by the stale-build guard for part of this pass, so if a cadre-core run here aborts, that sibling is mid-edit again rather than anything in this change.
- **`queryExtensions`' result shape is a guess at what reads well downstream.** `cadre-node-extensions` is the first caller; if `{ extensions, read }` is awkward there, this is the moment to change it, not after that ticket has wrapped it.
- **`read: 'failed'` is containment, not a fix.** A party whose other machines are all offline still cannot list its extensions. The gap and the reason a machine must not commit the missing collection itself are recorded on `backlog/feat-strand-tables-added-by-a-later-schema-get-their-collection`, which this ticket appended version 6's instance to.
- **`insertExtension` builds its digest field vector inline** rather than through a `control-authorization.ts` helper. That matches the single-producer tables (`ValidationKey`, `Strand`, `JoinedStrand`); the helpers there exist for vectors a verifier in `peer-authorization.ts` also builds, and nothing verifies an `Extension` row after replication yet. Worth a second opinion if a verifier is coming.
- **`installedVersion` must be an integer.** The SQL side digests `cast(new.InstalledVersion as text)`, so a fractional value would render differently on the two sides; the outcome is a refused insert, not a bad row, and the TSDoc says so. Nothing enforces it at the TypeScript boundary.
