description: The library now reports when each write to a network's settings database has reached another of the user's machines, and counts each write toward the standing "settings saved" record and toward whichever larger action made it.
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/control-write-progress.ts (new: attribution and settling), packages/cadre-core/src/control-commit-durability.ts (new: event types, `ControlCommitListeners`), packages/cadre-core/src/commit-durability.ts (new: `isHeldElsewhere`, `machinesAwaited`, moved from the strand module), packages/cadre-core/src/control-database.ts (`subscribeToCommits`, `tellCommitListener`, `runWriteBody`, `withWriteLock`, `lockedWithRetry`, `execWrite`, `commitEmptyControlCollections`, `close`), packages/cadre-core/src/cadre-node.ts (`followControlWrites`, `refreshAuthorizedControlPeers`), packages/cadre-core/src/action-progress.ts (`begin`, `awaitBlocks`, `awaitUntraced`, `setHasOtherMachine`, `loseTrack`), packages/cadre-core/src/action-progress-store.ts (comment), packages/cadre-core/src/strand-commit-durability.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/quereus-plugin-sereus/src/empty-collections.ts (`onCommitted`), packages/cadre-core/test/control-commit-durability.spec.ts (new), packages/cadre-core/test/action-progress.spec.ts, docs/cadre/action-progress.md, docs/cadre/control-replication.md, docs/api.md
----

# Control-write durability, per commit and per action

Part 1 of gotchoices/sereus#76.

## What it does

- `ControlDatabase` subscribes to the Optimystic plugin's `onCommitDurability` and `onCommitFullyHeld`. `CadreNode` emits `control:commit-durability` (`ControlCommitDurability`) and `control:commit-held` (`{ transactionId }`) from them. A listener that throws is caught and logged, so it cannot reach the commit.
- `execWrite`, `lockedWithRetry` and `withWriteLock` take `ControlWriteOptions { actionId? }`. The id is held in `currentAction` while the write body runs, inside the write lock.
- `ControlWriteProgress` counts every commit toward the standing `control-writes` record, and toward `actionId` when there is one. It settles awaited blocks from three sources: the control node's block-durability event, `onCommitFullyHeld`, and a later commit of the same block that another machine holds.
- An action waiting for blocks shows `no-other-machine`, not pursued, while the cadre has no second authorized member. When one is authorized the same actions wait for it instead.

To try it: `node.actionProgress('control-writes')`, `node.whenActionReaches('control-writes', 'held', { budgetMs })`, or `node.on('control:commit-durability', …)`. No library write site passes an `actionId` yet; the later action tickets do that.

## Where this differs from the ticket

- **Founding commits are not reported by the plugin.** The ticket says they are. `createEmptyCollections` calls `collection.sync()` directly, outside any transaction, so no listener hears of them. It now takes an `onCommitted` callback, and those blocks are counted toward `control-writes`. No commit event is emitted for them.
- **Blocks are sorted per collection, not on the commit's overall answer.** The overall answer is the weakest one. Blocks of a collection that is already held elsewhere are not awaited, because nothing might ever announce them.
- **A report that names no blocks** raises `StoredAction.untracedBlocks` by at least 1 per collection, or by the number of torn blocks (blocks the write could not fully place). The ticket's `count: 0` gap would have been dropped by the tracker. Only `reach(id, 'held')` clears it, on `control-writes` too: one such commit keeps that record short of `held` until something calls that.
- **`no-other-machine` comes from the authorized-member snapshot**, not from counting `CadrePeer` rows. Until the first membership refresh the cadre is taken to have another machine.
- **`close()` unsubscribes after the write queue drains**, not first as `StrandDatabase.close()` does, so a write that commits during the close still counts.
- **`begin` applies the tracker's rules**, so a fresh `control-writes` reads `held` at once. That changed one expectation in `action-progress.spec.ts`, from `[undefined, 'local', 'held', 'local']` to `['held', 'local', 'held', 'local']`.

## Subscription order

Optimystic's push of missing copies starts inside `createLibp2pNode`, so subscribing before it is not possible. `followControlWrites` subscribes right after the protocol guard is installed. The bring-up quiet period keeps peers off the node until the control database is up, so there should be no one to push to before then. That is reasoned from the code, not tested. The startup pass in `block-holdings-probe` is the backstop. The listener is not unsubscribed, because it lives on that start's node.

## Checked by reading

- A retried write takes the lock again for each attempt, so `currentAction` is set per attempt and cleared in `finally`.
- The commit listeners write only the node-local store, never the control database.

## Tests

- `control-commit-durability.spec.ts` (new, one test, real plugin and two real nodes) verifies:
  - On a founded cadre of one, a write with an `actionId` leaves its action and `control-writes` at `local` with `no-other-machine`, not pursued. `control-writes` also awaits the founding collections' blocks.
  - Authorizing a second machine changes the action's gap to `blocks-unheld`, pursued.
  - Once that machine connects, both records reach `held`.
  - A write made while both are connected reports `heldElsewhere: true`, leaves its action at `local` with nothing awaited, and leaves `control-writes` at `held`.
- `action-progress.spec.ts`: the one changed expectation above.

The new spec reads the private `actionTracker` through a cast, because nothing public begins an action yet.

## Known gaps

- **No test covers:** the unnamed-blocks path (`awaitUntraced`), torn blocks, `onCommitFullyHeld` arriving straight after its commit's report, a later held commit settling an earlier wait, the 256-commit cap, or a cadre shrinking back to one machine.
- **The schema catalog's own commits** (made when Optimystic stores the table definitions) are neither reported nor counted. This is in the doc's limits.
- **A commit already held elsewhere leaves an ordinary action at `local`**, as the ticket asks. Whatever began the action must finish it.
- **`awaitedMachines` lists connected machines only.** A machine that is switched off is not named.
- **After a restart** the transaction-to-blocks map is gone and nothing asks other machines, so an action can stay at `local` until the block event fires or `block-holdings-probe` lands.
- **Multi-statement writers other than the three methods above** (`insertFoundingRows`, `mutateCadrePeer`) do not take an `actionId` yet.
- **`tables` uses the plugin's keys**, whose schema part is lower case (`cadrecontrol.Strand`). Documented on the type.

Notes for the tickets this affects are appended to `block-holdings-probe`, `extension-writes-reported-as-actions`, `strand-founding-reported-as-an-action`, `invitation-reported-as-an-action` and `machine-added-reported-as-an-action`.

## Validation

- `yarn lint` (with the docs check), `yarn typecheck`, and the builds of quereus-plugin-sereus and cadre-core: clean.
- cadre-core, full suite: 2,918 passed, 1 skipped.
- Full suites of quereus-plugin-sereus, cadre-cli, cadre-client, cadre-rn, cadre-notifier, cadre-host, cadre-provider and the three reference apps: no failures. `config-check` has no test files under Vitest's default search, so nothing ran there.
- Integration, 12 scenarios chosen because they write to the control database, not the whole suite: `control-write-degraded-cohort-member` run alone (8 passed; it takes over 9 minutes), and 11 more in one run (24 passed): `control-db-two-node-convergence`, `control-write-while-alone-convergence`, `control-delete-while-alone-convergence`, `cadre-invite-any-member`, `machine-removal`, `extension-rows-converge`, `invitation-answerable-right-after-claim`, `happy-path`, `enrollment-e2e`, `strand-offline-waits-for-party-machine`, `control-members-restarted-together`.
