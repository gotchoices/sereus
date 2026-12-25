description: One form of write could overwrite rows of a shared space that our rules say must never change, for example turning a private space into an open one. It is now refused, and the tests that were waiting for neighbouring projects to be rebuilt have run and pass.
architecture: docs/strands/membership.md
files: schemas/strand.qsql, packages/quereus-plugin-sereus/src/strand-schema.ts (embedded copy, STRAND_SCHEMA), packages/quereus-plugin-sereus/src/compose-strand.ts (step 6 comment), packages/cadre-core/test/strand-schema-no-replace.spec.ts, packages/cadre-core/test/replace-stored-rows.ts, packages/cadre-core/test/control-schema-no-replace.spec.ts, packages/cadre-core/test/strand-membership-peer-registration.spec.ts, packages/cadre-core/test/control-founding-consult-budget.spec.ts, docs/strands/membership.md ("Stored rows are not replaced", "Limits and accepted tradeoffs"), docs/schema-guide.md ("Immutable ids and delete guards")
difficulty: medium
repro: verified
----
# The strand schema refuses `insert or replace` over a stored row

In Quereus, `insert or replace` removes every stored row that shares a unique key with the new one and runs only the insert checks. The strand schema's rules on update and delete never saw that removal, so a replaced `Header` could turn a closed strand into an open one.

## What changed

The schema, comment, doc and test changes are in commit `01dabdd2`. The last item is new in this pass.

- **Schema.** `NoReplace check on insert` is the first constraint of `Header`, `AppSchemaVersion`, `Invite`, `ConsumedInvite`, `CancelledInvite`, `MemberPeer` and `Revocation`. The header of `schemas/strand.qsql` explains it once, including why `MemberPeer` has an exemption and why `Member` and `Manager` have no rule.
- **Step 6 comment in `compose-strand.ts`.** It now says which schema changes the offline queue refuses, and why the `Header.sAppSchemaVersion` column was safe.
- **Docs.** `docs/strands/membership.md` has the rule and its limits. `docs/schema-guide.md` says to name every `unique` column, and when a deleted row needs an exemption.
- **A read budget in `control-founding-consult-budget.spec.ts`.** See "The read budgets" below.

## Tests added

| Test | What it verifies |
|---|---|
| `strand-schema-no-replace.spec.ts` | On a strand filled by the production writers, no stored row of any table can be replaced through any of its unique keys, including a `MemberPeer` row by `StampId` alone, and every row is unchanged afterwards. Tables and keys are read from the applied schema. A table added later fails the test until a row is stored in it. |
| "a member clears and re-registers the SAME binding in one transaction", in `strand-membership-peer-registration.spec.ts` | The `MemberPeer` exemption admits a delete, tombstone and new insert of one key in one transaction. |

`replace-stored-rows.ts` holds the part of the sweep that the control and strand specs share. A replacement there changes only the columns of the table's other unique keys.

**The tests can fail.** Each change below was made to the schema in memory, through a scratch vitest config, and failed exactly one of the 24 tests in those two specs:

| Change | Test that failed | Error |
|---|---|---|
| `or C.StampId = new.StampId` removed from `MemberPeer` | the sweep | replacing a `MemberPeer` row by `StampId` got `MemberExists`, not `NoReplace` |
| `Revocation` exemption removed from `MemberPeer` | the re-register test | `CHECK constraint failed: NoReplace` |
| `Header`'s rule made always true | the sweep | the replacement was accepted |

## Test results, 2026-12-24

| What ran | Result |
|---|---|
| All 62 `strand-*` specs of `cadre-core` | 833 tests passed |
| `control-schema-no-replace`, after its sweep moved to the shared file | passed |
| Whole `quereus-plugin-sereus` suite, with the check that both schema copies match | 154 passed, 1 todo |
| Integration: `strand-membership-closed-strand-e2e`, `strand-membership-second-machine`, `party-key-rotation-across-parties` | 11 of 11 passed |
| `yarn lint`, typecheck of `cadre-core` and `quereus-plugin-sereus` | passed |

**Builds.** The linked source these ran on is now committed: Optimystic `30fd050b` and Quereus `e7a00500a`. The first two runs, the plugin suite and the first run of the three no-replace specs, used an Optimystic build from a few minutes earlier; the `cadre-core` specs were repeated on the later one, and the plugin suite was not. The published packages (Optimystic 1.36.0) were not tested here. `yarn check:published` does that before a release.

The whole `cadre-core` suite was not repeated in this pass. The review of `bug-control-schema-refuses-insert-or-replace` ran it earlier the same day with this schema change in place.

## The read budgets

The new rule adds a read of committed rows to each insert, so the two budget specs were measured twice, with identical counts. **The rule moved nothing:** the strand side of founding is still 33 reads over 17 blocks with 15 commits, and `strand-solo-write-budget` still measures 424, 88 and 0 operations.

One other figure moved. The control side of founding went from 3 reads to 4, which was its limit. The cause is Optimystic `dae63ec5`, which refreshes every collection a transaction is about to write before the first attempt. With that step disabled in memory the figure is 3 again. The spec now records 4 with a limit of 5, which keeps the margin of one it had. An Optimystic without that commit measures 3, which also passes.

To see the counts, run the spec with `--reporter=verbose`; vitest's default output hid them here.

## For the reviewer

- **Is a limit of 5 right for the control side?** It allows one read more than measured, as before.
- **Can the `MemberPeer` exemption be used to remove someone else's row?** From reading, no; no test tries it. Reusing the row's stamp is refused by `NotRevoked`, since the exemption needs that stamp retired. Reusing its key needs a signature by that member key and a current `Member` row, which is what clearing the binding needs anyway.
- The rule reads committed rows on each insert, and `MemberPeer.StampId` is matched by scanning, as `schemas/control.qsql` notes for its own tables. That is fine at the size of a strand's membership.
- The first connect after the update commits a catalog change on every existing strand. No scenario covers that between machines; `debt-strand-schema-change-across-machines-unscenarioed` tracks it.
