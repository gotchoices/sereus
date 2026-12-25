description: Another team found that joining a shared space with a thousand people took three minutes and downloaded 225 MB. Find out whether our current release does the same, and whether the lighter kind of participant we already built avoids it.
prereq: strand-join-cost-scenario
architecture: docs/cadre/node.md#a-node-that-holds-no-strand-blocks
files: packages/integration-tests/src/scenarios/strand-join-cost-by-size.integration.ts, docs/strands/first-sync.md, docs/cadre/node.md, packages/cadre-core/src/peer-join-backfill.ts, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-membership-reconciler.ts, tickets/backlog/feat-edge-node-states-its-node-roles.md
difficulty: hard
----

# Measure how the cost of joining a strand grows with its size

`strand-join-cost-scenario` built the measurement, and its header describes the arms, the switches and what each figure means. This ticket runs it, explains the growth and records the conclusion.

## What was reported

VoteTorrent, which is built on Sereus, measured a voter joining an existing network, on one computer (https://risav.dev/vt, "A join at 1,000 voters", 21 December 2026):

| Members | Join | Received |
| --- | --- | --- |
| 10 | 4.8 s | 7 MB |
| 100 | 8.7 s | 25 MB |
| 1,000 | 181 s | 225 MB |

They gave two causes: an always-on machine pushed its whole store to each new member, and reading one block from the file store tried thousands of file names. Changing both brought the join to 24 s. They ran a modified cadre-core.

## What is known about the current code

- **The push is still there for a joiner that stores blocks.** `peer-join-backfill.ts` offers the whole store to a newly connected peer, up to 10,000 blocks (`maxBlocks`). A client (`strandCohortMember: false`) does not speak the block-transfer protocol and is never offered it. No phone or browser app can set that role yet (`feat-edge-node-states-its-node-roles`).
- **The file names are fixed upstream, but not in the published release.** Optimystic's `bug-file-store-reads-one-file-per-revision-number` landed after `v1.36.0` (commit `410f0a6a`), and the linked build contains it. A file-storage result here therefore describes the linked build and not published 1.36.0. Say so beside it.
- **A client is not free.** In the prototype runs recorded in `strand-join-cost-scenario`, a client received more than a storing joiner at 10 members (0.85 MB against 0.55 MB) and slightly less at 100 (1.47 MB against 1.66 MB). Those are single runs. Check the crossover before recommending anything, since the expected result was that the client avoids the growth.

## Running it

Twelve arms: 10, 100 and 300 members, storing and client, memory and file. Run a few arms per command so that each finishes comfortably inside 10 minutes, in the foreground with its output streaming. Repeat the 10 and 100 arms at least three times and report the range. Run 300 at least once per combination. If a 300 arm cannot be completed, say what was reached and do not extrapolate from two points.

**Explaining the growth.** Attribute the bytes before filing anything:

- `DEBUG=sereus:cadre:peer-join-backfill` logs each push's blocks and bytes, which is the pushed share for a storing joiner.
- The scenario's per-protocol streams separate pushes, block reads and commits.
- Candidates to check for a client: `strand-revocation-enforcer.ts` makes five whole-table scans per refresh, and the membership reconciler scans `MemberPeer`. A client does both by remote reads, so both would grow with the member count. This is from reading the code and has not been measured.
- File storage received more than the memory runs would suggest (2.47 MB at 40 members, against 1.66 MB at 100 in memory). Find out why.
- Raise `JOIN_COST_MESSAGES` for one pair of arms (10 per member at 100 members) to separate growth with members from growth with app data.

## Note on timings, from the tending agent, 2026-12-24

Runners of other repositories share this machine and at times hold the CPU at 100%, which makes timings worthless. For every timed run, sample the total CPU load just before and just after, and record it with the result (the scenario prints both and marks a busy run). Do not use a time from a run that began or ended with the machine busy with other work; repeat it. Counts (round trips, messages, bytes, commits) are less sensitive, so report those even when no quiet window appears, and say which times are missing. Do not stop another repository's runner. Record the Optimystic and Quereus commits the linked builds came from. Do not build either: if the stale-build guard fails, a sibling's source is being edited, so stop and say so in this ticket.

## Where the results go

- **The figures** go in the scenario's header as a dated block: Sereus, Optimystic and Quereus commits, machine, load before and after, the range over runs. `message-cost-accounting` shows the form.
- **`docs/strands/first-sync.md`** gets a short section saying in words how the cost of a join grows for each kind of joiner and why. No figures, because `AGENTS.md` keeps measurements out of docs.
- **`docs/cadre/node.md`** links to that section where it says what `strandCohortMember: false` is for. That document is near its word limit (`debt-cadre-node-doc-at-its-word-budget`), so add a link and not a paragraph.
- **Tickets.** One per cause of growth that is worth removing, after checking that no open ticket covers the site. A cause in Sereus goes in `tickets/backlog/`. For a cause in Optimystic, check its board first; its repository is read-only from here, so write a `report-` ticket in `tickets/blocked/` with the text to file there, as the existing `report-*` tickets do.
- **`feat-edge-node-states-its-node-roles`** gets one line with the outcome, since its evidence section names this ticket.
- **The recommendation.** If the storing joiner grows with the whole strand and the client does not, say in the handoff at what size an app should choose the client. If both grow, say so plainly and give the size, if any, at which the client becomes the cheaper one.

## Edge cases & interactions

- **A busy machine.** Keep the counts, discard the times, and list which times are missing.
- **Revision history is part of the cost.** Compare blocks and highest revision between sizes as well as bytes: if the block count grows slower than the bytes, the blocks are getting larger, not more numerous.
- **Copying continues after the join.** Quote bytes at writable and at later together. For disk, use the later reading, because old versions are cleaned up just after the join.
- **The 10,000-block limit on a push.** The prototype founder held 86 blocks at 100 members, so these sizes should be far below it. Report the founder's block count, so a reader can judge when the limit would matter.
- **One founder is not a real network.** With four storing machines each commit carries more signatures, and a joiner may be offered the store by more than one machine. State this as a limit beside the conclusion; do not claim the VoteTorrent figures are reproduced or refuted at 1,000.
- **An arm that fails.** Record the failure and what was reached. A join that fails at 300 members is a finding and gets its own bug ticket.

## TODO

- Record the commits of all three repositories and confirm the stale-build guard passes.
- Run the arms as described, noting the load for each.
- Attribute the growth for each kind of joiner and storage.
- Write the scenario header block, the `first-sync.md` section and the link in `node.md`.
- File the tickets and update `feat-edge-node-states-its-node-roles`.
- Run `yarn lint`.
- In the handoff, give the recommendation, the missing times and the limits.
