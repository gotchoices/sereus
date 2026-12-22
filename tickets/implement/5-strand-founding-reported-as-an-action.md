description: When someone creates a shared workspace, tell the app when another of their own machines holds all of it, including the parts the library wrote that the app never saw, so the app can say "safe to close" before anyone is invited.
prereq: block-holdings-probe
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/cadre-node.ts (`foundStrand`, `publishFoundingRow`, `writeFoundingRows`, `seatFoundingRows`, `attachFoundingRow`, `resumeFounding`, strand removal paths), packages/cadre-core/src/control-database.ts (`insertFoundingRows`), packages/cadre-core/src/strand-database.ts (`bootstrapFounder`, `subscribeToCommits`), packages/cadre-core/src/strand-instance-manager.ts (`foundExistingStrand`, `ensureFounderBootstrap`, `resolveStrandStorage`, strand node `storageRepo`), packages/cadre-core/src/strand-commit-durability.ts, packages/cadre-core/src/types.ts (`FoundStrandResult`, `FoundStrandBackgroundResult`), docs/cadre/action-progress.md, docs/api.md
----

# Founding a strand, reported as an action

This is #76 part 2. An app cannot observe the founding commits (the control rows, `Strand.Header`, the founding `Member`/`Manager`, the founder's peer binding), so only the library can say when the whole new strand is held by another machine of the cadre.

## What the action covers

`strand-founding:<strandId>`, target `held`. Its awaited blocks are:

- **The founding control rows.** `insertFoundingRows` passes the action id through `execWrite`'s `actionId` (from `control-commit-durability-and-attribution`). This covers the `Strand` row, the `StrandPartyKey`, and an optional `FormationInvite`. That invite is also its own `invitation` action, which `invitation-reported-as-an-action` begins.
- **Every block of the strand as founded.** No per-commit attribution is needed on the strand side, which has no write lock to scope it. When the founder bootstrap finishes (`bootstrapFounder` resolves, or `ensureFounderBootstrap` on the `foundExistingStrand` path), snapshot the strand scope's local raw storage: `listBlockIds()` plus `getMetadata(id).latest` for each. Then call `awaitBlocks` with them all. An app write that lands before the snapshot is included, which is harmless. One that lands after is not part of founding.
  - If the raw storage has no `listBlockIds` (it is optional on `IRawStorage`), turn the action `untracked` with reason `blocks-unlisted`. Check which backends lack it and name them in the handoff.

## Settling

- **Push, from strand commits.** Each `StrandCommitDurability` for this strand whose cohort confirms an own party machine settles that commit's blocks. An own party machine is one in `PartyStrandPeer` that is in `cohortPeerIds` and not in `unconfirmed`. This applies to commits before and after the snapshot.
  - `heldElsewhere` alone is not enough, because a foreign party's machine may be the holder. For the founding commits no foreign party exists yet, but the rule must not depend on that.
- **Push, from the strand node.** Subscribe the strand node's `storageRepo` block-durability event while the action is unfinished, and unsubscribe when it finishes.
- **Pull.** `block-holdings-probe` covers restarts and unfollowed commits through `onAwaitedBlocks`. Nothing extra is needed here.

**Order of events:**
- `reach('local')` when `publishFoundingRow` commits.
- `held` once both the control blocks and the strand blocks are settled.
- `finish` at `held`.

## API

- `FoundStrandResult` and `FoundStrandBackgroundResult` gain `actionId`.
- A `foundStrand` that resumes an existing founding (`resumeFounding`) returns the same id, and `begin` is idempotent.
- A strand founded by another machine and adopted here (`adoptConcurrentFounding`, or `founded === false`) gets no action on this machine.

**Abandon** with reason `strand-removed` when the strand is removed or left before the action finishes. Find every removal path (stop vs leave vs revoke) and call `abandon` only where the strand's data is going away. Hibernating or stopping is not abandoning: the action stays and the probe keeps working from stored state.

## Edge cases & interactions

- **The founder restarts between publishing the row and the bootstrap.** The action is at `local` with only control blocks. On the next launch `foundExistingStrand` → `ensureFounderBootstrap` takes the snapshot, so the strand blocks are added then. Verify by inspection that both paths call the same snapshot helper.
- **A background founding (`{ background: true }`) whose `ready` rejects.** The row is published and the watcher retries the launch. The action stays at `local` with gap `blocks-unheld`, and the snapshot happens on whichever launch bootstraps.
- **A closed strand whose `StrandPartyKey` insert conflicts, so the rows are written again without a key.** The re-write is attributed too. Verify by inspection.
- **A cadre with no always-on machine and no other phone.** `no-other-machine`, `pursuing: false`.
- **A sibling discovers the strand only at the 5-minute watcher backstop** (#75 E9). The action stays `pursuing` with `blocks-unheld`, which is accurate. Mention it in the doc's limits.
- **Snapshot size.** A fresh strand has few blocks. A strand founded long ago and then re-founded through `foundExistingStrand` could have many, and is bounded by the tracker's per-action cap (`untracked`).

## Tests

One scenario at the integration tier with a phone and an always-on machine:
- found a closed strand on the phone;
- the action reaches `held` only after the always-on machine has launched it;
- after a restart of the phone with the always-on machine down, the action is still `local` with `blocks-unheld`;
- it reaches `held` once the always-on machine returns.

Add it to the topology coverage map. No unit test for the snapshot helper.

## Docs

Add "## Founding a strand" to `docs/cadre/action-progress.md`: what is covered, and why `held` counts only own machines. Add `actionId` to the founding entry in `docs/api.md`.

## TODO

- Begin the action in `publishFoundingRow` with idempotent resume; pass `actionId` to `insertFoundingRows`.
- A shared snapshot helper called from both bootstrap paths.
- Strand commit settlement by own-machine cohort confirmation; strand `storageRepo` subscription while unfinished.
- `actionId` on the result types; abandon on removal.
- Integration scenario plus the coverage-map entry; docs; lint, build, tests.

## Note from `action-progress-model-and-store`

An action whose target is `held` finishes when the last block it awaits is held. The founding control blocks can settle before the strand's blocks are snapshotted, which would finish the action early. Keep it open until the snapshot is taken, for example with a stored field saying the snapshot is still due.

## Note from `control-commit-durability-and-attribution`

- `insertFoundingRows` calls `lockedWithRetry` directly, not `execWrite`. Pass `{ actionId }` as the fourth argument of `lockedWithRetry`.
- A commit another machine already holds adds nothing to the action and leaves it at `local`, not `held`. When the founding rows and the strand's blocks were all held at commit, no block settles later, so the founding code has to call `reach(id, 'held')` itself once the snapshot is taken.
- `Libp2pNodeWithRepo.storageRepo` is typed with `onBlockDurabilityReached` already, and `machinesAwaited` / `isHeldElsewhere` are in `packages/cadre-core/src/commit-durability.ts`. `isHeldElsewhere` counts any cohort member, so the own-machine rule here needs its own check.

## Note from `block-holdings-probe`

- Awaiting a strand's blocks is enough to have them asked about: `CadreNode.machinesStoring` picks the party's own machines in that strand, by control peer id. No real-network test covers a strand scope yet, so this ticket's scenario is the first.
- Do not count strand blocks with `awaitUntraced`. It is for the control database only.
- A strand that none of the party's other machines runs shows `blocks-unheld` with `pursuing: true`, and nobody is asked. The tracker names `no-other-machine` only when the whole cadre has none.
- A machine answers for a strand while its storage is open, from its launch until it is stopped, hibernation included. Before that it answers `unavailable`.
- A block whose latest local revision is its deletion counts as held once some machine has replied, so the snapshot need not leave deleted blocks out.
