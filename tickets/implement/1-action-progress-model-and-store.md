description: Give the library one stored record of how far each thing an app asked it to do has got, with one event and one way to read or wait on it, so later tickets can plug each kind of action into it and an app's "safe to close" indicator survives a restart.
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/action-progress.ts (new: types, tracker), packages/cadre-core/src/action-progress-store.ts (new), packages/cadre-core/src/action-progress-store-file.ts (new, node only), packages/cadre-core/src/node-local-snapshot.ts (`NodeLocalSnapshot`, `DurableSlot`), packages/cadre-core/src/bootstrap-peer-store.ts + bootstrap-peer-store-file.ts (the pattern to copy), packages/cadre-core/src/edge-node/node-local.ts (`kvStoreSlot`, the `*KvKey` helpers), packages/cadre-core/src/edge-node/edge-node.ts, packages/cadre-core/src/types.ts (`CadreNodeConfig`, `CadreNodeEvents`), packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/index.ts, packages/cadre-cli/src/commands/start-node.ts, packages/cadre-rn/src/node-local.ts, packages/reference-app-web/src/lib/node-local-slots.ts, docs/cadre/action-progress.md (new), docs/concepts.md, docs/README.md, docs/api.md
----

# Action progress: the model, the stored record, the API

Origin: gotchoices/sereus#76 and the plan `feat-action-completion-reported-to-the-app`. This ticket builds the shared machinery and nothing that feeds it. The tickets that feed it (`control-commit-durability-and-attribution`, `block-holdings-probe`, `strand-founding-reported-as-an-action`, `invitation-reported-as-an-action`, `machine-added-reported-as-an-action`) and the cadre-client ticket (`cadre-client-action-progress`) all depend on it.

## The model

An **action** is one thing an app asked the library to do. Each kind of action has a fixed **target** milestone. Milestones in order:

- `local`: committed on this device.
- `held`: every block the action wrote is held by at least one *other machine of this party's cadre*. Holders from other parties in a strand's cohort do not count. The motive is the inviter's case: "my own always-on machine has it".
- `answerable`: the cadre can carry on without this device. Only invitations have this milestone today.

Kinds, ids and targets. Ids are deterministic so that re-running an action reaches the same record (`foundStrand` resumes; claiming the same machine again is the same action):

| kind | id | target |
|---|---|---|
| `strand-founding` | `strand-founding:<strandId>` | `held` |
| `invitation` | `invitation:<secretTag(token)>` | `answerable` |
| `machine-added` | `machine-added:<peerId>` | `held` (meaning: the new machine holds the control database) |
| `control-writes` | `control-writes` (one standing record) | `held` |

`extension-writes-reported-as-actions` adds a fifth kind, `extension-writes:<extensionId>`, and makes `control-writes` count extension writes too.

`control-writes` is one standing record for every write this device made to the control database. It is `held` when no such write still awaits a holder. One record, not one per write, because apps write settings often (chat's read position); per-write marks come from the per-commit events in `control-commit-durability-and-attribution`.

Strand commits made by an app are **not** actions. They are high-volume, the per-commit `strand:commit-durability` / `strand:commit-held` events already cover them, and the offline queue already stores queued ones. Say so in the doc's "Limits and accepted tradeoffs".

## Types (in `action-progress.ts`, exported)

```ts
export type ActionKind = 'strand-founding' | 'invitation' | 'machine-added' | 'control-writes';
export type ActionMilestone = 'local' | 'held' | 'answerable';

/** Why the next milestone is not reached yet. Feeding tickets add variants; keep it a discriminated union. */
export type ActionGap =
  | { gap: 'blocks-unheld'; count: number }            // blocks no other cadre machine is known to hold
  | { gap: 'no-other-machine' }                        // the cadre has no other machine to hold anything
  | { gap: 'machine-unreachable'; peerId: string };

export type ActionOutcome = 'finished' | 'expired' | 'abandoned' | 'untracked';

export interface ActionProgress {
  readonly id: string;
  readonly kind: ActionKind;
  /** strandId, invitation tag, peerId, or 'control' */
  readonly subject: string;
  readonly startedAt: number;
  readonly updatedAt: number;
  /** Highest milestone reached; undefined before `local`. Never moves backwards. */
  readonly reached?: ActionMilestone;
  readonly target: ActionMilestone;
  /** What the next milestone lacks. Empty once `reached === target`. */
  readonly awaiting: readonly ActionGap[];
  /** Something is working toward the next milestone now (a push, a drain, a probe ladder). False: nothing changes until a named gap clears. */
  readonly pursuing: boolean;
  /** Set once the action is terminal. `finished` = reached target. `untracked` = the record could no longer follow it (see caps). */
  readonly outcome?: ActionOutcome;
  readonly reason?: string;
}
```

`control-writes` is the one record that can leave `held`. A new unheld write sets `reached` back to `local`. Document this as the exception to "never moves backwards". It never gets an `outcome`.

## Stored record

`ActionProgressStore` uses `NodeLocalSnapshot` over a `DurableSlot`, following the `bootstrap-peer-store.ts` pattern:
- `PersistentActionProgressStore.open(slot, partyId)`, with `FileActionProgressStore` kept out of the default entry;
- an edge-node kv key helper `actionProgressKvKey(partyId)` in `edge-node/node-local.ts`;
- config at `CadreNodeConfig.actionProgress?.store`, in memory when absent.

Wire the file store in cadre-cli's `start-node.ts` and the kv slot in the edge node. Do the same in cadre-rn and reference-app-web wherever the other node-local stores are wired. NativeScript keeps its stores ephemeral today (`ns-durable-node-local-stores`): wire it the same as its siblings and add nothing more.

The stored entry is `ActionProgress` plus the tracker's private state: `awaitedBlocks: { scope: string; blockId: string; rev: number }[]` (`scope` is the storage scope key: `control-<hex>` or a strand id), and whatever the feeding tickets add under a `kind`-specific field. Use the `'drop-entry'` unusable-entry policy, because one bad record must not lose the others.

**Retention.** An unfinished action stays until it finishes or its subject is gone; the feeding tickets call `abandon` for that. A terminal action stays 7 days and at most 256 terminal records, oldest dropped first. Expire on load and when a record turns terminal. Do not add a timer.

**Caps.** At most 4,096 awaited blocks per action and 16,384 across the store. An action that would exceed its cap turns `untracked` with reason `too-many-blocks`. Its blocks are dropped and it never claims `held`. The `control-writes` record dedups by `(scope, blockId)`, keeping the higher rev, so its size is bounded by the number of distinct control blocks.

## Tracker (`ActionProgressTracker`, owned by `CadreNode`)

Used by the feeding tickets; app code never calls these:
- `begin(kind, subject, target)`: idempotent; returns the existing record if any.
- `reach(id, milestone)`.
- `setAwaiting(id, gaps, pursuing)`.
- `awaitBlocks(id, blocks)` / `blocksHeld(scope, blocks: {blockId, rev}[])`. Settling a block settles it for every action awaiting it at that rev or lower.
- `finish(id)` / `abandon(id, reason)` / `expire(id, reason)`.
- `onAwaitedBlocks(listener)`. `block-holdings-probe` reads this to know what to ask about.

With awaited blocks present the gap is `blocks-unheld` with the count. When the set empties and the target is `held`, the action reaches `held` and finishes. Every change to a public field saves the store and then emits `action:progress`, carrying the frozen `ActionProgress`, on `CadreNodeEvents`. Emit after the save resolves, so an app reading the store after an event sees the same value. Isolate handler throws as `StrandCommitRecord.forward` does.

## Public API on `CadreNode`

- `actionProgress(id): ActionProgress | undefined`: synchronous, over the loaded store.
- `listActionProgress(filter?: { kind?: ActionKind; unfinished?: boolean }): ActionProgress[]`.
- `whenActionReaches(id, milestone, { budgetMs }): Promise<ActionProgress>`: resolves once `reached` is at or past `milestone`. Rejects with `ActionNotReachedError { progress, budgetMs }` when the budget runs out or the action turns terminal without reaching it. An unknown id rejects at once. The budget is required, as for `whenInvitationAnswerable`.
- `dismissAction(id)`: an app forgets a terminal action early. Calling it on an unfinished one turns it `abandoned` with reason `dismissed`.

The store loads during node start, before any feeding ticket's hooks run, so a restarted node's records are readable as soon as `start()` resolves.

## Docs

Create `docs/cadre/action-progress.md`:
- the model;
- the milestones and what `held` counts, with the reason for own-cadre-only;
- the kinds table;
- storage and retention;
- what `pursuing` promises;
- the API's promises;
- "Limits and accepted tradeoffs": app strand commits are not actions; the caps; `control-writes` can step back.

Add **Action** and **Milestone** to the glossary in `docs/concepts.md`. Add the doc to `docs/README.md` under `cadre/`. `docs/api.md` is at its 6,000-word cap: add a short "### Action progress" under "## The cadre" that links to the new doc and lists the four methods and the event, and make room by moving detail that api.md restates from another doc into a link. Later tickets each add their kind's section to this doc.

## Edge cases & interactions

- **The store fails to load** (corrupt slot). Records are dropped per entry, the drop is logged, and the node still starts. Verify by inspection; the policy is `NodeLocalSnapshot`'s.
- **Two `begin` calls for one id race**, e.g. `foundStrand` re-run while the first run is still going. They return one record. Verify by inspection, since the tracker is single-threaded per node.
- **`whenActionReaches` waits while the node stops.** It rejects with `ActionNotReachedError` and does not hang. Assert it in the tracker test.
- **A record from another party in the same slot.** The envelope's `partyId` check is inherited from `NodeLocalSnapshot`.
- **The event fires before the save is durable.** Excluded by ordering. Verify by inspection.
- **Retention drops a record an app is waiting on.** Only terminal records are dropped, and a waiter has already settled by then.

## Tests

One tracker spec pins the logic that branches:
- block settlement across actions at different revs;
- `untracked` past the cap;
- `whenActionReaches` resolving, then rejecting on terminal and on budget;
- `control-writes` stepping back from `held` to `local`;
- retention dropping terminal records only.

One store round-trip through `PersistentActionProgressStore` with a memory `DurableSlot`. No platform wiring tests.

## TODO

- Types, tracker, store, file store, kv key, config injection, `CadreNode` wiring and the public API.
- Wire the stores in cadre-cli, the edge node, cadre-rn and reference-app-web.
- The `action:progress` event and `ActionNotReachedError` in `types.ts` / the errors module; exports in `index.ts`.
- The doc, the glossary, the README index, api.md.
- The tracker spec and the store round-trip; `yarn lint`, `yarn build` and cadre-core tests.
