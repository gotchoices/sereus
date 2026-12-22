description: Report when each write to a network's settings database has reached another of the user's machines, as already happens for messages, and let the library count a write toward whichever larger action made it.
prereq: action-progress-model-and-store
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/control-database.ts (`initialize`, `OptimysticPluginResult`, `execWrite`, `lockedWithRetry`, `withWriteLock`), packages/cadre-core/src/strand-commit-durability.ts (`isHeldElsewhere`, `machinesAwaited`, `StrandCommitRecord`: the strand-side twin), packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/cadre-node.ts (control node `storageRepo`, event emit), packages/cadre-core/src/types.ts, packages/quereus-plugin-sereus/src/types.ts (`SqlCommitDurability`, `CommitFullyHeld`), ../optimystic/packages/db-core/src/network/struct.ts (`WriteDurability.blockRevs`, read only), ../optimystic/packages/db-p2p/src/libp2p-node-base.ts (`storageRepo.emitBlockDurabilityReached`, read only), docs/cadre/action-progress.md, docs/cadre/control-replication.md
----

# Control-write durability, per commit and per action

This is #76 part 1. `ControlDatabase.initialize()` registers the Optimystic plugin but never subscribes to `onCommitDurability` / `onCommitFullyHeld`. This ticket subscribes to both, reports each control commit the way a strand commit is reported, and feeds the action tracker.

## Per-commit events

- `control:commit-durability`: `ControlCommitDurability { transactionId, tables, heldElsewhere, followed, awaitedMachines, report }`. It has the same meaning as `StrandCommitDurability` except for two things:
  - `heldElsewhere` here means held by another cadre machine. For the control database every cohort member is a cadre machine, so `isHeldElsewhere` applies unchanged; move it somewhere both can import it rather than copying it.
  - `awaitedMachines` lists the identified control peers not confirmed in `cohortPeerIds`.
- `control:commit-held` `{ transactionId }`.

Emit both from the plugin callbacks, isolated like `StrandCommitRecord.forward`. Do not keep a per-commit record or a `commitDurability(tx)` read here. A control write's transaction id is not returned to callers today: `execWrite` does not expose `StampId()`, and a retry re-runs the body under a new id. So a per-commit read would have no caller, and the standing `control-writes` action is the read.

## Attributing a commit to an action

Control writes are serialized by `withWriteLock`. Give the write path an optional `actionId`: `execWrite(sql, params, label, { actionId })` and the multi-statement helpers that need it. Set `this.currentAction` inside the lock immediately before the body runs, and clear it in `finally`. The plugin reports a commit synchronously inside the commit, so the commit listener reads `currentAction` to attribute it. Every commit is also attributed to the standing `control-writes` record.

Attribution of a commit:
- `heldElsewhere` true: the actions reach `local` and nothing is awaited.
- Otherwise: `awaitBlocks(id, blocks)` with every `{ scope: controlStorageScope(partyId), blockId, rev }` from `report.durability` (the overall `blockRevs`, plus each per-table answer's `blockRevs` where present).
- A report that names no blocks (no `blockRevs` anywhere) cannot be followed. The attributed actions get gap `blocks-unheld` with `count: 0`, reason `blocks-unnamed`, and `pursuing: false`. They are only resolved later if `block-holdings-probe` finds a way. Log it at debug.

## Settling blocks from Optimystic

Subscribe to the control node's `storageRepo` block-durability event: `emitBlockDurabilityReached` fans out to `BlockDurabilityReachedEvent { blockIds, rev }` listeners; check the subscribe method's name in `../optimystic/packages/db-p2p/src/repo`. On each event call `tracker.blocksHeld(controlScope, blockIds.map(b => ({ blockId: b, rev })))`. The event means every cohort member holds the block, which is stronger than `held` needs and so safe to count.

Also call `blocksHeld` from `control:commit-held`, for the blocks the tracker recorded for that transaction. Keep a transient map from transactionId to blocks for commits awaiting `onCommitFullyHeld`, in memory and capped like `RECENT_COMMIT_LIMIT`. After a restart that map is gone, the block-level event and `block-holdings-probe` cover it.

Subscribe before the control node's under-replication drain can emit. That is, before the control node's `start()`, if cadre-core starts it; if it cannot be ordered, say so in the handoff, and `block-holdings-probe`'s startup pass is the backstop.

## Callers that pass an action id

This ticket adds only the parameter and the standing record. `strand-founding-reported-as-an-action`, `invitation-reported-as-an-action` and `machine-added-reported-as-an-action` pass ids from their own write sites.

## Edge cases & interactions

- **A write retried by `retryControlWrite`.** Each attempt is a new transaction. A failed attempt does not commit, so the plugin does not report it. Only the committed attempt is attributed. Verify by inspection that `currentAction` is set per attempt inside the lock.
- **A cadre of one machine.** Every commit is `local`, with `no-other-machine` instead of `blocks-unheld` when there are no other `CadrePeer` rows. The `control-writes` record should not show a perpetual "waiting" that no machine can satisfy.
- **A schema-init or `createEmptyCollections` commit through `txnBridge` directly, outside `execWrite`.** It is still reported. Attribute it to `control-writes` only. The genesis blocks this creates are what #79 lost; they are exactly the blocks a lone founder holds alone.
- **The listener throws.** Isolated, so the commit is unaffected.
- **A node closes mid-commit.** Unsubscribe in `close()` as `StrandDatabase.close()` does.
- **Re-entrancy:** a commit listener must not write to the control database (the tracker writes the node-local store, not the control DB). Verify by inspection.

## Tests

One control-database spec (or an extension of an existing durability spec) at the lowest layer that has a real plugin. A write with an `actionId` on a two-machine cadre reaches `held` for that action and for `control-writes`. The same write on a lone machine reports `no-other-machine`. No test for event wiring alone.

## Docs

Add "## Settings writes" to `docs/cadre/action-progress.md`, covering the per-commit events and the standing record. Add a one-line link from `docs/cadre/control-replication.md` where it discusses commits reaching other members. Add the two events to `docs/api.md`'s events table; it is at its cap, so trim to make room.

## TODO

- Subscribe in `ControlDatabase.initialize`, unsubscribe in `close`; share `isHeldElsewhere`.
- `actionId` on the write path; `currentAction` inside the lock; attribution to `control-writes`.
- Subscribe the block-durability event on the control `storageRepo`; add the transient transaction-to-blocks map for `onCommitFullyHeld`.
- Events and types; exports.
- Spec; docs; lint, build, tests.

## Notes from `action-progress-model-and-store`

- `awaitBlocks` already implies `local`, so a commit needs either `reach(id, 'local')` (held elsewhere) or `awaitBlocks`, not both. On `control-writes`, `reach(id, 'local')` leaves it `held` unless an earlier write still waits.
- For a report that names no blocks, `setAwaiting` with `blocks-unheld` and `count: 0` is not enough on `control-writes`: the tracker replaces that gap while other blocks are awaited and drops it when they settle, so the record would read `held`. Raise `StoredAction.untracedBlocks` instead, which exists to keep it off `held`.
- `setAwaiting` takes no reason yet; `blocks-unnamed` needs one.
- On `control-writes`, call `awaitBlocks` before `setAwaiting`. While no block is awaited, the tracker drops `no-other-machine`, `machine-unreachable` and `blocks-unheld` from that record, so that a gap named late cannot hold it at `local` for good.
