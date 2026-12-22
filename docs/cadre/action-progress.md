# Action progress

An app that says "safe to close" has to know whether the thing its user just did would survive this device going away. The node answers that with one stored record for each thing an app asked it to do, one event, and one way to read a record or wait on it. This document covers what a record says and promises. The code is `action-progress.ts` (the types and the tracker), `action-progress-store.ts`, `control-write-progress.ts`, `extension-write-progress.ts`, `strand-founding-progress.ts`, `invitation-progress.ts`, `machine-added-progress.ts`, `block-holdings-prober.ts` and `block-holdings-protocol.ts` in `packages/cadre-core/src/`.

Related: [cadre-core API guide](../api.md#action-progress) · [Showing progress in an app](cadre-client.md#showing-progress) · [Node-local state](node.md#node-local-state) · [A commit's durability](../strands/writes.md#a-commits-durability) · [Control database replication](control-replication.md)

## The model

An **action** is one thing an app asked the library to do, which may take many commits. An app that watches single commits cannot answer for an action, because the library writes rows the app never sees.

Each action has a **target**: the milestone at which it is complete, fixed by its kind. Its record, an `ActionProgress`, says which milestone it has reached, what the next one lacks (`awaiting`), and whether anything is working on that now (`pursuing`).

### Milestones

They are reached in this order, and an action never goes back to an earlier one, except [the standing records](#the-standing-records).

| Milestone | Means |
| --- | --- |
| `local` | Committed on this device. Lost if the device is lost. |
| `held` | Every block the action wrote is held by at least one other machine of this party's cadre. For [an added machine](#adding-a-machine): that machine holds the control database. |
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
| `extension-writes` | `extension-writes:<extension id>` | `held` |

### The standing records

A **standing record** covers every write of one sort, past and to come. It reads `held` when none of them still waits for another machine to hold it, and goes back to `local` at the next write that does. There is one record rather than one per write because apps save settings often.

- **`control-writes`** counts everything this device writes to the control network: the control database and every extension. An app's "settings saved" reads this one. It has no end and so never has an `outcome`. [Settings writes](#settings-writes) says how a commit is counted.
- **`extension-writes:<extension id>`** counts what this device writes to one extension, for a mark beside the one feature that keeps its data there. It begins when the extension is first opened on this device and ends when the party uninstalls it ([Extension writes](#extension-writes)).

### How an action ends

A record gets an `outcome` when nothing more will happen to it:

- **`finished`**: it reached its target.
- **`expired`**: it ran out of time.
- **`abandoned`**: its subject is gone, or the app dismissed it.
- **`untracked`**: the node could no longer follow it. It may well be held, but the record does not claim so.

`reason` says why, for every outcome but `finished`. An action that ended short of its target keeps the gaps it had.

### What `pursuing` promises

True means that something in the node is working toward the next milestone: a push, a retry, a probe on a timer. An app can say "still sending". False means that nothing will change until one of the gaps in `awaiting` clears, so an app should name the gap, for example that the person's other machine is off. It is false on every record when a node starts, until the part of the node that pursues the action takes it up again.

## Settings writes

A party's settings, machines, invitations and strand list are rows of the control database. The node counts each commit on it toward `control-writes`, and also toward each action the library says the write was made for (`ControlWriteOptions.actionIds`).

- **A commit another machine already holds** leaves nothing to wait for. An action with no other blocks to wait for or to name is `held` with it.
- **Any other commit** makes the action wait for the blocks it wrote. A block stops being waited for when Optimystic announces that every machine assigned it holds it, or when a later commit of the same block is held by another machine.
- **The collections created when a party is founded** count toward `control-writes`. They are committed outside any transaction, so no commit event is emitted for them, and a founder that is alone is the only machine holding them.

**With no other machine in the cadre**, an action that waits for blocks shows `no-other-machine` in place of a count, and `pursuing` is false, because nothing the node does can help. The node judges this from its set of authorized members. When a second machine is authorized the same actions wait for that one.

**When a commit's report does not name its blocks**, nothing can follow them. The action shows `blocks-unheld`, counting at least one block for each collection concerned, with reason `blocks-unnamed`. Blocks that a commit reports as `torn`, meaning it abandoned them partway, are counted the same way, because no copy of them will ever arrive. Both are cleared by [asking about the whole control database](#blocks-that-have-no-name).

### The commit events

| Event | Fires when |
| --- | --- |
| `control:commit-durability` | A commit on the control database wrote something, synchronously inside the commit. |
| `control:commit-held` | Once, when a commit reported as `followed` becomes held by every machine assigned the blocks it wrote. |

They mean what the [strand commit events](../strands/writes.md#a-commits-durability) mean, with two differences. `heldElsewhere` says that another machine of this cadre holds the commit, because no other party's machine is ever in the control network's clusters. `awaitedMachines` lists only machines that are connected now, by control peer id.

Most of these commits are the node's own, such as its address record, and a control write does not return its transaction id. The events are for logs and diagnosis. An app that asks whether its settings are safe reads `control-writes`.

An extension's commits fire neither event, because the app already has each one, with the same report, from the `committed` status of the extension's queue (`handle.offline.onStatus`).

## Extension writes

An extension acknowledges every write out of a queue on this device, and sends it later ([Writes are always queued](extensions.md#writes-are-always-queued)). So a write can be saved here and have reached nobody, for as long as the party's other machines are out of reach. Such a write counts toward the extension's record and toward `control-writes`, in two stages:

1. **While it is in the queue** both records show `queued`, with the number of transactions and the extension's id. A transaction that has committed only some of its tables is still in the queue.
2. **Once the queue commits it** the records wait for its blocks, as for any commit on the control network. An extension's blocks are in the control database's storage scope, so [the same announcements and questions](#checking-with-the-other-machines) settle them. The commit is counted before the transaction leaves the queue, so the records never read `held` in between.

**`pursuing`** is true while a queue is sending or will retry by itself, and false while it waits for the party's machines or, after a restart, cannot put a transaction back yet. If this device then reaches none of the party's other machines, each is named as `machine-unreachable`. `control-writes` can be `pursuing` while an extension's queue waits, because its other blocks are still being asked about.

**A transaction the queue gave up** shows as `write-failed`. It will never be held, so the records stay at `local`, and `pursuing` is false unless something else is being worked on. The gap goes when the app calls `handle.offline.acknowledge(id)`, which it should do once the user has been told. A transaction the app withdrew with `discard` is not counted, but one that failed because it depended on that transaction is.

**After a restart** the queue's journal is read only when the extension is opened again, which may be much later. The records keep the ids of the queued transactions, and show `queued` from them until then, with `pursuing` false. When the extension opens, the ids it no longer holds are accounted for by what the queue kept of them. For a commit, the queue kept its blocks, and the records wait for those. For a transaction the queue kept nothing of, they wait as for [a block that has no name](#blocks-that-have-no-name).

**The empty collections an install creates** count too, as those of a founded party do.

**When the party uninstalls the extension**, its record ends as `abandoned` with reason `extension-uninstalled`, and `control-writes` stops waiting for what that record still waited for. This happens on each machine that has a record, whether or not the extension is open there. Installing it again starts the record afresh.

## Founding a strand

`foundStrand` begins `strand-founding:<strand id>` and returns the id as `actionId`. An app sees none of the founding commits, so only the library can say when the whole new strand is on another of the party's machines. The action covers two sets of blocks:

- **The control rows**: the `Strand` row, the party's key to a closed strand, and [an invitation](#invitations) published with it. They are counted by their commit, as [settings writes](#settings-writes) are.
- **Every block of the strand as founded**: its header, the founding member and manager, this machine's binding, the empty collections and the catalog. The node lists them from its own storage when the founder's setup of the strand has finished. An app write that lands before the listing is included. A later one is not part of the founding.

**`local`** is reached when the control rows are committed. From then until the strand's blocks are listed, `blocks-unheld` counts them as one, so the action cannot finish on the control rows alone. If the device stops in between, the next launch of the strand lists them.

**`held` counts only the party's own machines.** Two things settle the strand's blocks:

- a commit on the strand whose cohort includes one of the party's machines, which confirmed it;
- one of those machines [saying that it holds them](#checking-with-the-other-machines).

Optimystic also announces when a block has reached its whole cohort, but not who is in the cohort, so on a strand that settles nothing. It makes the node ask the party's machines soon instead of at the next interval.

**Calling `foundStrand` again** returns the same action, whether the first call finished or was interrupted. A machine that finds the strand already founded by another machine of the party gets no `actionId`, because the founder has the record.

**When the party removes the strand**, the action ends as `abandoned` with reason `strand-removed`. The node reads that from the strand's row being gone and its removal recorded in `Revocation`, so it also notices a removal made by another machine or while it was off. Stopping or hibernating the strand ends nothing.

**When this device stores no blocks of the strand**, because its `strandCohortMember` role is off or its storage cannot list blocks, the action ends as `untracked` with reason `blocks-unlisted`.

## Invitations

An app usually hands an invitation out and is then closed, in the expectation that an always-on machine will let the guest in. The action `invitation:<tag>` follows one invitation until some other machine could. Publishing the invitation's row begins it: `publishFormationInvite`, or `foundStrand` with a `formationInvite`. `createOpenInvitation` does not, because a token with no row cannot be redeemed. For an invitation the app holds, `invitationActionId(invitation)` is the action's id.

- **`local`**: the row is committed. In `foundStrand` it is part of the founding transaction, which then counts toward both actions.
- **`held`**: the row is on another machine, counted by its commit, as [settings writes](#settings-writes) are.
- **`answerable`**: a machine the invitation names, other than this one, said that it could answer a redemption now. That can come before this device learns that the row is held. The action then finishes all the same, because the machine that answered has read the row.

`answerable` says what one machine said once. It is not taken back when that machine goes off later or when the invitation is used up.

### Which machines it waits for

They are the ones in the invitation's bootstrap list. The published row does not carry that list, so the node keeps, with the action, the peer ids of the list `createOpenInvitation` minted. An app that hands the invitation out with another list calls `setInvitationBootstrap`, before or after publishing. `@serfab/cadre-client` does it for the lists it makes.

- **A list that names no other machine** shows `no-other-machine`, and `pursuing` is false: only this device can let the guest in. An invitation whose list this node was never told reads the same way, so that it is never called ready by mistake.
- **A machine on the list that the cadre does not count yet**, as one just claimed, is asked like any other. For an invitation `no-other-machine` is about its list alone, not about the cadre.
- **A new list that drops a machine** makes a finished action start again from `held`, because the machine that answered may be the one dropped.

### How it asks

The node asks each of those machines over `/sereus/formation-ready/1.0.0` on the control network, which only the party's machines may use. A machine answers by a dry run of the checks a redemption makes. The dry run writes nothing and wakes no strand. What it can find missing is listed under [Whether a named machine can answer yet](../strands/formation.md#whether-a-named-machine-can-answer-yet).

- **When.** On publishing, then after 2 seconds, doubling to 15, for two minutes. After that the wait doubles up to 5 minutes, until the invitation ends. The waits start over when the node starts and when one of the named machines comes online. It asks whether or not an app is listening.
- **How many at once.** One round at a time for each invitation, and 8 invitations at a time. The others wait their turn.
- **What the record shows meanwhile.** The gaps of every machine, each with its `peerId`, and `machine-unreachable` for one that gave no answer. The machines are not averaged: one may have the invitation's row and lack the strand's, another the reverse.
- **This machine is asked too**, but only whether the invitation is used up. It does not count toward `answerable`.

`readInvitationReadiness(invitation)` asks the same question once, of every machine the invitation names, this one included. It stores nothing.

### How it ends

- **`finished`** at `answerable`.
- **`expired`** with reason `spent`, once any machine says that the invitation is used up.
- **`expired`** with reason `expired`, once its time is past. That is noticed at the next round and at node start, not by a timer.

## Adding a machine

A machine that joins holds nothing at first. Until it holds the control database, it can commit nothing of its own once the machines that do hold it are away ([Reconnecting after the restart](membership.md#reconnecting-after-the-restart)). The action `machine-added:<peer id>` follows a machine until then, however long it takes. `claimNode`, `addDrone` and `addPhoneWithRelay` begin it on the machine that makes the call, and return its id as `actionId`.

- **`local`**: the new machine's `CadrePeer` row is committed here.
- **`held`**: the new machine itself holds the control database. That another machine holds the row does not count.

### What settles it

- **A push from this machine that left nothing out.** This machine pushes its whole control database to each machine that connects ([Catching up a new machine](control-replication.md#catching-up-a-new-machine)). If the new machine took or already had every block, the action finishes.
- **The new machine saying so.** Another machine of the cadre may have made the push, while this one was off. So the node asks the new machine, over the [same protocol](#checking-with-the-other-machines), whether it holds every block of the control database that this machine has. It asks about all of them, because any block this machine wrote while it was the cadre's only one had a single holder.

It asks when the new machine connects, after a push that fell short, and at each pass of the membership refresh while they are connected. An answer that does not come, or a refusal because the new machine does not know this one as a member yet, settles nothing.

### What the record shows meanwhile

- **`never-connected`**: the new machine has not connected to this one since it was added.
- **`catch-up-incomplete`**: it has connected and is not known to hold the control database. `cause` says what the last push lacked (`CatchUpShortfall` lists the values).

`pursuing` is true while the new machine is connected, or while this node keeps an address to dial it at. A machine added by a setup code alone gives this node no address, so nothing happens until it applies the code and connects.

### Its other endings

- **`abandoned`** with reason `machine-removed`, once the machine's row is gone and its removal is recorded in `Revocation`. The node reads that from the tables, so it also notices a removal made by another machine or while it was off.
- **`expired`** with reason `seed-unused`, 7 days after a seed was last issued for the machine, if it has not connected here and has not signed its own row. A claimed machine's action does not expire, because the claim had already reached the machine.

**Adding the machine again** starts an ended record over, whatever its outcome, because a machine that was removed or reset may hold nothing. Before the end it is the same action, and a new seed starts the 7 days again.

## Checking with the other machines

Optimystic announces a block's arrival once, so an action can be left waiting for a block that another machine already holds:

- **After a restart.** A block announced while the node was stopped was announced to nobody.
- **After a commit reported with `followed` false.** Nothing will announce its blocks, for example because another node keeps the record of the missing copies, or because some blocks of one table were held at once and others were not.

So while any action waits for a block, the node asks the party's other machines which of the awaited blocks they hold, over `/sereus/block-holdings/1.0.0` on the control network. A machine answers from its own storage. The action stops waiting for a block once any of them holds it at the awaited revision or a later one.

- **Who is asked.** For the control database, the cadre's machines that are connected. For a strand, the party's own machines that store it. Another party's machine is never asked, because its copy [does not count](#milestones).
- **When.** At node start for whatever an earlier run left waiting, then at growing intervals while anything is awaited. The intervals start over when one of the party's machines comes online, since it may be the holder.
- **Who may ask.** Only an authorized member of the cadre ([The classes](control-security.md#the-classes)).
- **What the record shows meanwhile.** `blocks-unheld`, with `pursuing` true. When none of the machines can be reached, each is also named as `machine-unreachable`.

**It only reads.** The answering machine looks in storage it already has open. It fetches no block and starts, wakes or opens no strand, because an answer that fetched the block would be true only because it was asked. A hibernating strand's storage stays open, so it is answered for. For a strand the machine does not run, it says that it cannot tell, which is not the same as not holding the blocks. Sending the missing blocks is left to the [pushes](control-replication.md).

**A deleted block counts as held** once some machine has answered. No push carries a deletion, so a machine that missed it may never record it, and there is no content to lose.

### Blocks that have no name

A block that no commit report named has no id to ask about. When no other block of the control database is awaited, the node asks about every block in its own copy of that database instead. Once the other machines hold all of those, they hold the unnamed ones too. A `torn` block was committed nowhere, so by then this device holds nothing that would be lost with it. This is also how `control-writes` returns to `held` after passing the [block limits](#storage-and-retention).

## Storage and retention

The records are [node-local state](node.md#node-local-state): kept per party, never replicated, in the store given as `CadreNodeConfig.actionProgress`. They grant nothing. An invitation's record holds its token, which the party's control database already stores in the clear on every machine. Beside what an app reads, each keeps the list of blocks the action still waits for, by storage scope, block id and revision, which is how a restarted node knows what to ask its other machines about. A founding also keeps whether its strand's blocks are still to be listed, a standing record the ids of the extension transactions still queued, and a machine added by a seed the time at which the seed counts as unused.

- **An action that has not ended is kept** for as long as it takes.
- **A standing record is kept** for as long as its subject lasts.
- **An ended action is kept for 7 days**, and at most 256 of them, the oldest dropped first. The node applies both limits when it starts and when an action ends, not on a timer.
- **An invitation that is ready is kept past the 7 days**, until it expires. Without its record it would read as not ready.
- **An unusable record is dropped alone**, because each describes one action and says nothing about the others.
- **At most 4,096 awaited blocks for one action and 16,384 for all of them.** An action that would pass either limit ends as `untracked` with reason `too-many-blocks`.

## What the API promises

The calls are on `CadreNode`, and the records can be read as soon as `start()` resolves.

- **`actionProgress(id)` and `listActionProgress(filter?)`** answer from memory. A record is frozen, and replaced when it changes.
- **`action:progress`** fires after every change to what a record shows, once the change is saved. An app that closes on the event finds the same answer when it starts again. If the save fails, the failure is logged and the event still fires, because the record stands for the session.
- **`whenActionReaches(id, milestone, { budgetMs })`** resolves at or past the milestone. It rejects with `ActionNotReachedError` when the budget runs out, when the action ends short of the milestone, and when the node stops. The error carries the record as it stood. An id with no record rejects at once.
- **`dismissAction(id)`** forgets an ended action before its 7 days are out. An action that has not ended becomes `abandoned` with reason `dismissed`. That stops the reporting and undoes nothing. A standing record that has not ended cannot be dismissed.

A record dropped by its retention or by `dismissAction` fires no event.

## Limits and accepted tradeoffs

- **A machine is followed only by the one that added it.** A machine that joins by a cadre invitation or an owner grant has no action, and neither has one admitted by `authorizePeer` alone.
- **`held` covers what this machine has.** If this machine is not caught up itself, neither its push nor its question can show that the new machine lacks the rest, and the action reads `held`.
- **A machine emptied and added again under the same peer id can read `held` too early.** While this node keeps running, it remembers what it already sent that machine and does not send it again.
- **A seed applied after its action expired is not followed.** The machine joins as usual. Adding it again starts the action over.
- **An add that is refused drops the record of an earlier one that had ended**, for example when the owner declines the approval.
- **An invitation is followed only by the machine that published it.** The party's other machines have no action for it.
- **`answerable` says nothing about the guest's network.** Whether the guest can dial the machine that answered is decided on the guest's side ([How the joiner uses the list](../strands/formation.md#how-the-joiner-uses-the-list)).
- **A machine that will never be able to answer is asked until the invitation ends.** It may have been removed from the cadre, or its strand filter may exclude the strand. The record names it as `machine-unreachable`, or by the same gap each time, with `pursuing` true.
- **A founding can wait minutes for a machine that is running.** That machine can learn of the new strand as late as its strand watcher's next full read, every 5 minutes by default. Until it launches the strand, the action shows `blocks-unheld` with `pursuing` true.
- **Only `foundStrand` is recorded as a founding.** An app that calls `publishStrand` and `addStrand` itself gets no action.
- **A founding repeated after its record was dropped is followed afresh**, with all the blocks the strand has by then. A strand with more than the [block limit](#storage-and-retention) ends as `untracked`.
- **A strand that none of the party's other machines runs** shows `blocks-unheld` with `pursuing` true, not `no-other-machine`. The node cannot tell a machine that has yet to start the strand from one that never will.
- **A machine whose build has no `block-holdings` protocol** is named as `machine-unreachable`, though it may be connected.
- **A node with no storage configured cannot be asked**, and cannot ask about blocks that have no name. An action with reason `blocks-unnamed` stays short of `held` there, although `pursuing` is true.
- **A forked write reads as `held`.** When two machines of a cadre take a block to the same revision with different content while apart ([Writes made while alone](control-convergence.md#writes-made-while-alone)), each counts the other as holding its write, although it does not. Optimystic's announcement and the question to the other machines both compare revision numbers only (ticket `bug-a-forked-write-reads-as-held`).
- **An extension write made just before the device dies can be missed.** Its id is saved in the record a moment after the queue acknowledges it. If the device dies in that moment, the records do not show the write until the extension is opened again. The write itself is safe in the journal.
- **An unacknowledged failure is not kept for good.** The queue remembers one for 7 days. If the extension is opened after a restart later than that, `write-failed` goes although the app never acknowledged it.
- **A removed machine's copies still count.** `held` says another machine took the blocks, not that one has them today, so removing the cadre's only other machine leaves `control-writes` at `held` until the next write.
- **The catalog of the control schema, or of an extension's, is not counted.** Its commits are not reported, and every machine of the cadre writes the same catalog from the schema it ships with.
- **An app's own commits on a strand are not actions.** There are too many of them for a stored record each. `strand:commit-durability` and `strand:commit-held` cover each commit ([A commit's durability](../strands/writes.md#a-commits-durability)), and the offline queue already stores the ones that have not been sent.
- **Past the block limits, an action's progress is given up** rather than counted in part, because a partial list would report `held` too early. A device that writes for a long time with no other machine to hold anything can get there.
- **A standing record does not end for that, so past the limit it stays at `local`** with reason `too-many-blocks` until the other machines hold [the whole control database](#blocks-that-have-no-name). The count it shows then includes the blocks it no longer follows, and can count a rewritten block twice.
- **A device that keeps the records in memory** forgets at a restart what it was waiting for. The standing records then start again at `held`, whether or not another machine took the earlier writes, so an app that shows "safe to close" needs a durable store.
