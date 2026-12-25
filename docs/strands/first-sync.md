# A joining machine's first sync

Why a machine that has just joined a strand may not write to it until it has received the strand's tables from a member, what the node does while it waits, what an app sees, and what the rule does not cover. For app developers whose first write follows a join and for maintainers of the first-sync gate.

Related: [Inviting and joining](formation.md) · [strands: model and lifecycle](lifecycle.md) · [closed-strand membership](membership.md) · [writing to a strand](writes.md) · [the cadre node](../cadre/node.md) · [cadre-core API guide](../api.md)

**Invariant: a machine that has never held this strand's `Strand.Header` row, and has not read every `Strand` and `App` table once, must not commit to the strand.**

## Why

A machine that stores blocks and has no strand peer connected is the whole cluster for every block, so a write to a table it does not hold creates that table's collection, as a founder's does. When the joiner then connects, two independently created histories share one collection id. Optimystic keeps one or never reconciles them, and the joiner's rows are lost although each write reported success.

Optimystic cannot tell a founder from a joiner, but a cadre-core launch knows whether it is founding. The founder writes the `Header`; every other machine can only receive it from a peer, so "no local Header" means "never synced". The `Header` alone is not enough, because it is one collection and reaches a joiner ahead of the others. The rule covers the membership tables too, since the node itself writes membership rows as soon as the database is available.

## What the node does

The first-sync gate (`strand-first-sync-gate.ts`) enforces the rule on every launch that is not founding.

- **The database is withheld.** The strand's network node starts, but `StrandInstance.database` stays unset and the instance reports status `'syncing'`. The node reads one row from every `Strand` and `App` table, and repeats the probe whenever data arrives in the strand's store.
- **A serving machine pushes its blocks, and that is what keeps the probe cheap.** A probe read of a table the joiner does not hold costs a cluster consult over the link it joined on; a joiner holding the blocks pays almost nothing, for the probe or for building its database. A machine already in the strand offers its whole store on contact ([Catching up a new machine](../cadre/control-replication.md#catching-up-a-new-machine)) — on a closed strand once the joiner's admission proof is placed, since that proof travels on the connection prompting the offer.
- **The database is published when every read has settled.** The status becomes `'active'` and the node emits `strand:writable`. An empty table counts as settled; a read that fails counts as "not yet".
- **A machine that already holds the tables is not gated.** A founder, and normally a restart or a wake from hibernation, passes the first probe, so a machine that has synced before keeps writing while offline. A machine that left soon after its first sync can hold less than it read, and is gated again.
- **The founder supplies every table**, including the ones its founding transaction does not write ([Empty collections for every other table](membership.md#empty-collections-for-every-other-table)). A joiner's first write to a table then appends to the founder's collection.
- **An unreachable seed defers the database, not the launch.** Optimystic will not rule a block absent while any configured seed peer is unanswered, so a joiner in that state cannot build its database. The launch stays up as `'syncing'` and the database phase alone is retried ([A launch with nobody to answer waits](lifecycle.md#a-launch-with-nobody-to-answer-waits)).
- **A machine that holds no strand blocks is not gated.** It is in no cluster, so a write with no serving machine reachable fails instead of creating a collection; there is no fork to prevent. Gating it would also be wrong in itself: its probe reads are remote reads, and a withheld database keeps the app from queuing. Its database is published as soon as it opens ([A node that holds no strand blocks](../cadre/node.md#a-node-that-holds-no-strand-blocks)).
- **A closed-strand joiner is withheld a second time, for its own seat.** Once synced, a machine still holding a membership invitation for the strand keeps the database until its membership loop has decided the party's seat, so the redemption is not competing with the app's first transaction for the strand's single database connection ([How the runtime completes a join](membership.md#how-the-runtime-completes-a-join)). The instance reports `'syncing'` throughout, as it does for the sync itself.

## What the app sees

- **`addStrand` resolves once the strand is writable,** so an app can write as soon as the call returns. The wait is bounded by `CadreNodeConfig.strandFirstSync.timeoutMs`, 6 minutes by default. On a machine that holds no strand blocks it resolves as soon as the database is open, which does not mean a member has been reached: the first read or write fails, retryably, until a serving machine is reachable. With none reachable at launch the database does not open at all and the call waits ([A launch with nobody to answer waits](lifecycle.md#a-launch-with-nobody-to-answer-waits)).
- **On timeout it rejects with `StrandAwaitingFirstSyncError`, and the launch stays up.** Calling `addStrand` again, awaiting `CadreNode.whenStrandWritable(strandId)`, or listening for `strand:writable` continues the wait, whichever wait it was. The error's `phase` says which one ran out ([Which of the three waits a strand is in](#which-of-the-three-waits-a-strand-is-in)). One budget covers all three, so on a congested link the sync and the seat together run to about it and can exceed it ([A joiner waits for its seat](membership.md#limits-and-accepted-tradeoffs)): a joiner there should wait on `strand:writable` rather than read the rejection as a fault.
- **A closed strand this party has no seat in rejects with `StrandSeatUnobtainableError`, and keeps rejecting.** The membership loop decides the seat before the database is handed over, and when it finds no seat it can obtain without somebody else acting ([How the runtime completes a join](membership.md#how-the-runtime-completes-a-join)), `addStrand` and `whenStrandWritable` reject with that error instead of resolving a strand every write to which the other members refuse. The strand stays launched and readable. `reason` names which remedy applies, and unlike the first-sync rejection, calling again does not answer it — the remedy has to land first.
- **`strand:seat-unobtainable` is emitted in place of `strand:writable`** for such a strand, carrying the same `reason`. `strand:writable` keeps its meaning — this machine may write — so an app waiting for a closed strand to open listens for both: for the reasons somebody else can clear, a later pass seats the party and `strand:writable` fires then. One event per distinct answer, since the loop re-decides at its poll interval for as long as it runs.
- **`addStrand({ …, awaitFirstSync: false })` returns the `'syncing'` instance at once,** for a caller that connects its own peers first.
- **The gate cannot be disabled.** A machine whose store already holds the tables is never gated, so the gate blocks nothing that would work without it.

### Which of the three waits a strand is in

A launched strand whose database the app does not hold is waiting on one of three things, each with its own remedy. `strand:syncing` fires on entry to each — once per entry, not once per retry of it — and `StrandAwaitingFirstSyncError.phase` carries the one a wait ran out in. The stream ends at `strand:writable` or `strand:seat-unobtainable`, and begins again if a hibernation wake's rebuild is withheld. The first event can arrive before `strand:started`, because a launch enters its first wait during bring-up.

| `phase` | What is being waited for | What ends it |
| --- | --- | --- |
| `awaiting-member` | No machine that can answer for the strand's blocks has been reachable, so the database could not be built at all ([A launch with nobody to answer waits](lifecycle.md#a-launch-with-nobody-to-answer-waits)). | A machine that can answer coming online. The database build is retried every 5 seconds meanwhile, for as long as the strand runs. |
| `first-sync` | The database exists, and is withheld until this machine has read every `Strand` and `App` table once — the rule this document is about. | Time, over a reachable member. |
| `seat` | The strand has synced, and the database is withheld until the membership loop decides this party's seat ([How the runtime completes a join](membership.md#how-the-runtime-completes-a-join)). | Somebody admitting this party. `strand:seat-unobtainable` fires instead when no pass of the loop can. |

A strand already writable when `strand:started` reports it emits no `strand:syncing` at all: a machine whose store already holds the strand's tables, or — when its launch reached a machine that could answer for the blocks it needed — a founder or a machine that holds no strand blocks. Reaching none is what `awaiting-member` is, and those last two wait in it like any joiner.

## What a join costs as the strand grows

Both kinds of joiner receive more the more members a strand has, and mostly for one reason: they receive the strand's change history, which is larger than its rows. Every table is stored as one collection, plus one for each index and each `unique` column. Each collection keeps a log of every write ever made to it, and Optimystic does not yet summarize or trim that log. A new member writes to every membership table, so each one lengthens those logs, and the tables the app writes grow theirs in the same way.

- **A machine that stores blocks receives the whole store,** rows and history of every table, whether its app reads the table or not. It receives part of that twice. While the push is on its way, the first-sync check is already reading every table, and it fetches the blocks it lacks itself. The slower the push, the larger the overlap: when the two machines keep their stores in files, most of the store can arrive twice (ticket `debt-a-joining-machine-downloads-most-of-the-store-twice`).
- **A machine that holds no strand blocks is pushed nothing, but its reads grow as well.** The first read of a collection fetches its whole log, even when the query wants one row. Joining a closed strand reads the membership tables whole, because the membership loop and the [admission check](admission.md) both need them. App tables cost the same on first use, so an app that opens few tables saves the rest.
- **What such a machine sends grows faster than what it receives.** A read of a collection already opened names the commits the reader knows of, so a longer history makes more requests and makes each one larger.
- **It also keeps nothing between reads of the schema catalog,** and fetches it again several times during a join. That cost does not depend on the strand's size, and in a small strand it outweighs what this kind of joiner saves.

So `strandCohortMember: false` does not make a join cheap, and both kinds of join grow with the strand. In a strand of a few members the machine that holds no blocks receives as much as the other kind or more. In a larger strand it downloads less, and the saving is large only against a machine that receives the store twice. Against one that receives it once, the saving is small and the extra it sends uses it up, sooner still if its app reads large tables. The reasons to choose the role hold at every size: the machine keeps no copy, and it is never on the path of another machine's commit ([A node that holds no strand blocks](../cadre/node.md#a-node-that-holds-no-strand-blocks)).

## What the gate does not cover

- **A table added by a later app schema version has no collection until its first write.** Every member applies the app schema itself and none is privileged to create the table. Two machines that each write to it before reading the other's rows create two histories, with the same silent loss. The founder's empty-collection step cannot be extended to upgrades: a member that upgrades while cut off would commit an empty collection beside one another member had already written (ticket `feat-strand-tables-added-by-a-later-schema-get-their-collection`).
- **The schema catalog is written before any sync.** That is safe only because every machine derives identical catalog content from the same schema text.
- **Writable does not mean connected.** Once past the gate, a machine with no strand peer connected commits alone and reports success, because a machine that has synced must be able to write offline ([A commit's durability](writes.md#a-commits-durability)).

## Limits and accepted tradeoffs

- **The first-sync gate cannot tell "no peer" from "slow peer".** It judges only what the local store holds, so an `addStrand` timeout can mean either.
- **The pushed blocks and the probe race each other.** Nothing makes the probe wait for the push, so on a slow link the probe reads tables whose blocks are still crossing and pays a cluster consult for each, where a machine that already holds them pays almost nothing. Closing the gap means either ordering the two — which makes the gate wait on a push that may never land — or probing concurrently. Neither is decided (ticket `debt-a-joining-machine-downloads-most-of-the-store-twice`).
- **A machine that stores blocks may still read from another member.** Optimystic distrusts a machine's own copy when the network looks less than half its largest size so far, and its first estimate of that size, made on connecting, can be several times too large. The joiner's reads then cross the network although it holds the blocks. The fix is upstream (`report-first-size-guess-sends-a-machines-reads-elsewhere`).
