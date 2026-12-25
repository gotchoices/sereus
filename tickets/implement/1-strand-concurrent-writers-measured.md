description: Nobody has measured what happens when several people save to the same shared space at once over slow connections. Build a repeatable measurement for two and four people, run it, and write the results down.
architecture: docs/network/deadlines.md
files: packages/integration-tests/src/scenarios/strand-concurrent-writers-measure.integration.ts (new), packages/integration-tests/src/harness/commit-tally.ts (new), packages/integration-tests/src/harness/index.ts, packages/integration-tests/src/scenarios/relay-round-trip-measure.integration.ts (bring-up to copy from; do not change), packages/integration-tests/src/harness/counting-proxy.ts, packages/integration-tests/src/harness/cpu-load.ts, packages/integration-tests/src/harness/block-read-tally.ts (`readerPeerId`, `readCaller`), docs/contributing/gates.md ("Opt-in measurements"), docs/contributing/topology-coverage.md ("Opt-in measurements"), ../optimystic/packages/quereus-plugin-optimystic/test/concurrent-insert-cost.bench.mjs (read only; the storage-layer figures)
difficulty: medium
----

# Measure strand inserts with two and four parties, one at a time and all at once

## Why

`relay-round-trip-measure` times one writer in a strand of two parties. Two things a user meets are not measured by it: a strand whose agreement group has four machines, and several parties saving at once.

Optimystic measured the storage layer alone, on a simulated 300 ms link (results in the header of `concurrent-insert-cost.bench.mjs`). An uncontended insert was 3 round trips one after another in a group of two and 6 in a group of four or eight. Back to back, two writers' median doubled to about 2 s with no failures, and four writers had a 2 s median, a worst of 31 s and 4 of 72 inserts failed. That bench leaves out opening streams, bandwidth, the relay, the membership tables and everything else in `cadre-core`. This scenario measures what a Sereus user sees.

## The scenario

A new opt-in file, `strand-concurrent-writers-measure.integration.ts`, skipped unless `STRAND_WRITERS_MEASURE=1`. It is a new file, not a configuration of `relay-round-trip-measure`, because that file is written around exactly two parties with one slowed link, and its results must stay comparable.

**Topology.** One dedicated loopback relay. N parties (2 or 4), each one `CadreNode` with `nodeClass: 'device'`, `listenAddrs: []`, `enableRelay: false`. The first founds a closed strand on the `loadChatSimpleSchema()` schema and publishes one bound invitation with `totalUses: N - 1`; the others form and join one after another. The setup gates are the ones `relay-round-trip-measure` uses: every joiner writable, every joiner's own `Strand.MemberPeer` row present, one `App.Participant` row per party visible everywhere, then a quiet window.

**Links.** Every party has its own `startCountingProxy` in front of the relay and a `denyDirectPortGate`, and each proxy delays by HALF of `STRAND_WRITERS_DELAY_MS` (default 150). Two parties are then 150 ms one way and 300 ms there and back from each other, whichever two they are. That is the same distance as in the `delayed` configuration, where one link carries the whole delay, so round trips can be computed the same way: time divided by 300 ms.

**Arms**, for each N, on the same strand and in this order:

- `solo`: the parties insert one `App.Message` row each in turn, each waiting for the previous one and for a short settle window. This is the uncontended cost of a group of N.
- `burst`: every party starts at the same moment and inserts its rows back to back, whether or not the previous one failed.
- `paced`: every party inserts with a random gap averaging 5 s (exponential) before each row, as people chatting do. Print the random seed and accept it as a variable.

**Reported for each arm**

- Time per saved insert: median, 90th percentile and worst, in ms and in round trips. Failed inserts are kept out of this and listed with their own time and their error text (`errorChainText`).
- Failed inserts, as a count out of all attempted. For each, whether its row can be read anyway once the arm has settled. For each saved insert, whether every party can read it; a saved row that is missing is printed as `LOST`.
- Time until every party reads every saved row, from the last insert's return and from the arm's start. Read by scanning, not by key (`debt-composite-pk-point-lookup-unreliable-untracked`), and stop at a bound; an arm that never converges still prints everything.
- Commits sent per saved insert, from the commit tally below, which shows how often a write was refused and tried again.
- Exchanges and bytes per party from its proxy, and strand streams per protocol from `countOutboundStreams`.
- The size of the agreement group actually used. A default strand asks for 4 (`DEFAULT_STRAND_CLUSTER_SIZE` in `quereus-plugin-sereus/src/cluster-size.ts`), so all N machines should vote. Show it from the run (for example, distinct peers a writer opened `/cluster` streams to), do not assume it.
- `sampleCpuLoad()` before and after each arm. Above `STRAND_WRITERS_MAX_LOAD` (default 35, as in `strand-join-cost-by-size`) in either, mark the arm `BUSY, DISCARD TIMES`.

**Other variables**: `STRAND_WRITERS_PARTIES` (`2,4`), `STRAND_WRITERS_ARMS`, `STRAND_WRITERS_ROWS` (default 4 per party), `STRAND_WRITERS_RUNS`. Parse them strictly, as `integerEnv` in `relay-round-trip-measure` does.

Nothing asserts a count or a duration. A run fails only when it did not measure what it claims: a party reached the relay's real port, a proxy accepted no socket, or the strand never became writable.

## The commit tally

`harness/commit-tally.ts`, shared with `commits-per-user-action-counted`. It wraps `NetworkTransactor.prototype` as `tallyBlockReads` does, and identifies the node through its key network the same way (move `readerPeerId` somewhere both can use).

One transaction that fails to go as one request falls back to several, with the same `actionId`: `commitMany` answers `undefined` when its collections cannot go together or when the request threw, and the caller then calls `commit` for each. So record each `pend`, `pendMany`, `commit` and `commitMany` with its `actionId`, node, start, end and answer, and group by node and `actionId`. A saved transaction is a group with a successful commit; the pends that were refused before it are its extra attempts. Check in the source whether a retry keeps its `actionId`; if it does not, group attempts by the insert that was running instead, and say so in the header. An `undefined` answer is a fallback, not an attempt.

Name the collections in a transaction from what the pend carries, so that a line reads `Strand/Member, Strand/ConsumedInvite` and not only an id.

Fail loudly if a wrapped method is missing, as `cohort-consult-counter.ts` in cadre-core's tests does.

## Running it and recording the result

- At least three separate runs for each N; roles fall differently at start-up, so compare runs and not rows of one run.
- Runners of other repositories share this machine and at times hold the CPU at 100%, which makes timings worthless. For every timed run, sample the total CPU load just before and just after, and record it with the result. Do not use a time from a run that began or ended with the machine busy with other work; repeat it. Counts (round trips, messages, bytes, commits) are less sensitive, so report those even when no quiet window appears, and say which times are missing. Do not stop another repository's runner. Record the Optimystic and Quereus commits the linked builds came from.
- Never run two timed arms side by side. Do run `yarn lint` and the typecheck in the same command as each other rather than one after the other.
- Keep one N per command, so that each prints regularly and ends well inside ten minutes.
- Put the results in the file's header with date, commits, machine and load, as `strand-join-cost-by-size` does. Beside them, say in two or three sentences how they compare with Optimystic's figures.

Both sibling projects must have been built by their owners. If the stale-build guard says one is not, stop and record that; do not build it.

## Edge cases & interactions

- **A failed insert that landed.** An insert can report failure and still be stored, and the reverse has been seen. Decide by reading ids on every party after the arm, never from the promise. Inspect the output.
- **An insert that hangs.** Bound each insert above the longest retry Optimystic makes (failures took 28 to 55 s in its bench), and record a timeout as a failure of its own kind. A late one must not leak into the next arm: wait for all inserts to settle before the convergence clock and before the next arm.
- **A writer that finishes early** leaves less contention for the rest. State it in the header.
- **Convergence polling costs reads.** Do not poll while an arm is still writing. Poll at 250 ms afterwards and say that this is the resolution.
- **Later joins.** Members three and four join a strand whose earlier machines are still being backfilled. Do not start counting until the setup gates and the quiet window have passed for all of them.
- **The membership reconciler writes in the background.** Its commits must not be counted as inserts; the collection names tell them apart.
- **Teardown.** Restore the transactor and stop the stream tally before stopping nodes; stop proxies and the relay last, also when setup threw half way.
- **Four parties are nine libp2p nodes in one process** (two each and the relay). An arm can be limited by CPU even on a quiet machine: also print the process's own CPU time for the arm, and run each N once with a delay of 0 for comparison.
- **Role layout.** Print which party coordinated, if the streams show it, since that explains most of the spread between runs.

No test is wanted for any of this beyond the scenario itself.

## TODO

- Write `commit-tally.ts` and export it from `harness/index.ts`
- Write the scenario
- Add its row to "Opt-in measurements" in `docs/contributing/gates.md` and in `docs/contributing/topology-coverage.md` (`yarn check:docs` fails without the second; `gates.md` is at about 5,500 of its 6,000 words)
- Run it, three runs for each N, and record the results in the header
- Run it with the switch off to see that it is skipped; run `yarn lint` and the integration package's typecheck
- In the review handoff, state the slowest uncontended insert for N = 4 in round trips and the 90th percentile of `burst` for N = 2: `debt-strand-commit-cost-not-remeasured-since-optimystic-1-8` uses both
