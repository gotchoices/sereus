description: A repeatable measurement now shows how long saving takes when two or four people share a space over slow links, one at a time and all at once. The results are written down and reviewed.
architecture: docs/network/deadlines.md
files: packages/integration-tests/src/scenarios/strand-concurrent-writers-measure.integration.ts (results in its header), packages/integration-tests/src/harness/commit-tally.ts, packages/integration-tests/src/harness/transactor-peer.ts, packages/integration-tests/src/harness/measure-env.ts, packages/integration-tests/src/harness/stream-counter.ts, packages/integration-tests/src/harness/cpu-load.ts, docs/strands/writes.md, docs/contributing/gates.md, docs/contributing/topology-coverage.md, tickets/implement/2-commit-round-trips-set-from-the-four-party-cost.md, tickets/backlog/bug-relay-measurement-joiner-crosses-the-delayed-link.md
difficulty: medium
----

# Strand inserts with two and four parties, one at a time and all at once: measured

## What was built

- **An opt-in scenario**, `strand-concurrent-writers-measure`, run with `STRAND_WRITERS_MEASURE=1`. Two or four relay-only parties share one closed strand, any two of them 150 ms apart one way. They save in turn (`solo`), all at once (`burst`) and at the pace of a chat (`paced`). Its header holds the variables, the results and the limits.
- **`harness/commit-tally.ts`**, which lists each node's write transactions with their collections and tries. `commits-per-user-action-counted` uses it next.
- **Shared harness code**: `measure-env.ts` (strict variable parsing), `transactor-peer.ts`, and small additions to the stream counter and the CPU sampler. `strand-join-cost-by-size` now uses them.

## Results

At a 300 ms round trip, from the quiet runs:

| | Two parties | Four parties |
| --- | --- | --- |
| Slowest uncontended insert | 3.9 round trips | 8.0 round trips |
| Worst insert, all saving at once | 23.5 round trips | 136 round trips |
| Failed inserts, all saving at once, every run | 0 of 40 | 1 of 64 |

No saved row was lost. An older measurement, `relay-round-trip-measure`, turned out to have twice its stated distance (`bug-relay-measurement-joiner-crosses-the-delayed-link`).

## Review findings

**Checked**

- The implement diff, and every figure in the results table against the raw logs. Also recomputed from the logs: bytes per insert, votes per insert, times by number of tries, and the absence of other commits. The table is right.
- The tally's assumptions in Optimystic's source: a retry keeps its `actionId`, an undefined answer from `pendMany` means the caller falls back, and pends of several collections are sent side by side. All hold.
- That the gate forbidding a party to use another's proxy still lets relayed dials through, that teardown works after a half-finished setup, and that shared code moved without a change in behaviour.
- A live run with two parties and three rows (72 s) passed. Its `solo` median was 1,099 ms and its worst 1,120 ms, as recorded. Its load marks were above 35%, so its times were not added to the header.
- `yarn lint` and the integration package's typecheck, both clean.

**Fixed here**

- **The advice to the next ticket.** The handoff asked for this reasoning to be checked. It recommended lowering `COMMIT_ROUND_TRIPS` to 12 because 20 "would not hold either" for a four-party insert that loses once. The logs hold 28 such inserts: 12 contains none of them, 20 contains 20, and the settle grace at 20 contains 27. `commit-round-trips-set-from-the-four-party-cost` now recommends keeping 20, with the table and the condition under which 12 would be right.
- **Three statements in the scenario's header.** It said that a slow insert is always a party's first row; with four parties 3 of 19 were later rows. It gave medians without processor time as if they were the slowest inserts. It did not say that the "quiet" runs averaged 17 to 48% load while they ran.
- **A missing limit in `docs/strands/writes.md`.** Nothing told an app developer that members saving to one table at once delay each other, and that a save can fail after ten tries.

**Major findings, new tickets:** none. The one defect in reach, the older measurement's doubled distance, was already filed by the implementer.

**Tripwires:** none added. The untried paths of the tally (fallbacks, transactions of several collections) will certainly be reached by `commits-per-user-action-counted`, whose ticket already says to check the first such line by eye.

**Tests:** none added or cut. The ticket asked for none, and the scenario asserts only that it measured what it claims.

**Not run:** the four-party arms again, and the rest of the integration suite. The review changed only comments, documentation and tickets.

## Remaining limits

- Few quiet runs: four-party `solo` and `burst` rest on one each, and four-party `paced` has none.
- The round trips read about 5% high, because of timer resolution on Windows.
