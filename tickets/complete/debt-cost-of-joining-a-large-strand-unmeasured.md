description: We measured what it costs a new person to join a shared space with 10, 100 and 300 members. The cost grows with the size for both kinds of participant we support, and the lighter kind reduces it without avoiding it.
architecture: docs/cadre/node.md#a-node-that-holds-no-strand-blocks
files: packages/integration-tests/src/scenarios/strand-join-cost-by-size.integration.ts (header: every figure), docs/strands/first-sync.md ("What a join costs as the strand grows", "Limits and accepted tradeoffs"), docs/cadre/node.md, tickets/backlog/debt-a-joining-machine-downloads-most-of-the-store-twice.md, tickets/blocked/report-untrimmed-change-log-makes-every-join-grow.md, tickets/blocked/report-first-size-guess-sends-a-machines-reads-elsewhere.md, tickets/backlog/debt-composite-pk-point-lookup-unreliable-untracked.md, tickets/backlog/feat-edge-node-states-its-node-roles.md
----
# How the cost of joining a strand grows with its size

## Result

Bytes the joiner received by the last reading, 1 to 30 s after its first write. The dated block in the scenario's header has every figure, the load and the commits.

| Members | Storing, memory | Client, memory | Storing, files | Client, files |
|---|---|---|---|---|
| 10 | 0.45 to 0.58 MB | 0.85 to 0.90 MB | 0.80 to 0.86 MB | 0.85 to 0.90 MB |
| 100 | 1.54 to 1.73 MB | 1.47 to 1.52 MB | 2.75 MB (one run) | 1.51 to 1.52 MB |
| 300 | 4.20 to 4.21 MB | 3.31 to 3.36 MB | 7.50 MB (one run) | 3.36 MB (one run) |

The storing file column leaves out 12 of 17 runs in which the joiner read from the founder and not from its own store. Those received 1.65 to 1.87 MB at 10 members and 3.44 to 4.42 MB at 100.

Both kinds of joiner grow with the strand, so `strandCohortMember: false` is not a cure for the cost of joining. An app should choose that role to avoid keeping a copy and to stay out of other machines' commits.

## Causes, and where each is tracked

- **Change history that is never summarized (Optimystic), the main cause:** `report-untrimmed-change-log-makes-every-join-grow`.
- **A wrong first guess at the network's size (Optimystic):** `report-first-size-guess-sends-a-machines-reads-elsewhere`.
- **The push and the joiner's own reads deliver the same blocks (Sereus):** `debt-a-joining-machine-downloads-most-of-the-store-twice`.
- **Whole-table membership scans on a client (Sereus), minor:** added to `debt-composite-pk-point-lookup-unreliable-untracked`.

## Not established

- **Times.** Only the storing, memory, 10-member arm has quiet runs. The growth in time VoteTorrent reported is neither confirmed nor ruled out.
- **Anything above 300 members,** more than one founder machine, or a real link.
- **Repeatability of the large file arms.** Three figures in the table are single runs.

## Review findings

**Checked**

- **The figures.** I recomputed every row of the header's table from the raw `RESULT` lines in `tickets/.logs/join-cost.*.log`: ranges, bytes sent, load and run counts all match, including the 12 of 17 runs that read from the founder. The log share of the founder's store (0.67 of 0.95 MB, 2.00 of 2.61 MB) and the request sizes match the breakdown logs. The 8% estimate for membership scans is plausible from the same logs but was not recomputed.
- **The upstream claims.** I read the guard in Optimystic at `2d75fd2d`. The mark is raised whatever the confidence and is saved, as reported. Optimystic's checkpoint ticket exists and says what we quote, and no open ticket there covers the guard.
- **The docs** the change touched, against the schema and the code.
- **Tests.** None was added, which is right for an opt-in measurement that asserts only that a join took place.

**Found and fixed here**

- **The open question about offline writes is answered: they are not refused.** The report said a wrong size guess might block a write made while the partner is away. In throwaway two-machine runs (since deleted), eight founders carrying marks of 2 to 18 and five restarted joiners given marks of 2 to 40 all committed alone. A write picks its machine through a path that does not ask the guard. The refusal is real for a retry, so the report now says this and warns against putting the guard on that path. I also confirmed that a restarted machine applies a saved mark.
- **The report left out marks recorded at 0.13 confidence, one of them 15.** That matters to whoever picks a threshold, so the report and the header now give the range.
- **The report understated the founder's side.** With in-memory stores the founder recorded the mark in all eight review runs and declined its own store in five.
- **A doc sentence said each new member writes to every membership table.** It is four of them. Fixed in `docs/strands/first-sync.md`, where the limit on reads now also says that a commit made alone still succeeds.
- **The scenario left a 5 ms timer running when `addStrand` failed.** It is now stopped in the `finally` block.

**Filed:** no new ticket. Every cause already has one, and no major defect was found.

**Tripwires:** none. The one conditional concern (the guard reaching the write path) is about Optimystic's code, so it is in the report to that project.

**Not pursued:** why the joiner records the guess with file stores and not with memory stores. In review's memory runs it was the founder, the side that was dialed, that recorded it. The upstream fix does not depend on the answer.

**Validation.** `yarn lint` and the integration-tests `typecheck` pass. The changed scenario passes in all four 10-member arms and is skipped with its switch off. The rest of the integration suite was not run, because no code outside this opt-in file changed. No failure that predates this work was seen.
