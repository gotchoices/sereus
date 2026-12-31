description: Joining a shared space gets slower and heavier as it grows, mostly because the storage library keeps a full record of every past change and hands all of it to each newcomer. That project already has a note about this, marked as something that can wait; somebody needs to tell it that a real app is now feeling it.
architecture: docs/strands/first-sync.md#what-a-join-costs-as-the-strand-grows
files:
  - ../optimystic/tickets/backlog/debt-the-collection-log-never-writes-a-checkpoint.md (the open ticket this adds to; read-only from here)
  - ../optimystic/packages/db-core/src/log/log.ts (`addCheckpoint`, which only tests call; `getFrom`)
  - ../optimystic/packages/db-core/src/transactor/transactor-source.ts (sends `context: this.actionContext` with each block request)
  - packages/integration-tests/src/scenarios/strand-join-cost-by-size.integration.ts (the measurement and its figures)
  - docs/strands/first-sync.md
difficulty: easy
----
# Human action: add this evidence to Optimystic's ticket about the change log, and ask for it to be scheduled

**Blocked category: a dependency outside this repository.** What unblocks it: somebody adds the text below to `debt-the-collection-log-never-writes-a-checkpoint` in `../optimystic/tickets/backlog/`, which `tickets/rules/sibling-repos.md` does not let an agent do from here. After that this ticket waits for an Optimystic release that summarizes the log, and closes when `strand-join-cost-by-size` has been run again on it.

## In plain terms

Every table in a shared space is stored together with a record of every change ever made to it. The design says that record is summarized from time to time so that a reader need not go through all of it. Nothing writes the summary. So a newcomer downloads the whole record, and that is most of what a join downloads, for either kind of joiner Sereus has.

Optimystic's ticket describes the cause and is right about it. Its `tradeoffs:` line says a maintainer may prefer to wait "until a real deployment's tables are old enough to feel it". VoteTorrent has reported joins of 181 s and 225 MB at 1,000 members (https://risav.dev/vt, "A join at 1,000 voters", 21 December 2026). Their build of cadre-core is modified and we have not reproduced their figures, but the kind of growth they describe is present in ours.

## Text to add to the Optimystic ticket

> **Evidence from Sereus, 2026-12-24** (Optimystic `2d75fd2d`; scenario `strand-join-cost-by-size` in the sereus repository, whose header has the conditions). One founder fills a closed strand with ordinary single-row writes, and one new member joins it.
>
> - **The log is most of the store.** With 300 members (301 revisions in the largest log), log data blocks were 2.00 MB of the founder's 2.61 MB, counting the latest content of each block as JSON. With 100 members they were 0.67 of 0.95 MB.
> - **Opening a collection reads its whole log.** On a node that stores no blocks, `select … from Participant limit 1` on a table of 300 rows read 160 KB, all of it log blocks.
> - **The committed list makes requests outgrow answers.** Up to the point where that node could write, its block requests were 106 KB at 100 members (91 calls) and 759 KB at 300 (148 calls). Reading a table of 1,000 rows written one at a time sent 1.17 MB to receive 1.07 MB, at about 46 KB a request for the row blocks.
> - **A unique column costs a second log.** The log of `MemberPeer`'s unique index was larger than the log of the table itself (369 KB against 290 KB at 300 members).
>
> A checkpoint would shorten all three: what a storing node is pushed, what a non-storing node reads on opening a collection, and what every request carries. Sizes were measured at up to 300 members and 1,001 revisions; nothing was measured beyond that.

## What happens if we do nothing

Joins keep growing with everything ever written to the strand, for a machine that stores blocks and for one that does not. Sereus cannot work around it: `strandCohortMember: false` avoids the push and then reads the same logs. Filing the text is free to undo.

## Alternatives rejected

- **A new Optimystic ticket.** Theirs already names the cause and the code, so a second one would split the discussion.
- **Trimming in Sereus.** The log belongs to Optimystic, and which past commits a reader still needs is the question their ticket says a fix has to settle.
