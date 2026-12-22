description: When someone creates a shared workspace, the app can now be told when another of their own machines holds all of it, including the parts the library wrote that the app never saw, so it can say "safe to close" before anyone is invited.
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/strand-founding-progress.ts, packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/action-progress-store.ts, packages/cadre-core/src/block-holdings-prober.ts, packages/cadre-core/src/commit-durability.ts, packages/cadre-core/src/cadre-node.ts (`foundStrand`, `publishFoundingRow`, `publishFoundingStrand`, `seatFoundingRows`, `attachFoundingRow`, `listBlocksOfRunningFounder`, `endFoundingsOfRemovedStrands`, `startStrand` config), packages/cadre-core/src/control-database.ts (`insertFoundingRows`), packages/cadre-core/src/strand-database.ts (`onFounderBootstrapped`), packages/cadre-core/src/strand-instance-manager.ts (`onFounderBootstrapped`, `onBlocksArrived`), packages/cadre-core/src/types.ts, packages/cadre-core/test/action-progress.spec.ts, packages/cadre-core/test/strand-unpublish.spec.ts, packages/integration-tests/src/scenarios/strand-founding-held.integration.ts, packages/integration-tests/src/harness/node-fixtures.ts, docs/cadre/action-progress.md, docs/api.md, docs/contributing/topology-coverage.md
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
| `strand-unpublish.spec.ts`: "abandons the founding action on a removal, not on a stop…" (new) | `strand-removed` on a removal, nothing on a stop, and a fresh record when the id is founded again. |

The existing `control-commit-durability.spec.ts` is unchanged and covers one more case in passing: it begins `strand-founding` actions for strands that have neither a row nor a tombstone, and they have to stay unfinished. It failed while the removal check looked at the missing row alone.

The harness gained `ControlNodeOpts.actionProgressStore`.

**Runs:** the whole cadre-core suite (2,932 passed, 1 skipped; `control-commit-durability.spec.ts` was put back to its original text after that run and passed twice by itself), `yarn lint`, and the two scenarios `strand-founding-held` and `strand-unpublish-sibling-convergence` on the final code. The new scenario passed 3 times out of 3. Before the last change, which added the tombstone check, these also passed: `yarn typecheck`, the cadre-rn suite, the two reference-app-rn founding specs, and the scenarios `invitation-answerable-right-after-claim`, `strand-activity-wakes-hibernating-member`, `closed-join-through-inviters-always-on`, `strand-offline-waits-for-party-machine`, `strand-late-cadre-join` and `strand-client-node-holds-no-blocks`. cadre-core and integration-tests were type-checked again after it. The rest of the integration suite was not run, and `message-cost-accounting` skips itself unless `MESSAGE_COST_MEASURE=1`.

## Known gaps

- **No test has another party's machine holding the blocks first.** The rule that only own machines count is checked by reading: `isHeldByOneOf`, and `machinesStoring` for the asking.
- **No test stops the founder between the control rows and the listing.** By inspection, the next launch lists the blocks through the same hook.
- **No test tells the settling paths apart.** In the logged run the strand blocks were settled by asking, both times. Settling by a commit's cohort has no test of its own.
- **A background founding whose `ready` rejects** and the second write without a party key were checked by reading only.
- **Extra traffic was not measured.** While a founding is unfinished, the party's machines in the strand are asked at growing intervals, and sooner after each arrival announcement.
- **A listing that finds the storage closed**, because the strand was stopped at that moment, ends the action as `untracked`, though a later launch could have listed the blocks.

## Worth a close look

- `foundStrand` on a strand this machine already runs, with no record or with blocks still due, runs the founder bootstrap again to get the listing (`listBlocksOfRunningFounder`). It relies on that bootstrap writing nothing the second time.
- A founding resumed with no saved commit counts its control rows as one unnamed block, which is cleared by asking about the whole control database.
- `foundStrand` called on every app start, after the 7-day retention dropped the record, begins a new record over all the blocks the strand has by then.
