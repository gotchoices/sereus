description: A repeatable measurement now shows how long saving takes when two or four people share a space over slow links, one at a time and all at once. The results are written down and need checking.
architecture: docs/network/deadlines.md
files: packages/integration-tests/src/scenarios/strand-concurrent-writers-measure.integration.ts (new; results in its header), packages/integration-tests/src/harness/commit-tally.ts (new), packages/integration-tests/src/harness/transactor-peer.ts (new), packages/integration-tests/src/harness/measure-env.ts (new), packages/integration-tests/src/harness/index.ts, packages/integration-tests/src/harness/block-read-tally.ts, packages/integration-tests/src/harness/stream-counter.ts, packages/integration-tests/src/harness/cpu-load.ts, packages/integration-tests/src/harness/counting-proxy.ts (comment only), packages/integration-tests/src/scenarios/strand-join-cost-by-size.integration.ts, docs/contributing/gates.md, docs/contributing/topology-coverage.md, tickets/backlog/bug-relay-measurement-joiner-crosses-the-delayed-link.md (new), tickets/implement/2-commit-round-trips-set-from-the-four-party-cost.md
difficulty: medium
----

# Strand inserts with two and four parties, one at a time and all at once: measured

## The two figures the next ticket asks for

At 150 ms one way, so a round trip of 300 ms, with four rows per party in each arm:

- **Slowest uncontended insert, four parties: 8.0 round trips** (2,413 ms). This is from the one quiet run of eight, 16 inserts. On a busy machine the slowest was 15.1 (4,534 ms), while the medians of all eight runs were 7.7 to 8.0.
- **90th percentile of `burst`, two parties: 23.5 round trips** (7,061 ms), from the one quiet run of five. It is the single worst insert of eight. With twelve rows per party it was 3.9, and the worst 57.4.

`commit-round-trips-set-from-the-four-party-cost` meant the second figure to cover an insert that loses once. It does not: that insert was refused three times. I wrote this into that ticket with the times of inserts saved at the second try, and a recommendation. Please check that reasoning, since it decides a deadline.

## What was built

- **The scenario**, as the ticket specifies: arms `solo`, `burst` and `paced`, for `STRAND_WRITERS_PARTIES` of 2 and 4. Its header has the topology, the variables, the limits and the results.
- **`commit-tally.ts`**: each node's write transactions with collections, tries and answers. Checked in Optimystic's source: a retry keeps its `actionId`, so grouping by it is right.
- **Beyond the ticket**: a ping between every two parties at the start, which shows the distance the results are for; the load during an arm as well as around it; `STRAND_WRITERS_CALM_WAIT_S`, which lets an arm wait for the load to drop; and a failure when a saved insert has no transaction in the tally.
- **Changes to shared code**: `readerPeerId` moved to `transactor-peer.ts`; strict variable parsing moved from `strand-join-cost-by-size` to `measure-env.ts`, and `shortProtocol` to `stream-counter.ts`; `countOutboundStreams` can name the remote node (off by default); `startCpuLoad` measures over a span.

## The defect found in the older measurement

`relay-round-trip-measure`'s `delayed` configuration has a 600 ms round trip, not 300. The joiner reaches the relay through the founder's delayed proxy, so the "6.8 round trips" recorded on `COMMIT_ROUND_TRIPS` is about 3.4. This ticket's claim that both scenarios have the same distance was therefore wrong. I left that file alone as told, filed `bug-relay-measurement-joiner-crosses-the-delayed-link` with the evidence, and put a warning in `counting-proxy.ts`. The new scenario forbids every party to dial another's proxy, and fails if one did.

## Checks run

- `yarn lint` (ESLint and the document check) and the integration package's typecheck: clean.
- With the switches off, the new scenario and `strand-join-cost-by-size` are skipped.
- `strand-join-cost-by-size` with 10 members on memory storage, after its refactor: 2 passed. `strand-read-cost-over-relay` and `strand-workload-on-a-phone-link`, which use the changed stream counter: 3 passed, 3 skipped by their own switches.
- Measured runs: five with two parties, plus one of twelve rows; for four parties eight `solo`, four `burst` and five `paced`; one of each N without delay. One more four-party run aborted because my ping met libp2p's own; the ping is now retried.
- `message-cost-accounting`, case `strand`: 1 passed, its other two cases not selected. It has its own counters and uses none of the changed ones, so this only shows that it still runs.
- Not run: the rest of the integration suite.

To repeat it, one N per command, about two to seven minutes for a run:

```
STRAND_WRITERS_MEASURE=1 STRAND_WRITERS_PARTIES=2 yarn workspace @serfab/integration-tests exec vitest run strand-concurrent-writers-measure
```

No tests were added; the ticket asked for none.

## Known gaps

- **Few quiet runs.** Other programs kept the machine busy. Quiet runs: two parties `solo` 3, `burst` 1, `paced` 2; four parties `solo` 1, `burst` 1, `paced` none. The header keeps quiet and busy ranges apart. No valid times exist for four-party `paced`.
- **Without delay, four-party `solo` ended at 44% load**, so the 0.33 s in the header is an upper bound.
- **Paths that no run took**: an insert that outlasts the 120 s bound, a `LOST` row, a scan that never converges, a fallback from `pendMany` or `commitMany`, and naming a transaction of several collections. The last two matter to `commits-per-user-action-counted`, which will be the first to exercise them.
- **Round trips read about 5% high**, because the timers of the proxies on Windows made 300 ms into 313 to 318 ms.
- **One failed insert in 64** for four parties at once: ten tries, 55.5 s, readable by nobody. It matches Optimystic's own bench, so I filed nothing.

Built against Optimystic `2d75fd2d` and Quereus `bca125587`, as their owners had built them. The logs are in `tickets/.logs/strand-concurrent-writers.*.log`, which the runner prunes.
