description: The library now reports when each write to a network's settings database has reached another of the user's machines, and counts each write toward the standing "settings saved" record and toward whichever larger action made it.
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/control-write-progress.ts, packages/cadre-core/src/control-commit-durability.ts, packages/cadre-core/src/commit-durability.ts, packages/cadre-core/src/control-database.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/action-progress-store.ts, packages/cadre-core/src/strand-commit-durability.ts, packages/cadre-core/src/types.ts, packages/quereus-plugin-sereus/src/empty-collections.ts, packages/cadre-core/test/control-write-progress.spec.ts, packages/cadre-core/test/control-commit-durability.spec.ts, docs/cadre/action-progress.md, docs/cadre/control-replication.md, docs/api.md
----

# Control-write durability, per commit and per action

Part 1 of gotchoices/sereus#76.

- `CadreNode` emits `control:commit-durability` and `control:commit-held` for commits on the control database.
- `execWrite`, `lockedWithRetry` and `withWriteLock` take an optional `actionId`. A commit counts toward that action and always toward the standing `control-writes` record (`ControlWriteProgress`).
- Awaited blocks settle from Optimystic's block-durability event, from `onCommitFullyHeld`, and from a later commit of the same block that another machine holds.
- With no other authorized machine in the cadre, a waiting action shows `no-other-machine` and is not pursued.
- The empty collections committed when a party is founded are counted through a new `onCommitted` callback on `createEmptyCollections`, because the plugin does not report them.

No library write site passes an `actionId` yet. `strand-founding-reported-as-an-action`, `invitation-reported-as-an-action` and `machine-added-reported-as-an-action` do that.

## Review findings

**Fixed in this pass**

- **Wrong result: an action could finish as `held` while some of its blocks were only on this machine.** `ControlWriteProgress.count` settled the blocks a commit reported held before it registered the ones it reported unheld. When the held ones cleared the action's last wait, the action finished, and the unheld blocks of the same commit were then ignored. The order is now reversed, with a comment saying why. It was reproduced by a failing spec before the fix. It needs a commit whose collections got different answers, and an action spanning several commits, so nothing in the library hit it yet.
- **Doc and config comment were wrong about the in-memory store.** They said a restarted node "reports nothing" about earlier waits. In fact `control-writes` starts again at `held`, so an app that shows "safe to close" needs a durable store. Both now say so.
- **Torn blocks were undocumented.** Blocks a commit abandoned partway are counted like unnamed ones, with reason `blocks-unnamed`. The doc and two source comments now say so.
- **Limits:** the doc said `block-holdings-probe` would settle blocks no report named. It cannot, so the line now covers commits reported with `followed` false instead.

**Tests**

- Added `control-write-progress.spec.ts` (three tests, no mocks, runs in milliseconds): the bug above, a report that names no blocks, and blocks announced before their commit's own report. The last two were listed as untested in the handoff and are the parts with real branching.
- Kept the two-node spec and the changed `action-progress.spec.ts` expectation. Neither repeats the implementation.
- Still untested: the 256-commit cap, the torn count, and a cadre shrinking back to one machine. Each is a line or two, read and found correct.

**Added to an open ticket**

- **`control-writes` can stay at `local` for good.** Nothing calls `reach('control-writes', 'held')`, so one commit that names no blocks, or passing the block limit, keeps the record there across restarts even when the other machines hold everything. `block-holdings-probe` already owns this code, so it was added there as a requirement and not filed separately.

**Tripwire**

- One collection's blocks can get different answers, and the report does not say which block got which, so all of them are awaited, including any already held. Recorded as a `NOTE:` at `committedBlocks` in `control-write-progress.ts`, and noted on `block-holdings-probe`, which settles such blocks.

**Checked, nothing found**

- **False `held` while alone:** read in Optimystic's drain and coordinator. A block whose cohort is this node alone is left owed and never announced.
- **Attribution:** `currentAction` is set per attempt inside the write lock and cleared in `finally`, and the plugin reports synchronously inside the commit.
- **Error handling:** listeners are isolated at the plugin, in `tellCommitListener`, in `emit` and in Optimystic's own fan-out, so a throw cannot reach a commit.
- **Re-entrancy:** the listeners write only the node-local store.
- **Cleanup:** `close()` unsubscribes after the write queue drains. The block-event listener lives on that start's node, so it does not build up across restarts.
- **Sharing:** `isHeldElsewhere` and `machinesAwaited` moved to `commit-durability.ts` with the strand behaviour unchanged.
- **Docs:** `action-progress.md`, `control-replication.md`, `api.md`, `node.md` and the platform pages that mention action progress were checked. Only the corrections above were needed.

**Validation**

- `yarn lint` (with the docs check), and cadre-core typecheck and build: clean.
- cadre-core, full suite: 2,921 passed, 1 skipped. quereus-plugin-sereus, full suite: 153 passed, 1 todo.
- Integration: `control-db-two-node-convergence`, `happy-path` and `control-write-while-alone-convergence`: 5 passed. The rest of the integration suite and the other packages' suites were not run again in this pass; the implement pass ran those packages and 12 scenarios.
