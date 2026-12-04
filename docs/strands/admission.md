# Closed-strand admission and refusal

A closed strand's machines decide from the strand's own membership rows which peers they will serve. This document covers what gets a peer served, what removing a member does to the connections that party's machines hold, and what a machine says when it refuses a peer. It is for app developers deciding what to tell a user when a strand stops syncing, and for maintainers of the admission code. What the membership rows are and who writes them is [Closed-strand membership](membership.md).

Related: [Closed-strand membership](membership.md) · [Strands: model and lifecycle](lifecycle.md) · [Closed-strand keys and what a joiner keeps](keys.md) · [How a strand's nodes find each other](../network/strand-addressing.md)

## Who the strand's machines will talk to

A closed strand's machines serve only peers they hold a record of. The refusal is on the strand's database protocols, which every read and every transaction travels, so a refused peer can neither read a row nor commit one. Three things get a peer served.

- **A binding**, the ordinary case: a `MemberPeer` row under a live `Member` row is the strand's own statement that the peer id is one of that member's machines.
- **An admission proof**, for a machine with no binding yet. It signs a short statement naming the strand and its own peer id and offers it to each machine it meets, over a protocol reserved for this. A machine that does not accept it is offered the proof again a second later, then on a doubling delay up to a minute. An accepted proof stands for 30 minutes on the machine that took it — time for the binding to replicate.

    *The two keys that can sign one.* The party's own membership key, once that key has a `Member` row, covers a machine not yet bound, or whose binding has not replicated to the peer it dialled. The private key of a membership invitation that can still be redeemed covers the first machine of a joining party, that nobody has bound and nobody yet can. A joiner offers its invitation first: during a join its membership key cannot yet be accepted.

    *What the accepting machine's restart does to it.* The accepted proof is held in that machine's memory alone, so restarting it drops the grant. The drop is noticed rather than waited out: the connection the proof travelled over ends with the process, and the offering machine offers the proof again over the connection that replaces it, rather than at its next sweep.

    *A credential that arrives after the machine started.* A machine holding neither key offers nothing until it holds one, which is the normal shape when a members-only strand is joined on one machine of a party and started on another. The invitation staged when the join's record replicates here, and the party's membership key arriving the same way, each prompt an offer within seconds rather than at the next restart.
- **The launch window.** Until a machine has read its own membership rows once, it holds no evidence about anyone and serves everyone.

Removal outranks all three: a peer in the deny set below is refused whatever it presents.

### What a refusal reports

Every refusal looks like an outage to the rest of the system: a refused stream is a peer that did not answer, so a commit fails for want of approvals exactly as it would if the peer were offline. Three reports separate the cases.

- **In the log of the machine doing the refusing**: the peer it refused and which of the reasons above refused it, and the peers it admits and the peers it denies whenever it rebuilds its view. So one machine's log answers "do you serve my siblings?", which a count of them cannot. An offered proof it cannot place is logged here too — the ordinary state while a joiner's invitation is still replicating to it, and the line that says a stalled join is stuck on this machine.
- **To the app of the machine doing the refusing**, when the refused peer is one that this node's own party names as a machine of this strand ([`strand:refusing-party-machine`](../api.md#closed-strand-membership)). That is the one refusal an app should not report to its user as an outage. Said once per peer per reason, then at most every five minutes while the refusal stands, because a peer that keeps dialling is refused once per request.
- **To the app of the machine being refused**, when one machine has turned its offered proof down, or left it unanswered, until the retries for that machine ran out — up to seven offers in about a minute ([`strand:admission-stalled`](../api.md#closed-strand-membership)). It points the opposite way to the report above: that one is this node refusing somebody else, this one is somebody else not admitting this node. Said once per run of retries, which an accepted proof, a reconnection or the next sweep each start again.

## What removal does to the network

Deleting a member's row does not by itself stop that party's machines from using the connections they hold, so each machine of a closed strand also keeps a **deny set**: every strand peer id bound under a key with no member row, and under no key that has one. Such a binding can only mean the member existed and was removed, because a binding is accepted only when its member row exists and every writer commits the member row first.

- **Remaining machines refuse the removed party's machines.** On top of the refusal every unclaimed peer gets, a machine in the deny set is refused at the connection, dial and relay-reservation layers too, and the connections it already holds are closed.
- **The leftover bindings are the record.** The `Revocation` tombstone keeps only a stamp, so the removed member's bindings are the only replicated record of which machines belonged to it. Removal leaves them, and only a manager can clear one.
- **Each machine acts when the removal reaches it.** A machine that has not yet received the removal keeps serving the removed party, because it denies only on rows it holds: refusing on an incomplete view would cut off a legitimate member for a reason that member can neither see nor fix.
- **The first write after a removal may need a retry.** The remaining machines must first detect that the removed machines are unreachable, and a write made seconds after the removal can fail.
- **The removed party's machines also refuse each other.** Their bindings are orphaned on their own replicas too. A machine never refuses itself, but it refuses its siblings, so an app that keeps a removed strand as a read-only archive has one archive per machine, each as of the moment the removal reached it.
- **A machine removed from its own cadre is refused the same way.** Its party replaces its membership key in the strand, leaving that machine's binding under a key that is no longer a member ([Replacing the party's key](keys.md#replacing-the-partys-key)).
- **A delegate grant does not get around the deny set.** A grant ([Delegate grants](../network/strand-addressing.md#delegate-grants)) admits a connection and a relay slot on the granting party's machine only; every strand node the removed machine reaches still refuses its requests.

An open strand has no member rows, so none of this starts: its machines serve every peer.

## Limits and accepted tradeoffs

- **Nothing bounds how long the [launch window](#who-the-strands-machines-will-talk-to) lasts.** The membership rows live in the strand's database, and building it means reading blocks from the strand's other machines. The window is one per launch or wake and is logged. Ticket `debt-strand-admission-snapshot-survives-a-restart` would close it for a restart.
- **A legitimate machine with no claim the peer it dialled can see is refused** until a sibling's binding for it replicates there or it presents a proof. That turns a replication delay into a connection failure the user sees, which the deny list never did. The [report](#what-a-refusal-reports) is what tells it from an outage.
- **A strand founded before the allowlist may hold a binding for none of its machines.** The `MemberPeer` rows existed before anything served or refused on them, so such a strand could run its whole life with them missing and behave normally. Under the allowlist those machines are served only by their proofs, and the strand cannot write the bindings it is missing until enough of them serve one another, because a binding is an ordinary write and needs a super-majority of its block's cluster to approve ([Binding the party's machines](membership.md#binding-the-partys-machines)).
- **Such a strand repairs itself once its machines can judge one another.** Machines restarted together each refuse the other's proof while neither has read its membership rows, and a refused proof is [offered again](#who-the-strands-machines-will-talk-to) until it places, which it does once the party's member key is in both snapshots. The membership loop then commits the bindings, and the allowlist answers for those machines from then on.

    *Confirming it.* Each machine's log names the peers it admits ([What a refusal reports](#what-a-refusal-reports)), so a machine whose own peer id is in no sibling's admitted set is bound nowhere.
- **A closed strand served by three machines tolerates no silent machine at all.** Its cluster shrinks to the machines that exist, and a super-majority of three is three ([Why a strand's default cluster size is 4 and its minimum 2](../cadre/control-replication.md#why-a-strands-default-cluster-size-is-4-and-its-minimum-2)), so one machine refused or asleep fails every write rather than slowing it.
- **Nothing is checked when a transaction commits.** A peer admitted by the launch window or by a proof can write the app's own tables, not only the membership tables. Narrowing it would need per-collection authorisation inside Optimystic's commit path, which does not exist. Revisit if it appears.
- **A grant is held in memory only.** A machine that accepted a proof and then restarts therefore costs the machine that offered it one further offer, which the replacement connection prompts. An offering machine that cannot re-establish a connection at all waits out its own repeat interval — up to fifteen minutes — before offering the proof again.
- **A member can prove a peer id that is not one of its own machines**, which gets that peer served for 30 minutes. It adds no authority the member lacked — it could write that peer's binding durably instead — and a cap on live grants per key bounds how many at once.
- **Some protocols stay reachable by any peer that can open a connection.** The admission exchange is one by design, since a machine no binding has placed must reach it. The others are Optimystic's change-notification registration, off unless an operator turns it on ([Change notifications](app-schema.md#change-notifications)), and the overlay's own routing; both carry metadata, not rows.
- **Relay reservations are decided on revocation alone**, because one wrongly denied does not recover by itself. A peer with no claim can hold a forwarding slot on a strand node that runs the relay server; what it gets is capacity, not data, since its database requests are still refused.
- **Admission fails open on a read error.** A failed read of the membership tables leaves a machine's previous view in place.
- **Only a node that tracks its own party's machines can attribute a refusal to one.** That list comes from the party's control database and is kept only on a node offering offline mode (`CadreNodeConfig.strandOffline`), so elsewhere a refusal of a sibling is in the log and reaches no app.
- **A refusal of a peer that never belonged reaches the log only.** Deliberate: an app has nothing to do about a stranger, and the party's own machine list is the only thing a machine holds locally that separates the two cases.
- **An offered proof a machine cannot place reaches its log only**, for the same reason and one more: it is the normal state during every join, so an event there would fire on the happy path. The machine being refused is the end that can tell a persistent refusal from a passing one, and it is the end that reports it.
- **A party removed from the strand reports the refusal honestly and repeatedly.** Its machines offer proofs that every remaining machine turns down for good, so each run of retries reports a stall. The node also reports [`strand:rejoin-blocked`](../api.md#closed-strand-membership) when it holds an invitation it cannot redeem, which is the same situation named from the membership side.
