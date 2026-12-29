# Risav's `vt` and what it means for our stack

Analysis dated 2026-12-24. Compares [Risav's post](https://risav.dev/vt), his two papers, his database essays and his [repository](https://github.com/risavkarna/vt) with VoteTorrent's design and with Sereus, Optimystic and Quereus. It draws on documents and source. No benchmark was re-run. Statements marked *inference* are mine and untested.

## Short answer

1. **The idea is sound, and it is not a new algorithm.** It applies published database theory: some writes can never conflict, so they need no agreement between machines. Risav's paper says so itself, under "What we do not claim": "New mathematics."
2. **Insert-only is not the source of the gain. Giving up a single agreed order is.** Optimystic's log is insert-only too, but it is one numbered sequence, and machines must agree on who gets the next number. Risav's log is an unordered set, so there is no number to agree on.
3. **You can keep queries.** Current-state tables can be derived from a set of rows as well as from a sequence. His code does this too.
4. **You cannot keep every form of currency.** You lose the ability to say "nothing is missing" without asking someone. That matters for a few operations, and those should keep using agreement.
5. **It generalizes, and Optimystic has already started.** Every Optimystic write already carries a label, `convergent` or `serializable`, that draws the same line. Nothing acts on the label yet.
6. **Much of his measured speedup has other causes**: fewer rescans, faster crypto, fewer commits, and sending each voter less data. We can take those without changing the consistency model.

My recommendation is to build a narrow version: a table type for rows that cannot conflict, requested by a tag and checked against the schema, plus a pattern for closing a set. Everything else stays as it is.

## The idea in database terms

### What a commit does for you

In an ordinary database, `commit` provides several services at once:

| Service | Question it answers | Needs agreement between machines? |
| --- | --- | --- |
| Validity | Is this row well formed, signed and allowed? | No, if the row carries its own proof |
| Durability | Will it survive losing this machine? | No. It needs copies and receipts, not a vote |
| Order | Did this happen before or after that? | Yes |
| Exclusivity | Is this the only row with this key? | Yes, if two writers could pick the same key |
| Completeness | Have I seen every row? | Yes |

On one server these all cost about the same, so nobody separates them. Across phones and relays, the last three cost several network round trips. Risav's argument is that most writes need only the first two, yet a consensus system charges every write for all five.

### An example

Two officers each register a different voter at the same moment.

- **Optimystic today.** Both inserts append to the same table's log, so both want the next position at its tail. One wins. The other refreshes, replays its insert and tries again. The rows never conflicted; only the log position did.
- **Risav's approach.** Each officer signs a row with an id nobody else could generate, stores it and sends it out. Every machine ends up with both rows, whichever arrives first.

Now suppose an officer declares registration closed. No machine can decide that alone, because a registration may still be in transit. Someone must state "these are the registrations that count", and enough of the right people must sign it. Risav calls that signed statement a **seal**.

### The rule

Ask what a late-arriving row could do to an answer you have already given.

- **It can only add to the answer.** No agreement is needed. "Alice registered" stays true whatever arrives later.
- **It can make the answer wrong.** Agreement is needed. "Alice has not voted" can be contradicted by a row already on its way.

The literature calls this the CALM theorem. The version for constraints is "invariant confluence": if two copies each satisfy a constraint, does the merged copy still satisfy it? If always, the copies need not talk first.

| SQL construct | Can a late row break it? |
| --- | --- |
| Insert with a self-generated or content-derived key | No |
| Single-row `check`, `not null` | No |
| `where`, joins, `union`, `exists`, recursive reachability | No; answers only grow |
| `having count(*) >= 3` | No; once true, it stays true |
| Foreign key to a parent that is never deleted | No, if the child waits for its parent to arrive |
| `unique` on a value people choose | Yes |
| `not exists`, `except`, `having count(*) < 3` | Yes |
| Latest row per key, `order by … limit` | Yes |
| Balance must stay at or above zero | Yes for debits, no for credits |
| A final count or total | Yes, until the set is closed |

## Decoding his vocabulary

| His term | Meaning for a database developer |
| --- | --- |
| Monotone | Adding rows never retracts an answer |
| Absence fact | An answer that depends on a row not existing |
| Seal | A signed row stating which rows count for a question. After it, the answer is fixed |
| Door validation | Constraint checks run by the receiver, not only by the writer |
| Pen, `PenLog` | An insert-only table, merged by `insert … on conflict do nothing` |
| Mealy machine over a log | A program whose state is computed from its rows |
| Bisimulation | Two implementations give the same answers to the same inputs, so you can swap them |
| Fold | A query or aggregate computed over the log |
| Interest set | A per-recipient replication filter |
| Witness quorum | Several independent timestamp authorities, so no one relies on the writer's clock |

The category theory (Poly, Org, fibrations) describes how parties compose and how trust stays local to each observer. You can evaluate the performance claim without it.

## What his measurements show

### Several changes are mixed together

| Change | Reported effect | Requires dropping consensus? |
| --- | --- | --- |
| Avoid starting a process per CLI call | About 1.7 s per call, in VoteTorrent's CLI | No |
| Keep indexes instead of rescanning the log | 256-voter in-process run: 420 s to 12 s, in his own code | No |
| Native crypto instead of JavaScript | About 7 to 31 times faster per signature check, 3 times per vote decryption step, in VoteTorrent's CLI | No |
| Send each voter only what its queries read | 647 records per join down to 17 | No |
| Combine an approval into one commit | Nine commits down to one | No |
| Stop asking for agreement on routine inserts | Not isolated by any experiment | **Yes** |

The last row is still a real cost. VoteTorrent's profile puts 92 to 95% of officer sync time in cohort writes, and on phones officer actions spent 75 to 98% of their time in consensus. No experiment changes only that one factor, so the post does not tell us how much it is worth alone.

### How far to trust the headline comparisons

- **Best like-for-like figure: about 7 times less active call time**, at 3 voters after VoteTorrent's first fixes (125.5 s against 17.4 s). The 6- and 12-voter rows look similar, but his build refused 1 and 3 voters in those runs, so it did less work. He reports this and later fixed it.
- **Whole-election time was nearly equal**, because both sides wait on the same scripted voting windows.
- **"Five months to join at a million voters"** is a straight line through two points, 3 and 6 voters. He says it shows direction more than size. I would not quote it.
- **His own voting time also grew**, from about 2 s to 4.6 s at 8,192 voters, for a reason he has not found.
- **Most scaling runs used one laptop** with an in-process or loopback network.
- **His Sereus "bridge" does not test Optimystic's consensus.** It runs his protocol with Quereus as local storage and libp2p for messages. It suggests Quereus is not the main obstacle: 21 s against 12 s for his default stack at 256 voters, in one process.

### What he traded away

- **More weight on officers.** In his design officers hold every shared row, and voters fetch from them. The count and digest in a join catch lost messages. They come from the officer, so they do not expose an officer that withholds rows. More officers or independent auditors reduce this risk.
- **A weaker acknowledgement** (*inference*). A locally stored row is not yet held elsewhere. Optimystic's commit also establishes that other machines hold it.
- **Some conflicts appear late.** If a voter submits different votes from two devices, his tally excludes both and reports a dispute. That is reasonable for elections, but it is an application rule, not a database guarantee.

One of his criticisms applies to us directly. When Optimystic settles "one vote per person", the deciding machines are picked by a hash of the block id. No participant can say who decided. A seal names its signers.

## Your question: isn't this just a transaction log?

Partly. Both are insert-only, and in both the tables are derived. The difference is what a log entry's position means.

| | Optimystic collection | Risav's log |
| --- | --- | --- |
| Shape | One sequence with a tail | A set of rows with ids |
| Adding an entry | Win agreement on the next position | Add it to your copy and send it |
| Two concurrent inserts | One retries | Both land |
| Merging diverged copies | Not possible today; the collection forks | Set union |
| Being behind | You hold an exact earlier state | You hold a subset, perhaps one nobody else ever had |
| Knowing you are complete | Compare revision numbers | Needs a seal |

A check register with pre-printed numbers and a pile of signed receipts are both insert-only. Two people can add to the pile at once. They cannot both take check number 1042.

### Queryability: you keep it

Any query can run over the rows you hold. A current-state table is a materialized view: latest row per key, sum per account, and so on. Because the view is local, reads can be faster than walking a distributed tree. The work moves from the commit to view maintenance.

What changes is the meaning of some results. `select count(*)` becomes "count so far" until the set is closed.

### Currency: you keep most of what you have today

An ordinary Optimystic read is not a quorum read. It is served by one member's copy, and the default mode documents that it can be about one commit behind. So "always current" is not what you would be giving up. The actual losses are:

1. **Consistent prefix.** A stale Optimystic read shows a state that really existed. A stale set may hold row 5 without row 4. Making dependent rows wait for their parents restores the part that usually matters.
2. **Settled answers.** A late row can change a "latest" or "total" already shown. In Optimystic, new commits only follow old ones.
3. **Refusal at write time.** `unique` cannot reject a duplicate the machine has not seen.

For a chat message, a signature, a vote or an audit entry, none of these usually matters. For a username, a balance or a final tally, they do. That is why the choice belongs to each write, not to the database.

### So is insert-only required?

No. It is the easiest place to start, because merging is obviously correct. Two other kinds of write also merge safely: last-writer-wins updates to a column, where the application accepts that rule, and increments to an unbounded counter. Applications can keep ordinary updatable tables for everything that needs agreement.

## What our stack already has

### Optimystic: the same split, labelled but unused

[`crdt-sync.md`](https://github.com/gotchoices/Optimystic/blob/main/docs/crdt-sync.md) describes the design, and the first parts have shipped:

- A table opts in with the tag `"optimystic.profile" = 'replay-permitted'`.
- The Quereus plugin then labels each write. An insert is `convergent` when its key cannot collide, it depends on no read, and no constraint looks at other rows. Anything uncertain is `serializable`.
- The label and a hybrid logical clock value travel with every write.

Convergent writes still go through full agreement. Acting on the label is backlog ticket `6.52-feat-replay-mode-collections-merge-divergent-histories`. Risav's essays cite this design as an example of the principle.

### What exists and what is missing

| Need | Today | Gap |
| --- | --- | --- |
| Decide which writes are safe | Optimystic's lane classifier, fed by Quereus write descriptions | Too strict: it rejects every foreign key, and every check that reads another table |
| Merge without order | `Diary` declares its appends mergeable | No merge exists; diverged copies fork |
| Receiver-side validation | A validator exists | No deployment turns it on; only the writer checks constraints |
| Rows that prove themselves | Many control rows store signatures | Strand signatures are mostly statement context and are not stored |
| Close a set | An ordinary strong row can do it | A schema pattern, not new engine work |
| Current-state views | Quereus incremental materialized views | Another machine's commit triggers a full rebuild; views over Optimystic live in memory |
| Bounded counters, reservations | Designed, ticket 6.54 | Not built |

The validation row matters whatever we decide about Risav's approach. Our documents say members re-check writes, and the code does not. Sereus has a blocked ticket for that decision, `decide-whether-cluster-members-revalidate-writes`.

### Two examples from our own schemas

- **`chat-simple.Message`** looks ideal: rows have self-generated ids. If tagged today it would still be labelled `serializable`, because of its foreign key to `Participant`. It would qualify if messages were declared insert-only, participants could not be deleted or re-keyed, and a message waited for its participant to arrive.
- **Membership checks** are harder. Many of them ask that no `Revocation` or cancellation exists, which a late row can contradict. "Was this author still a member?" needs a closed membership list to refer to. This is the most important semantic problem for Sereus.

## How to make it general purpose

### The proposal

Add a second kind of collection beside today's, chosen per table:

1. **Set tables.** Insert-only, with collision-free keys and self-contained signed rows. A transaction travels as one unit. The next two sections cover how a table is chosen.
2. **Receiver validation.** Each machine checks a row on arrival. It rejects invalid rows and holds rows whose parents are missing.
3. **Receipts instead of votes.** The writer waits until enough machines confirm that they stored the row. No one votes on order.
4. **Seals.** An ordinary `serializable` row that says "for this question, exactly these rows count", signed by whoever the schema names.
5. **Derived views.** Materialized views provide current state, marked as open or sealed.

This is narrower than ticket 6.52, which replays all kinds of transactions in clock order. Under that design an acknowledged transaction can later turn out to have no effect. A set table avoids this: a valid row is never displaced, and its order does not matter. It therefore needs neither ordered replay nor a stability horizon.

Set storage, receiver validation and receipts are new engine work. Seals and views are schema design on top of them.

### Requesting a set table with a tag

`"optimystic.profile"` is already a table tag, so a set table could be a third value beside `'strong'` and `'replay-permitted'`:

```sql
create table SealedBallot (
	ElectionId text,
	BallotId text,
	primary key (ElectionId, BallotId),
	constraint InsertOnly check on update, delete (false)
) with tags ("optimystic.profile" = 'set');
```

The tag belongs on the physical (basis) table, so a lens keeps it out of the logical schema. Three conditions apply:

- **The tag requests, and the schema proves.** `InsertOnly` is a business rule and belongs in the logical schema. If the declared constraints do not justify a set table, refuse the tag and give the reason. Today an unrecognised profile is logged and treated as `strong`.
- **The choice is fixed at creation.** Quereus lets tags change at any time without a schema-change event. That suits a label, but a storage layout needs a migration to change.
- **It is not purely physical.** The rows and constraints are the same, but a reader may hold an incomplete set. A storage hint should not silently change answers, so completeness must be visible in the logical schema.

### Detecting a set table

A conservative test is feasible. A "yes" is reliable, provided any tags it relies on are true. A "no" may only mean "could not prove it". A table qualifies when all four hold:

1. **Updates and deletes are declared impossible.**
2. **The key cannot collide.** It is generated, derived from the content, or covers every column. With an all-column key, a collision is the same row twice, so no tag is needed.
3. **Each check uses only the row itself, or `exists`** over tables whose rows also never change or disappear.
4. **No other constraint relies on a row being absent from it.** `OwnerKey.NotRevoked` in [`control.qsql`](../schemas/control.qsql) requires that no `Revocation` row exists. `Revocation` must therefore stay strong, however safe its own inserts are.

Applied to our chat schemas:

| Table | Qualifies? | Why |
| --- | --- | --- |
| `chat-simple.Message` | Nearly | Needs an insert-only rule, and participants that cannot be deleted or re-keyed |
| `chat.Attachment` | Nearly | `(MessageId, Sequence)` can collide across the author's devices |
| `chat.Message` | No | Its gapless `Id` is a sequence |
| `chat.UsedInvitation` | No | "Redeemed only once" depends on absence |

`chat.Attachment` and `chat.Message` also show a problem for receivers. Their five-minute time check would fail on late delivery unless the check's inputs travel with the row.

**What Quereus would need.** It labels a constraint `row` or `cross-row`. It would have to separate "needs a row to exist" from "needs a row to be absent".

**What stays undetectable.** The schema cannot show that an id made by the application is unique, or that a key is a content hash. The existing tags `optimystic.fresh` and `optimystic.content_key` declare these.

Detection should suggest set tables, not switch them silently. Ordinary queries can depend on completeness too, and the schema does not show those.

### One implementation worth testing first

Give each writer its own log (*inference*). A log with one writer has no contention, so existing Optimystic collections could be used unchanged. The logical table is the union of the writers' logs.

- **A seal becomes compact**: a list such as "officer A through revision 212, officer B through 187".
- **It can be prototyped in application code** with one collection per writer and a view over the union.
- **It has a limit.** Readers must check every writer's log, so it suits tens of writers, not thousands. Large elections would need officers to collect voters' rows, as Risav does.
- **It removes contention, not latency.** Each append still runs a consensus round until receipts replace votes.

### What gain to expect

There are two separate effects. What agreement costs today is measured; the gain from sets is not:

- **Contention.** Today concurrent inserts to one table proceed roughly one per agreement round. With sets, they proceed in parallel. This helps most with several active writers.
- **Latency.** One uncontended strand insert takes about 4 link round trips between two parties and about 8 between four, which is the size of a default strand's agreement group. On a 300 ms link that is 1.1 s and 2.3 s (measured on Optimystic 1.36.0; the figures are in the header of `packages/integration-tests/src/scenarios/strand-concurrent-writers-measure.integration.ts`). Storing copies and collecting receipts needs one or two in principle, so the gain should be larger with four.

### What stays with agreement

| Need | Options |
| --- | --- |
| User-chosen unique name | Agreement on the claim alone, or a declared winner rule |
| Sequential numbers | Lease each machine a range |
| Stock or balance limit | Reserve shares in advance |
| Current membership, revocation | Numbered membership epochs, each one sealed |
| Closing, certifying, final totals | A seal |
| Deleting old data | Agreement in the background |

### What the schema must declare

Some decisions look specific to each application: who may seal, what happens to late rows, which rows each party needs, and how conflicts resolve. The database cannot infer them, but the relational model can express them. This section extrapolates from the approach of C. J. Date and Hugh Darwen (*inference*); they did not write about this design.

**Start with what a row asserts.** Under the closed-world assumption, a missing row means its statement is false. "V voted" is therefore the wrong meaning for a table that may be incomplete. "This machine has received a signed vote from V" is the right one, because a missing row is then truthful.

The four decisions become ordinary relations and constraints:

| Decision | Relational form |
| --- | --- |
| Who may seal, and with what quorum | `SealSignature` rows, an `Officer` table, the quorum stored as data, and a constraint |
| A valid row that arrives after the seal | `Late` is `Received` minus `Counted`, as a view |
| Which rows each party needs | A view restricted by party |
| Whether a conflict excludes both rows or picks one | The base table keeps every claim; a view applies the choice |

Using the `SealedBallot` table above:

```sql
-- one seal per election: the only row here that needs agreement
create table Seal (ElectionId text primary key, ContentsDigest text);

-- signature quorum and digest check omitted
create view Counted as
	select B.* from Ballot B
		join SealedBallot S on S.BallotId = B.Id and S.ElectionId = B.ElectionId
		join Seal L on L.ElectionId = S.ElectionId;
```

Two consequences follow from the same approach:

- **Order is not part of a relation.** A log position is an implementation detail. If order matters to the application, it should be a column. This supports Risav's choice of a set.
- **A constraint that may be violated for a while is not a constraint.** Do not declare `unique` on a set table's claims. Store the claims as they are, and put the key on the resolved view.

Someone still has to choose each policy, as with any business rule. The engine's part is to enforce what was declared.

## Risks

- **Forged history.** Author timestamps are claims. Anything decided by time needs witnesses or a seal.
- **Withheld rows.** A union only contains what peers send. A seal should name its contents, not only a closing time.
- **Two meanings of "saved".** A row can be safely stored and still miss the seal. Users must be able to see the difference, for example "sent" and "counted".
- **Conflicting copies under one id.** Keys should derive from the content or the author's key, so two different rows cannot share one.
- **Wrong classification.** One wrongly labelled constraint, or one false tag, breaks integrity silently. Keep the current rule that anything unrecognised needs agreement.
- **Growth.** Insert-only tables never shrink. Truncation requires a seal and a snapshot.

## Recommended order of work

1. **Take the improvements that need no new model.** His team reports that a voter joining a network of 1,000 received 225 MB, because voters were pushed whole stores and the file store probed thousands of block versions. Two trial changes cut that join from 181 s to 24 s. The file-store half is still in Optimystic 1.36 (read in the source, not measured). The other half has an answer in Sereus, a node role that stores no strand blocks, but phones cannot select it yet. Also look for actions that use several commits where one would do.
2. **Measure our baseline.** Time one insert, then 2, 4 and 8 concurrent writers, on a delayed link with the current version. This is the experiment missing from his post.
3. **Prototype per-writer logs** on one insert-only table, and run the same test. If contention is not a problem in real use, stop here.
4. **Settle receiver validation**, including storing signatures in rows. Sets depend on it, and strong tables benefit too.
5. **Refine the classifier** with the four detection rules, including the check on who relies on a row's absence. Report which tables would qualify before changing any storage.
6. **Build set tables behind the tag, and write the seal pattern**, starting with chat messages or audit records. Leave membership and control tables for later.
7. **Improve views**: apply remote rows incrementally and keep views across restarts. Quereus already accepts incremental rows; Optimystic could not supply them because its log does not reliably carry the old row. Insert-only rows have none.

Steps 1, 2 and 4 are worthwhile even if we reject the rest.

### Where this is filed

Filed 2026-12-24. Tickets marked "active" can run now. The rest wait on the measurement in step 2, on each other, or on another repository.

| Step | Repository | Ticket |
| --- | --- | --- |
| 1 | Optimystic | `bug-file-store-reads-one-file-per-revision-number` (active) |
| 1 | Sereus | `debt-cost-of-joining-a-large-strand-unmeasured` (active), `feat-edge-node-states-its-node-roles` |
| 2, 3 | Optimystic | `debt-concurrent-writer-cost-is-unmeasured` (active) |
| 1, 2 | Sereus | `strand-concurrent-writers-measured` (done), `commit-round-trips-set-from-the-four-party-cost` (done) |
| 4 | Sereus | `feat-chat-schema-stores-its-signatures` (active), `decide-whether-cluster-members-revalidate-writes` (needs a decision) |
| 4 | Optimystic | `feat-set-rows-are-checked-on-arrival`, `feat-no-deployment-validates-transactions-at-pend` |
| 4 | Quereus | `feat-a-host-checks-an-arriving-row-against-its-rules` |
| 5 | Quereus | `feat-a-constraint-says-whether-it-needs-a-row-present-or-absent`, `feat-schema-reports-which-tables-only-ever-grow` |
| 6 | Optimystic | `feat-set-collection-keeps-rows-without-an-order`, `feat-set-write-finishes-on-storage-receipts`, `feat-set-read-says-how-complete-it-is`, `feat-table-asks-for-set-storage-by-tag` |
| 6 | Sereus | `feat-schema-guide-shows-how-to-close-a-set`, `strand-chat-messages-use-set-storage`, `feat-membership-judged-at-a-numbered-epoch` |
| 7 | Optimystic | `feat-views-over-set-tables-apply-arriving-rows` |

## Questions for Risav

1. With indexing, crypto and replication filters equal on both sides, how much does dropping agreement save?
2. When a voter sees "sent", how many machines hold the vote?
3. How would a voter discover that an officer withheld another voter's block?
4. What happens to a valid vote that reaches officers after the seal, and how does the voter find out?
5. How do you order a member's removal against rows that member signed at about the same time?
6. Would you run your protocol over per-writer Optimystic collections? That would test the principle on our storage.
7. What makes voting slow down beyond 4,096 votes?

Risav's answers are in [`scoped-coordination-response.md`](scoped-coordination-response.md).

## Sources

**Risav Karna**

- [Scoping consensus to seals](https://risav.dev/vt), and the database essays [part 1](https://risav.dev/databases), [part 2](https://risav.dev/pens) and [part 3](https://risav.dev/db). Part 3 is the best starting point for a SQL developer.
- [*Collaboration Is Composition*](https://doi.org/10.5281/zenodo.24026645) and [*What Absence Costs*](https://doi.org/10.5281/zenodo.24978085). I read selected sections of the papers and did not check the Lean proofs.

**Underlying theory**

These are cited from Risav's essays and our own documents. I checked only the abstract of *Complete CALM*.

- Hellerstein and Alvaro, [*Keeping CALM*](https://arxiv.org/abs/1901.01930): short and readable.
- Bailis et al., [*Coordination Avoidance in Database Systems*](https://arxiv.org/abs/1402.2237): which SQL constraints need coordination.
- Hellerstein, [*Complete CALM*](https://arxiv.org/abs/2602.09435).

**Our stack**

- Optimystic: [`crdt-sync.md`](https://github.com/gotchoices/Optimystic/blob/main/docs/crdt-sync.md), [`partition-healing.md`](https://github.com/gotchoices/Optimystic/blob/main/docs/partition-healing.md), [`transactions.md`](https://github.com/gotchoices/Optimystic/blob/main/docs/transactions.md) and [`correctness.md`](https://github.com/gotchoices/Optimystic/blob/main/docs/correctness.md).
- Sereus: [control consistency](../docs/design/control-consistency.md), an unbuilt design that reaches similar conclusions for the control database, and [strand writes](../docs/strands/writes.md).
- VoteTorrent: the local copy dates from May 2025. Statements about its current behaviour come from Risav's post.
