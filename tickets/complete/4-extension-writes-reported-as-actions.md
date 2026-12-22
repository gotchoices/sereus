description: Settings that apps keep in extensions wait in a queue on the phone before they reach the user's other machines. The "saved, reaching your machines" report now includes them, and shows a write still waiting in that queue as not yet saved, even after a restart.
architecture: docs/cadre/extensions.md
files: packages/cadre-core/src/extension-write-progress.ts, packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/action-progress-store.ts, packages/cadre-core/src/control-write-progress.ts, packages/cadre-core/src/extension-manager.ts, packages/cadre-core/src/cadre-node.ts, packages/quereus-plugin-sereus/src/compose-extension.ts, packages/cadre-core/test/extension-write-progress.spec.ts, packages/cadre-core/test/extension-manager.spec.ts, docs/cadre/action-progress.md
----

# Extension writes, reported as actions

Each extension opened on a node has a standing `extension-writes:<id>` record, and `control-writes` counts the same writes. The model is in `docs/cadre/action-progress.md` → "Extension writes".

- **While a write is in the extension's queue** both records show `queued`. Once the queue commits it, they wait for its blocks to reach another machine.
- **A write the queue gave up** shows as `write-failed` until the app calls `handle.offline.acknowledge`.
- **After a restart** the stored transaction ids keep `queued` showing until the extension is opened again.
- **Uninstalling** ends the record as `abandoned` and takes its share out of `control-writes`. A reinstall starts the record afresh.

## Review findings

Read first: the diff of `ticket(implement): extension-writes-reported-as-actions`, then Optimystic's offline queue and status code, to check what the implementation assumes about the order of its events.

### Fixed in this pass

- **A reinstall could lose its record (major effect, small fix).** The record was ended after the old handle had finished closing, which can take as long as a loaded package's release does. If the extension was installed again meanwhile, the late step ended the new record and stopped following the new queue, so `control-writes` could read `held` with writes still queued. `ExtensionManager.withdrawHandle` now ends the record as soon as the handle is claimed, before the close. Both callers (`uninstall`, `reconcileOpenExtensions`) share it. A new case in `extension-manager.spec.ts` failed before the fix and passes after it.
- **A closing queue could still add to `control-writes`.** Only its queue counts were ignored after an uninstall. Its commit reports and the committed part of a failed transaction were still counted. All of them are now ignored (`ExtensionWriteProgress.isFollowed`).
- **After a restart, a transaction that could not be put back in the queue named no machine.** Optimystic leaves such a transaction out of the queue's depth and its `waitingFor`, so the record showed `queued`, not pursued, with no reason. The unreachable machines are now named whenever the queue is not sending.
- **Comment on `control:commit-durability`** in `types.ts` rewrapped.

### Tests

- **Two-node test extended:** after the extension is reopened with the other machine still off, the record must read `queued` and `machine-unreachable`. That covers part of the handoff's gap that reopening had not run against a real queue.
- **None cut.** The three fake-queue cases each cover a branch the two-node test does not reach.

### Docs

`action-progress.md`, `extensions.md` and `api.md` were read against the code. Two changes to `action-progress.md`: when a machine is named as unreachable, and a new limit, that the queue forgets an unacknowledged failure after 7 days, so `write-failed` can go at a later reopen.

### Checked, nothing found

- **Event order:** Optimystic delivers a commit's report before its `committed` status, and this module's listener runs before the app's, so an app that acknowledges inside its own listener is counted correctly.
- **Reading a closed queue:** `queueState()` is safe after disposal, so a failed install's leftover entry cannot break the reachability update.
- **Reconcile without an open extension:** a read that got no answer changes nothing, so it cannot end a record by mistake.
- **Type safety and store validation:** the stored queues are checked on load, and one bad entry drops only its own record.

### Tickets and tripwires

- **No tickets filed.** Every defect found was fixed here.
- **No new tripwires.** The implementer's two stand: the uncapped queued ids (`NOTE:` on `ActionProgressTracker`) and the write acknowledged just before the process dies (`NOTE:` at `ExtensionWriteProgress.resume`).

### Remaining gaps

- The `write-failed` path, and the reopen of an extension whose transactions left the queue unseen, are still tested only against a fake queue.
- A failed install leaves its record until a later reconcile ends it.
- After an uninstall, blocks of the extension that have no name stay counted in `control-writes` until the whole-store question settles them.
- Not run on a phone.

## Validation

All after the last source change, with `dist` of cadre-core rebuilt:

- cadre-core, full suite: 2,930 passed, 1 skipped, 229 files.
- cadre-host 505 passed, 7 skipped. cadre-cli 314 passed, 1 skipped. cadre-provider 248, cadre-rn 150, cadre-client 105, cadre-notifier 50 passed. quereus-plugin-sereus 153 passed, 1 todo.
- Integration: `extension-rows-converge` only, 2 passed. The other scenario files and the reference apps' suites were not run.
- `yarn lint` with the docs check, and `yarn typecheck` for the whole repo: clean.
