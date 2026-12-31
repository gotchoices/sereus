description: One form of write could overwrite rows of a shared space that our rules say must never change, for example turning a private space into an open one. It is now refused, and the change has been reviewed and tested.
architecture: docs/strands/membership.md
files: schemas/strand.qsql, packages/quereus-plugin-sereus/src/strand-schema.ts, packages/quereus-plugin-sereus/src/compose-strand.ts, packages/cadre-core/test/strand-schema-no-replace.spec.ts, packages/cadre-core/test/replace-stored-rows.ts, packages/cadre-core/test/strand-membership-peer-registration.spec.ts, packages/cadre-core/test/control-founding-consult-budget.spec.ts, docs/strands/membership.md, docs/strands/app-schema.md, docs/schema-guide.md
repro: verified
----
# The strand schema refuses `insert or replace` over a stored row

In Quereus, `insert or replace` removes every stored row that shares a unique key with the new one and runs only the insert checks, so the strand schema's update and delete rules never saw the removal. A replaced `Header` could turn a closed strand into an open one.

`Header`, `AppSchemaVersion`, `Invite`, `ConsumedInvite`, `CancelledInvite`, `MemberPeer` and `Revocation` now lead with a `NoReplace` insert check against their committed rows. `Member` and `Manager` need none, because the engine refuses `or replace` on them. `MemberPeer` exempts a stored row whose stamp is retired, so a binding can be cleared and registered again in one transaction. The rule and its limits are in `docs/strands/membership.md`, under "Stored rows are not replaced" and "Limits and accepted tradeoffs".

## Review findings

**Fixed in this pass**

- The step 6 comment in `compose-strand.ts` said the first connect needs the cohort only when a table or column is missing. An added check also writes the catalog, so this change causes it on every existing strand. The comment now says so.
- `docs/strands/app-schema.md` had the same gap: its limit named only strands without a version table. It now covers any change to the `Strand` schema, and the unrelated point about two first version records is its own item.
- The cold-start comment in `control-founding-consult-budget.spec.ts` described 44 reads over 36 blocks beside a recorded 46 over 38. The comment now matches the figure, which was measured again here.

**Questions from the implementer**

- *A limit of 5 for the control side of founding:* kept. The phase measured 4 reads over 4 blocks again, and the margin of one is what it had before.
- *Using the `MemberPeer` exemption to remove someone else's row:* not possible, from reading the rules. Reusing the row's stamp is refused by `NotRevoked`. Reusing its key needs a signature by that member key. An orphaned binding, one whose member row is gone, cannot be replaced because `MemberExists` refuses the insert. No test was added, since each of those rules is separate from this change.

**Checked, nothing found**

- *Other ways to displace a row:* Quereus's parser has no `update or replace`, and an `on conflict … do update` runs the update checks. The strand tables declare no replace action of their own.
- *Unique keys:* every unique key of the seven tables is named in its rule. The key columns are not nullable, so a null cannot slip past the comparison.
- *Production writers:* all use a plain `insert`, so none depended on replacing.
- *Tests:* the two added tests cover separate behaviours and the shared sweep removes duplication. None was cut or added.

**New tickets:** none. `debt-strand-schema-change-across-machines-unscenarioed` already covers the missing multi-machine upgrade scenario, and this change was added to it as a second example.

**Tripwires:** none added. The cost of matching `MemberPeer.StampId` by scanning is the same concern `schemas/control.qsql` already notes for its own tables.

## Validation, 2026-12-24

| What ran | Result |
|---|---|
| All 62 `strand-*` specs, the control no-replace spec and the founding read budget (`cadre-core`) | 835 passed |
| Whole `quereus-plugin-sereus` suite, including the check that both schema copies match | 154 passed, 1 todo |
| Integration: `strand-membership-closed-strand-e2e`, `strand-membership-second-machine`, `party-key-rotation-across-parties` | 11 passed |
| ESLint, `check:docs`, typecheck of `cadre-core` and `quereus-plugin-sereus` | passed |

Not run here: the rest of the `cadre-core` suite, and `yarn check:published`, which tests against the published Optimystic and Quereus packages before a release.
