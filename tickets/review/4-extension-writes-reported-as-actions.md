description: Settings that apps keep in extensions wait in a queue on the phone before they reach the user's other machines. The "saved, reaching your machines" report now includes them, and shows a write still waiting in that queue as not yet saved, even after a restart.
architecture: docs/cadre/extensions.md
files: packages/cadre-core/src/extension-write-progress.ts (new: `ExtensionWriteProgress`), packages/cadre-core/src/action-progress.ts (`queueChanged`, `queuedTransactions`, `extensionUninstalled`, `settle`, `standingGapsOf`, `forgetActivity`, `withRules`), packages/cadre-core/src/action-progress-store.ts (`ExtensionQueue`, `isQueues`), packages/cadre-core/src/control-write-progress.ts (`unreported`, `collectionsCreated`), packages/cadre-core/src/extension-manager.ts (`compose`, `composeThenRecord`, `uninstall`, `reconcileOpenExtensions`, `buildHandle`), packages/cadre-core/src/cadre-node.ts (`extensionWrites`, `followControlWrites`, `updateControlSiblingReachability`), packages/quereus-plugin-sereus/src/compose-extension.ts, packages/quereus-plugin-sereus/src/types.ts (`ExtensionConnection`), packages/cadre-core/test/extension-write-progress.spec.ts (new), packages/cadre-core/test/control-db-node-helpers.ts (`unreadExtensionWrites`), docs/cadre/action-progress.md, docs/cadre/extensions.md, docs/api.md
----

# Extension writes, reported as actions

## What it does

- **A standing `extension-writes:<id>` record per extension**, begun when the extension is first opened on the node. `control-writes` counts the same writes as well.
- **Two gaps, each with `count` and `extensionId`.** `queued`: transactions still in the extension's write queue, partly committed ones included. `write-failed`: transactions the queue gave up and the app has not acknowledged.
- **Two stages per write.** It counts as `queued` until the queue reports it `committed`, and by its blocks from the commit report, which comes first. So a record never reads `held` in between.
- **`pursuing`** is false while the queue waits for the party's machines, and each machine out of reach is then named as `machine-unreachable`.
- **After a restart** the stored record keeps the queued ids, and reads `queued` from them until the extension is opened again.
- **Uninstall** ends the record as `abandoned` / `extension-uninstalled` and takes its share out of `control-writes`. Other machines do the same when they see the tombstone. A reinstall starts the record afresh.

To try it: write through `handle.database` with the party's other machines off, then read `node.actionProgress('extension-writes:<id>')` and `node.actionProgress('control-writes')`. Restart without opening the extension and read them again.

## Answers to what the ticket asked

- **Are extension collections in the control scope's storage?** Yes. In a temporary probe, since removed, the writing node opened only the `control-…` scope, and its block count rose from 114 to 117 on install. So the holdings probe covers them.
- **What does `outcomes()` make possible on reopen?** An id that left the queue unseen is looked up there. A committed one has its blocks awaited by name. A failed one becomes `write-failed`. One the queue kept nothing of is counted with `awaitUntraced`, and settled by asking about the whole control store.
- **Can two connections to one extension exist on a node?** No. `NodeExtensionHost` opens through `ExtensionManager`, which keeps one connection per id, so nothing is counted twice.
- **Do extension commits emit `control:commit-durability`?** No. The app already gets the same report from the `committed` status on `handle.offline.onStatus`, so the "no per-transaction events" sentence in `extensions.md` is still true and stays.

## Decisions to check

- **`pursuing` is true if anything is being worked on.** `control-writes` can therefore be pursued, for its other blocks, while an extension's queue waits.
- **The handle's `offline` is now a wrapper.** Optimystic announces no `acknowledge`, so `reportingAcknowledge` calls through and reports it. A method added to `ExtensionOfflineController` has to be added there too; the type check enforces that.
- **A transaction that failed because the app discarded an earlier one counts as `write-failed`.** The discarded one itself does not.
- **`dismissAction` does nothing to a standing record that has not ended**, `extension-writes` included.
- **A queue that has been uninstalled is no longer listened to**, even while it is still closing. An uninstall here and the `Extension` watch can close one handle together, and a late status would otherwise have left a share in `control-writes` for good. Found by reading late in this pass; the uninstall test covers it and failed without the guard.

## Tests

`packages/cadre-core/test/extension-write-progress.spec.ts`:

- **Two real nodes on file storage** (the scenario the ticket asked for). A write made with the sibling off reads `queued` and `machine-unreachable`, not pursued. After a restart, before reopening, it still reads `queued`. Both records reach `held` once the sibling returns.
- **Fake queue, `write-failed`.** It stays until `acknowledge`, and a discarded write is not counted.
- **Fake queue, reopen.** Ids that left the queue before the reopen are awaited, by name or as untraced.
- **Fake queue, uninstall.** The record is abandoned, its share leaves `control-writes`, a late status from the closing queue changes nothing, and a reinstall starts afresh.

The last three go beyond the one spec the ticket asked for, because each covers a branch the two-node scenario does not reach. They fake Optimystic's queue, so they rest on my reading of the order of its events. `extension-manager.spec.ts` and `node-extension-fixture.spec.ts` changed only to pass the new dependency.

## Known gaps

- **The reopen, failure and uninstall paths have not run against a real queue** in a test of these records.
- **A write acknowledged just before the process dies**, whose id was never saved and which then commits while the extension is being reopened, is counted by nobody. `NOTE:` at `ExtensionWriteProgress.resume`.
- **After an uninstall, untraced blocks of the extension stay counted in `control-writes`** until the whole-store question settles them, because they cannot be told from the control database's own.
- **A failed install leaves its record** until a later reconcile ends it.
- **The catalog commits made when an extension's schema is first applied are not counted**, as for the control schema.
- **Not run on a phone.** The Galaxy S21 case is covered only by the two-node test.

Tripwire: the queued ids are stored in both records with no cap, and every change writes the whole record set. `NOTE:` on `ActionProgressTracker`.

## Validation

- cadre-core, full suite: 2,929 passed, 1 skipped, 229 files. That was before the closing-queue guard. After it, the 15 spec files on extensions, action progress, block holdings and commit durability were rerun: 68 passed.
- quereus-plugin-sereus: 153 passed, 1 todo. cadre-client: 105 passed. cadre-notifier: 50 passed. All three ran before the guard.
- Integration: `extension-rows-converge` only, 2 passed, rerun after the guard. The other scenario files were not run, nor were the suites of cadre-cli, cadre-host, cadre-provider, cadre-rn and the reference apps.
- `yarn lint` with the docs check: clean after the guard. `yarn typecheck` for the whole repo: clean before it; cadre-core's was rerun after it, clean.
- `dist` of quereus-plugin-sereus and cadre-core was rebuilt after their last source changes.
