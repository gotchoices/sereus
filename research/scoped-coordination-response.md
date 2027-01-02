# Response to "Risav's `vt` and what it means for our stack"

Risav Karna, 2026-12-29. This answers the questions in [`scoped-coordination.md`](scoped-coordination.md) and comments on its plan. "I" and "my code" below mean me and [`vt`](https://github.com/risavkarna/vt).

Thank you for the careful reading. I agree with the narrow version you propose: set tables, checks on arrival, receipts and seals. Your review has already shaped several changes in `vt`, so please read the version of 29 December or later beside this.

## Answers to the questions

1. **What does dropping agreement save on its own?** I hadn't isolated it, so I ran the test on four Optimystic 1.32 nodes, with the same rows, signatures, links and number of copies each time. These are average times for one write at a 150 ms round trip:

   | How the row is written | 1 writer | 4 writers |
   | --- | --- | --- |
   | Storage receipts, no agreement | 315 ms | 331 ms |
   | Two bare rounds of agreement, written for the test | 627 ms | 638 ms |
   | Optimystic, one log per writer | 1,000 ms | 1,168 ms |
   | Optimystic, one shared log | 999 ms | 2,274 ms |

   Agreement alone doubles the time of a write. Optimystic's commit adds slightly more than that again, and you could shrink that part without giving up agreement. Contention adds more with every writer. I simulated the delay on one machine and kept storage in memory, so please repeat the test on 1.36.

   In the receipts and bare-rounds tests, each exchange opened a new stream, which costs an extra round trip, so streams kept open would roughly halve both times. The receiving nodes also check each row's signature there, while in the Optimystic tests only the writer does. The [full results and the script](https://github.com/risavkarna/vt/blob/main/apps/vt/docs/review/2026-12-28-agreement-cost.md) are in `vt`.

2. **Which machines hold a vote at "sent"?** "Sent" now means that an officer has confirmed holding the vote, as well as the voter's own machine. "Counted" is reported separately. The [waiting times I published](https://risav.dev/vt#how-long-a-voter-waits-to-vote-18-and-19-december-2026) used an earlier, looser meaning of "sent". The [later run](https://risav.dev/vt#the-voting-run-repeated-on-newer-code-29-december-2026) uses this one.

3. **Can voters spot a withheld block?** `vt` doesn't do this yet, but the records it keeps are sufficient to prove it. That a block is missing cannot be decided from local state, because the block may still arrive. That a signed list omits a block can be checked by any party that holds the relevant records. The proof consists of:
   - the officer's seal, which lists the blocks it counted;
   - the block, with every voter's consent;
   - enough witness stamps from before the close;
   - the listed blocks, showing that its voters were not already counted.

   The proof is monotone: it remains valid as further records arrive, so it merges like any other row. I tested it on `vt` records in 300 random arrival orders. In all 300 it identified the officer who left the block out, with no false or retracted claims.

   If an officer has not acknowledged a block, this proof is not available. To cover that case, a voter needs receipts from enough officers that at least one honest officer both holds the block and signs the seal.

4. **What happens to a valid vote that arrives after the seal?** It doesn't change the result. A block needs enough witness stamps from before the close, and once the seal is signed only the listed blocks count. This is [the witness rule](https://risav.dev/vt#witnessed-time-on-vote-blocks-16-to-21-december-2026) from my post, and the writer's own time plays no part in it. A vote sent in time but witnessed late does not count, and the voter sees "sent" without "counted".

5. **How is a removal ordered against concurrent rows?** Arrival order must not matter, so `vt` admits a record from any device that was ever valid. What counts is decided from the whole log and fixed by the seal.

   Your sealed membership epochs are close to something I have been writing about. A signed, dated revocation list [is itself a seal](https://risav.dev/prelude#a-picture-the-camera-never-took), and a check against it is valid as of that list. Revocation needs coordination, and [key epochs are one candidate](https://risav.dev/papers#open-research-questions) for making it monotone again. I have [still to work out](https://risav.dev/feedback#what-comes-next) propagation delay, behaviour under partitions, and what to do when a revocation hasn't arrived.

   I would order epochs as a poset instead of numbering them. An epoch is the set of membership records it was made from, and epoch X comes after epoch Y when X contains Y. Your [ticket on numbered epochs](../tickets/backlog/feat-membership-judged-at-a-numbered-epoch.md) asks that two managers who change the membership at once give one next epoch, so they have to agree. In a poset both epochs stand, neither containing the other, and the next change names both and contains them. "Was the author a member?" is asked as of the epoch the row names, and later rows can't change that answer.

   Set tables and interest sets fit the same order. One copy of a set table is ahead of another only if it contains it, and a machine can serve any peer whose interest set its own contains. Merging two copies gives the smallest set that contains both.

   Containment does not establish that a set is complete, so rows that a removed member signs under an old epoch still need a seal. A group that shares one encryption key still needs a single next key, which takes agreement.

   So far I have built this order only for snapshots of a log, not for epochs or interest sets. `vt` has no epochs: it seals the list of removals once, with the result. I would like to compare your design with this.

6. **Would I use per-writer Optimystic logs?** Yes. In the test above they removed the contention: four writers got about 3.5 times as many rows per second through as they did on one shared log. Numbered logs would also show gaps, which mine can't.

7. **Why does voting slow down?** I can't fully explain it yet. I ran the test again with 8,192 registered voters, 5,120 of them voting, on two versions of the code. The later one checks each vote through an index:

   | | Earlier version | Later version |
   | --- | --- | --- |
   | Median wait | 3.1 s | 2.8 s |
   | Longest wait | 6.1 s | 4.4 s |
   | Median, votes 513 to 1,024 | 2.9 s | 2.7 s |
   | Median, votes 4,097 to 5,120 | 3.4 s | 3.0 s |
   | Officers' processor time | 791 s | 215 s |

   This is one run each. The two ran at the same time on one laptop, each on three of its cores, while the run I published had the laptop to itself. The later version also has the pool change below, so the gain isn't the index's alone.

   The wait still grows as votes are cast, by less than before, and I haven't found what the rest comes from. I also couldn't reproduce the 4.6 s I published. The earlier version here is newer than the published one, and its median was 3.1 s. The [figures and commands](https://github.com/risavkarna/vt/blob/main/apps/vt/docs/review/2026-12-29-voting-wait.md) are in `vt`.

   Pools also [form while voters keep arriving](https://github.com/risavkarna/vt/pull/4). With 128 voters arriving over a minute, the median wait was 4.8 s, in one run. When voters arrive slowly, the pools are smaller, with three or four voters.

## Remarks on the other sections

These follow the headings of [`scoped-coordination.md`](scoped-coordination.md). I agree with the sections I don't mention.

### Short answer

I agree with your summary, above all that the gain comes from giving up a single agreed order. Insert-only storage alone does not bring it. The test in answer 1 shows this, since both kinds of Optimystic log in it are insert-only and still pay for agreement.

### The idea in database terms

A row that carries its own proof can be checked anywhere, but some of its proof often sits in another row, such as the author's membership. The receiver then finds it valid, finds it invalid, or waits for a row it doesn't hold. If "waiting" is treated as "invalid", two machines can disagree because of arrival order.

`having count(*) >= 3` stays true only if the rows it counted can't be withdrawn. A quorum of signatures qualifies if signatures have no revocation, or if the revocations that count are fixed by a seal.

In the officer example, signatures are enough for the seal, without a consensus round. In `vt`, each officer signs the list it counted, and the list holds once enough officers have signed the same one. Two different lists with enough signatures each are reported as a conflict, and neither is used. Officers who hold different rows must exchange them before they can sign alike.

### Decoding my vocabulary

The table is fair, and I would use it myself. I would add that door validation can hold a row until its parents arrive, as well as run the constraints again. A witness quorum bounds when a row existed, but does not indicate whether other rows are missing.

### What my measurements show

As you say, the bridge does not test Optimystic's consensus. The agreement test does, but only for single rows and on version 1.32.

Where you describe a voter who submits from two devices, the behaviour is that of VoteTorrent's CLI, where a pool refuses both votes. My post now says so. `vt` counts the voter's first block, leaves out the later one, and lists the voter as disputed.

Answer 2 describes what "sent" means now. On officers who withhold rows, a join's count and digest come from the officer, so they catch loss and not dishonesty, as you say. Answer 3 covers what can be proved afterwards.

### Isn't this just a transaction log?

A stale machine may hold "a subset, perhaps one nobody else ever had", as you warn. If every row waits for the rows it names, the machine's view stays closed under parents, though it may still lack unrelated rows.

### Queryability and currency

"Count so far" is easier to use if the result names its set. A digest shows two machines whether they counted the same rows. Comparing the row ids shows whether one of them is only behind.

Of the losses you list, users will notice refusal at write time most. I would keep agreement for a name someone is waiting to claim. For a duplicate that can be sorted out later, store both claims and let a view choose, as you suggest under "What the schema must declare".

Last-writer-wins merges safely, but when two people edit the same value, one edit is discarded without notice to its author. I would keep the replaced value as a row, [as a correction](https://risav.dev/pens#corrections-as-new-entries), so that it can be shown.

### What your stack already has

Set tables depend on receiver validation more than today's tables do, because no agreement round is left in which another machine might object to a row. Each machine has to check what it stores.

For `chat-simple.Message`, a participant who leaves can be recorded as a new row, with the original kept. The parent row then persists, and the foreign key remains valid.

### Requesting and detecting set tables

I agree that the tag should only request and the schema should prove, that the choice is fixed at creation, and that detection should suggest a change without applying it. Your detection rules are close to [the classifier I sketched](https://risav.dev/db#where-sql-needs-a-signer). I had not stated clearly, as you do, that a table is unsafe if some other rule relies on a row being absent from it. I would add these conditions:

- Checks are deterministic functions of the row and the rows it names, so they don't read a clock, a random value or a local setting. Your note about the five-minute check in the chat schemas is an example.
- The receiver can check the key. Accidental collisions between generated ids are negligible, but a dishonest author can sign two different rows with one id, and each machine keeps whichever came first. Your risk list already suggests deriving the id from the content, and I would make that part of the test.
- A unit of several rows names its parts. You say a transaction travels as one unit. In `vt` a block and its consents travel separately. Unless the unit is sent as one row, the receiver needs a list of what belongs to it.

Rows that wait for a parent also need a limit for each sender, and a rule for when the space is full. Otherwise an untrusted sender can exhaust it with rows whose parents do not exist.

### Per-writer logs

I would build this prototype too. The agreement test already ran a small version of it, with one `Diary` for each writer and Optimystic unchanged. In the compact seal, "Officer A through revision 212" is enough only while agreement stops a writer from having two different revisions 212. Once receipts replace votes, a dishonest writer can show different logs to different readers. Each entry should then include the hash of the one before it, and the seal should name the hash as well as the number.

### What gain to expect

Your estimate of one or two round trips for receipts matches the test: about two at a 150 ms round trip, of which one opens the stream. At 300 ms, one writer took 612 ms with receipts and 1,884 ms with Optimystic 1.32 and four nodes. Your 1.36 figure for four parties at 300 ms is 2.3 s. The setups differ, so I would not subtract one from the other.

### What the schema must declare

I would build from this section. "This machine has received a signed vote from V" is the right meaning for the table, and it is the reason `vt` now reports "sent" and "counted" separately.

In the example, `Counted` should stay empty until its contents match the seal. `SealedBallot` arrives row by row, so a machine that holds the seal and half the list would show a low count as if it were final. The view needs a digest check.

`Late` has a meaning only once there is a seal. Before that, every received row is not counted yet.

I agree that a rule which may be broken for a while should not be declared as a constraint. Putting the key on the view that resolves the claims is cleaner than what I did.

### Risks

I would keep every item on the list. In `vt`, witness stamps decide whether a vote was in time, the seal fixes which blocks count, and "sent" and "counted" are separate. Growth remains open in `vt`, which keeps every record.

### Order of work

I would move step 4, receiver validation, ahead of step 3. It helps every table you have, and the per-writer prototype means more once the receiver checks what it stores. For step 2, the [test script](https://github.com/risavkarna/vt/blob/main/apps/vt/docs/review/2026-12-28-agreement-cost.md) already covers one, two and four writers on a delayed link, and could be the start of `debt-concurrent-writer-cost-is-unmeasured`.

### Sources

You note that you did not check the Lean proofs in the papers. `vt` has Lean models of its own, which you can check from its repository with `npm run vt:lean`. They prove things about the models, and the tests connect those to the code.

## Fair delivery

My convergence result [assumes fair delivery](https://risav.dev/vt#door-validation-seals-and-the-bisimulation-contract): every record waiting for a machine is collected at least once while it waits. Records can arrive late, twice or in any order, provided that each one arrives.

Set tables have to build that fairness themselves. The sender keeps offering a row until the receiver has saved it, and a row waiting for its parent must be saved too, before the receipt goes out. `vt` saves waiting rows this way. A withholding officer breaks the assumption, so rows need a second path, through another officer or an auditor.

Even fair delivery only helps rows that can't conflict. If a check depends on something being absent, two fair schedules can end differently, as they can for a removal and a concurrent row. This is [the line the CALM theorem draws](https://risav.dev/databases#a-ship-as-a-closed-system). Nor does fair delivery tell you when the set is complete. For that you need [a closing seal](https://risav.dev/pens#seals-witnesses-and-apologies).

### When fair delivery cannot be assumed

Fair delivery is an assumption about the deployment, and it can fail. A device may stay offline past a mailbox's retention period, a relay may be unreachable, a mailbox may lose data, and a sender may leave before its rows are copied. Convergence then holds only among the machines that received the same rows.

Deletion has a similar effect. A record may have to be erased for legal reasons, such as a right to be forgotten. To a machine that had not received it, an erased record is indistinguishable from one lost in the network. A digest check fails in both cases, and rows that name the record as their parent keep waiting in both.

The cases differ on machines that already hold the record. Union would restore it from any copy that missed the erasure, so the erasure needs a row of its own that names the record's id. For each id, the states can be ordered as absent, present, erased. The merge takes the later state, so the stored state is still a semilattice. For the design, this means:

- The erasure row has to stand in for the erased parent, so that rows waiting on it can proceed.
- A seal should list ids as well as a digest. A reader can then tell an erased row from a missing one, although it can no longer recompute a result that depended on the content.
- The erasure row is subject to the same delivery failures. A signed receipt from each holder shows who has acted on it, but [does not prove that the bytes were destroyed](https://risav.dev/anarchitecture-and-skunkworks#what-we-can-do-about-those-that-do).
- Where copies cannot be reached, [encrypting each person's records under their own key](https://risav.dev/feedback#storage-and-erasure) allows erasure by destroying the key. Whether that, or keeping the id, satisfies a given law is a legal question.

I would state for each table whether its rows can be erased, because a view over erasable rows is not monotone.

## Posets and timelines, in TLA+ terms

Rows that name their parents form a partial order, which is Lamport's [happened-before](https://risav.dev/time-iii#categorical-dual-theories-of-time) restricted to what was written down. Unrelated rows have no order. A timeline is a linear extension of that poset: one sequence that respects the arrows and orders the unrelated rows arbitrarily. Optimystic's log agrees on one linear extension. A set table keeps the poset and leaves the choice open.

TLA+ describes a system by its behaviours, and each behaviour is a single sequence of states. A poset of independent steps therefore appears in TLA+ as all of its linear extensions. An invariant has to hold in all of them, so a property proved for a set table does not depend on arrival order. TLA+ concepts map to a set table as follows:

- A state is the set of rows a machine holds. If rows wait for their parents, this set is closed under parents, so it is a consistent cut of the poset. The cuts, ordered by containment, form a lattice, and the epochs in answer 5 are ordered in the same way. One machine's history is a chain in that lattice.
- Receiving a row again leaves the state unchanged, which makes it a stuttering step. TLA+ specifications allow these, so duplicate delivery needs no separate treatment.
- Forgetting the positions in a numbered log leaves a growing set, and this is a refinement mapping. Under it, a log of the same valid rows refines the set table's specification, and safety properties proved for the set also hold for the log. The converse fails, because a set has no positions to recover.
- The fair delivery above is a fairness condition, used for liveness. Weak fairness on each delivery is enough while the sender can keep offering the row. If the link repeatedly drops and returns, the assumption has to be strong fairness.
- A seal is a signed record that names one cut. Later rows extend the state and leave the named cut unchanged, so a statement about that cut is stable.

I have specified `vt`'s log, count and result seal in [Spock](https://github.com/leostera/spock), a model checker with TLA+'s semantics, and cross-checked the models with TLC. [The specs](https://github.com/risavkarna/vt/tree/main/apps/vt/spec/spock) include a numbered log checked as a refinement of the set table. For your design, I would also specify the set table first and check the per-writer logs as a refinement of it.

## Sets, semilattices and semirings

Rows keyed by id merge by union, which is commutative, associative and idempotent. That makes the possible states a [join-semilattice](https://risav.dev/map-iii-types-of-types-ii#32-set-and-list), and [a merge is a join](https://risav.dev/mathematics-architecture-and-processes#operators-that-commute): the least state that contains both copies. This is the lattice operation, distinct from a SQL join. Order, grouping and repetition of merges do not affect the result. Last-writer-wins is also a join, taking the maximum by timestamp with a fixed rule for ties, which is why it converges while discarding a value.

A query over the rows may or may not respect that join, and this decides where it can run:

| Query | Relation to the merge | Consequence |
| --- | --- | --- |
| Filter or projection to a set | `q(A ∪ B) = q(A) ∪ q(B)` | Can run on each copy, and the results merged |
| SQL join of growing tables | `q(A) ∪ q(B) ⊆ q(A ∪ B)` | Results only grow, but rows from A may match rows from B, so it has to run on the merged rows |
| `not exists`, final count | Neither holds in general | Needs a seal |

Semirings describe what the results carry. In [provenance semirings](https://risav.dev/databases#computing-over-grids-and-tiles), alternative derivations add and rows used together multiply. With booleans, addition is "or", which is idempotent, so partial results from overlapping copies can be combined safely. With counts, addition is not idempotent, so adding the counts of two overlapping copies counts the shared rows twice. A count should therefore be taken after the rows are merged, or kept per writer, merged by maximum and then summed.

This bears on your derived views. A view that handles deletions incrementally needs subtraction, so it works over a ring such as the integers, and its results can shrink as rows arrive. Recording a deletion as a row keeps the stored state a semilattice, but the view over it is still provisional until a seal fixes the rows it reads.

## Relay, mailbox, bridge and MACER

I use the same separation outside `vt`, in the [`@cosys` packages and Rust crates](https://github.com/cosys-work/cosys). Each part has a defined role towards the set of rows, and [the network parts hold no master copy](https://risav.dev/cosyswork#how-the-parts-fit-together).

- [The relay](https://risav.dev/cosyswork#the-relay) introduces two devices and forwards encrypted traffic when they cannot connect directly. It stores no rows, so both devices have to be online. [`prelay`](https://crates.io/crates/prelay) is the server, built on iroh's relay with an access check. [`piroh`](https://crates.io/crates/piroh) is the endpoint in Rust, and [`@cosys/piroh`](https://jsr.io/@cosys/piroh) connects it to `@cosys/peer` in Node, Bun and Deno.
- [The mailbox](https://risav.dev/cosyswork#the-mailbox) covers devices that are not online together. It holds sealed mail that it cannot read and removes it after the receiver has stored the rows. Uncollected mail expires after about 30 days, so fair delivery through it holds only within that period. The server is [`@cosys/mailbox`](https://jsr.io/@cosys/mailbox), and the client is in `@cosys/peer`.
- [The bridge](https://risav.dev/cosyswork#the-bridge) imports records from a system outside the network. Its codec decides to write, wait or refuse, as the check on arrival does for a set table. The bridge signs each row with its own key and names the item it came from, which makes repeated imports idempotent. This is [`@cosys/bridge`](https://jsr.io/@cosys/bridge).
- [MACER](https://risav.dev/cosyswork#macer) describes the records. A metatype gives the domain and its invariants, an archetype fixes how two copies merge, and a concept is a versioned kind of record. An entity is one record, and a relation links entities. The archetype corresponds to your choice of set table or agreement for each table. [`@cosys/macer`](https://jsr.io/@cosys/macer) has the record types, and [`@cosys/meta`](https://jsr.io/@cosys/meta) has the logs, merges, views and seals.

The `cosys-*` crates read the rows after they have been stored. [`cosys-parquet`](https://crates.io/crates/cosys-parquet) scans Parquet files, [`cosys-datafusion-core`](https://crates.io/crates/cosys-datafusion-core) runs SQL or Substrait plans over them, and [`cosys-flight-core`](https://crates.io/crates/cosys-flight-core) serves such queries over Flight SQL. They are derived views in your terms, and take no part in the merge.

## How a pool forms a block

The member who assembles a block sorts the votes and the voters separately before sending them, as VoteTorrent's `formPoolBlock` does. Sealed votes are all filled to one length per ballot.

## Suggestions for the plan

I wouldn't stop at [step 3](scoped-coordination.md#recommended-order-of-work) if contention turns out to be small. Per-writer logs still pay for agreement on every write. With four writers in the test, replacing agreement with storage receipts gave another 3.7 times the throughput on top of what separate logs gained. Even a single writer was about three times faster with receipts.

When a voter appears in two blocks, `vt` counts the first and leaves out the whole second block. The other voters in it pool again while voting is open.
