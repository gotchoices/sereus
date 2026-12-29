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

   I compared the code before and after with 4,096 registered voters, 2,048 of them voting, one run each on one laptop. The officers' processor time fell from 153 s to 57 s, but the median wait only went from 2.8 s to 2.7 s. At that size, voters weren't waiting for those checks. The growth I published came at 8,192 registered voters.

   I also found a separate delay. A pool formed only once voters stopped arriving, so in a steady stream nobody's vote went out until the last voter had come. With 128 voters arriving over a minute, the median wait was 35.8 s. [A change still under review](https://github.com/risavkarna/vt/pull/4) brings it down to 4.8 s, in one run each on one laptop. It has a cost: voters who arrive slowly now pool in groups of three or four, and a small pool hides a vote less well.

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
