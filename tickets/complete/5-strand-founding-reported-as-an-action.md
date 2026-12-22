description: When someone creates a shared workspace, the app can now be told when another of their own machines holds all of it, including the parts the library wrote that the app never saw, so it can say "safe to close" before anyone is invited.
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/strand-founding-progress.ts, packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/action-progress-store.ts, packages/cadre-core/src/block-holdings-prober.ts, packages/cadre-core/src/commit-durability.ts, packages/cadre-core/src/cadre-node.ts (`foundStrand`, `publishFoundingRow`, `publishFoundingStrand`, `seatFoundingRows`, `attachFoundingRow`, `listBlocksOfRunningFounder`, `endFoundingsOfRemovedStrands`, `startStrand` config), packages/cadre-core/src/control-database.ts (`insertFoundingRows`), packages/cadre-core/src/strand-database.ts (`onFounderBootstrapped`), packages/cadre-core/src/strand-instance-manager.ts (`onFounderBootstrapped`, `onBlocksArrived`), packages/cadre-core/src/types.ts, packages/cadre-core/test/action-progress.spec.ts, packages/cadre-core/test/strand-founding-progress.spec.ts, packages/cadre-core/test/strand-unpublish.spec.ts, packages/integration-tests/src/scenarios/strand-founding-held.integration.ts, packages/integration-tests/src/harness/node-fixtures.ts, docs/cadre/action-progress.md, docs/api.md, docs/contributing/topology-coverage.md
----

# Founding a strand, reported as an action

`foundStrand` now begins the action `strand-founding:<strand id>` with target `held`, and returns its id as `actionId` in both the foreground and the background form. What it covers and promises is in `docs/cadre/action-progress.md` → "Founding a strand".

## How it works

- **`StrandFoundingProgress`** (new file) follows the foundings. `CadreNode` builds one per `start()`.
- **Control rows** count through the action id on all three `insertFoundingRows` calls, including the second write made when the party key already exists. The action begins just before the write and is withdrawn if the write is refused.
- **Strand blocks** are listed from this machine's raw storage at the end of `StrandDatabase.bootstrapFounder`. Both ways a founder's bootstrap runs go through that method (`initialize` and `ensureFounderBootstrap`), so there is one listing point.
- **`blocksDue`** is a new stored field on an action: some of its blocks are still to be named. While it is set the action cannot reach `held`, and `blocks-unheld` counts one for it. This is what stops a founding from finishing on its control rows alone.
- **Settling** uses commits on the strand confirmed by one of the party's own machines, and the existing asking. Confirmations that arrive before the listing are remembered, up to 256 collections per strand.

## Using it

- `const { actionId } = await node.foundStrand(…)`, then `node.actionProgress(actionId)`, `node.whenActionReaches(actionId, 'held', { budgetMs })`, or the `action:progress` event.
- Alone in the cadre: `local` with `no-other-machine`, `pursuing` false.
- With another machine that has not launched the strand: `local` with `blocks-unheld`, `pursuing` true.

## Where this departs from the ticket

- **Optimystic's block-durability event settles nothing on a strand.** The event does not name the holders, and a strand's cohort can include another party's machines. It only makes the node ask the party's own machines within about 5 s (`BlockHoldingsProber.blocksArrived`).
- **That subscription lasts as long as the strand's running node**, not only while the action is unfinished. The node is rebuilt at every wake, and the handler does nothing when no block of the strand is awaited.
- **Removal is read from the control database**, not from each removal path. When the strand list is read, a followed founding whose `Strand` row is gone and has a `Revocation` tombstone is abandoned as `strand-removed`. That covers `unpublishStrand`, a removal by another machine, and one made while this node was off. The tombstone is required because a table with a block missing on this machine can read as empty while it is alone, and an abandoned action does not resume.
- **Not abandoned on:** `stopStrand`, hibernation, a strand filter, a refused app schema, or this party being revoked from the strand (the node keeps its data then).
- **`untracked` with reason `blocks-unlisted`** also covers a machine that stores none of the strand's blocks (its `strandCohortMember` role is off), because an empty list does not mean they are held.

**Which backends cannot list blocks:** none was found. File, SQLite (NativeScript), LevelDB (React Native), IndexedDB (web) and memory storage all have `listBlockIds`. This was read from source, not run.

## Tests

| Test | Verifies |
| --- | --- |
| `strand-founding-held.integration.ts` (new) | A phone and an always-on machine. When the action reads `held`, the always-on machine's raw store has every block the phone had when `foundStrand` returned. Founded with that machine stopped, the action is still `local` with `blocks-unheld` after the phone restarts, keeps its id, and is `held` once the machine returns. |
| `action-progress.spec.ts`: "is not held while blocks are still to be named…" (new) | Settling every named block does not finish an action whose blocks are due. The scenario does not reach that order reliably. |
| `strand-founding-progress.spec.ts` (new, from the review) | A commit on the strand settles its blocks only when one of the party's own machines confirmed it, whether it was reported before or after the listing. Another party's machine, or an own machine that did not confirm, settles nothing. |
| `strand-unpublish.spec.ts`: "abandons the founding action on a removal, not on a stop…" (new) | `strand-removed` on a removal, nothing on a stop, and a fresh record when the id is founded again. |

The existing `control-commit-durability.spec.ts` is unchanged and covers one more case in passing: it begins `strand-founding` actions for strands that have neither a row nor a tombstone, and they have to stay unfinished. It failed while the removal check looked at the missing row alone.

The harness gained `ControlNodeOpts.actionProgressStore`.

## Review findings

Read first: the diff of `ticket(implement): strand-founding-reported-as-an-action`, then the tracker, the prober, the control-write counting, the founder bootstrap paths and the party-machine lookup it relies on.

**Fixed in this pass**

- **A strand stopped while its founder bootstrap ran ended its action for good.** The stop closes the store, the listing found none, and the record became `untracked` although the next launch could list the blocks. `StrandInstanceManager` no longer reports the bootstrap of a runtime that has been stopped, so the blocks stay due. No test: the fix was checked by reading. A stop that lands during the listing itself normally makes it throw, which also leaves the blocks due.
- **Remembered confirmations were kept** in memory for a strand whose action ended as `untracked`. They are now dropped.
- **"Only the party's own machines count" had no test.** Added `strand-founding-progress.spec.ts`. It fails when the rule is removed from the code.

**Tripwires recorded (`NOTE:` at the site)**

- `strand-founding-progress.ts`, `settle`: one read of the machine rows for each held commit while a founding is unfinished.
- `cadre-node.ts`, `endFoundingsOfRemovedStrands`: a tombstone outlives a later founding of the same strand id, so an empty read of the strand list could end that action wrongly.

**Checked, nothing to change**

- **`held` reached too early:** the blocks-due flag holds through a control commit that is held at once, a restart, and the unnamed-block path. This machine is never among its own "other machines" (`partitionPartyStrandPeers`).
- **Commit during the listing:** its confirmation is remembered and applied after the listing. A block rewritten since is settled by its later revision.
- **Refused or lost founding:** the action is withdrawn only when nothing was counted toward it, so a concurrent call that loses cannot drop a stored founding's record for good.
- **Running the founder bootstrap again to get a listing:** it reads the header and founding rows, and writes only what is missing.
- **Arrival announcements:** they restart the asking interval only after it has grown, so a stream of them cannot postpone the question.
- **Founding an id again before a removal by another machine was read:** the old record is continued. That is harmless, because the strand's local data goes only once the removal has been read.
- **Docs:** `action-progress.md`, `api.md` and `topology-coverage.md` match the code.

**New tickets:** none. No finding was large enough, and no class of defect showed up behind the ones fixed.

**Still not tested:** a founder that stops between the control rows and the listing, a background founding whose `ready` rejects, and the second write without a party key. Extra traffic was not measured.

**Runs on the final code:** the whole cadre-core suite (2,933 passed, 1 skipped), `yarn lint`, the type checks of cadre-core and integration-tests, and the scenarios `strand-founding-held`, `strand-unpublish-sibling-convergence` and `strand-client-node-holds-no-blocks`. The rest of the integration suite was not run.
