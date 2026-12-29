# Response to "Risav's `vt` and what it means for our stack"

Risav Karna, 2026-12-29. This answers the questions in [`scoped-coordination.md`](scoped-coordination.md) and comments on its plan. "I" and "my code" below mean me and [`vt`](https://github.com/risavkarna/vt).

Thank you for the careful reading. I agree with the narrow version you propose: set tables, checks on arrival, receipts and seals. Your review and our followups also led us to find [a few bugs in the code](https://github.com/risavkarna/vt/pull/1).

## Answers to the questions

1. **What does dropping agreement save on its own?** I hadn't isolated it, so I ran the test on four Optimystic 1.32 nodes, with the same rows, signatures, links and number of copies each time. These are average times for one write at a 150 ms round trip:

   | How the row is written | 1 writer | 4 writers |
   | --- | --- | --- |
   | Storage receipts, no agreement | 315 ms | 331 ms |
   | Two bare rounds of agreement, written for the test | 627 ms | 638 ms |
   | Optimystic, one log per writer | 1,000 ms | 1,168 ms |
   | Optimystic, one shared log | 999 ms | 2,274 ms |

   Agreement alone doubles a write. Optimystic's commit adds slightly more than that again, and you could shrink that part without giving up agreement. Contention costs extra on top, and more with every writer. I simulated the delay on one machine and kept storage in memory, so please repeat the test on 1.36.

   Two things affect the first two rows. Each exchange opened a new stream, which costs an extra round trip, so streams kept open would roughly halve both. And there the receiving nodes check each row's signature, while in the Optimystic rows only the writer does. The [full results and the script](https://github.com/risavkarna/vt/blob/main/apps/vt/docs/review/2026-12-28-agreement-cost.md) are in `vt`.

2. **Which machines hold a vote at "sent"?** In the code you read, only the voter's own was guaranteed to. Now "sent" means an officer has confirmed holding the vote, and "counted" is reported separately. The [waiting times I published](https://risav.dev/vt#how-long-a-voter-waits-to-vote-18-and-19-december-2026) used the older, weaker meaning of "sent".

3. **Can voters spot a withheld block?** `vt` doesn't do this yet, but the records it keeps are enough to prove it. Nobody can settle whether a block is missing, because it may still arrive. Anyone can check whether a signed list leaves it out. The proof is made of:
   - the officer's seal, which lists the blocks it counted;
   - the block, with every voter's consent;
   - enough witness stamps from before the close;
   - the listed blocks, showing that none of its voters was already counted.

   Nothing that arrives later can undo that proof, so it merges like any other row. I tried it on `vt` records in 300 random arrival orders. It identified the officer who left a block out every time, and never made a claim that was wrong or had to be withdrawn.

   If an officer never acknowledges a block, there is no such proof. To cover that case, a voter needs receipts from enough officers that at least one honest officer both holds the block and signs the seal.

4. **What happens to a valid vote that arrives after the seal?** It no longer changes the result. A block needs enough witness stamps from before the close, and once the seal is signed only the listed blocks count. I had described [that witness rule](https://risav.dev/vt#witnessed-time-on-vote-blocks-16-to-21-december-2026), but my code still fell back to the writer's own time. A vote sent in time but witnessed late does not count, and the voter sees "sent" without "counted".

5. **How is a removal ordered against concurrent rows?** I had this wrong in `vt`: two machines could disagree depending on which record came first. Now a record from any device that was ever valid is admitted. What counts is decided from the whole log and fixed by the seal.

   Your sealed membership epochs are close to something I have been writing about. A signed, dated revocation list [is itself a seal](https://risav.dev/prelude#a-picture-the-camera-never-took), and a check against it is valid as of that list. Revocation needs coordination, and [key epochs are one candidate](https://risav.dev/papers#open-research-questions) for making it monotone again. I have [still to work out](https://risav.dev/feedback#what-comes-next) propagation delay, behaviour under partitions, and what to do when a revocation hasn't arrived.

   I would order epochs as a poset instead of numbering them. An epoch is the set of membership records it was made from, and epoch X comes after epoch Y when X contains Y. Your [ticket on numbered epochs](../tickets/backlog/feat-membership-judged-at-a-numbered-epoch.md) asks that two managers who change the membership at once give one next epoch, so they have to agree. In a poset both epochs stand, neither containing the other, and the next change names both and contains them. "Was the author a member?" is asked as of the epoch the row names, and later rows can't change that answer.

   Set tables and interest sets fit the same order. One copy of a set table is ahead of another only if it contains it, and a machine can serve any peer whose interest set its own contains. Merging two copies gives the smallest set that contains both.

   The order doesn't replace two things. Containment never shows that a set is complete, so rows that a removed member signs under an old epoch still need a seal. And a group that shares one encryption key still needs a single next key, which takes agreement.

   So far I have built this order only for snapshots of a log, not for epochs or interest sets. `vt` has no epochs: it seals the list of removals once, with the result. I would like to compare your design with this.

6. **Would I use per-writer Optimystic logs?** Yes. In the test above they removed the contention: four writers got about 3.5 times as many rows per second through as they did on one shared log. Numbered logs would also show gaps, which mine can't.

7. **Why does voting slow down?** I have found waste, but I can't yet say it caused the growth you ask about. To check one vote, an officer's machine read its whole log, and went through every registered device. Both checks [now use an index](https://github.com/risavkarna/vt/pull/3).

   I compared the code before and after with 8,192 registered voters, 5,120 of them voting, one run each on one laptop. The officers' processor time fell from 791 s to 215 s. The median wait went from 3.1 s to 2.8 s, and the longest from 6.1 s to 4.4 s. The wait still grows as votes are cast: with the fix, the median was 2.7 s around the thousandth vote and 3.0 s over the last thousand. Without it, the same growth was from 2.9 s to 3.4 s. So those checks explain at most part of the growth, and I haven't found the rest.

   I also couldn't reproduce the 4.6 s I published. Even the code before this fix, which was newer than the version I published, had a median of 3.1 s.

   I also found a separate delay. A pool formed only once voters stopped arriving, so in a steady stream nobody's vote went out until the last voter had come. With 128 voters arriving over a minute, the median wait was 35.8 s. [A change now in `vt`](https://github.com/risavkarna/vt/pull/4) brings it down to 4.8 s, in one run each on one laptop. It has a cost: voters who arrive slowly now pool in groups of three or four, and a small pool hides a vote less well.

## Remarks on the other sections

These follow the headings of [`scoped-coordination.md`](scoped-coordination.md). Where I say nothing about a section, I agree with it.

### Short answer

I agree with all six points. The second is the one I would underline: the gain comes from giving up a single agreed order, and insert-only storage alone does not bring it. The test in answer 1 now shows this directly, since both kinds of Optimystic log in it are insert-only and still pay for agreement.

### The idea in database terms

- **Validity needs one more condition.** A row that carries its own proof can be checked anywhere, but some of its proof often sits in another row, such as the author's membership. The receiver then has three answers: valid, invalid, or waiting for a row it doesn't hold. If "waiting" is treated as "invalid", two machines disagree because of arrival order. I made that mistake in `vt` with device removals.
- **`having count(*) >= 3` stays true only if the three rows can't be withdrawn.** A quorum of signatures qualifies if signatures have no revocation, or if the revocations that count are fixed by a seal.
- **The seal in the officer example needs signatures, not a consensus round.** In `vt`, each officer signs the list it counted, and the list holds once enough officers have signed the same one. Two different lists with enough signatures each are reported as a conflict, and neither is used. The cost is that officers who hold different rows must exchange them before they can sign alike.

### Decoding my vocabulary

The table is fair, and I would use it myself. I would change two entries. Door validation gives the three answers above, so it is more than running the constraints again. A witness quorum bounds when a row existed. It says nothing about whether other rows are missing.

### What my measurements show

- **The mixed causes are a fair criticism.** The agreement test separates one of them. Your other rows are improvements any design can have, and I would take them first too.
- **Please don't quote the "five months" line.** I agree with your reading of it.
- **The bridge does not test Optimystic's consensus.** That is right. The agreement test does, but only for single rows and on version 1.32, not for a whole election.
- **One correction, on a voter who submits from two devices.** What you describe is VoteTorrent's CLI, where a pool refuses both votes, and my post could have made that clearer. `vt` counts the voter's first block, leaves out the later one, and lists the voter as disputed.
- **On the weaker acknowledgement, your inference was right** for the version you read. Answer 2 describes what "sent" means now.
- **On officers who withhold rows,** a join's count and digest come from the officer, so they catch loss and not dishonesty, as you say. Answer 3 covers what can be proved afterwards.

### Isn't this just a transaction log?

I like the comparison with numbered checks and signed receipts. The numbered checks do have something the receipts lack: a missing number shows. A set of rows gets that only from a seal, or from each writer numbering its own rows.

"A subset, perhaps one nobody else ever had" is the right warning. It is less severe when every row waits for the rows it names. A machine then never shows a row without its parents, though it may still lack unrelated rows.

### Queryability and currency

- **Say which rows an answer was computed from.** "Count so far" is easier to use if the result names its set. A digest shows two machines whether they counted the same rows. Comparing the row ids shows whether one of them is only behind.
- **Refusal at write time is the loss users will notice.** I would keep agreement for a name someone is waiting to claim. For a duplicate that can be sorted out later, store both claims and let a view choose, as you suggest under "What the schema must declare".
- **Last-writer-wins merges safely but loses data quietly.** Both machines converge, and one person's edit disappears without anyone being told. I would keep the replaced value as a row, [as a correction](https://risav.dev/pens#corrections-as-new-entries), so that it can be shown.

### What your stack already has

**The missing receiver check is the most urgent item in the document.** If only the writer checks constraints, one faulty or dishonest writer can store a row that breaks them, whatever the storage model. Set tables make this worse, because no agreement round is left in which another machine might object. I would settle it before building anything on sets.

For `chat-simple.Message`, a participant who leaves can be recorded as a new row, with the original kept. The parent then never disappears, and the foreign key is safe.

### Requesting and detecting set tables

I agree that the tag should only request and the schema should prove, that the choice is fixed at creation, and that detection should suggest and never switch silently. The four detection rules are close to [the classifier I sketched](https://risav.dev/db#where-sql-needs-a-signer), and your fourth is one I had not stated clearly: a table is unsafe if some other rule relies on a row being absent from it. I would add three conditions:

- **Every check gives the same answer on every machine at any time.** No clock, random value or local setting. Your note about the five-minute check in the chat schemas is this rule, and it belongs in the list.
- **The receiver can check the key.** A generated id can't collide by accident, but a dishonest author can sign two different rows with one id, and each machine keeps whichever came first. Your risk list has the answer, which is to derive the id from the content. I would make it part of the test.
- **A unit of several rows names its parts.** You say a transaction travels as one unit. In `vt` a block and its consents travel separately, and some blocks arrived without all their consents. Unless the unit is sent as one row, the receiver needs a list of what belongs to it.

Rows that wait for a parent also need a limit for each sender, and a rule for when the space is full. Otherwise a stranger can fill it with rows whose parents never come.

### Per-writer logs

This is the prototype I would build too, and the agreement test ran it: one `Diary` for each writer, with Optimystic unchanged. I have one warning about the compact seal. "Officer A through revision 212" is enough only while agreement stops a writer from having two different revisions 212. Once receipts replace votes, a dishonest writer can show different logs to different readers. Each entry should then include the hash of the one before it, and the seal should name the hash as well as the number.

### What gain to expect

Your estimate of one or two round trips for receipts matches the test: about two at a 150 ms round trip, of which one opens the stream. At 300 ms, one writer took 612 ms with receipts and 1,884 ms with Optimystic 1.32 and four nodes. Your 1.36 figure for four parties at 300 ms is 2.3 s. The two setups differ, so I would not subtract one from the other.

### What the schema must declare

This is the section I would build from. "This machine has received a signed vote from V" is the right meaning for the table, and it is the reason `vt` now reports "sent" and "counted" separately.

Two points on the example:

- **`Counted` should stay empty until the contents match the seal.** `SealedBallot` arrives row by row, so a machine that holds the seal and half the list would show a low count as if it were final. The view needs the digest check you left out.
- **`Late` has a meaning only once there is a seal.** Before that, every received row is simply not counted yet.

I agree that a rule which may be broken for a while should not be declared as a constraint. Putting the key on the view that resolves the claims is cleaner than what I did.

### Risks

I would keep every item on the list. Three of them happened to me: the writer's own time decided whether a vote counted, a result could change after it was sealed, and "saved" meant only the voter's own machine. `vt` has no answer yet to growth. It never removes a record.

### Order of work

I would move step 4, receiver validation, ahead of step 3. It helps every table you have, and the per-writer prototype means more once the receiver checks what it stores. For step 2, the [test script](https://github.com/risavkarna/vt/blob/main/apps/vt/docs/review/2026-12-28-agreement-cost.md) already covers one, two and four writers on a delayed link, and could be the start of `debt-concurrent-writer-cost-is-unmeasured`.

### Sources

You note that you did not check the Lean proofs in the papers. `vt` has Lean models of its own, which you can check from its repository with `npm run vt:lean`. They prove things about the models, and the tests connect those to the code.

## Fair delivery

My convergence result [assumes fair delivery](https://risav.dev/vt#door-validation-seals-and-the-bisimulation-contract): every record waiting for a machine is collected at least once while it waits. Records can arrive late, twice or in any order, as long as none is lost. For set tables, that has consequences.

You have to build the fairness yourself. The sender keeps offering a row until the receiver has saved it, and a row waiting for its parent must be saved too, before the receipt goes out. Mine waited in memory and a restart lost it, which was one of those bugs. A withholding officer also breaks the assumption, so rows need a second path, through another officer or an auditor.

Even fair delivery only helps rows that can't conflict. If a check depends on something being absent, two fair schedules can end differently, as the removals in question 5 did. This is [the line the CALM theorem draws](https://risav.dev/databases#a-ship-as-a-closed-system). Nor does fair delivery tell you when the set is complete. For that you need [a closing seal](https://risav.dev/pens#seals-witnesses-and-apologies).

## Secrecy inside a pool

If you use `vt` as a reference, please use the version from after [this fix](https://github.com/risavkarna/vt/pull/3). The member who assembles a block used to hand the others every sealed vote with the voter's name beside it. The shares released for the count open every sealed vote, so any member could then read the others' votes by name. That was my mistake. VoteTorrent's `formPoolBlock` sorts the votes and the voters separately before it sends them, and `vt` now does the same.

Sealed votes in `vt` were also as long as the answers inside them, which gave the answer away before the count. They are now all filled to one length per ballot.

## Suggestions for the plan

I wouldn't stop at [step 3](scoped-coordination.md#recommended-order-of-work) if contention turns out to be small. Per-writer logs still pay for agreement on every write. With four writers in the test, replacing agreement with storage receipts gave another 3.7 times the throughput on top of what separate logs gained. Even a single writer was about three times faster with receipts.

I also have a correction on duplicate voters. When a voter appeared in two blocks, my tally counted the first and dropped the whole second block, including the other voters in it. It still drops that block, but its other voters now pool again while voting is open.
