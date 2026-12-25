description: We measured what it costs a new person to join a shared space with 10, 100 and 300 members. The cost does grow with the size, for both kinds of participant we support, and the lighter kind reduces it without avoiding it. The conclusions and the tickets filed from them need a review.
prereq: strand-join-cost-scenario
architecture: docs/cadre/node.md#a-node-that-holds-no-strand-blocks
files: packages/integration-tests/src/scenarios/strand-join-cost-by-size.integration.ts (header: every figure), docs/strands/first-sync.md ("What a join costs as the strand grows", "Limits and accepted tradeoffs"), docs/cadre/node.md, tickets/backlog/debt-a-joining-machine-downloads-most-of-the-store-twice.md, tickets/blocked/report-untrimmed-change-log-makes-every-join-grow.md, tickets/blocked/report-first-size-guess-sends-a-machines-reads-elsewhere.md, tickets/backlog/debt-composite-pk-point-lookup-unreliable-untracked.md, tickets/backlog/feat-edge-node-states-its-node-roles.md
----
# Review: how the cost of joining a strand grows with its size

## Result

Bytes the joiner received by the last reading, 1 to 30 s after its first write. The dated block in the scenario's header has every figure, the load and the commits.

| Members | Storing, memory | Client, memory | Storing, files | Client, files |
|---|---|---|---|---|
| 10 | 0.45 to 0.58 MB | 0.85 to 0.90 MB | 0.80 to 0.86 MB | 0.85 to 0.90 MB |
| 100 | 1.54 to 1.73 MB | 1.47 to 1.52 MB | 2.75 MB (one run) | 1.51 to 1.52 MB |
| 300 | 4.20 to 4.21 MB | 3.31 to 3.36 MB | 7.50 MB (one run) | 3.36 MB (one run) |

The storing file column leaves out 12 runs in which the joiner did not use its own store (second cause below). Those received 1.65 to 1.87 MB at 10 members and 3.44 to 4.42 MB at 100.

**Recommendation.** Both kinds of joiner grow with the strand, so `strandCohortMember: false` is not a cure for the cost of joining.

- With stores on files, the client becomes the cheaper joiner somewhere between 10 and 100 members, and receives about half as much at 100 and at 300.
- In memory the two are level at 100. At 300 the client receives about a fifth less but sends 1.2 MB, which uses up the saving.
- An app that reads large tables loses the saving sooner. With ten messages per member at 100 members, a client that read them all received 2.37 MB and sent 1.38 MB, against 2.75 and 0.47 for a storing joiner (memory).
- So an app should choose the role to avoid keeping a copy and to stay out of other machines' commits, not for the join.

## Why it grows

- **Change history (Optimystic), the main cause.** Table logs are never summarized. They were 2.00 of the founder's 2.61 MB at 300 members. A storing joiner is pushed them and a client reads them. Optimystic already has a ticket, so `report-untrimmed-change-log-makes-every-join-grow` carries our evidence for it.
- **A wrong first guess at the network's size (Optimystic).** It makes a storing machine send its reads to another member. It was found late, by asking why file runs fell into two groups. `report-first-size-guess-sends-a-machines-reads-elsewhere`.
- **The push and the joiner's own reads deliver the same blocks (Sereus).** `debt-a-joining-machine-downloads-most-of-the-store-twice`.
- **Whole-table membership scans on a client (Sereus), a minor cause.** About 8% of what it received at 300, by estimate. Added to `debt-composite-pk-point-lookup-unreliable-untracked`, which already owns the site.

## Missing, and limits

- **Times are missing for every arm except storing, memory, 10 members** (two quiet runs: writable after 872 and 915 ms, first write after 1099 and 1063 ms). Other repositories' runners kept the machine above the 35% mark in the rest. The growth in time that VoteTorrent reported is therefore neither confirmed nor ruled out.
- **Few runs where it matters.** The 300-member file arms are one run each, and so is the 100-member storing file figure that is free of the second cause.
- **One founder, one process, loopback, and members that are rows.** With four storing machines a commit carries more signatures, and more than one may offer the store.
- **Nothing above 300 members was measured,** so VoteTorrent's figures at 1,000 are neither reproduced nor refuted.
- **The file rows describe the linked Optimystic build (`2d75fd2d`), not published 1.36.0,** which lacks the fix to the file store's reads (`410f0a6a`).
- Quereus was rebuilt by its own runner between runs, so the runs do not all share one Quereus build.

## Worth checking in review

- The breakdown by cause comes from single runs with `JOIN_COST_BREAKDOWN=1`.
- That a restart keeps the wrong size, and that it might refuse an offline write, are from reading Optimystic's code. The report says so. If the second is true it matters more than the bytes, and it could be tried here with two nodes.
- Why the guess was recorded on the joiner in every logged file run and in none of the logged memory runs was not looked into.

No test was added and no product code changed. `yarn lint` and the integration-tests `typecheck` pass. No failing test was seen that predates this work.
