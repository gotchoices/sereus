description: The library now has one stored record of how far each thing an app asked it to do has got, with one event and one way to read or wait on it. Nothing fills those records in yet; the next tickets do.
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/action-progress-store.ts, packages/cadre-core/src/action-progress-store-file.ts, packages/cadre-core/src/node-local-snapshot.ts (`removeAll`), packages/cadre-core/src/cadre-node.ts (`initializeActionProgress`, `cleanup`, the four public methods), packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/package.json, packages/cadre-core/src/edge-node/ (node-local.ts, config.ts, edge-node.ts, dissolve.ts, index.ts), packages/cadre-cli/src/commands/start-node.ts, packages/cadre-rn/src/node-local.ts, packages/cadre-core/test/action-progress.spec.ts, docs/cadre/action-progress.md, docs/api.md, docs/cadre/node.md, docs/concepts.md
----

# Action progress: the model, the stored record, the API

Origin: gotchoices/sereus#76. An **action** is one thing an app asked the library to do; its record says which milestone it has reached (`local`, `held`, `answerable`), what the next one lacks, and whether anything is working on it. The model is in `docs/cadre/action-progress.md`.

## What was built

- **`ActionProgressTracker`** (`action-progress.ts`): `begin`, `reach`, `setAwaiting`, `awaitBlocks`, `blocksHeld`, `finish`, `abandon`, `expire`, `dismiss`, `onAwaitedBlocks`, `whenReaches`, `close`. `CadreNode` builds one per `start()` over a store it keeps across stop and start.
- **The stores**: `MemoryActionProgressStore` (default), `PersistentActionProgressStore`, `FileActionProgressStore` behind `@serfab/cadre-core/action-progress-store-file`. A stored entry is `{ progress, awaitedBlocks, untracedBlocks? }`.
- **On `CadreNode`**: `actionProgress(id)`, `listActionProgress(filter?)`, `whenActionReaches(id, milestone, { budgetMs })`, `dismissAction(id)`, the `action:progress` event, `ActionNotReachedError`, and `actionId(kind, subject)` as an exported function.
- **Wiring**: cadre-cli opens the file store. The edge node opens the store under `actionProgressKvKey(partyId)`, which covers React Native, the browser and NativeScript. Dissolving a former party deletes the record. cadre-rn re-exports the key.

## How to try it

Nothing calls `begin` yet, so on a running node `listActionProgress()` is always empty and no event fires. The tracker spec is the way to see it work. The doc's limits section says this and names the tickets that begin each kind.

## Choices to check

- **`control-writes` past the block cap.** The ticket says an action over the cap ends as `untracked`, and also that `control-writes` never gets an outcome. It now drops its blocks, keeps their number in `untracedBlocks`, and stays at `local` with reason `too-many-blocks` until something calls `reach('control-writes', 'held')`. Nothing does that today. A clean whole catch-up of a newly added machine would be a sound reason to (`machine-added-reported-as-an-action`).
- **`reached` on `control-writes` is derived**: `held` exactly when it awaits nothing. So `reach('control-writes', 'local')` means "this write needs nobody", and does not hide an earlier write that still waits.
- **`awaitBlocks` implies `local`** and sets `pursuing`, unless `no-other-machine` is named.
- **`pursuing` is cleared on every record at start**, because it describes work in the process that ended.
- **An event still fires when its save fails.** The failure is logged. The record stands for the session, and a later save writes it.
- **Every change fires its own event, in order**, so after a burst `actionProgress(id)` can already be newer than the event being handled.
- **`dismissAction('control-writes')` does nothing.**
- **`NodeLocalSnapshot.removeAll`** is new, so that dropping many old records is one write.
- **api.md and node.md were at their word caps.** Text that restated `membership.md`, `strand-addressing.md` and `admission.md` was cut from them to make room.

## Notes added to later tickets

- `control-commit-durability-and-attribution`: a report that names no blocks needs `untracedBlocks` on `control-writes`, or the gap is lost once other blocks settle.
- `strand-founding-reported-as-an-action`: the control blocks can settle before the strand's blocks are listed, which would finish the action early.

## Tests

`packages/cadre-core/test/action-progress.spec.ts`:

| Test | Verifies |
|---|---|
| settles a held block for every action… | Settlement by scope and revision across actions |
| keeps an action with a milestone past held going… | An invitation reaches `held` without ending, and keeps its machine gaps |
| stops following an action past either cap… | Per-action and store-wide caps; never `held` afterwards |
| moves control-writes back to local… | Stepping back, event order, the cap on the standing record, no outcome |
| answers a wait… | Resolve; reject on an early end, on the budget, on close and on an unknown id; an infinite budget |
| drops only ended actions… | Retention by age at start and by number when one ends; `pursuing` cleared at start |
| keeps an action and its awaited blocks across a reopen… | Store round trip; a bad entry is dropped alone |

One line was added to cadre-rn's existing spec that pins storage keys.

## Validation

- `yarn build`, `yarn typecheck` and `yarn lint` pass.
- Tests: cadre-core 2,914 passed. cadre-cli, cadre-client, cadre-host, cadre-notifier, cadre-provider, cadre-rn, quereus-plugin-sereus, reference-app-web and reference-app-ns pass.
- `reference-app-rn`: 179 passed, 1 failed. The failure is not from this ticket and is in `tickets/.pre-existing-error.md`.
- Integration: only 5 scenario files were run, all passing (`control-members-restarted-together`, `strand-relay-only-restart-reconverges`, `control-offline-read-after-restart`, `cadre-host-join-by-qr`, `node-claim-by-phone`). **The rest of the integration suite was not run.**
- Script tests: 8 of the root `test:*` files were run and pass. The release-related ones were not run.
- `../optimystic` was released as 1.35.0 and its `dist` rebuilt by its owner about 90 seconds into the cadre-core run, so that run may have loaded a mix of the two builds. Every later suite ran on the new one.

## Known gaps

- No test covers `CadreNode`'s own part: the party mismatch at start, the wait that ends on `stop()`, or the platform wiring. The tracker spec covers `close()`, which is what `stop()` calls.
- Each change rewrites the whole record set. There is a `NOTE:` on the tracker about its size at the cap; the size there is an estimate, not a measurement.
- The ticket calls NativeScript's stores ephemeral. `docs/platforms/nativescript.md` describes them as kept in SQLite, and this record goes in the same place as the others.
