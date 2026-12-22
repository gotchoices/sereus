description: The library now has one stored record of how far each thing an app asked it to do has got, with one event and one way to read or wait on it. Nothing fills those records in yet; the next tickets do.
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/action-progress-store.ts, packages/cadre-core/src/action-progress-store-file.ts, packages/cadre-core/src/node-local-snapshot.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/src/edge-node/, packages/cadre-cli/src/commands/start-node.ts, packages/cadre-rn/src/node-local.ts, packages/cadre-core/test/action-progress.spec.ts, docs/cadre/action-progress.md, docs/api.md, docs/cadre/node.md, docs/concepts.md
----

# Action progress: the model, the stored record, the API

Origin: gotchoices/sereus#76. An **action** is one thing an app asked the library to do. Its record says which milestone it has reached (`local`, `held`, `answerable`), what the next one lacks, and whether anything is working on it. `docs/cadre/action-progress.md` holds the model and its limits.

## What was built

- **`ActionProgressTracker`** (`action-progress.ts`) moves the records along. `CadreNode` builds one per `start()`, over a store it keeps across stop and start.
- **Stores**: in memory by default, `PersistentActionProgressStore` over a `DurableSlot`, and `FileActionProgressStore` behind `@serfab/cadre-core/action-progress-store-file`.
- **On `CadreNode`**: `actionProgress`, `listActionProgress`, `whenActionReaches`, `dismissAction`, the `action:progress` event and `ActionNotReachedError`.
- **Wiring**: cadre-cli opens the file store. The edge node opens the store for React Native, the browser and NativeScript, and dissolving a former party deletes the record.

Nothing in the node begins an action yet, so `listActionProgress()` is empty on a running node.

## Review findings

**Checked:** the implement diff, before its handoff; the tracker's settlement, caps, retention, ordering, waits and re-entrancy; the store's validation and write chain; start, stop and failed-start handling in `CadreNode`; every place the sibling strand-listen-port store is wired; the docs the change touches; and how the six tickets that use the tracker plan to call it.

**Fixed here** (all in `action-progress.ts`):

- **`control-writes` could stay at `local` for good.** A gap such as `machine-unreachable`, named just after the last awaited block settled, put the record back to `local` with nothing left to clear it. The holdings probe could do this in normal use. On that record, a gap that only explains unheld blocks is now dropped while no block is awaited. Test added; it fails on the old code.
- **A change made by an awaited-blocks listener could be lost.** `blocksHeld` worked from a copy of the records taken before it told the listeners, so it could overwrite what a listener had just changed. It now reads each record afresh. Test added; it fails on the old code.
- **An action that passed the block cap lost its `no-other-machine` gap**, although the doc says an ended action keeps its gaps. It now keeps them.
- **Reaching `held` again on a record already there** wrote the whole store and told the listeners for no change. It no longer does.
- **`docs/cadre/node.md`** left `strandListenPorts` out of its table of store settings. Added.

**Passed to open tickets, no new ticket filed:**

- `machine-added-reported-as-an-action`: a machine that reached `held`, was removed and is added again within 7 days would read as `held` from its old record.
- `control-commit-durability-and-attribution`: call `awaitBlocks` before `setAwaiting` on `control-writes`.
- `extension-writes-reported-as-actions`: which gaps keep `control-writes` at `local`, and what its new standing kind must change in `isStanding` and `actionId`.

**Tripwires:** one added, a `NOTE:` on `ActionProgressTracker.close()`: a stop does not wait for a save in flight. The implementer's `NOTE:` about rewriting the whole record set on each change stands.

**Tests reviewed:** none cut. Each existing one pins a rule with branching.

**Major findings:** none that needed a ticket. The defects were each confined to one function.

**Known gaps, accepted:** no test covers `CadreNode`'s own part (the party mismatch at start, a wait ended by `stop()`) or the platform wiring. The first is one comparison and the second is one call to `close()`, which the tracker spec covers.

## Validation

- `yarn lint` and `yarn typecheck` pass. cadre-core and cadre-cli were rebuilt.
- cadre-core: 2,916 passed, 1 skipped. cadre-cli: 314 passed, 1 skipped. cadre-rn: 150 passed. cadre-client: 105 passed. cadre-core and cadre-cli were each run as two shards.
- **Not run in this review:** cadre-host, cadre-notifier, cadre-provider, quereus-plugin-sereus, the reference apps and the integration suite. The review's code changes are inside the tracker, which nothing feeds yet. The implement pass ran all of these except most of the integration suite, of which it ran five scenario files.
- The `reference-app-rn` failure the implement pass reported was handled by the triage commit that followed it; that test was not re-run here.
