description: Settings that apps keep in extensions (chat's notification setting, its private tables) are saved through a separate queue on the phone. The "saved, reaching your machines" report must include them, and must show a write still waiting in that queue as not yet saved, even across a restart.
prereq: block-holdings-probe
architecture: docs/cadre/extensions.md
files: packages/quereus-plugin-sereus/src/compose-extension.ts (`connectToExtension`: its own `optimysticPlugin` call), packages/quereus-plugin-sereus/src/compose-strand.ts (how a strand passes `onCommitDurability` / `onCommitFullyHeld` through: copy it), packages/quereus-plugin-sereus/src/types.ts (`ExtensionConnection`, `ExtensionOfflineController`), packages/cadre-core/src/extension-manager.ts (`ExtensionManager`, `buildHandle`, `extensionCohortGate`, uninstall's `discardQueued`), packages/cadre-core/src/node-extension-host.ts (extensions the node opens itself, e.g. the notifier), packages/cadre-core/src/strand-offline.ts (queue status kinds, `discardQueued`), packages/cadre-core/src/action-progress.ts, packages/cadre-core/src/cadre-node.ts, docs/cadre/extensions.md, docs/cadre/action-progress.md
----

# Extension writes, reported as actions

Origin: feedback from sereus-chat on the plan for gotchoices/sereus#76.

**The gap in ticket 2.** `control-commit-durability-and-attribution` hooks `ControlDatabase` only. An extension writes through its own connection instead. `connectToExtension` composes its own `Database` with its own Optimystic plugin, and its writes are always acknowledged out of an offline queue that never turns off (`docs/cadre/extensions.md` → "Writes are always queued"). None of those writes reach the standing `control-writes` record.

**Why chat cares.** Chat's settings live in extensions: the notifier now, its private tables later. The record and cadre-client's "settings saved" store would read "saved" while chat's settings were still queued on the phone. On a Galaxy S21, the write that turned notices on sat in the phone's extension queue for over 4 minutes. Under this design that must show as an unfinished action.

## Records

- **A standing `extension-writes:<extensionId>` record per extension**, target `held`, subject the extension id. This one is for an app's per-feature mark, e.g. a clock on chat's Notifications card. It replaces the notifier's `saving` flag proposed in PR #93.
- **The aggregate `control-writes` record** also counts every extension's writes. "Saved" then means everything this device wrote to the control network, extensions included.
- Add `'extension-writes'` to `ActionKind`.
- Add two gaps to `ActionGap`:
  - `{ gap: 'queued'; count: number; extensionId: string }`: transactions acknowledged locally and still in the queue, including `partially-committed` ones.
  - `{ gap: 'write-failed'; count: number; extensionId: string }`: entries in status `failed` that the app has not acknowledged or discarded yet. Such an entry is never going to be held, so `pursuing` is false for it until the app acts.

## Signals

**Queue state.** Subscribe to each open extension's `offline.onStatus` and `onQueueState`.
- A transaction that enters the queue is attributed to both records at `local`, with the `queued` gap.
- It leaves the gap when its status is `committed`. Its blocks are then awaited like any control commit. A `partially-committed` entry stays in the `queued` gap. Blocks already committed from it are still awaited through their durability reports, so `held` needs the entry `committed` **and** all its blocks held.
- A `failed` entry moves to `write-failed`. It is cleared by the app's `acknowledge` / `discard`, and by uninstall's `discardQueued`.

**`pursuing`.** True while the extension's cohort gate (`extensionCohortGate`) is open. While it is closed, false, plus `machine-unreachable` for each unreached party machine when the gate can name them. Otherwise `pursuing` false alone.

**Commit durability.** Add `onCommitDurability` / `onCommitFullyHeld` to `ExtensionConnection`, passed through from the extension's own plugin result exactly as `compose-strand.ts` does. Feed them through the same attribution code as ticket 2's control commits, with scope `controlStorageScope(partyId)`. Extension collections live on the control network, so ticket 2's block-durability subscription on the control node's `storageRepo` and ticket 3's holdings probe already cover their blocks. Verify that the extension's collections are stored in the control scope's raw storage; if they are not, the probe's scope must name it.

**Before the extension reopens after a restart.** The queue's journal survives a restart (control scope kv, label `ext-<id>`), but nothing reads it until the extension is opened again. The node extension host may open it at start, or the app may open it later. So the stored record keeps the queued transaction ids it last saw, and keeps showing `queued` from them until the extension reopens. On reopen, reconcile against `offline.entries()`: ids no longer present have committed or been dropped. For those, read `offline.outcomes()` where it can tell them apart. Otherwise treat them as committed with unknown blocks and leave settlement to the holdings probe, which has nothing to ask about them. Say in the handoff which `outcomes()` makes possible.

**Uninstall** abandons the extension's record with reason `extension-uninstalled`, and removes its share from `control-writes`.

## Edge cases & interactions

- **A founder alone.** The gate passes with no other machines, so writes commit at once, and the record reports `no-other-machine` as ticket 2 does.
- **The same transaction id seen through the queue status and the durability report.** One attribution. Key by `(extensionId, transactionId)`.
- **An extension opened by both the node extension host and an app.** Check whether two connections to one extension can exist on one node. If they can, attribute by connection and do not double-count.
- **A write still in the queue when the app is killed.** On restart the stored ids keep the record unfinished before reopen. That is the S21 case, and it must read as unfinished, not saved.
- **A burst of quick writes** (chat's read position). The `queued` count goes up and comes back down. One record, so no per-write records accumulate.

## Tests

One cadre-core spec on a two-machine cadre with the existing extension test fixture:
- a write made while the sibling is unreachable reads `queued` with `pursuing` false;
- it reaches `held` once the sibling returns;
- a restart while queued, before reopen, still reads `queued`.

No test for the passthrough alone.

## Docs

Add "## Extension writes" to `docs/cadre/action-progress.md`. Add one line in `docs/cadre/extensions.md` → "Writes are always queued" linking to it, replacing the "the node emits no per-transaction events for an extension" claim wherever it is no longer true.

## TODO

- Passthrough of the two durability listeners on `ExtensionConnection`.
- `extension-writes` kind and the `queued` / `write-failed` gaps.
- Queue-status subscription per open extension, in both the app-opened (`ExtensionManager`) and the node-opened (`NodeExtensionHost`) paths.
- Stored queued ids and reconcile on reopen; abandon on uninstall.
- Spec; docs; lint, build, tests.

## Note from `action-progress-model-and-store`

`control-writes` reads `held` when it awaits nothing. A `queued` or `write-failed` gap keeps it at `local` even with no block awaited; `machine-unreachable`, `no-other-machine` and `blocks-unheld` on their own do not. `extension-writes` is a standing record too, so `isStanding` in `action-progress.ts` must include it, and `actionId` must then keep its subject in the id.

## Note from `control-commit-durability-and-attribution`

- The shared attribution code is `ControlWriteProgress` (`packages/cadre-core/src/control-write-progress.ts`). `committed(report, actionId)` counts a commit toward `actionId` and always toward `control-writes` as well, so passing the extension's record id gives both. `CadreNode.followControlWrites` makes one instance per control node and does not keep it in a field yet; extensions need the same instance.
- The plugin reports nothing for the commits `createEmptyCollections` makes, because they do not go through a transaction. `createEmptyCollections` in quereus-plugin-sereus now takes an `onCommitted` callback for them, which `ControlDatabase` uses. `connectToExtension` does not pass one, so the empty collections of a newly installed extension are uncounted until it does.
- `control:commit-durability` is documented as covering commits on the control database only. Decide whether extension commits emit it too, and update the text in `types.ts` and `docs/cadre/action-progress.md` if they do.

## Note from `block-holdings-probe`

- A commit whose blocks are not known can be counted with `ActionProgressTracker.awaitUntraced(id, count)`. While no named block of the control database is awaited, the node asks its other machines about every block in its own control store, and clears the count once they hold them all. So transactions that left the queue before the extension reopened can be settled that way, rather than by nothing.
- `awaitUntraced` is for blocks of the control database's storage scope only. If extension collections turn out to be stored in another scope, it does not cover them.
- An action with untraced blocks now reads `pursuing: true` unless the cadre has no other machine.
