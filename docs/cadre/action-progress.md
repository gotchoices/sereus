# Action progress

An app that says "safe to close" has to know whether the thing its user just did would survive this device going away. The node answers that with one stored record for each thing an app asked it to do, one event, and one way to read a record or wait on it. This document covers what a record says and promises. The code is `action-progress.ts` (the types and the tracker) and `action-progress-store.ts` in `packages/cadre-core/src/`.

Related: [cadre-core API guide](../api.md#action-progress) · [Node-local state](node.md#node-local-state) · [A commit's durability](../strands/writes.md#a-commits-durability) · [Control database replication](control-replication.md)

## The model

An **action** is one thing an app asked the library to do, which may take many commits. An app that watches single commits cannot answer for an action, because the library writes rows the app never sees.

Each action has a **target**: the milestone at which it is complete, fixed by its kind. Its record, an `ActionProgress`, says which milestone it has reached, what the next one lacks (`awaiting`), and whether anything is working on that now (`pursuing`).

### Milestones

They are reached in this order, and an action never goes back to an earlier one, except [the standing record of control writes](#control-writes-one-standing-record).

| Milestone | Means |
| --- | --- |
| `local` | Committed on this device. Lost if the device is lost. |
| `held` | Every block the action wrote is held by at least one other machine of this party's cadre. |
| `answerable` | The cadre can carry on without this device. Only an invitation has this milestone. |

**`held` counts only the party's own machines.** A strand's cohort also has other parties' machines, and one of them may hold a block first. That does not count, because the person closing the app relies on their own always-on machine having it: another party can leave the strand, or refuse to serve it.

### Kinds

An action's id is made from its kind and subject (`actionId`), so doing the same thing again, such as a founding resumed after an interruption, reaches the same record.

| Kind | Id | Target |
| --- | --- | --- |
| `strand-founding` | `strand-founding:<strand id>` | `held` |
| `invitation` | `invitation:<tag>`, where the tag is a digest that does not reveal the token | `answerable` |
| `machine-added` | `machine-added:<peer id>` | `held`: the new machine holds the control database |
| `control-writes` | `control-writes` | `held` |

### Control writes: one standing record

Every write this device makes to the control database counts toward the one `control-writes` record. It reads `held` when no such write still waits for another machine to hold it, and goes back to `local` at the next write that does. It has no end and so never has an `outcome`. There is one record rather than one per write because apps save settings often.

### How an action ends

A record gets an `outcome` when nothing more will happen to it:

- **`finished`**: it reached its target.
- **`expired`**: it ran out of time.
- **`abandoned`**: its subject is gone, or the app dismissed it.
- **`untracked`**: the node could no longer follow it. It may well be held, but the record does not claim so.

`reason` says why, for every outcome but `finished`. An action that ended short of its target keeps the gaps it had.

### What `pursuing` promises

True means that something in the node is working toward the next milestone: a push, a retry, a probe on a timer. An app can say "still sending". False means that nothing will change until one of the gaps in `awaiting` clears, so an app should name the gap, for example that the person's other machine is off. It is false on every record when a node starts, until the part of the node that pursues the action takes it up again.

## Storage and retention

The records are [node-local state](node.md#node-local-state): kept per party, never replicated, in the store given as `CadreNodeConfig.actionProgress`. They hold no secret and grant nothing. Beside what an app reads, each keeps the list of blocks the action still waits for, by storage scope, block id and revision, which is how a restarted node knows what to ask its other machines about.

- **An action that has not ended is kept** for as long as it takes.
- **An ended action is kept for 7 days**, and at most 256 of them, the oldest dropped first. The node applies both limits when it starts and when an action ends, not on a timer.
- **An unusable record is dropped alone**, because each describes one action and says nothing about the others.
- **At most 4,096 awaited blocks for one action and 16,384 for all of them.** An action that would pass either limit ends as `untracked` with reason `too-many-blocks`.

## What the API promises

The calls are on `CadreNode`, and the records can be read as soon as `start()` resolves.

- **`actionProgress(id)` and `listActionProgress(filter?)`** answer from memory. A record is frozen, and replaced when it changes.
- **`action:progress`** fires after every change to what a record shows, once the change is saved. An app that closes on the event finds the same answer when it starts again. If the save fails, the failure is logged and the event still fires, because the record stands for the session.
- **`whenActionReaches(id, milestone, { budgetMs })`** resolves at or past the milestone. It rejects with `ActionNotReachedError` when the budget runs out, when the action ends short of the milestone, and when the node stops. The error carries the record as it stood. An id with no record rejects at once.
- **`dismissAction(id)`** forgets an ended action before its 7 days are out. An action that has not ended becomes `abandoned` with reason `dismissed`. That stops the reporting and undoes nothing.

A record dropped by its retention or by `dismissAction` fires no event.

## Limits and accepted tradeoffs

- **No action is recorded yet.** The records, the calls and the event are in place, and nothing in the node begins an action, so `listActionProgress` returns an empty list. Each kind is begun by its own ticket: `control-commit-durability-and-attribution`, `strand-founding-reported-as-an-action`, `invitation-reported-as-an-action` and `machine-added-reported-as-an-action`.
- **An app's own commits on a strand are not actions.** There are too many of them for a stored record each. `strand:commit-durability` and `strand:commit-held` cover each commit ([A commit's durability](../strands/writes.md#a-commits-durability)), and the offline queue already stores the ones that have not been sent.
- **Past the block limits, an action's progress is given up** rather than counted in part, because a partial list would report `held` too early. A device that writes for a long time with no other machine to hold anything can get there.
- **`control-writes` cannot end, so past the limit it stays at `local`** with reason `too-many-blocks`, for as long as nothing in the node can say that everything written so far is held. The count it shows then includes the blocks it no longer follows, and can count a rewritten block twice.
- **A device that keeps the records in memory** reports nothing about what it was waiting for before a restart.
