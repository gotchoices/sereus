description: Another team found that joining a shared space with a thousand people took three minutes and downloaded 225 MB. Find out whether our current release does the same, and whether the lighter kind of participant we already built avoids it.
architecture: docs/cadre/node.md#a-node-that-holds-no-strand-blocks
files: packages/integration-tests/src/scenarios/strand-client-node-holds-no-blocks.integration.ts, packages/integration-tests/src/scenarios/strand-reattach-first-sync-measure.integration.ts, packages/integration-tests/src/harness/block-store-probe.ts, packages/integration-tests/src/harness/counting-proxy.ts, docs/contributing/gates.md ("Opt-in measurements"), docs/strands/first-sync.md
----

# Measure how the cost of joining a strand grows with its size

## What was reported

VoteTorrent, which is built on Sereus, measured a voter joining an existing network, on one computer (https://risav.dev/vt, "A join at 1,000 voters", 21 December 2026):

| Members | Join | Received |
| --- | --- | --- |
| 10 | 4.8 s | 7 MB |
| 100 | 8.7 s | 25 MB |
| 1,000 | 181 s | 225 MB |

They gave two causes. An always-on machine pushed its whole store to each new member, and reading one block from the file store tried thousands of file names. Changing both brought the join to 24 s. They ran a modified copy of cadre-core, so the figures may not describe ours.

## What we know about the current code

- **The pushing has an answer already.** A node with `strandCohortMember: false` stores none of the strand's blocks, so nothing should be pushed to it. It cannot be set from a phone or browser app yet (`feat-edge-node-states-its-node-roles`).
- **The file names have not been fixed.** Read in Optimystic 1.36.0, not measured. It is filed there as `bug-file-store-reads-one-file-per-revision-number`.

## What to measure

An opt-in scenario in which one party founds a strand and fills it as if N members had joined, for N of 10, 100 and 300, and then one real party joins. For a joiner that stores blocks and one that does not, over memory and file storage, report:

- time until the joiner can read, and until it can write;
- bytes and blocks received, and bytes on disk;
- the same again a few minutes later, since copying continues after the join.

Fill the strand through ordinary writes, because the number of times each block has changed is part of the cost. If building up a large strand takes too long, say what was reached and do not extrapolate from two points.

## Expected result

The measurement is committed and listed under "Opt-in measurements". `docs/strands/first-sync.md` says in words how the cost grows for each kind of joiner. Each cause of growth has a ticket in the repository that owns it.

If the storing joiner grows with the whole strand and the other does not, recommend in the handoff at what size an app should choose the second.

## Note from the tending agent, 2026-12-24

Runners of other repositories share this machine and at times hold the CPU at 100%, which makes timings worthless. For every timed run, sample the total CPU load just before and just after, and record it with the result. Do not use a time from a run that began or ended with the machine busy with other work; repeat it. Counts (round trips, messages, bytes, commits) are less sensitive, so report those even when no quiet window appears, and say which times are missing. Do not stop another repository's runner, and carry this note into the next-stage ticket. Record the Optimystic and Quereus commits the linked builds came from.
