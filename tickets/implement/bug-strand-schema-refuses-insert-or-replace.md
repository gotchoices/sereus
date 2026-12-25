description: One form of write could overwrite rows of a shared space that our rules say must never change, for example turning a private space into an open one. The fix is written, but none of its tests has run, because a neighbouring project must be rebuilt first.
architecture: docs/strands/membership.md
files: schemas/strand.qsql, packages/quereus-plugin-sereus/src/strand-schema.ts (embedded copy, STRAND_SCHEMA), packages/quereus-plugin-sereus/src/compose-strand.ts (step 6 comment), packages/cadre-core/test/strand-schema-no-replace.spec.ts, packages/cadre-core/test/replace-stored-rows.ts, packages/cadre-core/test/control-schema-no-replace.spec.ts, packages/cadre-core/test/strand-membership-peer-registration.spec.ts, packages/cadre-core/test/control-founding-consult-budget.spec.ts, docs/strands/membership.md ("Stored rows are not replaced", "Limits and accepted tradeoffs"), docs/schema-guide.md ("Immutable ids and delete guards")
difficulty: medium
repro: verified
----
# The strand schema refuses `insert or replace` over a stored row

**Blocked on a dependency outside this repository:** `../quereus` has source edits newer than its build, and only its owner may build it (`tickets/rules/sibling-repos.md`). **To unblock:** build it, then move this file back to `tickets/implement/`, because the first run of these tests may show something to fix. `bug-control-schema-refuses-insert-or-replace`, also in `blocked/`, waits for the same build and says when it is safe to run.

At 18:54 on 2026-12-24 the newest Quereus source was from 18:48 and its newest compiled file from 16:16, with uncommitted edits in `packages/quereus/src/runtime`. Every vitest suite in `cadre-core` refused to start.

## What still has to run

**No test of this change has run, neither the new ones nor the existing suites.** Do not release the schema change before they pass.

1. The specs this ticket touches, from `packages/cadre-core`: `yarn vitest run test/strand-schema-no-replace.spec.ts test/control-schema-no-replace.spec.ts test/strand-membership-peer-registration.spec.ts`.
2. `control-founding-consult-budget` and `strand-solo-write-budget`, also in `cadre-core`. They limit how many reads founding a strand and writing to it may cost, and the new rule adds a read of committed rows to each insert. `FOUNDING_STRAND` was last measured at 33 consults with a limit of 38. If the count moved, update the figure and its history comment.
3. The other `cadre-core` `strand-*` specs. Three expect a `UNIQUE constraint failed` message from a repeated insert: `strand-membership-invite`, `strand-membership-manager-rotation` and `strand-writer-transaction-isolation`. The unique key should still answer before `NoReplace`; for `Header` this was measured.
4. The whole `quereus-plugin-sereus` suite: `yarn workspace @serfab/quereus-plugin-sereus test`.
5. Worth running from `packages/integration-tests`, because they write these tables between real machines: `strand-membership-closed-strand-e2e`, `strand-membership-second-machine`, `party-key-rotation-across-parties`.

To confirm that the new tests can fail, remove a rule from `packages/quereus-plugin-sereus/dist/strand-schema.js`, run the spec, then rebuild the plugin. Removing `or C.StampId = new.StampId` from `MemberPeer` should fail the sweep, and removing the `Revocation` exemption should fail the re-register test.

## What changed

- **Schema.** `NoReplace check on insert` is the first constraint of `Header`, `AppSchemaVersion`, `Invite`, `ConsumedInvite`, `CancelledInvite`, `MemberPeer` and `Revocation`, with the text the original ticket gave. `schemas/strand.qsql` explains it once in its header, including why `MemberPeer` has an exemption and why `Member` and `Manager` have no rule.
- **Step 6 comment in `compose-strand.ts`.** It said a tag was the only change to this schema since the offline queue was added. That was already untrue: `Header.sAppSchemaVersion` and the `AppSchemaVersion` table came later. It now says which changes the queue refuses and why the `Header` column was safe.
- **Docs.** `docs/strands/membership.md` has the rule and its limits. `docs/schema-guide.md` says to name every `unique` column, and when a deleted row needs an exemption.

## Tests added

| Test | What it verifies |
|---|---|
| `strand-schema-no-replace.spec.ts` | On a strand filled by the production writers, no stored row of any table can be replaced through any of its unique keys, including a `MemberPeer` row by `StampId` alone, and every row is unchanged afterwards. Tables and keys are read from the applied schema. A table added later fails the test until a row is stored in it. |
| "a member clears and re-registers the SAME binding in one transaction", in `strand-membership-peer-registration.spec.ts` | The `MemberPeer` exemption admits a delete, tombstone and new insert of one key in one transaction. |

`replace-stored-rows.ts` holds the part of the sweep that the control and strand specs share, taken out of `control-schema-no-replace.spec.ts`. In the shared version a replacement changes only the columns of the table's other unique keys. The control spec used to change every text column, which `Header.Type`'s own check would refuse before `NoReplace` was reached. **The control spec has not run since this edit**, so its earlier pass, recorded in the control ticket, does not cover it.

## For the reviewer

- **Can the `MemberPeer` exemption be used to remove someone else's row?** From reading, no. Reusing the row's stamp is refused by `NotRevoked`, since the exemption needs that stamp retired. Reusing its key needs a signature by that member key and a current `Member` row, which is what clearing the binding needs anyway.
- The rule reads committed rows on each insert, and `MemberPeer.StampId` is matched by scanning, as `schemas/control.qsql` notes for its own tables. That is fine at the size of a strand's membership.
- The first connect after the update commits a catalog change on every existing strand. `debt-strand-schema-change-across-machines-unscenarioed` covers the missing scenario.

## What passed

`yarn lint` (with the doc check), typecheck of `cadre-core` and `quereus-plugin-sereus`, the plugin build, and `yarn test:stale-build-guard-wiring`. A script using the drift spec's comparison found the two schema copies identical, with seven `NoReplace` rules.

## Unblocked 2026-12-24 19:13

`../quereus` was rebuilt at 19:11 by its own runner, so the suites start again. That build holds uncommitted edits to materialized views (`packages/quereus/src/core`, `src/runtime/emit`). Record which build each result ran on. If a failure looks like it comes from those edits, say so and do not work around it here. If the guard refuses again, finish what can be done and park the ticket as before.
